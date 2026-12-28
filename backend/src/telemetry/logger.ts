import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import pino, { type DestinationStream, type Logger } from "pino";

export const REDACT_KEY_NAMES = new Set([
  "mnemonic",
  "fee_payer_mnemonic",
  "feepayermnemonic",
  "oracle_mnemonic",
  "oraclemnemonic",
  "keysecret",
  "key_secret",
  "webhooksecret",
  "webhook_secret",
  "privatekey",
  "private_key",
  "seed",
  "oracle_falcon_seed_hex",
  "oracle_envelope_kek",
  "admin_api_key",
  "adminapikey",
  "admin_session_secret",
  "sse_token_secret",
  "sse_token",
  "ssetoken",
  "x-admin-key",
  "x-admin-session",
  "x-payment",
  "payment-signature",
  "stripe-signature",
  "x-razorpay-signature",
  "database_url",
  "redis_url",
  "authorization",
  "password",
  "secret",
  "token",
]);

const PINO_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers['x-admin-key']",
  "req.headers['x-admin-session']",
  "req.headers['x-payment']",
  "req.headers['payment-signature']",
  "headers.authorization",
  "headers['x-admin-key']",
  "headers['x-admin-session']",
  "headers['x-payment']",
  "headers['payment-signature']",
  "database_url",
  "*.database_url",
  "redis_url",
  "*.redis_url",
  "mnemonic",
  "*.mnemonic",
  "*.*.mnemonic",
  "feePayerMnemonic",
  "*.feePayerMnemonic",
  "fee_payer_mnemonic",
  "*.fee_payer_mnemonic",
  "keySecret",
  "*.keySecret",
  "*.*.keySecret",
  "key_secret",
  "*.key_secret",
  "*.*.key_secret",
  "webhookSecret",
  "*.webhookSecret",
  "*.*.webhookSecret",
  "webhook_secret",
  "*.webhook_secret",
  "*.*.webhook_secret",
  "privateKey",
  "*.privateKey",
  "*.*.privateKey",
  "private_key",
  "*.private_key",
  "*.*.private_key",
  "seed",
  "*.seed",
  "*.*.seed",
  "adminApiKey",
  "*.adminApiKey",
  "admin_api_key",
  "*.admin_api_key",
  "*.*.admin_api_key",
  "password",
  "*.password",
  "secret",
  "*.secret",
  "authorization",
  "*.authorization",
  "*.['x-admin-key']",
];

export function redactUrlQuery(raw: string): string {
  const qIdx = raw.indexOf("?");
  if (qIdx === -1) return raw;
  return `${raw.slice(0, qIdx)}?[REDACTED]`;
}

export function redactSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Error) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {
      type: value.name,
      message: value.message,
    };
    const code = (value as Error & { code?: unknown }).code;
    if (code !== undefined) out.code = code;
    if (value.stack) out.stack = value.stack;
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACT_KEY_NAMES.has(k.toLowerCase()) ? "[REDACTED]" : redactSensitive(v, seen);
    }
    return out;
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[Bytes:${value.byteLength}]`;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lower = k.toLowerCase();
    if (REDACT_KEY_NAMES.has(lower)) {
      out[k] = "[REDACTED]";
    } else if ((lower === "url" || lower === "originalurl") && typeof v === "string") {
      out[k] = redactUrlQuery(v);
    } else {
      out[k] = redactSensitive(v, seen);
    }
  }
  return out;
}

export interface RedactedLoggerOptions {
  level?: string;
  destination?: DestinationStream;
  onLog?: (entry: Record<string, unknown>) => void;
}

export function createRedactedLogger(
  component: string,
  opts: RedactedLoggerOptions = {},
): Logger {
  const baseOptions: pino.LoggerOptions = {
    name: component,
    level: opts.level ?? process.env.LOG_LEVEL ?? "info",
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: "[REDACTED]",
    },
    serializers: {
      err: (err: unknown) => redactSensitive(err),
      error: (err: unknown) => redactSensitive(err),
    },
    formatters: {
      log(object) {
        return redactSensitive(object) as Record<string, unknown>;
      },
    },
  };

  if (opts.destination) {
    return pino(baseOptions, opts.destination);
  }
  if (opts.onLog) {
    const sink: DestinationStream = {
      write(msg: string) {
        process.stdout.write(msg);
        try {
          const parsed = JSON.parse(msg) as Record<string, unknown>;
          opts.onLog?.(redactSensitive(parsed) as Record<string, unknown>);
        } catch {
          // ignore malformed lines
        }
      },
    };
    return pino(baseOptions, sink);
  }
  return pino(baseOptions);
}

declare global {
  namespace Express {
    interface Request {
      requestId?: string;
      log?: Logger;
      rawBody?: Buffer;
    }
  }
}

export function createRequestContextMiddleware(rootLogger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.headers["x-request-id"];
    const requestId =
      typeof incoming === "string" && incoming.trim().length > 0 && incoming.length <= 128
        ? incoming.trim()
        : crypto.randomUUID();

    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    req.log = rootLogger.child({ requestId });
    next();
  };
}
