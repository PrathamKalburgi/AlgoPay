import crypto from "node:crypto";

export interface TokenVerifyResult {
  valid: boolean;
  reason?: string;
}

function hmacSign(payloadB64Url: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payloadB64Url).digest("base64url");
}

function timingSafeStrEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Mint a short-lived HMAC-SHA256 capability token bound strictly to a single `order_id`.
 * Format: `<base64url(JSON{o,e})>.<base64url(hmac)>`
 */
export function mintSseToken(
  orderId: string,
  secret: string,
  ttlSecs = 900,
  nowSecs = Math.floor(Date.now() / 1000),
): string {
  const payload = Buffer.from(
    JSON.stringify({ o: orderId, e: nowSecs + ttlSecs }),
    "utf8",
  ).toString("base64url");
  const sig = hmacSign(payload, secret);
  return `${payload}.${sig}`;
}

export function verifySseToken(
  token: string | undefined | null,
  expectedOrderId: string,
  secret: string,
  nowSecs = Math.floor(Date.now() / 1000),
): TokenVerifyResult {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "missing token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "malformed token" };
  }
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return { valid: false, reason: "malformed token" };
  }
  const expectedSig = hmacSign(payloadB64, secret);
  if (!timingSafeStrEqual(sigB64, expectedSig)) {
    return { valid: false, reason: "invalid signature" };
  }
  let payload: { o?: unknown; e?: unknown };
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      o?: unknown;
      e?: unknown;
    };
  } catch {
    return { valid: false, reason: "invalid payload" };
  }
  if (payload.o !== expectedOrderId) {
    return { valid: false, reason: "order_id mismatch" };
  }
  if (typeof payload.e !== "number" || nowSecs > payload.e) {
    return { valid: false, reason: "token expired" };
  }
  return { valid: true };
}

/**
 * Mint / verify short-lived operational session token for isolated `adminApp` (:5001).
 */
export function mintAdminSessionToken(
  secret: string,
  ttlSecs = 3600,
  nowSecs = Math.floor(Date.now() / 1000),
): string {
  const payload = Buffer.from(
    JSON.stringify({ r: "ops", e: nowSecs + ttlSecs }),
    "utf8",
  ).toString("base64url");
  const sig = hmacSign(`admin:${payload}`, secret);
  return `${payload}.${sig}`;
}

export function verifyAdminSessionToken(
  token: string | undefined | null,
  secret: string,
  nowSecs = Math.floor(Date.now() / 1000),
): TokenVerifyResult {
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "missing admin session token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "malformed admin session token" };
  }
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return { valid: false, reason: "malformed admin session token" };
  }
  const expectedSig = hmacSign(`admin:${payloadB64}`, secret);
  if (!timingSafeStrEqual(sigB64, expectedSig)) {
    return { valid: false, reason: "invalid admin session signature" };
  }
  let payload: { r?: unknown; e?: unknown };
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      r?: unknown;
      e?: unknown;
    };
  } catch {
    return { valid: false, reason: "invalid admin session payload" };
  }
  if (payload.r !== "ops") {
    return { valid: false, reason: "invalid role" };
  }
  if (typeof payload.e !== "number" || nowSecs > payload.e) {
    return { valid: false, reason: "session expired" };
  }
  return { valid: true };
}

/**
 * Tracks active SSE connections with global and per-IP caps.
 */
export class SseConnectionTracker {
  private total = 0;
  private readonly perIp = new Map<string, number>();

  constructor(
    public readonly maxPerIp = 3,
    public readonly maxGlobal = 200,
  ) {}

  tryAcquire(ip: string): { ok: true; release: () => void } | { ok: false; reason: string } {
    if (this.total >= this.maxGlobal) {
      return { ok: false, reason: "global SSE client cap exceeded" };
    }
    const currentIp = this.perIp.get(ip) ?? 0;
    if (currentIp >= this.maxPerIp) {
      return { ok: false, reason: "per-IP SSE client cap exceeded" };
    }
    this.total += 1;
    this.perIp.set(ip, currentIp + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.total = Math.max(0, this.total - 1);
        const nextIp = (this.perIp.get(ip) ?? 1) - 1;
        if (nextIp <= 0) this.perIp.delete(ip);
        else this.perIp.set(ip, nextIp);
      },
    };
  }

  getTotal(): number {
    return this.total;
  }
}
