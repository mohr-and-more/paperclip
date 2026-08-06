import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { reconcileErroredAgents } from "../services/recovery/agent-error-recovery.js";
import {
  applyAgentErrorRecoveryEnvOverrides,
  defaultAgentErrorRecoveryPolicy,
  readAgentErrorRecoveryState,
} from "../services/recovery/agent-error-classifier.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping agent error recovery integration tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type EnqueueCall = {
  agentId: string;
  idempotencyKey: string | null | undefined;
  reason: string | null | undefined;
};

describeEmbeddedPostgres("agent error self-heal recovery (EROFS transient scenario)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-error-recovery-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function makeCompanyAndAgent(input: {
    name: string;
    status: "error" | "idle";
    errorReason?: string | null;
    metadata?: Record<string, unknown> | null;
  }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    return {
      companyId,
      agentId,
      issuePrefix,
      async insert() {
        await db.insert(companies).values({
          id: companyId,
          name: "Paperclip",
          issuePrefix,
          requireBoardApprovalForNewAgents: false,
        });
        await db.insert(agents).values({
          id: agentId,
          companyId,
          name: input.name,
          role: "engineer",
          status: input.status,
          errorReason: input.errorReason ?? null,
          adapterType: "hermes_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
          metadata: input.metadata ?? null,
        });
        return { companyId, agentId };
      },
    };
  }

  function makeEnqueueSpy() {
    const calls: EnqueueCall[] = [];
    const enqueue = vi.fn(async (agentId: string, opts?: { reason?: string | null; idempotencyKey?: string | null }) => {
      calls.push({
        agentId,
        idempotencyKey: opts?.idempotencyKey ?? null,
        reason: opts?.reason ?? null,
      });
      return { id: `wake-${calls.length}` };
    });
    return { calls, enqueue };
  }

  it("transient EROFS error → self-heal attempt 1 → status idle → metadata tracks attempt", async () => {
    const { insert } = makeCompanyAndAgent({
      name: "Zorro",
      status: "error",
      errorReason:
        "EROFS: read-only file system, open '/home/admin01/.paperclip/instances/default/data/run-logs/run.ndjson'",
    });
    const { companyId, agentId } = await insert();

    const { enqueue, calls } = makeEnqueueSpy();
    const fixedNow = new Date("2026-08-06T10:00:00.000Z");
    const result = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      now: fixedNow,
      random: () => 0.5,
      policy: applyAgentErrorRecoveryEnvOverrides(undefined, {}),
    });

    expect(result.scanned).toBe(1);
    expect(result.selfHealed).toBe(1);
    expect(result.exhausted).toBe(0);
    expect(result.nonRetryable).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(agentId);
    expect(calls[0]!.reason).toBe("agent_error_self_heal");

    // Agent moved back to idle.
    const updated = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]);
    expect(updated).toBeDefined();
    expect(updated!.status).toBe("idle");
    expect(updated!.errorReason).toBeNull();

    // Metadata has the errorRecovery bookkeeping.
    const state = readAgentErrorRecoveryState(updated!.metadata);
    expect(state.attempts).toBe(1);
    expect(state.exhausted).toBe(false);
    expect(state.lastClassificationKind).toBe("transient_infra");
    expect(state.lastClassificationRule).toBe("erofs_readonly");
    expect(state.nextAttemptAt).not.toBeNull();

    // Activity log has an entry.
    const log = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.agentId, agentId))
      .then((rows) => rows);
    expect(log.length).toBeGreaterThan(0);
    expect(log[0]!.action).toBe("agent.error_self_heal_scheduled");

    // Wakeup spy received the expected shape: idempotency key encodes the
    // (agentId, attempt) pair so re-runs cannot double-enqueue.
    expect(calls[0]!.idempotencyKey).toBe(`agent-error-self-heal:${agentId}:1`);

    // Suppress unused-variable lint without changing the test surface.
    expect(companyId).toBeDefined();
  });

  it("respects backoff — skips when nextAttemptAt is still in the future", async () => {
    const { insert } = makeCompanyAndAgent({
      name: "Daniel",
      status: "error",
      errorReason: "EROFS: read-only file system, open '/tmp/run.ndjson'",
    });
    const { agentId } = await insert();

    // Manually seed the metadata so attempt 1 is still in the future.
    const future = new Date("2026-08-06T11:00:00.000Z");
    await db
      .update(agents)
      .set({
        metadata: {
          errorRecovery: {
            attempts: 1,
            nextAttemptAt: future.toISOString(),
            lastErrorSignature: "transient_infra:erofs_readonly",
            lastErrorReason: "EROFS: read-only file system",
            lastAttemptAt: new Date().toISOString(),
            exhausted: false,
            lastClassificationKind: "transient_infra",
            lastClassificationRule: "erofs_readonly",
          },
        },
      })
      .where(eq(agents.id, agentId));

    const { enqueue, calls } = makeEnqueueSpy();
    const result = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      now: new Date("2026-08-06T10:00:00.000Z"),
    });

    expect(result.scanned).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.selfHealed).toBe(0);
    expect(calls).toHaveLength(0);

    // Status must still be error.
    const after = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]);
    expect(after!.status).toBe("error");
  });

  it("exhausts after maxAttempts and emits an operator-signal log entry without waking up", async () => {
    const policy = applyAgentErrorRecoveryEnvOverrides(undefined, {});
    const { insert } = makeCompanyAndAgent({
      name: "Summarizer",
      status: "error",
      errorReason: "EROFS: read-only file system, open '/tmp/run.ndjson'",
    });
    const { agentId } = await insert();

    // Seed metadata so the next attempt would be the cap + 1 (exhausted).
    const policyMaxAttempts = defaultAgentErrorRecoveryPolicy().maxAttempts;
    await db
      .update(agents)
      .set({
        metadata: {
          errorRecovery: {
            attempts: policyMaxAttempts,
            nextAttemptAt: new Date("2026-08-06T09:00:00.000Z").toISOString(),
            lastErrorSignature: "transient_infra:erofs_readonly",
            lastErrorReason: "EROFS: read-only file system",
            lastAttemptAt: new Date().toISOString(),
            exhausted: false,
            lastClassificationKind: "transient_infra",
            lastClassificationRule: "erofs_readonly",
          },
        },
      })
      .where(eq(agents.id, agentId));

    const { enqueue, calls } = makeEnqueueSpy();
    const result = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      now: new Date("2026-08-06T10:00:00.000Z"),
      policy,
    });

    expect(result.scanned).toBe(1);
    expect(result.selfHealed).toBe(0);
    expect(result.exhausted).toBe(1);
    expect(calls).toHaveLength(0);

    const after = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]);
    expect(after!.status).toBe("error"); // operator still sees it
    const state = readAgentErrorRecoveryState(after!.metadata);
    expect(state.exhausted).toBe(true);
    expect(state.nextAttemptAt).toBeNull();

    const log = await db.select().from(activityLog).where(eq(activityLog.agentId, agentId)).then((rows) => rows);
    expect(log.some((row) => row.action === "agent.error_recovery_exhausted")).toBe(true);
  });

  it("non-retryable config error (Unknown Model) does not retry — emits non_retryable signal", async () => {
    const { insert } = makeCompanyAndAgent({
      name: "Summarizer",
      status: "error",
      errorReason: "API Error: 400 [1211][Unknown Model, please check the model code.]",
    });
    const { agentId } = await insert();

    const { enqueue, calls } = makeEnqueueSpy();
    const result = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      now: new Date("2026-08-06T10:00:00.000Z"),
    });

    expect(result.scanned).toBe(1);
    expect(result.selfHealed).toBe(0);
    expect(result.nonRetryable).toBe(1);
    expect(calls).toHaveLength(0);

    const after = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]);
    expect(after!.status).toBe("error");

    const log = await db.select().from(activityLog).where(eq(activityLog.agentId, agentId)).then((rows) => rows);
    expect(log.some((row) => row.action === "agent.error_recovery_non_retryable")).toBe(true);
  });

  it("disabled policy returns zero work without touching the DB", async () => {
    const { insert } = makeCompanyAndAgent({
      name: "Zorro",
      status: "error",
      errorReason: "EROFS: read-only file system",
    });
    const { agentId } = await insert();

    const { enqueue, calls } = makeEnqueueSpy();
    const result = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      policy: { ...defaultAgentErrorRecoveryPolicy(), enabled: false },
    });

    expect(result.scanned).toBe(0);
    expect(calls).toHaveLength(0);

    const after = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]);
    expect(after!.status).toBe("error");
  });

  it("does nothing when there are no errored agents", async () => {
    const { enqueue, calls } = makeEnqueueSpy();
    const result = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {});
    expect(result.scanned).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("clearing the error via agentService.clearError resets the recovery bookkeeping", async () => {
    const { insert } = makeCompanyAndAgent({
      name: "Zorro",
      status: "error",
      errorReason: "EROFS: read-only file system",
      metadata: {
        errorRecovery: {
          attempts: 3,
          nextAttemptAt: "2026-08-06T11:00:00.000Z",
          lastErrorSignature: "transient_infra:erofs_readonly",
          lastErrorReason: "EROFS: read-only file system",
          lastAttemptAt: "2026-08-06T10:00:00.000Z",
          exhausted: false,
          lastClassificationKind: "transient_infra",
          lastClassificationRule: "erofs_readonly",
        },
      },
    });
    const { agentId } = await insert();

    const { agentService } = await import("../services/agents.ts");
    await agentService(db).clearError(agentId);

    const after = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0]);
    expect(after!.status).toBe("idle");
    expect(after!.errorReason).toBeNull();
    const state = readAgentErrorRecoveryState(after!.metadata);
    expect(state.attempts).toBe(0);
    expect(state.exhausted).toBe(false);
    expect(state.nextAttemptAt).toBeNull();
  });

  it("self-heal is idempotent — a second tick with the same error but a fresh attempt budget still heals", async () => {
    const { insert } = makeCompanyAndAgent({
      name: "Zorro",
      status: "error",
      errorReason: "EROFS: read-only file system",
    });
    const { agentId } = await insert();

    const { enqueue, calls } = makeEnqueueSpy();
    const policy = applyAgentErrorRecoveryEnvOverrides(undefined, {});

    const firstTick = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      now: new Date("2026-08-06T10:00:00.000Z"),
      policy,
    });
    expect(firstTick.selfHealed).toBe(1);
    expect(calls).toHaveLength(1);

    // Re-arm the agent as `error` to simulate a fresh transient failure after the
    // self-heal cleared the status (real-world: agent failed again post-recovery).
    await db
      .update(agents)
      .set({
        status: "error",
        errorReason: "EROFS: read-only file system",
        updatedAt: new Date(),
      })
      .where(eq(agents.id, agentId));

    const secondTick = await reconcileErroredAgents(db, { enqueueWakeup: enqueue }, {
      now: new Date("2026-08-06T11:00:00.000Z"),
      policy,
    });
    expect(secondTick.selfHealed).toBe(1);
    // Both wakeup calls must have distinct idempotency keys.
    expect(calls).toHaveLength(2);
    expect(calls[0]!.idempotencyKey).not.toBe(calls[1]!.idempotencyKey);
  });
});
