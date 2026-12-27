import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { createRedactedLogger, redactSensitive } from "../src/telemetry/logger.js";
import { createMetricsRegistry } from "../src/telemetry/metrics.js";

function validProdEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    REDIS_URL: "redis://localhost:6379",
    DATABASE_URL: "postgres://user:pass@localhost:5432/algopay",
    ALGO_APP_ID: "482910482",
    ALGO_NETWORK: "testnet",
    FEE_PAYER_MNEMONIC: "abandon ".repeat(24) + "art",
    SSE_TOKEN_SECRET: "super-secret-hmac-key-for-sse-tokens-1234",
    ALLOWED_ORIGINS: "https://app.algopay.dev",
    ORACLE_SIGNER_KIND: "falcon_local",
    ORACLE_FALCON_SEED_HEX: "ab".repeat(48),
    DEMO_MODE: "false",
    ...overrides,
  };
}

describe("loadEnv", () => {
  it("accepts a complete production environment and defaults ALGOPAY_ANCHOR_ENABLED to true when ALGO_APP_ID is set", () => {
    const env = loadEnv(validProdEnv());
    expect(env.NODE_ENV).toBe("production");
    expect(env.ALGOPAY_ANCHOR_ENABLED).toBe(true);
    expect(env.ALGO_APP_ID).toBe(482910482);
    expect(env.DEMO_MODE).toBe(false);
    expect(env.RUN_EMBEDDED_WORKER).toBe(false);
    expect(env.ALLOWED_ORIGINS).toEqual(["https://app.algopay.dev"]);
  });

  it("allows explicit ALGOPAY_ANCHOR_ENABLED=false dev/sandbox override without ALGO_APP_ID or FEE_PAYER_MNEMONIC", () => {
    const env = loadEnv(
      validProdEnv({
        ALGOPAY_ANCHOR_ENABLED: "false",
        ALGO_APP_ID: undefined,
        FEE_PAYER_MNEMONIC: undefined,
      }),
    );
    expect(env.ALGOPAY_ANCHOR_ENABLED).toBe(false);
    expect(env.ALGO_APP_ID).toBeNull();
    expect(env.FEE_PAYER_MNEMONIC).toBeNull();
  });

  it("disables anchoring by default only when ALGO_APP_ID is unset (and supports explicit false even if ALGO_APP_ID is set)", () => {
    const overridden = loadEnv(validProdEnv({ ALGOPAY_ANCHOR_ENABLED: "false" }));
    expect(overridden.ALGOPAY_ANCHOR_ENABLED).toBe(false);
    expect(overridden.ALGO_APP_ID).toBe(482910482);

    const unsetApp = loadEnv(
      validProdEnv({ ALGO_APP_ID: undefined, FEE_PAYER_MNEMONIC: undefined }),
    );
    expect(unsetApp.ALGOPAY_ANCHOR_ENABLED).toBe(false);
  });

  it("fails fast in production listing every missing required key when ALGOPAY_ANCHOR_ENABLED=true", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        ALGOPAY_ANCHOR_ENABLED: "true",
        DEMO_MODE: "true",
      }),
    ).toThrowError(/REDIS_URL[\s\S]*DATABASE_URL[\s\S]*ALGO_APP_ID[\s\S]*FEE_PAYER_MNEMONIC[\s\S]*SSE_TOKEN_SECRET[\s\S]*ALLOWED_ORIGINS[\s\S]*DEMO_MODE/);
  });

  it("requires FEE_PAYER_MNEMONIC automatically in production when ALGO_APP_ID is set", () => {
    let errMsg = "";
    try {
      loadEnv({
        NODE_ENV: "production",
        ALGO_APP_ID: "782200127",
        DEMO_MODE: "true",
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toMatch(/REDIS_URL[\s\S]*DATABASE_URL[\s\S]*FEE_PAYER_MNEMONIC[\s\S]*SSE_TOKEN_SECRET[\s\S]*ALLOWED_ORIGINS[\s\S]*DEMO_MODE/);
  });

  it("rejects DEMO_MODE=true in production even when all other vars are set", () => {
    expect(() => loadEnv(validProdEnv({ DEMO_MODE: "true" }))).toThrow(/DEMO_MODE/);
  });

  it("rejects missing REDIS_URL or DATABASE_URL individually in production", () => {
    expect(() => loadEnv(validProdEnv({ REDIS_URL: undefined }))).toThrow(/REDIS_URL/);
    expect(() => loadEnv(validProdEnv({ DATABASE_URL: undefined }))).toThrow(/DATABASE_URL/);
  });

  it("rejects local_mnemonic signer in production", () => {
    expect(() =>
      loadEnv(validProdEnv({ ORACLE_SIGNER_KIND: "local_mnemonic" })),
    ).toThrow(/ORACLE_SIGNER_KIND/);
  });

  it("allows relaxed defaults in development/test", () => {
    const env = loadEnv({ NODE_ENV: "test" });
    expect(env.NODE_ENV).toBe("test");
    expect(env.PORT).toBe(5000);
    expect(env.ADMIN_PORT).toBe(5001);
    expect(env.ADMIN_BIND_HOST).toBe("127.0.0.1");
    expect(env.RUN_EMBEDDED_WORKER).toBe(true);
    expect(env.SSE_MAX_GLOBAL).toBe(200);
    expect(env.SSE_MAX_PER_IP).toBe(3);
  });
});

describe("createRedactedLogger", () => {
  it("redacts camelCase and snake_case secrets plus auth headers and Error properties", () => {
    const lines: string[] = [];
    const dest = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString("utf8"));
        cb();
      },
    });

    const logger = createRedactedLogger("test", { destination: dest, level: "info" });
    const err = Object.assign(new Error("boom"), {
      key_secret: "rzp_secret_123",
      privateKey: "hex_priv",
    });

    logger.info(
      {
        req: {
          headers: {
            authorization: "Bearer top-secret",
            "x-admin-key": "admin-secret",
          },
        },
        payload: {
          mnemonic: "word1 word2",
          keySecret: "ks1",
          key_secret: "ks2",
          webhookSecret: "ws1",
          webhook_secret: "ws2",
          privateKey: "pk1",
          private_key: "pk2",
          seed: "seedhex",
          admin_api_key: "ak1",
          safe: "visible-value",
        },
        err,
      },
      "checking redaction",
    );

    const output = lines.join("");
    expect(output).toContain("visible-value");
    expect(output).toContain("boom");
    expect(output).not.toContain("Bearer top-secret");
    expect(output).not.toContain("admin-secret");
    expect(output).not.toContain("word1 word2");
    expect(output).not.toContain("ks1");
    expect(output).not.toContain("ks2");
    expect(output).not.toContain("ws1");
    expect(output).not.toContain("ws2");
    expect(output).not.toContain("pk1");
    expect(output).not.toContain("pk2");
    expect(output).not.toContain("seedhex");
    expect(output).not.toContain("ak1");
    expect(output).not.toContain("rzp_secret_123");
    expect(output).not.toContain("hex_priv");
    expect(output).toContain("[REDACTED]");
  });

  it("deep-redacts Error instances and circular objects via redactSensitive", () => {
    const obj: Record<string, unknown> = {
      ok: true,
      webhook_secret: "nope",
      err: Object.assign(new Error("bad"), { code: "E_BAD", mnemonic: "secret words" }),
    };
    obj.self = obj;
    const redacted = redactSensitive(obj) as Record<string, unknown>;
    expect(redacted.ok).toBe(true);
    expect(redacted.webhook_secret).toBe("[REDACTED]");
    expect(redacted.self).toBe("[Circular]");
    const errOut = redacted.err as Record<string, unknown>;
    expect(errOut.message).toBe("bad");
    expect(errOut.code).toBe("E_BAD");
    expect(errOut.mnemonic).toBe("[REDACTED]");
  });
});

describe("metrics registry", () => {
  it("registers all 6 required Prometheus metrics", async () => {
    const { registry, metrics } = createMetricsRegistry();
    metrics.webhooksTotal.inc({ provider: "razorpay", outcome: "accepted" });
    metrics.settlementsTotal.inc({ provider: "razorpay", scheme: "falcon1024", status: "confirmed" });
    metrics.settlementDurationMs.observe({ provider: "razorpay", scheme: "falcon1024", status: "confirmed" }, 420);
    metrics.dedupeHitsTotal.inc({ source: "webhook", provider: "razorpay" });
    metrics.mbrHeadroomMicroAlgo.set(1_250_000);
    metrics.sseClients.set({ stream: "order" }, 3);

    const text = await registry.metrics();
    expect(text).toContain("algopay_webhooks_total");
    expect(text).toContain("algopay_settlements_total");
    expect(text).toContain("algopay_settlement_duration_ms");
    expect(text).toContain("algopay_dedupe_hits_total");
    expect(text).toContain("algopay_mbr_headroom_microalgo");
    expect(text).toContain("algopay_sse_clients");
  });
});
