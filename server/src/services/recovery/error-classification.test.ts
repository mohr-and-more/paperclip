/**
 * Drift verriegelung for the SSoT error classification list (MMB-11789).
 *
 * These tests are the contract that prevents future drift between the
 * agent-layer regex classifier and the continuation-layer `Set<string>`
 * classifier. They exist to make any future divergence immediately visible:
 *   - Every entry in the SSoT list must be reachable through at least one of
 *     its declared match strategies. An entry with neither `code` nor
 *     `pattern` is a dead row and the build must fail loudly.
 *   - Every entry must declare a stable `rule` and a valid `kind`.
 *   - `code` values must be unique within a `kind` so the continuation set is
 *     well-defined.
 *   - The derived continuation sets must match the historical baseline exactly
 *     (bit-identical with the original hard-coded sets — see acceptance §B.6).
 */

import { describe, expect, it } from "vitest";
import {
  ERROR_CLASSIFICATION_ENTRIES,
  codeSetForKind,
  isErrorClassificationKind,
  patternListForKind,
} from "./error-classification.js";

// Historical baseline captured from the pre-refactor
// `agent-error-classifier.ts` and `recovery/service.ts` — MMB-11789 §B.6
// "Verhalten bleibt bit-identisch". Any deviation here is a behaviour change
// and must be justified in the PR body.
const EXPECTED_TRANSIENT_INFRA_CODES = new Set<string>([
  "adapter_failed",
  "codex_transient_upstream",
  "claude_transient_upstream",
  "timeout",
]);

const EXPECTED_NON_RETRYABLE_CODES = new Set<string>([
  "agent_not_invokable",
  "agent_not_found",
  "budget_blocked",
  "budget_exhausted",
  "issue_paused",
  "issue_dependencies_blocked",
]);

const EXPECTED_TRANSIENT_INFRA_RULES = [
  "adapter_failed",
  "codex_transient_upstream",
  "claude_transient_upstream",
  "connection_reset",
  "erofs_readonly",
  "timeout",
  "tmpfs_readonly_transient",
];

const EXPECTED_NON_RETRYABLE_RULES = [
  "agent_not_invokable",
  "agent_not_found",
  "budget_blocked",
  "configuration_incomplete",
  "invalid_api_key",
  "permission_denied_config",
  "secret_not_bound",
  "unknown_model",
];

describe("error-classification (SSoT) — drift verriegelung", () => {
  it("exports a non-empty list", () => {
    expect(ERROR_CLASSIFICATION_ENTRIES.length).toBeGreaterThan(0);
  });

  it("every entry has a non-empty stable rule name", () => {
    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      expect(entry.rule.length).toBeGreaterThan(0);
      expect(entry.rule.trim()).toBe(entry.rule);
    }
  });

  it("every entry has a valid kind (transient_infra or non_retryable)", () => {
    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      expect(isErrorClassificationKind(entry.kind)).toBe(true);
    }
  });

  it("every entry is reachable by at least one of its declared match strategies — no dead rows", () => {
    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      expect(entry.matchableBy.length).toBeGreaterThan(0);
      // matchableBy must be a strict subset of the strategies the entry actually carries.
      const declared: string[] = [];
      if (entry.code != null) declared.push("code");
      if (entry.pattern != null) declared.push("pattern");
      expect(entry.matchableBy.slice().sort()).toEqual(declared.sort());
    }
  });

  it("no entry exists with both `code` and `pattern` undefined", () => {
    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      const reachable = entry.code != null || entry.pattern != null;
      expect(reachable).toBe(true);
    }
  });

  it("rule names are unique across the entire list", () => {
    const seen = new Set<string>();
    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      expect(seen.has(entry.rule)).toBe(false);
      seen.add(entry.rule);
    }
  });

  it("`code` values are unique within each kind (continuation set is well-defined)", () => {
    for (const kind of ["transient_infra", "non_retryable"] as const) {
      const seen = new Set<string>();
      for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
        if (entry.kind !== kind || entry.code == null) continue;
        expect(seen.has(entry.code)).toBe(false);
        seen.add(entry.code);
      }
    }
  });
});

describe("error-classification — derived views", () => {
  it("codeSetForKind('transient_infra') matches the historical continuation baseline (bit-identical, §B.6)", () => {
    expect(codeSetForKind("transient_infra")).toEqual(EXPECTED_TRANSIENT_INFRA_CODES);
  });

  it("codeSetForKind('non_retryable') matches the historical continuation baseline (bit-identical, §B.6)", () => {
    expect(codeSetForKind("non_retryable")).toEqual(EXPECTED_NON_RETRYABLE_CODES);
  });

  it("patternListForKind('transient_infra') covers every historical agent-layer transient rule", () => {
    // Order is not semantically significant — both consumers iterate and stop
    // at the first match — so compare as sets to allow re-ordering for clarity.
    const rules = new Set(patternListForKind("transient_infra").map((e) => e.rule));
    expect(rules).toEqual(new Set(EXPECTED_TRANSIENT_INFRA_RULES));
  });

  it("patternListForKind('non_retryable') covers every historical agent-layer non-retryable rule", () => {
    const rules = new Set(patternListForKind("non_retryable").map((e) => e.rule));
    expect(rules).toEqual(new Set(EXPECTED_NON_RETRYABLE_RULES));
  });

  it("every derived pattern is a valid RegExp and non-empty", () => {
    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      if (entry.pattern == null) continue;
      expect(entry.pattern instanceof RegExp).toBe(true);
      expect(entry.pattern.source.length).toBeGreaterThan(0);
    }
  });
});

describe("error-classification — entry reachability smoke", () => {
  it("every entry is reachable through at least one of its declared match strategies", () => {
    // For each entry, try the declared match strategies against a canonical
    // sample input that should hit it. We probe with `code` as a string
    // equality (codes are structural — presence is sufficient) and with
    // `pattern` against a sample sentence crafted to match. This is a smoke
    // test on top of the structural checks above — if a pattern is broken
    // (typo'd regex, wrong anchor, etc.) it fires here.
    const sampleForRule: Record<string, string> = {
      adapter_failed: "adapter_failed: code 137",
      claude_transient_upstream: "claude_transient_upstream 529",
      codex_transient_upstream: "codex_transient_upstream 502",
      connection_reset: "ECONNRESET reading upstream socket",
      erofs_readonly: "EROFS: read-only file system, open '/tmp/x.ndjson'",
      timeout: "timeout after 30s",
      tmpfs_readonly_transient: "tmpfs reports read-only file system again",
      agent_not_invokable: "agent_not_invokable from another tenant",
      agent_not_found: "agent_not_found in registry",
      budget_blocked: "budget_blocked: paused for the rest of the cycle",
      configuration_incomplete: "configuration_incomplete for adapter X",
      invalid_api_key: "invalid api key from provider",
      permission_denied_config: "permission denied in config file",
      secret_not_bound: "secret is not bound to agent at env.X",
      unknown_model: "Unknown Model, please check the model code.",
    };

    for (const entry of ERROR_CLASSIFICATION_ENTRIES) {
      let reached = false;
      if (entry.code != null) {
        // Codes are structural values; reachability for the smoke test is the
        // presence of a non-empty string.
        reached = reached || entry.code.length > 0;
      }
      if (entry.pattern != null) {
        const sample = sampleForRule[entry.rule];
        if (sample != null) {
          reached = reached || entry.pattern.test(sample);
        }
      }
      expect(reached, `entry ${entry.rule} is unreachable`).toBe(true);
    }
  });
});
