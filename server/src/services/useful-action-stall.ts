/**
 * Useful-action stall detector (Yang spec, MMB-142 — Control 2).
 *
 * Flags a run that is `running` with an active output stream but has not
 * produced a useful action in the last `USEFUL_ACTION_STALL_THRESHOLD_MS`.
 *
 * Unlike the secret tripwire (Control 1), this is FLAG + NOTIFY, NOT
 * auto-terminate — a long legitimate planning phase is indistinguishable from a
 * drifted-but-chatty run, and the tripwire handles the genuinely dangerous
 * (credential-leaking) case.
 *
 * This module holds the pure, unit-testable threshold logic. The scan that
 * gathers live candidates (running + output active + now - lastUsefulActionAt >
 * threshold) and records the `stall_flagged` watchdog decision lives in the
 * recovery service next to `scanSilentActiveRuns`.
 */

/** 20 minutes (per Yang spec — not 15). */
export const USEFUL_ACTION_STALL_THRESHOLD_MS = 20 * 60 * 1000;

export interface UsefulActionStallInput {
  now: Date;
  runStatus: string;
  /** heartbeat_runs.lastUsefulActionAt (null until the run produces a useful action). */
  lastUsefulActionAt: Date | null;
  /** True when the run is actively streaming output (lastOutputSeq > 0 / recent lastOutputAt). */
  outputActive: boolean;
  /** Process/run start, used as the stall baseline when no useful action has occurred yet. */
  startedAt: Date | null;
}

export interface UsefulActionStallClassification {
  stalled: boolean;
  stalledSinceMs: number | null;
  reason: string | null;
}

/**
 * Pure stall classifier. Returns stalled=true when the run is running, output is
 * active, and the time since the last useful action (or run start, when none has
 * occurred yet) exceeds the 20-minute threshold.
 */
export function classifyUsefulActionStall(input: UsefulActionStallInput): UsefulActionStallClassification {
  if (input.runStatus !== "running") {
    return { stalled: false, stalledSinceMs: null, reason: "run is not running" };
  }
  if (!input.outputActive) {
    return { stalled: false, stalledSinceMs: null, reason: "output stream not active (handled by silent-run watchdog)" };
  }
  const baseline = input.lastUsefulActionAt ?? input.startedAt;
  if (!baseline) {
    return { stalled: false, stalledSinceMs: null, reason: "no baseline timestamp available" };
  }
  const sinceMs = input.now.getTime() - baseline.getTime();
  if (sinceMs <= USEFUL_ACTION_STALL_THRESHOLD_MS) {
    return { stalled: false, stalledSinceMs: sinceMs, reason: "within useful-action window" };
  }
  return {
    stalled: true,
    stalledSinceMs: sinceMs,
    reason: `run has active output but no useful action for ${Math.round(sinceMs / 60000)} min (threshold ${USEFUL_ACTION_STALL_THRESHOLD_MS / 60000} min)`,
  };
}
