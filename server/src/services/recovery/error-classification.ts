/**
 * Single source of truth for error classification (MMB-11789).
 *
 * Both the agent-level classifier (`agent-error-classifier.ts`, matching on free
 * `errorReason` text) and the run-continuation classifier
 * (`recovery/service.ts#classifyContinuationFailure`, matching on structured
 * `errorCode` values) used to keep their own parallel lists of
 * `transient_infra` / `non_retryable` rules. The two lists drifted independently
 * and a new error type had to be added in two places — without any test
 * preventing one side from being forgotten.
 *
 * This module defines **one** canonical list. Every entry carries whatever match
 * strategies it actually supports (`code`, `pattern`, or both). Consumers derive
 * their working representation from here:
 *
 *   - The agent-layer classifier iterates entries and matches on `pattern`.
 *   - The continuation-layer classifier builds `Set<string>` from entries that
 *     declare `code` and matches on structured error codes.
 *
 * Adding a new error type is a single edit here. The drift-verriegelungs test
 * in `error-classification.test.ts` proves every entry is reachable through at
 * least one of its declared match strategies — so adding an entry with neither
 * `code` nor `pattern` is a test failure, not a silent dead row.
 */

export type ErrorClassificationKind = "transient_infra" | "non_retryable";

export type ErrorClassificationMatchBy = "code" | "pattern";

export type ErrorClassificationEntry = {
  /** Stable rule name used for observability (`matchedRule`). */
  rule: string;
  /** Domain classification. */
  kind: ErrorClassificationKind;
  /**
   * Structured error code emitted by the run/continuation layer. Optional — some
   * rules only surface as free text in `agents.errorReason`.
   */
  code: string | null;
  /**
   * Regex matched against the free-text `agents.errorReason`. Optional — some
   * rules only surface as structured error codes.
   */
  pattern: RegExp | null;
  /**
   * Which match strategies this entry actually supports. Computed once at
   * module load from `code` / `pattern` — every entry MUST end up with at
   * least one strategy, otherwise the entry is dead and the drift test fails.
   */
  matchableBy: ReadonlyArray<ErrorClassificationMatchBy>;
};

function buildEntry(input: {
  rule: string;
  kind: ErrorClassificationKind;
  code?: string | null;
  pattern?: RegExp | null;
}): ErrorClassificationEntry {
  const code = input.code ?? null;
  const pattern = input.pattern ?? null;
  const matchableBy: ErrorClassificationMatchBy[] = [];
  if (code != null) matchableBy.push("code");
  if (pattern != null) matchableBy.push("pattern");
  if (matchableBy.length === 0) {
    throw new Error(
      `error-classification: entry "${input.rule}" has neither code nor pattern — every entry must be matchable by at least one strategy`,
    );
  }
  return {
    rule: input.rule,
    kind: input.kind,
    code,
    pattern,
    matchableBy,
  };
}

/**
 * Canonical classification list — single source of truth.
 *
 * Ordering policy:
 *   - `non_retryable` entries are listed BEFORE `transient_infra` entries.
 *     Both consumer classifiers iterate in declaration order and stop at the
 *     first match; a permanent config error must never be silently escalated
 *     to a retry loop just because a transient signature also matched later.
 *   - Within each `kind`, the order is stable but not semantically significant;
 *     tests should rely on `matchableBy`/`kind`, not array position.
 */
export const ERROR_CLASSIFICATION_ENTRIES: ReadonlyArray<ErrorClassificationEntry> = [
  // ── non_retryable ─────────────────────────────────────────────────────────
  // Permanent config / policy / state errors. Never auto-retry.

  buildEntry({
    rule: "agent_not_invokable",
    kind: "non_retryable",
    code: "agent_not_invokable",
    pattern: /agent[_ ]?not[_ ]?invokable/i,
  }),
  buildEntry({
    rule: "agent_not_found",
    kind: "non_retryable",
    code: "agent_not_found",
    pattern: /agent[_ ]?not[_ ]?found/i,
  }),
  buildEntry({
    rule: "budget_blocked",
    kind: "non_retryable",
    code: "budget_blocked",
    pattern: /\bbudget[ _]?(blocked|exhausted)\b/i,
  }),
  buildEntry({
    rule: "budget_exhausted",
    kind: "non_retryable",
    code: "budget_exhausted",
  }),
  buildEntry({
    rule: "configuration_incomplete",
    kind: "non_retryable",
    pattern: /\bconfiguration[_ ]?incomplete\b/i,
  }),
  buildEntry({
    rule: "invalid_api_key",
    kind: "non_retryable",
    pattern: /invalid[ _]?api[ _]?key/i,
  }),
  buildEntry({
    rule: "issue_dependencies_blocked",
    kind: "non_retryable",
    code: "issue_dependencies_blocked",
  }),
  buildEntry({
    rule: "issue_paused",
    kind: "non_retryable",
    code: "issue_paused",
  }),
  buildEntry({
    rule: "permission_denied_config",
    kind: "non_retryable",
    pattern: /\bpermission[_ ]denied\b.*\bconfig/i,
  }),
  buildEntry({
    rule: "secret_not_bound",
    kind: "non_retryable",
    pattern: /secret is not bound/i,
  }),
  buildEntry({
    rule: "unknown_model",
    kind: "non_retryable",
    pattern: /unknown model/i,
  }),

  // ── transient_infra ───────────────────────────────────────────────────────
  // Transient infrastructure / upstream errors. Safe to retry with bounded
  // backoff.

  buildEntry({
    rule: "adapter_failed",
    kind: "transient_infra",
    code: "adapter_failed",
    pattern: /\badapter[_ ]?failed\b/i,
  }),
  buildEntry({
    rule: "claude_transient_upstream",
    kind: "transient_infra",
    code: "claude_transient_upstream",
    pattern: /claude_transient_upstream/i,
  }),
  buildEntry({
    rule: "codex_transient_upstream",
    kind: "transient_infra",
    code: "codex_transient_upstream",
    pattern: /codex_transient_upstream/i,
  }),
  buildEntry({
    rule: "connection_reset",
    kind: "transient_infra",
    // pattern-only: the original `TRANSIENT_INFRA_CONTINUATION_ERROR_CODES` set
    // did not include `connection_reset` (MMB-11789 §B.6 bit-identical).
    pattern: /\b(ECONNRESET|ECONNREFUSED|EPIPE)\b/i,
  }),
  buildEntry({
    rule: "erofs_readonly",
    kind: "transient_infra",
    // pattern-only: the original `TRANSIENT_INFRA_CONTINUATION_ERROR_CODES` set
    // did not include `erofs_readonly` (MMB-11789 §B.6 bit-identical).
    pattern: /EROFS: read-only file system/i,
  }),
  buildEntry({
    rule: "timeout",
    kind: "transient_infra",
    code: "timeout",
    pattern: /\b(timeout|timed\s*out|ETIMEDOUT|UND_ERR_SOCKET)\b/i,
  }),
  buildEntry({
    rule: "tmpfs_readonly_transient",
    kind: "transient_infra",
    pattern: /read-only file system/i,
  }),
];

export function isErrorClassificationKind(value: unknown): value is ErrorClassificationKind {
  return value === "transient_infra" || value === "non_retryable";
}

/**
 * Derived: every entry whose `matchableBy` includes "code", grouped by kind.
 * Consumed by the continuation-layer classifier (`recovery/service.ts`) which
 * matches on structured error codes.
 */
export function codeSetForKind(kind: ErrorClassificationKind): ReadonlySet<string> {
  const codes: string[] = [];
  for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
    if (entry.kind === kind && entry.code != null) codes.push(entry.code);
  }
  return new Set(codes);
}

/**
 * Derived: every entry whose `matchableBy` includes "pattern", grouped by
 * kind. Consumed by the agent-layer classifier
 * (`agent-error-classifier.ts`) which matches on free `errorReason` text.
 */
export function patternListForKind(kind: ErrorClassificationKind): ReadonlyArray<{
  rule: string;
  pattern: RegExp;
}> {
  const out: { rule: string; pattern: RegExp }[] = [];
  for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
    if (entry.kind === kind && entry.pattern != null) {
      out.push({ rule: entry.rule, pattern: entry.pattern });
    }
  }
  return out;
}
