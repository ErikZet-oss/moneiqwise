/** US session helpers for paper-bot scheduler (server-side). */

import {
  getUsMarketSessionState,
  shouldUseExtendedQuotes,
  type UsMarketSessionState,
} from "@shared/usMarketSession";

export type UsSession = "LIVE" | "EXTENDED" | "CLOSED";

function toPaperSession(state: UsMarketSessionState): UsSession {
  if (state === "LIVE") return "LIVE";
  if (shouldUseExtendedQuotes(state)) return "EXTENDED";
  return "CLOSED";
}

export function getUsSession(now = new Date()): UsSession {
  return toPaperSession(getUsMarketSessionState(now));
}

/** While paused the scheduler only re-checks the clock (no DB access). */
const PAUSED_RECHECK_MS = 60_000;

/**
 * Overnight pause (20:00–04:00 ET on weeknights) is on by default.
 * Set PAPER_BOT_PAUSE_OVERNIGHT=0 to keep ticking through the night.
 */
function pauseOvernight(): boolean {
  const raw = process.env.PAPER_BOT_PAUSE_OVERNIGHT?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/**
 * True when the scheduler must not tick: weekends, and by default weeknights
 * 20:00–04:00 ET. A paused scheduler sends no queries, so a scale-to-zero
 * database can suspend instead of being kept awake around the clock.
 */
export function isPaperBotPaused(now = new Date()): boolean {
  const state = getUsMarketSessionState(now);
  if (state === "CLOSED") return true;
  if (state === "OVERNIGHT") return pauseOvernight();
  return false;
}

/** Scheduler interval: live 20s, extended 45s; paused = clock re-check only. */
export function getPaperBotTickMs(now = new Date()): number {
  if (isPaperBotPaused(now)) return PAUSED_RECHECK_MS;
  return getUsSession(now) === "LIVE" ? 20_000 : 45_000;
}
