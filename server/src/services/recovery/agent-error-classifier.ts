/**
 * Agent-level error classifier for self-healing recovery.
 *
 * Mirrors the run-level classifier in `recovery/service.ts` (`classifyContinuationFailure`)
 * but operates on the persisted `agents.errorReason` text and an attempt counter kept in
 * `agents.metadata.errorRecovery`. The goal is bounded self-heal of transient failures
 * (EROFS read-only, transient upstream, adapter timeout) without retrying permanent
 * configuration / model errors forever.
 *
 * Pure helpers only — no DB access — so the logic is unit-testable in isolation and
 * idempotent across tick cycles.
 *
 * Design contract (MMB-11776):
 *   - `kind: "non_retryable"` → do NOT auto-retry. Operator action required.
 *   - `kind: "transient_infra"` → retry with bounded backoff (up to `maxAttempts`).
 *   - `kind: "default"` → safe-default retry budget (single attempt) for unknown errors.
 *
 * The backoff schedule for `transient_infra` is sourced from
 * `BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS` so agent-level recovery stays
 * aligned with run-level recovery. Defaults are documented in
 * `defaultAgentErrorRecoveryPolicy()`.
 */

export type AgentErrorKind = "transient_infra" | "non_retryable" | "default";

export type AgentErrorClassification = {
  kind: AgentErrorKind;
  /** Maximum number of self-heal attempts before we give up. 0 for non_retryable. */
  maxAttempts: number;
  /** Stable signature used to detect that the error reason hasn't changed across attempts. */
  signature: string;
  /** First matching rule name for observability. */
  matchedRule: string;
};

export type AgentErrorRecoveryPolicy = {
  enabled: boolean;
  /** Backoff ladder in ms, mirroring `BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS`. */
  delaysMs: readonly number[];
  /** Max self-heal attempts per agent before we surface operator signal. */
  maxAttempts: number;
  /** Default max attempts when classification falls into `kind: "default"`. */
  defaultMaxAttempts: number;
  /** Jitter ratio applied to each delay (0..1). Mirrors the run-level jitter. */
  jitterRatio: number;
};

const DEFAULT_RECOVERY_POLICY: AgentErrorRecoveryPolicy = {
  enabled: true,
  // Same ladder as run-level: 2m, 10m, 30m, 2h.
  delaysMs: [2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000],
  maxAttempts: 4,
  defaultMaxAttempts: 1,
  jitterRatio: 0.25,
};

const TRANSIENT_INFRA_SIGNATURES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: "erofs_readonly", pattern: /EROFS: read-only file system/i },
  { rule: "adapter_failed", pattern: /\badapter[_ ]?failed\b/i },
  { rule: "codex_transient_upstream", pattern: /codex_transient_upstream/i },
  { rule: "claude_transient_upstream", pattern: /claude_transient_upstream/i },
  { rule: "timeout", pattern: /\b(timeout|timed\s*out|ETIMEDOUT|UND_ERR_SOCKET)\b/i },
  { rule: "connection_reset", pattern: /\b(ECONNRESET|ECONNREFUSED|EPIPE)\b/i },
  { rule: "tmpfs_readonly_transient", pattern: /read-only file system/i },
];

const NON_RETRYABLE_SIGNATURES: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: "unknown_model", pattern: /unknown model/i },
  { rule: "invalid_api_key", pattern: /invalid[ _]?api[ _]?key/i },
  { rule: "secret_not_bound", pattern: /secret is not bound/i },
  { rule: "permission_denied_config", pattern: /\bpermission[_ ]denied\b.*\bconfig/i },
  { rule: "budget_blocked", pattern: /\bbudget[ _]?(blocked|exhausted)\b/i },
  { rule: "agent_not_invokable", pattern: /agent[_ ]?not[_ ]?invokable/i },
  { rule: "agent_not_found", pattern: /agent[_ ]?not[_ ]?found/i },
  { rule: "configuration_incomplete", pattern: /\bconfiguration[_ ]?incomplete\b/i },
];

/**
 * Compute the classifier default policy. Kept as a function so callers can replace
 * it with `applyAgentErrorRecoveryEnvOverrides(policy, process.env)` in production
 * while tests pin defaults explicitly.
 */
export function defaultAgentErrorRecoveryPolicy(): AgentErrorRecoveryPolicy {
  return {
    enabled: DEFAULT_RECOVERY_POLICY.enabled,
    delaysMs: [...DEFAULT_RECOVERY_POLICY.delaysMs],
    maxAttempts: DEFAULT_RECOVERY_POLICY.maxAttempts,
    defaultMaxAttempts: DEFAULT_RECOVERY_POLICY.defaultMaxAttempts,
    jitterRatio: DEFAULT_RECOVERY_POLICY.jitterRatio,
  };
}

/**
 * Read env overrides for the agent-error-recovery policy. Strict parser: invalid
 * values fall back to defaults silently so a malformed env var cannot disable
 * self-healing entirely.
 */
export function applyAgentErrorRecoveryEnvOverrides(
  base: AgentErrorRecoveryPolicy = defaultAgentErrorRecoveryPolicy(),
  env: NodeJS.ProcessEnv = process.env,
): AgentErrorRecoveryPolicy {
  const out: AgentErrorRecoveryPolicy = {
    enabled: base.enabled,
    delaysMs: [...base.delaysMs],
    maxAttempts: base.maxAttempts,
    defaultMaxAttempts: base.defaultMaxAttempts,
    jitterRatio: base.jitterRatio,
  };

  const enabled = readNonEmptyString(env.AGENT_ERROR_AUTO_RECOVERY_ENABLED);
  if (enabled != null) {
    out.enabled = !/^(0|false|off|no)$/i.test(enabled);
  }

  const delaysCsv = readNonEmptyString(env.AGENT_ERROR_AUTO_RECOVERY_DELAYS_MS);
  if (delaysCsv) {
    const parsed = parseDelays(delaysCsv);
    if (parsed && parsed.length > 0) out.delaysMs = parsed;
  }

  const maxAttempts = readPositiveInt(env.AGENT_ERROR_AUTO_RECOVERY_MAX_ATTEMPTS);
  if (maxAttempts != null) out.maxAttempts = maxAttempts;

  const defaultMaxAttempts = readPositiveInt(
    env.AGENT_ERROR_AUTO_RECOVERY_DEFAULT_MAX_ATTEMPTS,
  );
  if (defaultMaxAttempts != null) out.defaultMaxAttempts = defaultMaxAttempts;

  const jitter = readUnitInterval(env.AGENT_ERROR_AUTO_RECOVERY_JITTER_RATIO);
  if (jitter != null) out.jitterRatio = jitter;

  // Cap maxAttempts to the delays ladder to keep the contract: each attempt has
  // a delay; more attempts than delays would force undefined behavior in the
  // scheduler.
  const ladderAttempts = out.delaysMs.length;
  if (out.maxAttempts > ladderAttempts) out.maxAttempts = ladderAttempts;
  if (out.defaultMaxAttempts > ladderAttempts) out.defaultMaxAttempts = ladderAttempts;

  return out;
}

function readNonEmptyString(value: string | undefined | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readPositiveInt(value: string | undefined | null): number | null {
  const trimmed = readNonEmptyString(value);
  if (trimmed == null) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function readUnitInterval(value: string | undefined | null): number | null {
  const trimmed = readNonEmptyString(value);
  if (trimmed == null) return null;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(1, Math.max(0, parsed));
}

function parseDelays(csv: string): number[] | null {
  const parts = csv.split(/[,\s]+/).filter(Boolean);
  const parsed: number[] = [];
  for (const part of parts) {
    const value = Number.parseInt(part, 10);
    if (!Number.isFinite(value) || value < 0) return null;
    parsed.push(value);
  }
  return parsed.length > 0 ? parsed : null;
}

/**
 * Classify a persisted `agents.errorReason` text into retry policy.
 *
 * The order of evaluation matters: `NON_RETRYABLE_SIGNATURES` is checked before
 * `TRANSIENT_INFRA_SIGNATURES` because a config-style failure (e.g. "Unknown
 * Model") must never silently escalate to a retry loop.
 */
export function classifyAgentError(errorReason: string | null | undefined): AgentErrorClassification {
  const normalized = (errorReason ?? "").trim();
  if (!normalized) {
    return { kind: "default", maxAttempts: 0, signature: "empty", matchedRule: "none" };
  }

  for (const { rule, pattern } of NON_RETRYABLE_SIGNATURES) {
    if (pattern.test(normalized)) {
      return {
        kind: "non_retryable",
        maxAttempts: 0,
        signature: `non_retryable:${rule}`,
        matchedRule: rule,
      };
    }
  }

  for (const { rule, pattern } of TRANSIENT_INFRA_SIGNATURES) {
    if (pattern.test(normalized)) {
      return {
        kind: "transient_infra",
        maxAttempts: 0, // filled in by classifyAgentErrorWithPolicy
        signature: `transient_infra:${rule}`,
        matchedRule: rule,
      };
    }
  }

  return {
    kind: "default",
    maxAttempts: 0,
    signature: `default:${normalized.slice(0, 64)}`,
    matchedRule: "fallthrough",
  };
}

/**
 * Convenience wrapper that fills in `maxAttempts` from the active policy so
 * callers don't have to do it manually.
 */
export function classifyAgentErrorWithPolicy(
  errorReason: string | null | undefined,
  policy: AgentErrorRecoveryPolicy = defaultAgentErrorRecoveryPolicy(),
): AgentErrorClassification {
  const base = classifyAgentError(errorReason);
  if (base.kind === "non_retryable") return base;
  if (base.kind === "transient_infra") {
    return { ...base, maxAttempts: policy.maxAttempts };
  }
  return { ...base, maxAttempts: policy.defaultMaxAttempts };
}

export type AgentErrorRecoveryAttempt = {
  attempts: number;
  nextAttemptAt: string | null;
  lastErrorSignature: string | null;
  lastErrorReason: string | null;
  lastAttemptAt: string | null;
  exhausted: boolean;
  classification: AgentErrorClassification | null;
};

/**
 * Persistent recovery state stored under `agents.metadata.errorRecovery`.
 * Treated as opaque by other code paths — only `agent-error-recovery.ts` reads/writes it.
 */
export type AgentErrorRecoveryState = {
  attempts: number;
  nextAttemptAt: string | null;
  lastErrorSignature: string | null;
  lastErrorReason: string | null;
  lastAttemptAt: string | null;
  exhausted: boolean;
  lastClassificationKind: AgentErrorKind | null;
  lastClassificationRule: string | null;
};

/**
 * Read the recovery state from `agents.metadata`. Tolerant of missing/corrupt
 * metadata — returns a fresh empty state when nothing useful is stored.
 */
export function readAgentErrorRecoveryState(metadata: unknown): AgentErrorRecoveryState {
  if (!isPlainRecord(metadata)) return emptyRecoveryState();
  const candidate = metadata.errorRecovery;
  if (!isPlainRecord(candidate)) return emptyRecoveryState();
  return {
    attempts: readFiniteNumber(candidate.attempts) ?? 0,
    nextAttemptAt: readIsoString(candidate.nextAttemptAt),
    lastErrorSignature: readString(candidate.lastErrorSignature),
    lastErrorReason: readString(candidate.lastErrorReason),
    lastAttemptAt: readIsoString(candidate.lastAttemptAt),
    exhausted: candidate.exhausted === true,
    lastClassificationKind: readKind(candidate.lastClassificationKind),
    lastClassificationRule: readString(candidate.lastClassificationRule),
  };
}

function emptyRecoveryState(): AgentErrorRecoveryState {
  return {
    attempts: 0,
    nextAttemptAt: null,
    lastErrorSignature: null,
    lastErrorReason: null,
    lastAttemptAt: null,
    exhausted: false,
    lastClassificationKind: null,
    lastClassificationRule: null,
  };
}

/**
 * Decide whether an agent in `status=error` should be re-invoked right now.
 *
 * Returns `null` when no self-heal action is due (still waiting for backoff,
 * already exhausted, classified as non-retryable, or error reason unchanged).
 *
 * Returns `{ action: "self_heal", classification, schedule }` when the agent
 * is eligible for the next bounded retry attempt.
 *
 * Returns `{ action: "exhaust", classification, state }` when the cap has been
 * hit — caller surfaces an operator signal and stops scheduling.
 */
export type AgentErrorRecoveryDecision =
  | null
  | {
      action: "self_heal";
      classification: AgentErrorClassification;
      schedule: AgentErrorRetrySchedule;
      state: AgentErrorRecoveryState;
    }
  | {
      action: "exhaust";
      classification: AgentErrorClassification;
      state: AgentErrorRecoveryState;
    }
  | {
      action: "non_retryable";
      classification: AgentErrorClassification;
      state: AgentErrorRecoveryState;
    };

export type AgentErrorRetrySchedule = {
  attempt: number;
  baseDelayMs: number;
  delayMs: number;
  dueAt: Date;
  maxAttempts: number;
};

/**
 * Compute the next retry schedule for an agent-level error using the same
 * backoff ladder as the run-level recovery. Pure & deterministic given a
 * `now` and `random`.
 */
export function computeAgentErrorRetrySchedule(
  attempt: number,
  policy: AgentErrorRecoveryPolicy,
  now: Date = new Date(),
  random: () => number = Math.random,
): AgentErrorRetrySchedule | null {
  if (!Number.isInteger(attempt) || attempt <= 0) return null;
  const baseDelayMs = policy.delaysMs[attempt - 1];
  if (typeof baseDelayMs !== "number") return null;
  const sample = Math.min(1, Math.max(0, random()));
  const jitterMultiplier = 1 + ((sample * 2 - 1) * policy.jitterRatio);
  const delayMs = Math.max(1_000, Math.round(baseDelayMs * jitterMultiplier));
  return {
    attempt,
    baseDelayMs,
    delayMs,
    dueAt: new Date(now.getTime() + delayMs),
    maxAttempts: policy.maxAttempts,
  };
}

export function decideAgentErrorRecovery(input: {
  errorReason: string | null | undefined;
  metadata: unknown;
  policy: AgentErrorRecoveryPolicy;
  now?: Date;
  random?: () => number;
}): AgentErrorRecoveryDecision {
  const now = input.now ?? new Date();
  const random = input.random ?? Math.random;
  const state = readAgentErrorRecoveryState(input.metadata);
  const classification = classifyAgentErrorWithPolicy(input.errorReason, input.policy);

  if (!input.policy.enabled) return null;
  if (classification.kind === "non_retryable") {
    return { action: "non_retryable", classification, state: { ...state, exhausted: false } };
  }
  if (state.exhausted) {
    return { action: "exhaust", classification, state };
  }

  const nextAttempt = state.attempts + 1;
  if (nextAttempt > classification.maxAttempts) {
    return { action: "exhaust", classification, state };
  }

  if (state.nextAttemptAt) {
    const dueAt = new Date(state.nextAttemptAt);
    if (!Number.isNaN(dueAt.getTime()) && dueAt.getTime() > now.getTime()) {
      // Still waiting for backoff. Caller skips this agent this tick.
      return null;
    }
  }

  const schedule = computeAgentErrorRetrySchedule(
    nextAttempt,
    input.policy,
    now,
    random,
  );
  if (!schedule) return null;

  return {
    action: "self_heal",
    classification,
    schedule,
    state: { ...state, attempts: nextAttempt },
  };
}

/**
 * Build the new persisted metadata fragment after a self-heal attempt is scheduled.
 * Caller merges it into `agents.metadata.errorRecovery`.
 */
export function buildAgentErrorRecoveryMetadataAfterSchedule(input: {
  previous: AgentErrorRecoveryState;
  classification: AgentErrorClassification;
  schedule: AgentErrorRetrySchedule;
  now?: Date;
}): AgentErrorRecoveryState {
  const now = input.now ?? new Date();
  return {
    attempts: input.schedule.attempt,
    nextAttemptAt: input.schedule.dueAt.toISOString(),
    lastErrorSignature: input.classification.signature,
    lastErrorReason: input.previous.lastErrorReason,
    lastAttemptAt: now.toISOString(),
    exhausted: input.schedule.attempt >= input.classification.maxAttempts,
    lastClassificationKind: input.classification.kind,
    lastClassificationRule: input.classification.matchedRule,
  };
}

/**
 * Build the persisted metadata fragment marking the agent as exhausted
 * (cap reached or non-retryable confirmed) so we don't try again until the
 * operator (or a config change) explicitly clears `agents.errorReason`.
 */
export function buildAgentErrorRecoveryMetadataAfterExhaust(input: {
  previous: AgentErrorRecoveryState;
  classification: AgentErrorClassification;
  errorReason: string | null;
}): AgentErrorRecoveryState {
  return {
    attempts: input.previous.attempts,
    nextAttemptAt: null,
    lastErrorSignature: input.classification.signature,
    lastErrorReason: input.errorReason ?? null,
    lastAttemptAt: input.previous.lastAttemptAt,
    exhausted: true,
    lastClassificationKind: input.classification.kind,
    lastClassificationRule: input.classification.matchedRule,
  };
}

export function buildAgentErrorRecoveryMetadataAfterClear(): AgentErrorRecoveryState {
  return {
    attempts: 0,
    nextAttemptAt: null,
    lastErrorSignature: null,
    lastErrorReason: null,
    lastAttemptAt: null,
    exhausted: false,
    lastClassificationKind: null,
    lastClassificationRule: null,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.length > 0 ? value : null;
}

function readIsoString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function readFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isFinite(value) ? value : null;
}

function readKind(value: unknown): AgentErrorKind | null {
  if (value === "transient_infra" || value === "non_retryable" || value === "default") {
    return value;
  }
  return null;
}
