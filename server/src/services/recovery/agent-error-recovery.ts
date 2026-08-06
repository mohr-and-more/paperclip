/**
 * Agent-level error self-heal reconciler.
 *
 * Periodically scans `agents.status = 'error'`, classifies each by its persisted
 * `errorReason`, and either schedules a bounded self-heal retry (re-invoke via
 * the existing wakeup pipeline + `agents.clearError`) or surfaces an operator
 * signal when the cap is reached / classification is non-retryable.
 *
 * Design notes (MMB-11776):
 *
 *   - **No schema change.** All recovery bookkeeping lives in `agents.metadata.errorRecovery`.
 *     The `agents` table already carries `errorReason` + `status`; we deliberately avoid
 *     a migration because this is a production control-plane feature and smallest-verification
 *     pro commit.
 *
 *   - **Re-uses the existing wakeup pipeline.** The wakeup call lands back in
 *     `heartbeat.wakeup()` which already understands idempotency keys, queueing,
 *     pause-hold guards, and the existing `BOUNDED_TRANSIENT_HEARTBEAT_RETRY_REASON`.
 *     We add `source: "automation"`, `triggerDetail: "system"`, `reason: "agent_error_self_heal"`
 *     so traces are grep-able.
 *
 *   - **Idempotency.** A unique idempotency key per (agentId, attempt) guarantees the same
 *     tick cannot double-enqueue. Subsequent ticks that observe the same classification +
 *     error reason will not re-fire until the backoff window elapses.
 *
 *   - **Operator signal.** When the cap is hit or classification is non-retryable, we
 *     (a) mark `metadata.errorRecovery.exhausted = true`, (b) emit an activity log entry
 *     tagged `agent.error_recovery_exhausted`, (c) leave `agents.status = 'error'` so the
 *     operator still sees it on the board. We never silently mask a real failure.
 *
 *   - **Bounded fan-out.** `limit` caps the per-tick work so a backlog (e.g. 200 errored
 *     agents) cannot starve the rest of the heartbeat reconcilers.
 */

import { asc, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { agentService } from "../agents.js";
import { logActivity } from "../activity-log.js";
import {
  applyAgentErrorRecoveryEnvOverrides,
  buildAgentErrorRecoveryMetadataAfterExhaust,
  buildAgentErrorRecoveryMetadataAfterSchedule,
  classifyAgentErrorWithPolicy,
  computeAgentErrorRetrySchedule,
  decideAgentErrorRecovery,
  defaultAgentErrorRecoveryPolicy,
  readAgentErrorRecoveryState,
  type AgentErrorRecoveryDecision,
  type AgentErrorRecoveryPolicy,
  type AgentErrorRecoveryState,
} from "./agent-error-classifier.js";

export type ReconcileErroredAgentsDeps = {
  enqueueWakeup: (
    agentId: string,
    opts?: {
      source?: "timer" | "assignment" | "on_demand" | "automation";
      triggerDetail?: "manual" | "ping" | "callback" | "system";
      reason?: string | null;
      payload?: Record<string, unknown> | null;
      idempotencyKey?: string | null;
      requestedByActorType?: "user" | "agent" | "system";
      requestedByActorId?: string | null;
      contextSnapshot?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
};

export type ReconcileErroredAgentsResult = {
  scanned: number;
  selfHealed: number;
  exhausted: number;
  nonRetryable: number;
  skipped: number;
  failed: number;
  selfHealedAgentIds: string[];
  exhaustedAgentIds: string[];
  nonRetryableAgentIds: string[];
};

const DEFAULT_PER_TICK_LIMIT = 25;

export type ReconcileErroredAgentsOptions = {
  now?: Date;
  random?: () => number;
  limit?: number;
  policy?: AgentErrorRecoveryPolicy;
};

/**
 * Periodic entry point. Reads the policy once per call so env changes picked
 * up on restart are honored.
 */
export async function reconcileErroredAgents(
  db: Db,
  deps: ReconcileErroredAgentsDeps,
  options: ReconcileErroredAgentsOptions = {},
): Promise<ReconcileErroredAgentsResult> {
  const now = options.now ?? new Date();
  const random = options.random ?? Math.random;
  const policy = options.policy ?? applyAgentErrorRecoveryEnvOverrides(
    defaultAgentErrorRecoveryPolicy(),
  );
  const limit = clampLimit(options.limit ?? DEFAULT_PER_TICK_LIMIT);

  if (!policy.enabled) {
    return {
      scanned: 0,
      selfHealed: 0,
      exhausted: 0,
      nonRetryable: 0,
      skipped: 0,
      failed: 0,
      selfHealedAgentIds: [],
      exhaustedAgentIds: [],
      nonRetryableAgentIds: [],
    };
  }

  const candidates = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      status: agents.status,
      errorReason: agents.errorReason,
      metadata: agents.metadata,
    })
    .from(agents)
    .where(eq(agents.status, "error"))
    .orderBy(asc(agents.updatedAt))
    .limit(limit);

  if (candidates.length === 0) {
    return {
      scanned: 0,
      selfHealed: 0,
      exhausted: 0,
      nonRetryable: 0,
      skipped: 0,
      failed: 0,
      selfHealedAgentIds: [],
      exhaustedAgentIds: [],
      nonRetryableAgentIds: [],
    };
  }

  const result: ReconcileErroredAgentsResult = {
    scanned: candidates.length,
    selfHealed: 0,
    exhausted: 0,
    nonRetryable: 0,
    skipped: 0,
    failed: 0,
    selfHealedAgentIds: [],
    exhaustedAgentIds: [],
    nonRetryableAgentIds: [],
  };

  for (const candidate of candidates) {
    const decision = decideAgentErrorRecovery({
      errorReason: candidate.errorReason,
      metadata: candidate.metadata,
      policy,
      now,
      random,
    });

    if (decision === null) {
      result.skipped += 1;
      continue;
    }

    try {
      await applyDecision(db, deps, candidate, decision, policy, now, result);
    } catch (err) {
      result.failed += 1;
      logger.warn(
        { err, agentId: candidate.id, action: decision.action },
        "agent error self-heal reconciler: applyDecision failed",
      );
    }
  }

  if (result.selfHealed > 0 || result.exhausted > 0 || result.nonRetryable > 0) {
    logger.info(
      {
        scanned: result.scanned,
        selfHealed: result.selfHealed,
        exhausted: result.exhausted,
        nonRetryable: result.nonRetryable,
        skipped: result.skipped,
        failed: result.failed,
      },
      "agent error self-heal reconciler: tick complete",
    );
  }

  return result;
}

async function applyDecision(
  db: Db,
  deps: ReconcileErroredAgentsDeps,
  candidate: {
    id: string;
    companyId: string;
    errorReason: string | null;
    metadata: unknown;
  },
  decision: Exclude<AgentErrorRecoveryDecision, null>,
  policy: AgentErrorRecoveryPolicy,
  now: Date,
  result: ReconcileErroredAgentsResult,
): Promise<void> {
  if (decision.action === "non_retryable") {
    await markExhaustedAndLog(db, candidate, decision, result, "non_retryable");
    return;
  }

  if (decision.action === "exhaust") {
    await markExhaustedAndLog(db, candidate, decision, result, "exhausted");
    return;
  }

  // action === "self_heal"
  const { schedule, classification } = decision;
  const idempotencyKey = buildIdempotencyKey(candidate.id, schedule.attempt);

  // 1. Clear the error status using the existing primitive. clearError is the same
  //    code path operators hit via the UI / API; we reuse it to avoid diverging semantics.
  await agentService(db).clearError(candidate.id);

  // 2. Enqueue a fresh wakeup via the same wakeup pipeline that the run-level recovery
  //    uses. We deliberately do NOT route through a run continuation — agent-level
  //    self-heal is a brand-new wakeup that may also pick up other assigned issues
  //    via the heartbeat tick.
  await deps.enqueueWakeup(candidate.id, {
    source: "automation",
    triggerDetail: "system",
    reason: "agent_error_self_heal",
    idempotencyKey,
    requestedByActorType: "system",
    requestedByActorId: null,
    payload: {
      errorRecovery: {
        attempt: schedule.attempt,
        maxAttempts: schedule.maxAttempts,
        classification: classification.kind,
        signature: classification.signature,
        dueAt: schedule.dueAt.toISOString(),
      },
    },
    contextSnapshot: {
      agentErrorRecovery: true,
      attempt: schedule.attempt,
      maxAttempts: schedule.maxAttempts,
      classification: classification.kind,
      signature: classification.signature,
      rule: classification.matchedRule,
      wakeReason: "agent_error_self_heal",
    },
  });

  // 3. Persist the next attempt metadata so the next tick honors the backoff window
  //    even if the wakeup fails to land.
  const newState = buildAgentErrorRecoveryMetadataAfterSchedule({
    previous: readAgentErrorRecoveryState(candidate.metadata),
    classification,
    schedule,
    now,
  });
  await persistRecoveryState(db, candidate.id, newState);

  await logActivity(db, {
    companyId: candidate.companyId,
    actorType: "system",
    actorId: "system",
    agentId: candidate.id,
    runId: null,
    action: "agent.error_self_heal_scheduled",
    entityType: "agent",
    entityId: candidate.id,
    details: {
      attempt: schedule.attempt,
      maxAttempts: schedule.maxAttempts,
      classification: classification.kind,
      signature: classification.signature,
      rule: classification.matchedRule,
      dueAt: schedule.dueAt.toISOString(),
      baseDelayMs: schedule.baseDelayMs,
    },
  });

  result.selfHealed += 1;
  result.selfHealedAgentIds.push(candidate.id);
}

async function markExhaustedAndLog(
  db: Db,
  candidate: {
    id: string;
    companyId: string;
    errorReason: string | null;
    metadata: unknown;
  },
  decision: { action: "exhaust" | "non_retryable"; classification: import("./agent-error-classifier.js").AgentErrorClassification; state: AgentErrorRecoveryState },
  result: ReconcileErroredAgentsResult,
  actionLabel: "exhausted" | "non_retryable",
): Promise<void> {
  const previous = decision.state;
  const exhausted = buildAgentErrorRecoveryMetadataAfterExhaust({
    previous,
    classification: decision.classification,
    errorReason: candidate.errorReason,
  });
  await persistRecoveryState(db, candidate.id, exhausted);

  await logActivity(db, {
    companyId: candidate.companyId,
    actorType: "system",
    actorId: "system",
    agentId: candidate.id,
    runId: null,
    action: actionLabel === "exhausted"
      ? "agent.error_recovery_exhausted"
      : "agent.error_recovery_non_retryable",
    entityType: "agent",
    entityId: candidate.id,
    details: {
      classification: decision.classification.kind,
      signature: decision.classification.signature,
      rule: decision.classification.matchedRule,
      attempts: exhausted.attempts,
      maxAttempts: decision.classification.maxAttempts,
      errorReason: candidate.errorReason,
    },
  });

  if (actionLabel === "exhausted") {
    result.exhausted += 1;
    result.exhaustedAgentIds.push(candidate.id);
  } else {
    result.nonRetryable += 1;
    result.nonRetryableAgentIds.push(candidate.id);
  }
}

async function persistRecoveryState(
  db: Db,
  agentId: string,
  state: AgentErrorRecoveryState,
): Promise<void> {
  // Use a SQL update that merges into agents.metadata.errorRecovery without
  // nuking unrelated metadata keys. Drizzle has no native JSONB merge helper
  // for this column type so we use `||` in raw SQL for the merge.
  await db
    .update(agents)
    .set({
      metadata: sql`COALESCE(${agents.metadata}, '{}'::jsonb) || ${JSON.stringify({
        errorRecovery: state,
      })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(agents.id, agentId));
}

export function buildIdempotencyKey(agentId: string, attempt: number): string {
  return `agent-error-self-heal:${agentId}:${attempt}`;
}

// Re-export for convenience to keep imports narrow at the call site.
export {
  classifyAgentErrorWithPolicy,
  computeAgentErrorRetrySchedule,
  decideAgentErrorRecovery,
  defaultAgentErrorRecoveryPolicy,
  applyAgentErrorRecoveryEnvOverrides,
  readAgentErrorRecoveryState,
};

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_PER_TICK_LIMIT;
  return Math.max(1, Math.min(200, Math.floor(limit)));
}
