/**
 * Which paper-bot log rows are worth storing.
 *
 * Default: events only — trades, a signal or block when it changes, fresh AI
 * verdicts, errors. The per-tick progress rows (tick start/end, pipeline
 * stages, the same HOLD signal on every tick) were about 90% of
 * paper_bot_logs and pushed real events out of the log view within minutes.
 *
 * Set PAPER_BOT_LOG_LEVEL=verbose to store a row for every step again.
 */
export function isVerbosePaperLog(): boolean {
  return process.env.PAPER_BOT_LOG_LEVEL?.trim().toLowerCase() === "verbose";
}

/** Last state seen per key. In memory only: after a restart each state is logged once. */
const lastState = new Map<string, string>();

/**
 * Records `state` for `key` and returns true when it differs from the state
 * recorded before (or none was). Always true in verbose mode.
 */
export function paperLogChanged(key: string, state: string): boolean {
  const changed = lastState.get(key) !== state;
  lastState.set(key, state);
  return changed || isVerbosePaperLog();
}

/** Forgets the recorded state, so the next occurrence is logged again. */
export function resetPaperLogState(key: string): void {
  lastState.delete(key);
}
