import {
  atr,
  evaluateBollingerReversion,
  evaluateDualMomentum,
  evaluateEmaRsiTrend,
  evaluateExitRules,
  evaluateMaCrossover,
  evaluateMacdTrend,
  evaluateRsiMeanReversion,
  ema,
  macd,
  rsi,
  type SignalDecision,
} from "./indicators";
import {
  applyAiNudge,
  fetchPaperBotAiVerdicts,
  type AiMarketSnapshot,
  type AiSymbolVerdict,
  type NudgedDecision,
} from "./aiLayer";
import {
  evaluateCustomStrategy,
  parseCustomStrategy,
} from "./customStrategy";
import {
  candleTfQuery,
  fetchOhlc,
  fetchLiveMark,
  normalizeCandleTf,
  type OhlcSeries,
} from "./marketData";
import {
  isVerbosePaperLog,
  paperLogChanged,
  resetPaperLogState,
} from "./logPolicy";
import { notifyPaperBotEvent } from "./notify";
import { getUsSession } from "./session";
import {
  deletePosition,
  getPaperBot,
  insertEquityTick,
  insertPaperLog,
  insertPosition,
  insertTrade,
  listPositions,
  listTrades,
  updatePaperBotLedger,
  updatePaperBotStatus,
  updatePositionPeak,
} from "./store";
import type { PaperBot, PaperPosition } from "./types";
import {
  allowStrategySell,
  applyPaperFillPrice,
  barsHeldSince,
} from "./types";

function buildTradeDetail(input: {
  kind: "open" | "close";
  signal?: NudgedDecision | SignalDecision | null;
  verdict?: AiSymbolVerdict | null;
  exitRule?: string | null;
}): Record<string, unknown> {
  const { kind, signal, verdict, exitRule } = input;
  const detail: Record<string, unknown> = { kind };
  if (exitRule) detail.exitRule = exitRule;
  if (signal) {
    detail.action = signal.action;
    detail.strategyReason = signal.reason;
    detail.indicators = "indicators" in signal ? signal.indicators : null;
    if ("quantScore" in signal) {
      detail.quantScore = signal.quantScore;
      detail.aiScore = signal.aiScore;
      detail.finalScore = signal.finalScore;
      detail.aiApplied = signal.aiApplied;
      detail.aiBlocked = signal.aiBlocked;
    }
  }
  if (verdict) {
    detail.ai = {
      bias: verdict.bias,
      confidence: verdict.confidence,
      reason: verdict.reason,
    };
  }
  return detail;
}

function formatTradeReason(input: {
  base: string;
  signal?: NudgedDecision | null;
  verdict?: AiSymbolVerdict | null;
}): string {
  // Keep stored reason short; structured fields live in detail_json / UI trail.
  void input.signal;
  void input.verdict;
  return input.base;
}

/** Prevent overlapping ticks for the same bot (scheduler + Tick teraz / start). */
const tickingBots = new Set<string>();

async function cashFromTrades(bot: PaperBot): Promise<number> {
  const trades = await listTrades(bot.id, bot.userId, 5000);
  let cash = bot.startingCash;
  for (const t of trades) {
    const notional = roundMoney(t.qty * t.price);
    if (t.side === "BUY") cash = roundMoney(cash - notional);
    else cash = roundMoney(cash + notional);
  }
  return cash;
}

function evaluateStrategy(
  bot: PaperBot,
  closes: number[],
  highs: number[],
  lows: number[],
  volumes: number[],
): SignalDecision {
  if (bot.strategyId === "custom") {
    const custom = parseCustomStrategy(bot.customStrategy);
    if (custom) {
      return evaluateCustomStrategy(custom, closes, highs, lows, volumes);
    }
  }
  if (bot.strategyId === "ma_crossover") return evaluateMaCrossover(closes);
  if (bot.strategyId === "rsi_mean_reversion") {
    return evaluateRsiMeanReversion(closes);
  }
  if (bot.strategyId === "dual_momentum") return evaluateDualMomentum(closes);
  if (bot.strategyId === "macd_trend") return evaluateMacdTrend(closes);
  if (bot.strategyId === "bollinger_reversion") {
    return evaluateBollingerReversion(closes);
  }
  return evaluateEmaRsiTrend(closes);
}

async function logPipeline(
  bot: PaperBot,
  stage: string,
  message: string,
  detail?: Record<string, unknown>,
) {
  // Progress rows only; the events they lead to are logged on their own.
  if (!isVerbosePaperLog()) return;
  await insertPaperLog({
    botId: bot.id,
    userId: bot.userId,
    eventType: "pipeline",
    message: `[${stage}] ${message}`,
    detail: { stage, ...(detail || {}) },
  });
}

/** Stores a `signal` row when the state for this symbol changes, not on every tick. */
async function logSignal(
  bot: PaperBot,
  symbol: string,
  state: string,
  message: string,
  detail?: Record<string, unknown> | null,
) {
  if (!paperLogChanged(`${bot.id}:${symbol}:signal`, state)) return;
  // A new signal starts a new story: let its block reason be logged again.
  resetPaperLogState(`${bot.id}:${symbol}:blocked`);
  await insertPaperLog({
    botId: bot.id,
    userId: bot.userId,
    eventType: "signal",
    symbol,
    message,
    detail,
  });
}

/** Stores a `blocked` row once per reason instead of repeating it every tick. */
async function logBlocked(
  bot: PaperBot,
  symbol: string,
  message: string,
  detail?: Record<string, unknown> | null,
  kind: "blocked" | "nodata" = "blocked",
) {
  if (!paperLogChanged(`${bot.id}:${symbol}:${kind}`, message)) return;
  await insertPaperLog({
    botId: bot.id,
    userId: bot.userId,
    eventType: "blocked",
    symbol,
    message,
    detail,
  });
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

function roundQty(n: number): number {
  if (n >= 1) return Math.round(n * 10000) / 10000;
  return Math.round(n * 1e8) / 1e8;
}

async function markPositions(
  positions: PaperPosition[],
  prices: Map<string, number>,
): Promise<{ marked: PaperPosition[]; positionsValue: number }> {
  let positionsValue = 0;
  const marked: PaperPosition[] = [];
  for (const p of positions) {
    const mark = prices.get(p.symbol) ?? p.entryPrice;
    const peakPrice = Math.max(p.peakPrice || p.entryPrice, mark);
    if (peakPrice > (p.peakPrice || p.entryPrice)) {
      await updatePositionPeak(p.id, peakPrice);
    }
    const unrealizedPnl = (mark - p.entryPrice) * p.qty;
    positionsValue += mark * p.qty;
    marked.push({ ...p, markPrice: mark, peakPrice, unrealizedPnl });
  }
  return { marked, positionsValue };
}

function riskBlocksOpen(
  bot: PaperBot,
  equity: number,
  openCount: number,
): string | null {
  const dayPnlPct =
    bot.dayStartEquity > 0
      ? ((equity - bot.dayStartEquity) / bot.dayStartEquity) * 100
      : 0;
  if (dayPnlPct <= -bot.risk.dailyLossLimitPct) {
    return `Daily loss limit (${bot.risk.dailyLossLimitPct} %) — stop nových obchodov`;
  }
  const ddPct =
    bot.peakEquity > 0
      ? ((bot.peakEquity - equity) / bot.peakEquity) * 100
      : 0;
  if (ddPct >= bot.risk.maxDrawdownPct) {
    return `Max drawdown (${bot.risk.maxDrawdownPct} %) dosiahnutý`;
  }
  if (openCount >= bot.risk.maxOpenPositions) {
    return `Max open positions (${bot.risk.maxOpenPositions})`;
  }
  return null;
}

async function openLong(input: {
  bot: PaperBot;
  symbol: string;
  price: number;
  equity: number;
  reason: string;
  signal: NudgedDecision;
  verdict?: AiSymbolVerdict | null;
}): Promise<{ cash: number; opened: boolean }> {
  const { bot, symbol, equity, signal, verdict } = input;
  const mark = input.price;
  const price = applyPaperFillPrice(mark, "BUY", bot.exits);
  if (!(price > 0) || !(bot.cash > 0)) return { cash: bot.cash, opened: false };

  const budget = Math.min(
    bot.cash,
    equity * (bot.risk.maxPositionPct / 100),
  );
  if (budget < 1) {
    await logBlocked(bot, symbol, `Príliš malý budget na nákup ${symbol}`, {
      budget,
      cash: bot.cash,
    });
    return { cash: bot.cash, opened: false };
  }

  const qty = roundQty(budget / price);
  if (!(qty > 0)) return { cash: bot.cash, opened: false };
  const cost = roundMoney(qty * price);
  if (cost > bot.cash) return { cash: bot.cash, opened: false };

  const reason = formatTradeReason({
    base: input.reason,
    signal,
    verdict: verdict ?? null,
  });
  const detail = buildTradeDetail({
    kind: "open",
    signal,
    verdict: verdict ?? null,
  });
  detail.markPrice = mark;
  detail.fillPrice = price;
  detail.halfSpreadPct = bot.exits.halfSpreadPct;
  detail.feePct = bot.exits.feePct;

  const newCash = roundMoney(bot.cash - cost);
  await insertPosition({
    botId: bot.id,
    userId: bot.userId,
    symbol,
    qty,
    entryPrice: price,
    strategyId: bot.strategyId,
    openReason: reason,
    openDetail: detail,
  });
  await insertTrade({
    botId: bot.id,
    userId: bot.userId,
    symbol,
    side: "BUY",
    qty,
    price,
    pnl: null,
    reason,
    strategyId: bot.strategyId,
    detail,
  });
  // Persist cash immediately so a concurrent tick cannot overwrite it.
  await updatePaperBotLedger(bot.id, { cash: newCash });
  await insertPaperLog({
    botId: bot.id,
    userId: bot.userId,
    eventType: "open",
    symbol,
    message: `OPEN LONG ${symbol} qty=${qty} @ ${price} (mark ${mark})`,
    detail: { qty, price, mark, cost, reason, signal, ai: verdict ?? null },
  });
  void notifyPaperBotEvent({
    enabled: bot.notifyOnTrade,
    email: bot.notifyEmail,
    botName: bot.name,
    event: "open",
    message: `OPEN LONG ${symbol}\nqty=${qty} @ ${price}\n${reason}`,
  });
  return { cash: newCash, opened: true };
}

async function closeLong(input: {
  bot: PaperBot;
  position: PaperPosition;
  price: number;
  reason: string;
  signal?: SignalDecision | NudgedDecision;
  verdict?: AiSymbolVerdict | null;
  exitRule?: string | null;
}): Promise<{ cash: number }> {
  const { bot, position, signal, verdict, exitRule } = input;
  const mark = input.price;
  const price = applyPaperFillPrice(mark, "SELL", bot.exits);
  const proceeds = roundMoney(position.qty * price);
  const pnl = roundMoney((price - position.entryPrice) * position.qty);
  const newCash = roundMoney(bot.cash + proceeds);

  const reason = formatTradeReason({
    base: input.reason,
    signal: signal && "quantScore" in signal ? signal : null,
    verdict: verdict ?? null,
  });
  const detail = buildTradeDetail({
    kind: "close",
    signal: signal ?? null,
    verdict: verdict ?? null,
    exitRule: exitRule ?? null,
  });
  detail.markPrice = mark;
  detail.fillPrice = price;
  detail.halfSpreadPct = bot.exits.halfSpreadPct;
  detail.feePct = bot.exits.feePct;
  if (position.openReason) {
    detail.openedBecause = position.openReason;
  }
  if (position.openDetail) {
    detail.entryAi = position.openDetail.ai ?? null;
    detail.entryAiApplied = position.openDetail.aiApplied ?? null;
    detail.entryQuantScore = position.openDetail.quantScore ?? null;
    detail.entryFinalScore = position.openDetail.finalScore ?? null;
    detail.entryStrategyReason = position.openDetail.strategyReason ?? null;
  }

  await deletePosition(position.id);
  await insertTrade({
    botId: bot.id,
    userId: bot.userId,
    symbol: position.symbol,
    side: "SELL",
    qty: position.qty,
    price,
    pnl,
    reason,
    strategyId: bot.strategyId,
    openedAt: position.openedAt,
    detail,
  });
  await updatePaperBotLedger(bot.id, { cash: newCash });
  await insertPaperLog({
    botId: bot.id,
    userId: bot.userId,
    eventType: "close",
    symbol: position.symbol,
    message: `CLOSE ${position.symbol} qty=${position.qty} @ ${price} (mark ${mark}) PnL=${pnl}`,
    detail: {
      qty: position.qty,
      price,
      mark,
      pnl,
      reason,
      signal: signal ?? null,
      ai: verdict ?? null,
      exitRule: exitRule ?? null,
    },
  });
  void notifyPaperBotEvent({
    enabled: bot.notifyOnTrade,
    email: bot.notifyEmail,
    botName: bot.name,
    event: "close",
    message: `CLOSE ${position.symbol}\nqty=${position.qty} @ ${price}\nPnL=${pnl}\n${reason}`,
  });
  return { cash: newCash };
}

export type TickResult = {
  botId: string;
  equity: number;
  cash: number;
  opens: number;
  closes: number;
  blocked: number;
  errors: number;
};

export async function tickPaperBot(
  botId: string,
  userId: string,
): Promise<TickResult | null> {
  if (tickingBots.has(botId)) {
    return null;
  }
  tickingBots.add(botId);
  try {
    return await tickPaperBotInner(botId, userId);
  } finally {
    tickingBots.delete(botId);
  }
}

async function tickPaperBotInner(
  botId: string,
  userId: string,
): Promise<TickResult | null> {
  const resolved = await getPaperBot(botId, userId);
  if (!resolved) return null;

  if (resolved.status === "killed") {
    return {
      botId: resolved.id,
      equity: resolved.cash,
      cash: resolved.cash,
      opens: 0,
      closes: 0,
      blocked: 0,
      errors: 0,
    };
  }

  let working: PaperBot = { ...resolved };
  // Self-heal cash if a concurrent tick overwrote the ledger (phantom equity).
  const reconciledCash = await cashFromTrades(working);
  if (Math.abs(reconciledCash - working.cash) > 0.02) {
    await insertPaperLog({
      botId: working.id,
      userId: working.userId,
      eventType: "status",
      message: `Oprava hotovosti ${working.cash} → ${reconciledCash} (podľa obchodov)`,
      detail: { before: working.cash, after: reconciledCash },
    });
    await updatePaperBotLedger(working.id, { cash: reconciledCash });
    working = { ...working, cash: reconciledCash };
  }

  let opens = 0;
  let closes = 0;
  let blocked = 0;
  let errors = 0;

  const candleTf = normalizeCandleTf(working.candleTf);
  const tfQ = candleTfQuery(candleTf);
  if (isVerbosePaperLog()) {
    await insertPaperLog({
      botId: working.id,
      userId: working.userId,
      eventType: "tick",
      message: `Tick začal (${working.strategyId}, TF ${candleTf}, AI ${working.aiInfluencePct}%)`,
      detail: {
        symbols: working.symbols,
        cash: working.cash,
        exits: working.exits,
        candleTf,
      },
    });
  }
  await logPipeline(
    working,
    "INGEST",
    `Načítavam Yahoo OHLCV (${candleTf}) / live mark`,
  );

  const prices = new Map<string, number>();
  const ohlcBySymbol = new Map<string, OhlcSeries>();
  const session = getUsSession();
  const live = session === "LIVE" || session === "EXTENDED";

  for (const symbol of working.symbols) {
    try {
      const ohlc = await fetchOhlc(symbol, { tf: candleTf });
      ohlcBySymbol.set(symbol, ohlc);
      let mark = ohlc.lastPrice;
      if (live) {
        const livePx = await fetchLiveMark(symbol);
        if (livePx != null) mark = livePx;
      }
      if (mark != null) prices.set(symbol, mark);
      resetPaperLogState(`${working.id}:${symbol}:error`);
    } catch (err) {
      errors += 1;
      // The same failure repeats every tick until the data source recovers.
      if (paperLogChanged(`${working.id}:${symbol}:error`, String(err))) {
        await insertPaperLog({
          botId: working.id,
          userId: working.userId,
          eventType: "error",
          symbol,
          message: `Chyba dát pre ${symbol}`,
          detail: { error: String(err) },
        });
      }
    }
  }
  await logPipeline(working, "DEDUP", `Pripravené ${prices.size} tickerov`);

  // AI layer once per tick (only if influence > 0)
  let aiVerdicts = new Map<string, AiSymbolVerdict>();
  if (working.aiInfluencePct > 0) {
    await logPipeline(working, "AI", "Claude news + market snapshot");
    const market: AiMarketSnapshot[] = working.symbols.map((symbol) => {
      const ohlc = ohlcBySymbol.get(symbol);
      const closes = ohlc?.closes ?? [];
      const m = closes.length ? macd(closes) : null;
      return {
        symbol,
        close: closes.length ? closes[closes.length - 1]! : null,
        rsi14: closes.length ? rsi(closes, 14) : null,
        ema50: closes.length ? ema(closes, 50) : null,
        ema200: closes.length ? ema(closes, 200) : null,
        macdHist: m?.hist ?? null,
      };
    });
    const ai = await fetchPaperBotAiVerdicts({
      symbols: working.symbols,
      market,
    });
    aiVerdicts = ai.verdicts;
    // Fresh verdicts are an event; cache hits and a repeating failure are not.
    const aiErrorKey = `${working.id}:ai-error`;
    let logAi: boolean;
    if (ai.error) {
      logAi = paperLogChanged(aiErrorKey, ai.error);
    } else {
      resetPaperLogState(aiErrorKey);
      logAi = !ai.cached || isVerbosePaperLog();
    }
    if (logAi) {
      await insertPaperLog({
        botId: working.id,
        userId: working.userId,
        eventType: "ai",
        message: ai.error
          ? `AI vrstva zlyhala — fallback na quant (${ai.error})`
          : ai.cached
            ? `AI cache hit — ${ai.verdicts.size} tickerov (TTL ${ai.cacheTtlSec ?? 600}s, news=${ai.newsCount})`
            : `AI verdicts pre ${ai.verdicts.size} tickerov (news=${ai.newsCount})`,
        detail: {
          model: ai.model,
          error: ai.error,
          cached: !!ai.cached,
          cacheTtlSec: ai.cacheTtlSec ?? null,
          verdicts: Array.from(ai.verdicts.values()),
        },
      });
    }
  }

  let positions = await listPositions(working.id, working.userId);
  const { marked, positionsValue } = await markPositions(positions, prices);
  let equity = roundMoney(working.cash + positionsValue);

  const lastTickDay = working.lastTickAt
    ? working.lastTickAt.slice(0, 10)
    : null;
  const today = new Date().toISOString().slice(0, 10);
  let dayStartEquity = working.dayStartEquity;
  if (lastTickDay && lastTickDay !== today) {
    dayStartEquity = equity;
  }
  let peakEquity = Math.max(working.peakEquity, equity);
  working = { ...working, dayStartEquity, peakEquity };

  // Exits: absolute rules first, then strategy SELL
  await logPipeline(working, "SIGNAL", "Vyhodnocujem exits / signály");
  for (const pos of marked) {
    const ohlc = ohlcBySymbol.get(pos.symbol);
    const price = prices.get(pos.symbol);
    if (price == null || !ohlc || ohlc.closes.length < tfQ.minBars) continue;

    const atrVal = atr(ohlc.highs, ohlc.lows, ohlc.closes, 14);
    const exitHit = evaluateExitRules({
      entryPrice: pos.entryPrice,
      peakPrice: pos.peakPrice,
      markPrice: price,
      atr: atrVal,
      trailingAtrMult: working.exits.trailingAtrMult,
      takeProfitPct: working.exits.takeProfitPct,
      hardStopPct: working.exits.hardStopPct,
      minProfitPctForTrail: working.exits.minProfitPctForTrail,
      trailOnlyInProfit: working.exits.trailOnlyInProfit,
    });

    if (exitHit.hit) {
      await insertPaperLog({
        botId: working.id,
        userId: working.userId,
        eventType: "signal",
        symbol: pos.symbol,
        message: `Exit rule — ${exitHit.reason}`,
        detail: exitHit.detail,
      });
      await logPipeline(working, "EXEC", `Close ${pos.symbol}: ${exitHit.reason}`);
      const res = await closeLong({
        bot: working,
        position: pos,
        price,
        reason: exitHit.reason,
        exitRule: exitHit.reason,
        verdict: aiVerdicts.get(pos.symbol) ?? null,
      });
      working = { ...working, cash: res.cash };
      closes += 1;
      continue;
    }

    const signal = evaluateStrategy(
      working,
      ohlc.closes,
      ohlc.highs,
      ohlc.lows,
      ohlc.volumes,
    );
    await logSignal(
      working,
      pos.symbol,
      `pos:${signal.action}`,
      `Signal ${signal.action} (open pos) — ${signal.reason}`,
      signal,
    );
    if (signal.action === "SELL") {
      const held = barsHeldSince(pos.openedAt, working.candleTf);
      const gate = allowStrategySell({
        entryPrice: pos.entryPrice,
        markPrice: price,
        barsHeld: held,
        exits: working.exits,
      });
      if (!gate.allow) {
        await logBlocked(
          working,
          pos.symbol,
          gate.blockReason || "Strategy SELL odložený",
          {
            signal,
            barsHeld: held,
            minHoldBars: working.exits.minHoldBars,
            minProfitPctForStrategySell:
              working.exits.minProfitPctForStrategySell,
          },
        );
        continue;
      }
      await logPipeline(working, "EXEC", `Close ${pos.symbol}: ${signal.reason}`);
      const res = await closeLong({
        bot: working,
        position: pos,
        price,
        reason: signal.reason,
        signal,
        verdict: aiVerdicts.get(pos.symbol) ?? null,
      });
      working = { ...working, cash: res.cash };
      closes += 1;
    }
  }

  positions = await listPositions(working.id, working.userId);
  const remount = await markPositions(positions, prices);
  equity = roundMoney(working.cash + remount.positionsValue);
  peakEquity = Math.max(peakEquity, equity);
  working = { ...working, peakEquity };

  // Entries
  for (const symbol of working.symbols) {
    if (positions.some((p) => p.symbol === symbol)) continue;
    const ohlc = ohlcBySymbol.get(symbol);
    const price = prices.get(symbol);
    if (price == null || !ohlc || ohlc.closes.length < tfQ.minBars) {
      await logBlocked(
        working,
        symbol,
        `Preskočené ${symbol} — málo dát`,
        null,
        "nodata",
      );
      blocked += 1;
      continue;
    }
    resetPaperLogState(`${working.id}:${symbol}:nodata`);

    const quant = evaluateStrategy(
      working,
      ohlc.closes,
      ohlc.highs,
      ohlc.lows,
      ohlc.volumes,
    );
    const nudged = applyAiNudge({
      signal: quant,
      verdict: aiVerdicts.get(symbol) ?? null,
      influencePct: working.aiInfluencePct,
      minConfidence: working.aiMinConfidence,
    });

    await logSignal(
      working,
      symbol,
      `entry:${nudged.action}`,
      `Signal ${nudged.action} — ${nudged.reason}`,
      nudged,
    );

    if (nudged.aiBlocked || (nudged.aiApplied && nudged.action === "HOLD" && quant.action === "BUY")) {
      blocked += 1;
      await logBlocked(working, symbol, nudged.reason, nudged);
      continue;
    }

    if (nudged.action !== "BUY") continue;

    const blockReason = riskBlocksOpen(working, equity, positions.length);
    if (blockReason) {
      blocked += 1;
      await logPipeline(working, "RISK", blockReason, { symbol });
      await logBlocked(working, symbol, blockReason, {
        equity,
        openPositions: positions.length,
      });
      continue;
    }

    await logPipeline(working, "EXEC", `Open ${symbol}: ${nudged.reason}`);
    const res = await openLong({
      bot: working,
      symbol,
      price,
      equity,
      reason: nudged.reason,
      signal: nudged,
      verdict: aiVerdicts.get(symbol) ?? null,
    });
    working = { ...working, cash: res.cash };
    if (res.opened) {
      opens += 1;
      positions = await listPositions(working.id, working.userId);
      const m = await markPositions(positions, prices);
      equity = roundMoney(working.cash + m.positionsValue);
      peakEquity = Math.max(peakEquity, equity);
      working = { ...working, peakEquity };
    }
  }

  const finalPos = await listPositions(working.id, working.userId);
  const finalMark = await markPositions(finalPos, prices);
  equity = roundMoney(working.cash + finalMark.positionsValue);
  peakEquity = Math.max(peakEquity, equity);

  await updatePaperBotLedger(working.id, {
    cash: working.cash,
    dayStartEquity,
    peakEquity,
    lastTickAt: new Date(),
    lastPipelineStage: "EXEC",
  });
  await insertEquityTick(working.id, equity, working.cash);

  // A summary row only for ticks that traded.
  if (opens > 0 || closes > 0 || isVerbosePaperLog()) {
    await insertPaperLog({
      botId: working.id,
      userId: working.userId,
      eventType: "tick",
      message: `Tick hotový — equity ${equity}, opens=${opens}, closes=${closes}, blocked=${blocked}`,
      detail: { equity, cash: working.cash, opens, closes, blocked, errors },
    });
  }

  return {
    botId: working.id,
    equity,
    cash: working.cash,
    opens,
    closes,
    blocked,
    errors,
  };
}

export async function killPaperBot(
  botId: string,
  userId: string,
  closePositions = true,
): Promise<PaperBot | null> {
  const bot = await getPaperBot(botId, userId);
  if (!bot) return null;

  if (closePositions) {
    const positions = await listPositions(botId, userId);
    let cash = bot.cash;
    for (const pos of positions) {
      const ohlc = await fetchOhlc(pos.symbol, { tf: "1d", range: "5d" });
      const price = ohlc.lastPrice ?? pos.entryPrice;
      const res = await closeLong({
        bot: { ...bot, cash },
        position: pos,
        price,
        reason: "Kill Switch — zatvorenie všetkých pozícií",
      });
      cash = res.cash;
    }
    await updatePaperBotLedger(botId, { cash, lastTickAt: new Date() });
  }

  void notifyPaperBotEvent({
    enabled: bot.notifyOnTrade,
    email: bot.notifyEmail,
    botName: bot.name,
    event: "kill",
    message: `Kill Switch — bot ${bot.name} zastavený${closePositions ? ", pozície zatvorené" : ""}.`,
  });

  return updatePaperBotStatus(botId, userId, "killed");
}

export async function computeBotEquity(
  botId: string,
  userId: string,
): Promise<{
  bot: PaperBot;
  equity: number;
  positions: PaperPosition[];
  dayPnl: number;
  dayPnlPct: number;
  drawdownPct: number;
} | null> {
  const bot = await getPaperBot(botId, userId);
  if (!bot) return null;
  const positions = await listPositions(botId, userId);
  const prices = new Map<string, number>();
  for (const p of positions) {
    const ohlc = await fetchOhlc(p.symbol, { tf: "1d", range: "5d" });
    if (ohlc.lastPrice != null) prices.set(p.symbol, ohlc.lastPrice);
  }
  const { marked, positionsValue } = await markPositions(positions, prices);
  const equity = roundMoney(bot.cash + positionsValue);
  const dayPnl = roundMoney(equity - bot.dayStartEquity);
  const dayPnlPct =
    bot.dayStartEquity > 0 ? (dayPnl / bot.dayStartEquity) * 100 : 0;
  const drawdownPct =
    bot.peakEquity > 0
      ? Math.max(0, ((bot.peakEquity - equity) / bot.peakEquity) * 100)
      : 0;
  return {
    bot,
    equity,
    positions: marked,
    dayPnl,
    dayPnlPct,
    drawdownPct,
  };
}
