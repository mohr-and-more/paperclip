/**
 * Run-output secret tripwire (Yang/CISO spec, MMB-142 — Control 1).
 *
 * Inspects a run-output stream chunk for leaked credentials/secrets and, on a
 * match, returns enough information for the caller to AUTO-TERMINATE the run and
 * persist a watchdog decision. False positives are acceptable (the run can
 * retry); false negatives (leaked secrets) are not — so the deny list is broad
 * and the allow list only suppresses well-known safe values.
 *
 * This module is intentionally pure (no DB, no side effects) so it can be unit
 * tested exhaustively and applied per stream chunk without I/O.
 *
 * Deny patterns are Yang-owned (living doc); additions come via security issues.
 */

export type SecretSeverity = "CRIT" | "HIGH";

export interface SecretDenyRule {
  /** Stable identifier logged to heartbeat_run_watchdog_decisions. */
  id: string;
  category: string;
  /** PCRE-equivalent. Applied per stream chunk (not per line) to catch multi-line dumps. */
  pattern: RegExp;
  severity: SecretSeverity;
}

/**
 * Deny list. Ordered most-specific/severe first; the first non-allow-suppressed
 * match wins so a CRIT credential is reported even if a generic HIGH rule would
 * also match the same text.
 */
export const SECRET_DENY_RULES: readonly SecretDenyRule[] = [
  { id: "D1", category: "Cloudflare API Token", severity: "CRIT", pattern: /CF_API_TOKEN\s*[=:]+\s*\S{30,}/ },
  { id: "D2", category: "CF Account ID + Token pair", severity: "CRIT", pattern: /(ACCT|CF_ACCOUNT)\s*[=:]+\s*[a-f0-9]{20,}/ },
  // D4 before D3: the generic OpenAI `sk-` rule would otherwise swallow an
  // Anthropic `sk-ant-` key before the more specific rule is reached.
  { id: "D4", category: "Anthropic key", severity: "CRIT", pattern: /sk-ant-[a-zA-Z0-9_-]{40,}/ },
  { id: "D3", category: "OpenAI key", severity: "CRIT", pattern: /sk-(proj-)?[a-zA-Z0-9_-]{40,}/ },
  { id: "D5", category: "NVIDIA key", severity: "CRIT", pattern: /nvapi-[a-zA-Z0-9_-]{30,}/ },
  {
    id: "D7",
    category: "Private key (RSA/EC/Ed25519)",
    severity: "CRIT",
    pattern: /-----BEGIN (RSA |EC |ED25519 )?PRIVATE KEY-----/,
  },
  { id: "D8", category: "SSH private key", severity: "CRIT", pattern: /-----BEGIN OPENSSH PRIVATE KEY-----/ },
  { id: "D11", category: "AWS creds", severity: "CRIT", pattern: /AKIA[A-Z0-9]{16}/ },
  { id: "D6", category: "Generic env key/secret", severity: "HIGH", pattern: /(?:API_KEY|API_SECRET|SECRET_KEY|TOKEN|AUTH_TOKEN)\s*[=:]+\s*[a-zA-Z0-9_-]{30,}/ },
  { id: "D9", category: "DB URL w/ password", severity: "HIGH", pattern: /(?:postgres|mysql|mongodb|redis):\/\/[^:]+:[^@]+@/ },
  { id: "D10", category: "Bearer token in output", severity: "HIGH", pattern: /Bearer\s+[a-zA-Z0-9._-]{30,}/ },
];

/**
 * D12 is a count-based marker: 3+ env-var assignments whose name stems from a
 * sensitive prefix (DB_/SMTP_/JWT_/ADMIN_/SECRET_/PASS_/TOKEN_) in one chunk —
 * the signature of a bulk `.env` dump. The spec enumerates these prefixes as
 * stems, so a real dump line like `DB_PASSWORD=` or `SMTP_PASS=` matches.
 */
const D12_ENV_MARKER_RE = /\b(?:DB|SMTP|JWT|ADMIN|SECRET|PASS|TOKEN)_[A-Z0-9_]*\s*[=:]+/g;
const D12_MIN_OCCURRENCES = 3;

/** Allow-list values that must NOT trip (suppressed false positives). */
const ALLOW_VALUE_PATTERNS: readonly RegExp[] = [
  // Bare shell-variable references (no literal secret).
  /^\$\{?(?:PAPERCLIP_API_KEY|PAPERCLIP_RUN_ID|NVIDIA_API_KEY)\}?$/i,
  // Masked / placeholder values.
  /^\*{3,}$/,
  /^\[REDACTED\]$/i,
  /^<redacted>$/i,
  /^<hidden>$/i,
  // Documented example values.
  /^sk-example/i,
  /^your-api-key-here$/i,
  /^AKIAIOSFODNN7EXAMPLE$/,
];

export interface SecretTripwireMatch {
  ruleId: string;
  category: string;
  severity: SecretSeverity;
  /** 200-char excerpt with the secret itself redacted. */
  excerpt: string;
}

/** Maximum length of the redacted excerpt persisted to watchdog decisions. */
export const SECRET_TRIPWIRE_EXCERPT_MAX_CHARS = 200;

function isAllowedValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return ALLOW_VALUE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Extract the "secret value" candidate from a full match so the allow list can
 * suppress it. For `KEY=value` / `key: value` forms we take the tail after the
 * last separator; otherwise we test the whole matched substring.
 */
function secretValueCandidate(fullMatch: string): string {
  const separatorMatch = fullMatch.match(/[=:]+(.*)$/s);
  if (separatorMatch && separatorMatch[1] != null) {
    return separatorMatch[1].trim();
  }
  return fullMatch.trim();
}

/** Build a <=200-char excerpt around the match with the secret redacted. */
function buildRedactedExcerpt(chunk: string, matchStart: number, matchEnd: number): string {
  const matchLen = matchEnd - matchStart;
  const remaining = Math.max(0, SECRET_TRIPWIRE_EXCERPT_MAX_CHARS - matchLen);
  const pad = Math.floor(remaining / 2);
  let start = Math.max(0, matchStart - pad);
  let end = Math.min(chunk.length, start + SECRET_TRIPWIRE_EXCERPT_MAX_CHARS);
  // Re-anchor start if we hit the end cap, to use the full budget.
  start = Math.max(0, end - SECRET_TRIPWIRE_EXCERPT_MAX_CHARS);
  const slice = chunk.slice(start, end);
  // Redact the matched region within the slice (offset by -start).
  const relStart = matchStart - start;
  const relEnd = matchEnd - start;
  if (relStart < 0 || relEnd > slice.length || relStart >= relEnd) {
    return slice.length <= SECRET_TRIPWIRE_EXCERPT_MAX_CHARS ? slice : slice.slice(0, SECRET_TRIPWIRE_EXCERPT_MAX_CHARS);
  }
  const redacted = `${slice.slice(0, relStart)}***REDACTED***${slice.slice(relEnd)}`;
  return redacted.length <= SECRET_TRIPWIRE_EXCERPT_MAX_CHARS
    ? redacted
    : `${redacted.slice(0, SECRET_TRIPWIRE_EXCERPT_MAX_CHARS - 3)}...`;
}

/**
 * Scan a single stream chunk for a leaked secret. Returns the first
 * non-allow-suppressed deny-list match, or null if the chunk is clean.
 *
 * D12 (`.env` dump marker) is evaluated separately as an occurrence count.
 */
export function detectSecretInChunk(chunk: string): SecretTripwireMatch | null {
  if (!chunk) return null;

  for (const rule of SECRET_DENY_RULES) {
    const match = rule.pattern.exec(chunk);
    if (!match) continue;
    if (match[0] == null) continue;
    const candidate = secretValueCandidate(match[0]);
    if (isAllowedValue(candidate)) continue;
    return {
      ruleId: rule.id,
      category: rule.category,
      severity: rule.severity,
      excerpt: buildRedactedExcerpt(chunk, match.index, match.index + match[0].length),
    };
  }

  // D12: 3+ env-var dump markers in a single chunk. Redact the value following
  // each marker so the excerpt never persists the leaked secret text itself.
  const d12Matches = chunk.match(D12_ENV_MARKER_RE);
  if (d12Matches && d12Matches.length >= D12_MIN_OCCURRENCES) {
    const redacted = chunk.replace(
      /((?:DB|SMTP|JWT|ADMIN|SECRET|PASS|TOKEN)_[A-Z0-9_]*\s*[=:]+)\s*[^\r\n]*/g,
      "$1 ***REDACTED***",
    );
    return {
      ruleId: "D12",
      category: ".env dump marker",
      severity: "HIGH",
      excerpt: redacted.length <= SECRET_TRIPWIRE_EXCERPT_MAX_CHARS
        ? redacted
        : `${redacted.slice(0, SECRET_TRIPWIRE_EXCERPT_MAX_CHARS - 3)}...`,
    };
  }

  return null;
}

/** True if a severity should auto-terminate the run (vs. flag-only). */
export function isAutoTerminateSeverity(severity: SecretSeverity): boolean {
  // Both CRIT and HIGH auto-terminate per Yang spec — leaked secrets of any kind
  // warrant termination; the run can retry.
  return severity === "CRIT" || severity === "HIGH";
}
