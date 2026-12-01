import type { Express, Response } from "express";
import { ensurePaperBotTables } from "./paperBot/store";
import {
  createPaperBot,
  deletePaperBot,
  getPaperBot,
  listEquityTicks,
  listPaperBots,
  listPaperLogs,
  listPositions,
  listTrades,
  updatePaperBotSettings,
  updatePaperBotStatus,
} from "./paperBot/store";
import {
  computeBotEquity,
  killPaperBot,
  tickPaperBot,
} from "./paperBot/engine";
import { DEFAULT_EXITS, DEFAULT_RISK, PIPELINE_STAGES, PIPELINE_STAGE_META, STRATEGY_META, CANDLE_TF_META, type PaperCandleTf, type PaperStrategyId } from "./paperBot/types";
import { runPaperBotSchedulerTick } from "./paperBot/scheduler";
import { computePaperBotStats } from "./paperBot/stats";
import { runPaperBacktest } from "./paperBot/backtest";
import { DEFAULT_CUSTOM_STRATEGY, parseCustomStrategy } from "./paperBot/customStrategy";
import { isSmtpConfigured } from "./aiBot/mailer";
import { storage } from "./storage";
import { getUsSession, getPaperBotTickMs, isPaperBotPaused } from "./paperBot/session";
import { normalizeCandleTf } from "./paperBot/marketData";

type AuthReq = {
  user?: { claims?: { sub?: string } };
  body?: any;
  query?: any;
  params?: any;
};

function requireUserId(req: AuthReq, res: Response): string | null {
  const userId = req.user?.claims?.sub;
  if (!userId) {
    res.status(401).json({ message: "Unauthorized" });
    return null;
  }
  return userId;
}

function parseSymbols(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim().toUpperCase()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[,;\s]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
  }
  return [];
}

/** Parse exit settings from request body; missing keys fall back to DEFAULT_EXITS. */
function parseExitsBody(body: any, mode: "full"): typeof DEFAULT_EXITS;
function parseExitsBody(
  body: any,
  mode: "partial",
): Partial<typeof DEFAULT_EXITS> | undefined;
function parseExitsBody(
  body: any,
  mode: "full" | "partial" = "full",
): Partial<typeof DEFAULT_EXITS> | typeof DEFAULT_EXITS | undefined {
  const keys = [
    "trailingAtrMult",
    "takeProfitPct",
    "hardStopPct",
    "minHoldBars",
    "minProfitPctForStrategySell",
    "minProfitPctForTrail",
    "halfSpreadPct",
    "feePct",
  ] as const;
  const out: Partial<typeof DEFAULT_EXITS> = {};
  let any = false;
  for (const k of keys) {
    if (body?.[k] != null && body[k] !== "") {
      const n = Number(body[k]);
      if (Number.isFinite(n)) {
        (out as any)[k] = k === "minHoldBars" ? Math.max(0, Math.floor(n)) : n;
        any = true;
      }
    } else if (mode === "full") {
      (out as any)[k] = DEFAULT_EXITS[k];
    }
  }
  if (body?.trailOnlyInProfit != null) {
    (out as any).trailOnlyInProfit =
      body.trailOnlyInProfit === true ||
      body.trailOnlyInProfit === "true" ||
      body.trailOnlyInProfit === 1 ||
      body.trailOnlyInProfit === "1";
    any = true;
  } else if (mode === "full") {
    (out as any).trailOnlyInProfit = DEFAULT_EXITS.trailOnlyInProfit;
  }
  if (mode === "partial") return any ? out : undefined;
  return { ...DEFAULT_EXITS, ...out };
}

export function registerPaperBotRoutes(app: Express, isAuthenticated: any) {
  void ensurePaperBotTables().catch((err) =>
    console.error("[paper-bot] ensure tables failed:", err),
  );

  app.get("/api/paper-bots/strategies", isAuthenticated, (_req, res) => {
    res.json({
      strategies: Object.entries(STRATEGY_META).map(([id, meta]) => ({
        id,
        ...meta,
      })),
      candleTfs: Object.entries(CANDLE_TF_META).map(([id, meta]) => ({
        id,
        ...meta,
      })),
      defaultRisk: DEFAULT_RISK,
      defaultExits: DEFAULT_EXITS,
      defaultCustomStrategy: DEFAULT_CUSTOM_STRATEGY,
      pipelineStages: PIPELINE_STAGES,
      pipelineStageMeta: PIPELINE_STAGE_META,
      smtpConfigured: isSmtpConfigured(),
      session: getUsSession(),
      tickMs: getPaperBotTickMs(),
      paused: isPaperBotPaused(),
    });
  });

  app.get("/api/paper-bots", isAuthenticated, async (req: AuthReq, res) => {
    try {
      const userId = requireUserId(req, res);
      if (!userId) return;
      const bots = await listPaperBots(userId);
      const enriched = await Promise.all(
        bots.map(async (bot) => {
          const positions = await listPositions(bot.id, userId);
          const positionsValue = positions.reduce(
            (sum, p) => sum + (p.markPrice ?? p.entryPrice) * p.qty,
            0,
          );
          const equity = Math.round((bot.cash + positionsValue) * 100) / 100;
          const returnPct =
            bot.startingCash > 0
              ? Math.round(
                  ((equity - bot.startingCash) / bot.startingCash) * 10000,
                ) / 100
              : 0;
          return { ...bot, equity, returnPct };
        }),
      );
      res.json({ bots: enriched });
    } catch (error) {
      console.error("paper-bots list:", error);
      res.status(500).json({ message: "Nepodarilo sa načítať paper botov." });
    }
  });

  app.post("/api/paper-bots", isAuthenticated, async (req: AuthReq, res) => {
    try {
      const userId = requireUserId(req, res);
      if (!userId) return;
      const name = String(req.body?.name || "Paper Bot").trim();
      const startingCash = Number(req.body?.startingCash);
      const symbols = parseSymbols(req.body?.symbols);
      const strategyId = (String(req.body?.strategyId || "ema_rsi_trend") ||
        "ema_rsi_trend") as PaperStrategyId;
      const candleTf = normalizeCandleTf(req.body?.candleTf) as PaperCandleTf;
      if (!Number.isFinite(startingCash) || startingCash < 10) {
        return res
          .status(400)
          .json({ message: "Zadaj počiatočný kapitál (min. 10)." });
      }
      if (symbols.length === 0) {
        return res
          .status(400)
          .json({ message: "Zadaj aspoň jeden ticker (napr. AAPL, MSFT)." });
      }
      if (!(strategyId in STRATEGY_META)) {
        return res.status(400).json({ message: "Neznáma stratégia." });
      }
      const risk = {
        dailyLossLimitPct: Number(
          req.body?.dailyLossLimitPct ?? DEFAULT_RISK.dailyLossLimitPct,
        ),
        maxDrawdownPct: Number(
          req.body?.maxDrawdownPct ?? DEFAULT_RISK.maxDrawdownPct,
        ),
        maxOpenPositions: Number(
          req.body?.maxOpenPositions ?? DEFAULT_RISK.maxOpenPositions,
        ),
        maxPositionPct: Number(
          req.body?.maxPositionPct ?? DEFAULT_RISK.maxPositionPct,
        ),
      };
      const exits = parseExitsBody(req.body, "full");
      const aiInfluencePct = Number(req.body?.aiInfluencePct ?? 20);
      const aiMinConfidence = Number(req.body?.aiMinConfidence ?? 60);
      let notifyEmail =
        typeof req.body?.notifyEmail === "string"
          ? req.body.notifyEmail.trim()
          : "";
      if (!notifyEmail) {
        try {
          const user = await storage.getUser(userId);
          notifyEmail = String((user as any)?.email || "").trim();
        } catch {
          /* ignore */
        }
      }
      const notifyOnTrade = !!req.body?.notifyOnTrade;
      const customStrategy =
        strategyId === "custom"
          ? parseCustomStrategy(req.body?.customStrategy) ||
            DEFAULT_CUSTOM_STRATEGY
          : req.body?.customStrategy
            ? parseCustomStrategy(req.body.customStrategy)
            : null;
      const bot = await createPaperBot({
        userId,
        name,
        startingCash,
        currency: String(req.body?.currency || "EUR"),
        strategyId,
        customStrategy,
        symbols,
        candleTf,
        risk,
        exits,
        aiInfluencePct,
        aiMinConfidence,
        notifyEmail: notifyEmail || null,
        notifyOnTrade,
      });
      res.status(201).json({ bot });
    } catch (error) {
      console.error("paper-bots create:", error);
      res.status(500).json({ message: "Nepodarilo sa vytvoriť paper bota." });
    }
  });

  // Before /:id routes
  app.post(
    "/api/paper-bots/backtest",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const symbols = parseSymbols(req.body?.symbols);
        const strategyId = String(
          req.body?.strategyId || "ema_rsi_trend",
        ) as PaperStrategyId;
        const startingCash = Number(req.body?.startingCash ?? 10000);
        if (symbols.length === 0) {
          return res.status(400).json({ message: "Zadaj tickery pre backtest." });
        }
        if (!(strategyId in STRATEGY_META)) {
          return res.status(400).json({ message: "Neznáma stratégia." });
        }
        const customStrategy =
          strategyId === "custom"
            ? parseCustomStrategy(req.body?.customStrategy) ||
              DEFAULT_CUSTOM_STRATEGY
            : null;
        const result = await runPaperBacktest({
          symbols,
          strategyId,
          customStrategy,
          startingCash: Number.isFinite(startingCash) ? startingCash : 10000,
          maxPositionPct: Number(
            req.body?.maxPositionPct ?? DEFAULT_RISK.maxPositionPct,
          ),
          maxOpenPositions: Number(
            req.body?.maxOpenPositions ?? DEFAULT_RISK.maxOpenPositions,
          ),
          exits: parseExitsBody(req.body, "full"),
          lookbackBars: Number(req.body?.lookbackBars ?? 180),
          candleTf: normalizeCandleTf(req.body?.candleTf),
        });
        res.json({ result });
      } catch (error) {
        console.error("paper-bots backtest:", error);
        res.status(500).json({ message: "Backtest zlyhal." });
      }
    },
  );

  app.post(
    "/api/paper-bots/scheduler/tick",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const result = await runPaperBotSchedulerTick({ force: true });
        res.json(result);
      } catch (error) {
        console.error("paper-bots scheduler:", error);
        res.status(500).json({ message: "Scheduler tick zlyhal." });
      }
    },
  );

  app.get(
    "/api/paper-bots/:id",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const snapshot = await computeBotEquity(String(req.params.id), userId);
        if (!snapshot) {
          return res.status(404).json({ message: "Bot nenájdený." });
        }
        const [trades, logs, equity, stats] = await Promise.all([
          listTrades(snapshot.bot.id, userId, 80),
          listPaperLogs(snapshot.bot.id, userId, 150),
          listEquityTicks(snapshot.bot.id, userId, 120),
          computePaperBotStats(snapshot.bot, snapshot.equity),
        ]);
        res.json({
          ...snapshot,
          trades,
          logs,
          equityCurve: equity,
          stats,
        });
      } catch (error) {
        console.error("paper-bots get:", error);
        res.status(500).json({ message: "Nepodarilo sa načítať bota." });
      }
    },
  );

  app.patch(
    "/api/paper-bots/:id",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const botId = String(req.params.id);
        const symbols = req.body?.symbols
          ? parseSymbols(req.body.symbols)
          : undefined;
        const strategyId = req.body?.strategyId
          ? (String(req.body.strategyId) as PaperStrategyId)
          : undefined;
        if (strategyId && !(strategyId in STRATEGY_META)) {
          return res.status(400).json({ message: "Neznáma stratégia." });
        }
        const customStrategy =
          strategyId === "custom" || req.body?.customStrategy
            ? parseCustomStrategy(req.body?.customStrategy) ||
              (strategyId === "custom" ? DEFAULT_CUSTOM_STRATEGY : null)
            : undefined;
        const risk =
          req.body?.dailyLossLimitPct != null ||
          req.body?.maxDrawdownPct != null ||
          req.body?.maxOpenPositions != null ||
          req.body?.maxPositionPct != null
            ? {
                dailyLossLimitPct:
                  req.body?.dailyLossLimitPct != null
                    ? Number(req.body.dailyLossLimitPct)
                    : undefined,
                maxDrawdownPct:
                  req.body?.maxDrawdownPct != null
                    ? Number(req.body.maxDrawdownPct)
                    : undefined,
                maxOpenPositions:
                  req.body?.maxOpenPositions != null
                    ? Number(req.body.maxOpenPositions)
                    : undefined,
                maxPositionPct:
                  req.body?.maxPositionPct != null
                    ? Number(req.body.maxPositionPct)
                    : undefined,
              }
            : undefined;
        const exits = parseExitsBody(req.body, "partial");

        let notifyEmail: string | null | undefined = undefined;
        if (typeof req.body?.notifyEmail === "string") {
          notifyEmail = req.body.notifyEmail.trim() || null;
        }

        const bot = await updatePaperBotSettings(botId, userId, {
          name:
            typeof req.body?.name === "string" ? req.body.name : undefined,
          strategyId,
          customStrategy:
            customStrategy === undefined ? undefined : customStrategy,
          symbols,
          candleTf: req.body?.candleTf
            ? normalizeCandleTf(req.body.candleTf)
            : undefined,
          risk,
          exits,
          aiInfluencePct:
            req.body?.aiInfluencePct != null
              ? Number(req.body.aiInfluencePct)
              : undefined,
          aiMinConfidence:
            req.body?.aiMinConfidence != null
              ? Number(req.body.aiMinConfidence)
              : undefined,
          notifyEmail,
          notifyOnTrade:
            req.body?.notifyOnTrade != null
              ? !!req.body.notifyOnTrade
              : undefined,
        });
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        res.json({ bot });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg === "PAPER_BOT_KILLED") {
          return res
            .status(400)
            .json({ message: "Zabitý bot sa nedá upravovať." });
        }
        if (msg === "PAPER_BOT_NO_SYMBOLS") {
          return res.status(400).json({ message: "Zadaj aspoň jeden ticker." });
        }
        console.error("paper-bots patch:", error);
        res.status(500).json({ message: "Nepodarilo sa uložiť nastavenia." });
      }
    },
  );

  app.post(
    "/api/paper-bots/:id/start",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const bot = await updatePaperBotStatus(
          String(req.params.id),
          userId,
          "running",
        );
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        // Immediate first tick so user sees activity
        void tickPaperBot(bot.id, userId).catch((err) =>
          console.error("[paper-bot] start tick:", err),
        );
        res.json({ bot });
      } catch (error) {
        console.error("paper-bots start:", error);
        res.status(500).json({ message: "Nepodarilo sa spustiť bota." });
      }
    },
  );

  app.post(
    "/api/paper-bots/:id/pause",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const bot = await updatePaperBotStatus(
          String(req.params.id),
          userId,
          "paused",
        );
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        res.json({ bot });
      } catch (error) {
        console.error("paper-bots pause:", error);
        res.status(500).json({ message: "Nepodarilo sa pozastaviť bota." });
      }
    },
  );

  app.post(
    "/api/paper-bots/:id/kill",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const closePositions = req.body?.closePositions !== false;
        const bot = await killPaperBot(
          String(req.params.id),
          userId,
          closePositions,
        );
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        res.json({ bot });
      } catch (error) {
        console.error("paper-bots kill:", error);
        res.status(500).json({ message: "Kill Switch zlyhal." });
      }
    },
  );

  app.post(
    "/api/paper-bots/:id/tick",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const bot = await getPaperBot(String(req.params.id), userId);
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        if (bot.status === "killed") {
          return res
            .status(400)
            .json({ message: "Bot je zabitý — vytvor nového." });
        }
        const result = await tickPaperBot(bot.id, userId);
        res.json({ result });
      } catch (error) {
        console.error("paper-bots tick:", error);
        res.status(500).json({ message: "Tick zlyhal." });
      }
    },
  );

  app.get(
    "/api/paper-bots/:id/logs",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const bot = await getPaperBot(String(req.params.id), userId);
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        const limit = Math.min(300, Math.max(20, Number(req.query?.limit) || 150));
        const logs = await listPaperLogs(bot.id, userId, limit);
        res.json({ logs });
      } catch (error) {
        console.error("paper-bots logs:", error);
        res.status(500).json({ message: "Nepodarilo sa načítať log." });
      }
    },
  );

  app.get(
    "/api/paper-bots/:id/positions",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const snapshot = await computeBotEquity(String(req.params.id), userId);
        if (!snapshot) {
          return res.status(404).json({ message: "Bot nenájdený." });
        }
        res.json({ positions: snapshot.positions });
      } catch (error) {
        console.error("paper-bots positions:", error);
        res.status(500).json({ message: "Nepodarilo sa načítať pozície." });
      }
    },
  );

  app.get(
    "/api/paper-bots/:id/trades",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const bot = await getPaperBot(String(req.params.id), userId);
        if (!bot) return res.status(404).json({ message: "Bot nenájdený." });
        const trades = await listTrades(bot.id, userId, 100);
        res.json({ trades });
      } catch (error) {
        console.error("paper-bots trades:", error);
        res.status(500).json({ message: "Nepodarilo sa načítať obchody." });
      }
    },
  );

  app.delete(
    "/api/paper-bots/:id",
    isAuthenticated,
    async (req: AuthReq, res) => {
      try {
        const userId = requireUserId(req, res);
        if (!userId) return;
        const ok = await deletePaperBot(String(req.params.id), userId);
        if (!ok) return res.status(404).json({ message: "Bot nenájdený." });
        res.json({ ok: true });
      } catch (error) {
        console.error("paper-bots delete:", error);
        res.status(500).json({ message: "Nepodarilo sa zmazať bota." });
      }
    },
  );

}
