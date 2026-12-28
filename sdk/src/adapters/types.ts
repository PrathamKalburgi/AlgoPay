/**
 * Unified PaymentAdapter types for AlgoPay Oracle SDK v2.
 */

import type { PaymentProvenance } from "../authContext.js";
import type { PaymentEventV2 } from "../validate.js";

export type ParseWebhookResult =
  | {
      ok: true;
      event: PaymentEventV2;
      provenance?: PaymentProvenance;
      order_id?: string;
    }
  | { ok: false; ignored: boolean; code: string; reason: string };

export type HeaderMap = Record<string, string | string[] | undefined>;

export interface PaymentAdapter {
  readonly provider: string;
  parseWebhook(rawBody: Buffer | string, headers: HeaderMap): ParseWebhookResult;
}

export interface PaymentStatusLookupResult {
  status: "SETTLED" | "PENDING" | "FAILED" | "UNKNOWN";
  source: string;
  source_event_id: string;
  provenance?: PaymentProvenance;
  raw?: Record<string, unknown>;
}

/** Optional capability interface for providers that expose a read-only payment status API. */
export interface StatusLookupAdapter {
  readonly provider: string;
  getPaymentStatus(paymentId: string): Promise<PaymentStatusLookupResult>;
}

/** Optional capability interface for providers that create server-side checkout orders. */
export interface OrderCreator<TInput = unknown, TOutput = unknown> {
  readonly provider: string;
  createOrder(input: TInput): Promise<TOutput>;
}

export function getHeader(headers: HeaderMap, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(value)) return value[0];
      return value;
    }
  }
  return undefined;
}

/**
 * Convert decimal currency string (e.g. "99.50" INR, "500" JPY, "1.234" KWD) to exact integer minor units
 * without floating-point rounding bugs.
 */
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "UGX"]);
const THREE_DECIMAL_CURRENCIES = new Set(["KWD", "BHD", "OMR", "JOD", "TND"]);

export function decimalToMinorUnits(decimalStr: string, currency: string): number {
  const normCurrency = currency.toUpperCase();
  const decimals = ZERO_DECIMAL_CURRENCIES.has(normCurrency)
    ? 0
    : THREE_DECIMAL_CURRENCIES.has(normCurrency)
      ? 3
      : 2;

  const trimmed = decimalStr.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid decimal amount: "${decimalStr}"`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > decimals) {
    throw new Error(
      `Amount "${decimalStr}" has more than ${decimals} decimal places for ${normCurrency}`,
    );
  }
  const padded = frac.padEnd(decimals, "0");
  const minor = Number(`${whole}${padded}`);
  if (!Number.isSafeInteger(minor) || minor <= 0) {
    throw new Error(`Minor amount out of range: ${minor}`);
  }
  return minor;
}
