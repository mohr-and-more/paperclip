import { describe, expect, it } from "vitest";
import {
  applyAgentErrorRecoveryEnvOverrides,
  buildAgentErrorRecoveryMetadataAfterExhaust,
  buildAgentErrorRecoveryMetadataAfterSchedule,
  classifyAgentError,
  classifyAgentErrorWithPolicy,
  computeAgentErrorRetrySchedule,
  decideAgentErrorRecovery,
  defaultAgentErrorRecoveryPolicy,
  readAgentErrorRecoveryState,
} from "./agent-error-classifier.js";

describe("agent-error-classifier: classifyAgentError", () => {
  it("returns non_retryable for an Unknown Model error (Summarizer-style config bug)", () => {
    const result = classifyAgentError("API Error: 400 [1211][Unknown Model, please check the model code.]");
    expect(result.kind).toBe("non_retryable");
    expect(result.signature).toContain("unknown_model");
    expect(result.maxAttempts).toBe(0);
  });

  it("returns non_retryable for missing secret bindings", () => {
    const result = classifyAgentError("Secret is not bound to agent at env.ANTHROPIC_API_KEY");
    expect(result.kind).toBe("non_retryable");
    expect(result.signature).toContain("secret_not_bound");
  });

  it("returns non_retryable for budget blockers", () => {
    expect(classifyAgentError("budget_blocked: paused for the rest of the cycle").kind).toBe("non_retryable");
    expect(classifyAgentError("budget exhausted at 95%").kind).toBe("non_retryable");
  });

  it("returns transient_infra for an EROFS read-only filesystem (the 2026-08-06 incident signature)", () => {
    const result = classifyAgentError(
      "EROFS: read-only file system, open '/home/admin01/.paperclip/instances/default/data/run-logs/abc.ndjson'",
    );
    expect(result.kind).toBe("transient_infra");
    expect(result.signature).toContain("erofs_readonly");
  });

  it("returns transient_infra for codex/claude transient upstream codes", () => {
    expect(classifyAgentError("codex_transient_upstream 502").kind).toBe("transient_infra");
    expect(classifyAgentError("claude_transient_upstream 529").kind).toBe("transient_infra");
  });

  it("returns transient_infra for adapter_failed and timeout families", () => {
    expect(classifyAgentError("adapter_failed: code 137").kind).toBe("transient_infra");
    expect(classifyAgentError("timeout after 30s").kind).toBe("transient_infra");
    expect(classifyAgentError("ECONNRESET reading upstream").kind).toBe("transient_infra");
  });

  it("falls back to default for unknown error shapes", () => {
    const result = classifyAgentError("Some brand-new error we haven't seen");
    expect(result.kind).toBe("default");
    expect(result.signature.startsWith("default:")).toBe(true);
  });

  it("returns default with zero attempts on empty errorReason", () => {
    expect(classifyAgentError("").kind).toBe("default");
    expect(classifyAgentError(null).kind).toBe("default");
    expect(classifyAgentError(undefined).kind).toBe("default");
  });

  it("non_retryable wins over transient_infra when both signatures match", () => {
    // "Unknown Model" appears first in the classifier; even if the message also
    // contains "adapter_failed" the permanent error must win.
    const result = classifyAgentError("adapter_failed: Unknown Model");
    expect(result.kind).toBe("non_retryable");
  });
});

describe("agent-error-classifier: classifyAgentErrorWithPolicy", () => {
  it("fills in maxAttempts from policy for transient_infra", () => {
    const policy = defaultAgentErrorRecoveryPolicy();
    const result = classifyAgentErrorWithPolicy("EROFS: read-only file system", policy);
    expect(result.kind).toBe("transient_infra");
    expect(result.maxAttempts).toBe(policy.maxAttempts);
  });

  it("uses defaultMaxAttempts for unknown errors", () => {
    const policy = defaultAgentErrorRecoveryPolicy();
    const result = classifyAgentErrorWithPolicy("Some weird thing", policy);
    expect(result.kind).toBe("default");
    expect(result.maxAttempts).toBe(policy.defaultMaxAttempts);
  });

  it("leaves non_retryable at maxAttempts=0 regardless of policy", () => {
    const policy = { ...defaultAgentErrorRecoveryPolicy(), maxAttempts: 99 };
    const result = classifyAgentErrorWithPolicy("Unknown Model", policy);
    expect(result.kind).toBe("non_retryable");
    expect(result.maxAttempts).toBe(0);
  });
});

describe("agent-error-classifier: computeAgentErrorRetrySchedule", () => {
  const policy = defaultAgentErrorRecoveryPolicy();
  const frozenNow = new Date("2026-08-06T10:00:00.000Z");

  it("returns null for attempt 0 or negative", () => {
    expect(computeAgentErrorRetrySchedule(0, policy, frozenNow)).toBeNull();
    expect(computeAgentErrorRetrySchedule(-1, policy, frozenNow)).toBeNull();
  });

  it("returns null when attempt exceeds the ladder length", () => {
    expect(computeAgentErrorRetrySchedule(policy.delaysMs.length + 1, policy, frozenNow)).toBeNull();
  });

  it("uses the run-level backoff ladder (2m, 10m, 30m, 2h) for attempts 1..4", () => {
    expect(computeAgentErrorRetrySchedule(1, policy, frozenNow, () => 0.5)?.baseDelayMs).toBe(2 * 60 * 1000);
    expect(computeAgentErrorRetrySchedule(2, policy, frozenNow, () => 0.5)?.baseDelayMs).toBe(10 * 60 * 1000);
    expect(computeAgentErrorRetrySchedule(3, policy, frozenNow, () => 0.5)?.baseDelayMs).toBe(30 * 60 * 1000);
    expect(computeAgentErrorRetrySchedule(4, policy, frozenNow, () => 0.5)?.baseDelayMs).toBe(2 * 60 * 60 * 1000);
  });

  it("applies ±jitter to delayMs while leaving baseDelayMs intact", () => {
    const schedule = computeAgentErrorRetrySchedule(2, policy, frozenNow, () => 1);
    expect(schedule).not.toBeNull();
    expect(schedule!.baseDelayMs).toBe(10 * 60 * 1000);
    // jitterRatio 0.25 with sample=1 → multiplier=1.25
    expect(schedule!.delayMs).toBe(Math.round(10 * 60 * 1000 * 1.25));
  });

  it("clamps delayMs to >= 1000ms even when jitter is extreme", () => {
    const tinyPolicy = { ...policy, delaysMs: [10] };
    const schedule = computeAgentErrorRetrySchedule(1, tinyPolicy, frozenNow, () => 0);
    expect(schedule!.delayMs).toBeGreaterThanOrEqual(1_000);
  });
});

describe("agent-error-classifier: decideAgentErrorRecovery", () => {
  const policy = defaultAgentErrorRecoveryPolicy();
  const frozenNow = new Date("2026-08-06T10:00:00.000Z");

  it("returns null when policy is disabled", () => {
    const decision = decideAgentErrorRecovery({
      errorReason: "EROFS: read-only file system",
      metadata: null,
      policy: { ...policy, enabled: false },
      now: frozenNow,
    });
    expect(decision).toBeNull();
  });

  it("returns non_retryable action for permanent errors", () => {
    const decision = decideAgentErrorRecovery({
      errorReason: "Unknown Model, please check the model code",
      metadata: null,
      policy,
      now: frozenNow,
    });
    expect(decision).not.toBeNull();
    expect(decision!.action).toBe("non_retryable");
  });

  it("schedules attempt 1 for a fresh transient error with no metadata", () => {
    const decision = decideAgentErrorRecovery({
      errorReason: "EROFS: read-only file system",
      metadata: null,
      policy,
      now: frozenNow,
      random: () => 0.5,
    });
    expect(decision).not.toBeNull();
    expect(decision!.action).toBe("self_heal");
    if (decision!.action !== "self_heal") throw new Error("unreachable");
    expect(decision!.schedule.attempt).toBe(1);
    expect(decision!.schedule.maxAttempts).toBe(policy.maxAttempts);
    expect(decision!.schedule.dueAt.getTime()).toBeGreaterThan(frozenNow.getTime());
  });

  it("skips when nextAttemptAt is still in the future", () => {
    const state = {
      attempts: 1,
      nextAttemptAt: new Date(frozenNow.getTime() + 10 * 60 * 1000).toISOString(),
      lastErrorSignature: "transient_infra:erofs_readonly",
      lastErrorReason: "EROFS: read-only file system",
      lastAttemptAt: frozenNow.toISOString(),
      exhausted: false,
      lastClassificationKind: "transient_infra" as const,
      lastClassificationRule: "erofs_readonly",
    };
    const decision = decideAgentErrorRecovery({
      errorReason: "EROFS: read-only file system",
      metadata: { errorRecovery: state },
      policy,
      now: frozenNow,
    });
    expect(decision).toBeNull();
  });

  it("schedules attempt 2 once the backoff window has elapsed", () => {
    const state = {
      attempts: 1,
      nextAttemptAt: new Date(frozenNow.getTime() - 1).toISOString(),
      lastErrorSignature: "transient_infra:erofs_readonly",
      lastErrorReason: "EROFS: read-only file system",
      lastAttemptAt: frozenNow.toISOString(),
      exhausted: false,
      lastClassificationKind: "transient_infra" as const,
      lastClassificationRule: "erofs_readonly",
    };
    const decision = decideAgentErrorRecovery({
      errorReason: "EROFS: read-only file system",
      metadata: { errorRecovery: state },
      policy,
      now: frozenNow,
      random: () => 0.5,
    });
    expect(decision).not.toBeNull();
    expect(decision!.action).toBe("self_heal");
    if (decision!.action !== "self_heal") throw new Error("unreachable");
    expect(decision!.schedule.attempt).toBe(2);
  });

  it("returns exhaust action when the cap is reached", () => {
    const state = {
      attempts: policy.maxAttempts,
      nextAttemptAt: new Date(frozenNow.getTime() - 1000).toISOString(),
      lastErrorSignature: "transient_infra:erofs_readonly",
      lastErrorReason: "EROFS: read-only file system",
      lastAttemptAt: frozenNow.toISOString(),
      exhausted: false,
      lastClassificationKind: "transient_infra" as const,
      lastClassificationRule: "erofs_readonly",
    };
    const decision = decideAgentErrorRecovery({
      errorReason: "EROFS: read-only file system",
      metadata: { errorRecovery: state },
      policy,
      now: frozenNow,
    });
    expect(decision).not.toBeNull();
    expect(decision!.action).toBe("exhaust");
  });

  it("returns exhaust action when state already marked exhausted (idempotent)", () => {
    const state = {
      attempts: policy.maxAttempts,
      nextAttemptAt: null,
      lastErrorSignature: "transient_infra:erofs_readonly",
      lastErrorReason: "EROFS: read-only file system",
      lastAttemptAt: frozenNow.toISOString(),
      exhausted: true,
      lastClassificationKind: "transient_infra" as const,
      lastClassificationRule: "erofs_readonly",
    };
    const decision = decideAgentErrorRecovery({
      errorReason: "EROFS: read-only file system",
      metadata: { errorRecovery: state },
      policy,
      now: frozenNow,
    });
    expect(decision).not.toBeNull();
    expect(decision!.action).toBe("exhaust");
  });
});

describe("agent-error-classifier: readAgentErrorRecoveryState", () => {
  it("returns empty state for null/undefined/non-object metadata", () => {
    expect(readAgentErrorRecoveryState(null)).toMatchObject({
      attempts: 0,
      exhausted: false,
      nextAttemptAt: null,
    });
    expect(readAgentErrorRecoveryState({})).toMatchObject({
      attempts: 0,
      exhausted: false,
    });
    expect(readAgentErrorRecoveryState("garbage")).toMatchObject({
      attempts: 0,
      exhausted: false,
    });
  });

  it("parses a fully-populated state", () => {
    const state = readAgentErrorRecoveryState({
      errorRecovery: {
        attempts: 2,
        nextAttemptAt: "2026-08-06T10:30:00.000Z",
        lastErrorSignature: "transient_infra:erofs_readonly",
        lastErrorReason: "EROFS: read-only file system",
        lastAttemptAt: "2026-08-06T10:00:00.000Z",
        exhausted: false,
        lastClassificationKind: "transient_infra",
        lastClassificationRule: "erofs_readonly",
      },
    });
    expect(state.attempts).toBe(2);
    expect(state.exhausted).toBe(false);
    expect(state.lastClassificationKind).toBe("transient_infra");
  });

  it("falls back to empty state when errorRecovery is malformed", () => {
    const state = readAgentErrorRecoveryState({ errorRecovery: "nope" });
    expect(state.attempts).toBe(0);
    expect(state.exhausted).toBe(false);
  });
});

describe("agent-error-classifier: buildAgentErrorRecoveryMetadataAfter*", () => {
  it("AfterSchedule persists attempts and the dueAt from the schedule", () => {
    const frozenNow = new Date("2026-08-06T10:00:00.000Z");
    const schedule = {
      attempt: 2,
      baseDelayMs: 10 * 60 * 1000,
      delayMs: 10 * 60 * 1000,
      dueAt: new Date(frozenNow.getTime() + 10 * 60 * 1000),
      maxAttempts: 4,
    };
    const result = buildAgentErrorRecoveryMetadataAfterSchedule({
      previous: {
        attempts: 1,
        nextAttemptAt: null,
        lastErrorSignature: "transient_infra:erofs_readonly",
        lastErrorReason: "EROFS: read-only file system",
        lastAttemptAt: frozenNow.toISOString(),
        exhausted: false,
        lastClassificationKind: "transient_infra",
        lastClassificationRule: "erofs_readonly",
      },
      classification: {
        kind: "transient_infra",
        maxAttempts: 4,
        signature: "transient_infra:erofs_readonly",
        matchedRule: "erofs_readonly",
      },
      schedule,
      now: frozenNow,
    });
    expect(result.attempts).toBe(2);
    expect(result.nextAttemptAt).toBe(schedule.dueAt.toISOString());
    expect(result.exhausted).toBe(false);
    expect(result.lastClassificationKind).toBe("transient_infra");
  });

  it("AfterSchedule marks exhausted when the new attempt hits the cap", () => {
    const frozenNow = new Date("2026-08-06T10:00:00.000Z");
    const schedule = {
      attempt: 4,
      baseDelayMs: 2 * 60 * 60 * 1000,
      delayMs: 2 * 60 * 60 * 1000,
      dueAt: new Date(frozenNow.getTime() + 2 * 60 * 60 * 1000),
      maxAttempts: 4,
    };
    const result = buildAgentErrorRecoveryMetadataAfterSchedule({
      previous: {
        attempts: 3,
        nextAttemptAt: null,
        lastErrorSignature: "transient_infra:erofs_readonly",
        lastErrorReason: "EROFS: read-only file system",
        lastAttemptAt: frozenNow.toISOString(),
        exhausted: false,
        lastClassificationKind: "transient_infra",
        lastClassificationRule: "erofs_readonly",
      },
      classification: {
        kind: "transient_infra",
        maxAttempts: 4,
        signature: "transient_infra:erofs_readonly",
        matchedRule: "erofs_readonly",
      },
      schedule,
      now: frozenNow,
    });
    expect(result.attempts).toBe(4);
    expect(result.exhausted).toBe(true);
  });

  it("AfterExhaust nulls out nextAttemptAt and sets exhausted=true", () => {
    const result = buildAgentErrorRecoveryMetadataAfterExhaust({
      previous: {
        attempts: 4,
        nextAttemptAt: null,
        lastErrorSignature: "transient_infra:erofs_readonly",
        lastErrorReason: "EROFS: read-only file system",
        lastAttemptAt: new Date().toISOString(),
        exhausted: false,
        lastClassificationKind: "transient_infra",
        lastClassificationRule: "erofs_readonly",
      },
      classification: {
        kind: "transient_infra",
        maxAttempts: 4,
        signature: "transient_infra:erofs_readonly",
        matchedRule: "erofs_readonly",
      },
      errorReason: "EROFS: read-only file system",
    });
    expect(result.exhausted).toBe(true);
    expect(result.nextAttemptAt).toBeNull();
    expect(result.lastErrorReason).toBe("EROFS: read-only file system");
  });
});

describe("agent-error-classifier: applyAgentErrorRecoveryEnvOverrides", () => {
  it("uses defaults when no env vars are set", () => {
    const result = applyAgentErrorRecoveryEnvOverrides(undefined, {});
    expect(result.enabled).toBe(true);
    expect(result.maxAttempts).toBe(defaultAgentErrorRecoveryPolicy().maxAttempts);
    expect(result.delaysMs).toEqual(defaultAgentErrorRecoveryPolicy().delaysMs);
  });

  it("honors AGENT_ERROR_AUTO_RECOVERY_ENABLED=false", () => {
    const result = applyAgentErrorRecoveryEnvOverrides(undefined, { AGENT_ERROR_AUTO_RECOVERY_ENABLED: "false" });
    expect(result.enabled).toBe(false);
  });

  it("honors AGENT_ERROR_AUTO_RECOVERY_DELAYS_MS", () => {
    const result = applyAgentErrorRecoveryEnvOverrides(undefined, {
      AGENT_ERROR_AUTO_RECOVERY_DELAYS_MS: "1000,2000,4000",
    });
    expect(result.delaysMs).toEqual([1000, 2000, 4000]);
  });

  it("caps maxAttempts at the delays ladder length", () => {
    const result = applyAgentErrorRecoveryEnvOverrides(undefined, {
      AGENT_ERROR_AUTO_RECOVERY_DELAYS_MS: "1000,2000",
      AGENT_ERROR_AUTO_RECOVERY_MAX_ATTEMPTS: "10",
    });
    expect(result.maxAttempts).toBe(2);
  });

  it("falls back to defaults when env values are malformed", () => {
    const result = applyAgentErrorRecoveryEnvOverrides(undefined, {
      AGENT_ERROR_AUTO_RECOVERY_DELAYS_MS: "abc,def",
      AGENT_ERROR_AUTO_RECOVERY_MAX_ATTEMPTS: "notanumber",
    });
    expect(result.delaysMs).toEqual(defaultAgentErrorRecoveryPolicy().delaysMs);
    expect(result.maxAttempts).toBe(defaultAgentErrorRecoveryPolicy().maxAttempts);
  });
});
