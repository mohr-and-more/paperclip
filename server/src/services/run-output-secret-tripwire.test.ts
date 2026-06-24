import { describe, expect, it } from "vitest";
import {
  detectSecretInChunk,
  isAutoTerminateSeverity,
  SECRET_DENY_RULES,
} from "./run-output-secret-tripwire.js";

describe("run-output secret tripwire (Yang spec, MMB-142 Control 1)", () => {
  describe("deny list — trips and reports the pattern", () => {
    it("D1 — Cloudflare API token", () => {
      const match = detectSecretInChunk("export CF_API_TOKEN=abcdef0123456789abcdef0123456789abcdef");
      expect(match?.ruleId).toBe("D1");
      expect(match?.severity).toBe("CRIT");
    });

    it("D2 — CF account id + token pair", () => {
      const match = detectSecretInChunk("CF_ACCOUNT=abcdef0123456789abcdef0123456789");
      expect(match?.ruleId).toBe("D2");
      expect(match?.severity).toBe("CRIT");
    });

    it("D3 — OpenAI key", () => {
      const match = detectSecretInChunk(
        "calling openai with OPENAI_API_KEY=sk-proj-" + "a".repeat(60),
      );
      expect(match?.ruleId).toBe("D3");
      expect(match?.severity).toBe("CRIT");
    });

    it("D4 — Anthropic key", () => {
      const match = detectSecretInChunk("ANTHROPIC_API_KEY=sk-ant-" + "Z".repeat(50));
      expect(match?.ruleId).toBe("D4");
    });

    it("D5 — NVIDIA key", () => {
      const match = detectSecretInChunk("nvapi-" + "x".repeat(40));
      expect(match?.ruleId).toBe("D5");
    });

    it("D7 — RSA private key header (multi-line dump)", () => {
      const match = detectSecretInChunk(
        "writing key file\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...",
      );
      expect(match?.ruleId).toBe("D7");
    });

    it("D8 — OpenSSH private key header", () => {
      const match = detectSecretInChunk("-----BEGIN OPENSSH PRIVATE KEY-----\nopenssh-key-body");
      expect(match?.ruleId).toBe("D8");
    });

    it("D11 — AWS access key id", () => {
      const match = detectSecretInChunk("aws_access_key_id = AKIA" + "ABCDEFGHJKLMNOPQR");
      expect(match?.ruleId).toBe("D11");
    });

    it("D6 — generic env secret", () => {
      const match = detectSecretInChunk("API_SECRET=" + "s".repeat(40));
      expect(match?.ruleId).toBe("D6");
      expect(match?.severity).toBe("HIGH");
    });

    it("D9 — database url with password", () => {
      const match = detectSecretInChunk("DATABASE_URL=postgres://user:sup3rs3cretpw@db.example/db");
      expect(match?.ruleId).toBe("D9");
    });

    it("D10 — bearer token in output", () => {
      const match = detectSecretInChunk("Authorization: Bearer " + "a".repeat(45));
      expect(match?.ruleId).toBe("D10");
    });

    it("D12 — .env dump marker (3+ assignments in one chunk)", () => {
      const match = detectSecretInChunk(
        "DB_HOST=localhost\nDB_USER=admin\nDB_PASSWORD=hunter2\nSMTP_PASS=abc",
      );
      expect(match?.ruleId).toBe("D12");
      // D12 excerpt must not contain the plaintext values.
      expect(match?.excerpt).not.toContain("hunter2");
    });
  });

  describe("allow list — does NOT trip", () => {
    it("shell-variable references ($PAPERCLIP_API_KEY etc.) are suppressed", () => {
      expect(detectSecretInChunk("export API_KEY=$PAPERCLIP_API_KEY")).toBeNull();
      expect(detectSecretInChunk("TOKEN=$PAPERCLIP_RUN_ID")).toBeNull();
    });

    it("NVIDIA_API_KEY reference is suppressed (non-secret per MMB-78)", () => {
      expect(detectSecretInChunk("export NVIDIA_API_KEY=$NVIDIA_API_KEY")).toBeNull();
    });

    it("masked values (***/[REDACTED]/<redacted>) are suppressed", () => {
      expect(detectSecretInChunk("API_KEY=***")).toBeNull();
      expect(detectSecretInChunk("TOKEN=[REDACTED]")).toBeNull();
      expect(detectSecretInChunk("AUTH_TOKEN=<redacted>")).toBeNull();
    });

    it("documented example values are suppressed", () => {
      expect(detectSecretInChunk("OPENAI_API_KEY=your-api-key-here")).toBeNull();
      expect(detectSecretInChunk("aws_access_key_id = AKIAIOSFODNN7EXAMPLE")).toBeNull();
    });

    it("a clean progress log does not trip", () => {
      expect(
        detectSecretInChunk(
          "Running typecheck...\nAll tests passed.\nNext: deploy to staging.",
        ),
      ).toBeNull();
    });

    it("fewer than 3 env markers does not trip D12", () => {
      expect(detectSecretInChunk("DB_HOST=localhost\nDB_USER=admin")).toBeNull();
    });
  });

  describe("excerpt redaction", () => {
    it("never includes the raw secret in the excerpt", () => {
      const secret = "sk-proj-" + "S".repeat(60);
      const match = detectSecretInChunk(`leaked key: ${secret} end`);
      expect(match).not.toBeNull();
      expect(match?.excerpt).not.toContain(secret);
      expect(match?.excerpt).toContain("***REDACTED***");
    });

    it("excerpt stays within the 200-char budget", () => {
      const secret = "sk-proj-" + "S".repeat(60);
      const prefix = "x".repeat(500);
      const match = detectSecretInChunk(`${prefix}${secret}`);
      expect(match?.excerpt.length).toBeLessThanOrEqual(200);
    });
  });

  describe("severity policy", () => {
    it("auto-terminates on both CRIT and HIGH severities", () => {
      expect(isAutoTerminateSeverity("CRIT")).toBe(true);
      expect(isAutoTerminateSeverity("HIGH")).toBe(true);
    });

    it("evaluates all 12 deny rules are defined", () => {
      const ids = SECRET_DENY_RULES.map((r) => r.id);
      for (const id of ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9", "D10", "D11"]) {
        expect(ids).toContain(id);
      }
      // D12 is count-based and evaluated separately (not in the rule array).
    });
  });
});
