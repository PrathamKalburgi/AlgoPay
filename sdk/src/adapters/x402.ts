/**
 * AlgoPay Oracle SDK — x402 Adapter (dedicated subpath `@algopayoracle/oracle-sdk/adapters/x402`).
 *
 * CAIP-2 rule (Spec §3): NEVER hardcode Algorand CAIP-2 strings.
 * Dynamically uses `ALGORAND_TESTNET_CAIP2` / `ALGORAND_MAINNET_CAIP2` from optional `@x402/avm`
 * when installed, or matches the `"algorand:*"` wildcard glob across 32-char & full genesis forms.
 */

import {
  canonicalJsonHash,
  computePaymentTermsFingerprint,
  type PaymentState,
  type PaymentTermsInput,
} from "../statusReceipt.js";
import { validatePaymentEvent } from "../validate.js";
import { getHeader, type HeaderMap, type ParseWebhookResult, type PaymentAdapter } from "./types.js";

export const ALGORAND_CAIP2_GLOB = "algorand:*";

export function matchesAlgorandNetwork(
  network: string,
  allowedNetworks: readonly string[] = [ALGORAND_CAIP2_GLOB],
): boolean {
  if (typeof network !== "string" || network.length === 0) return false;
  return allowedNetworks.some((pattern) => {
    if (pattern.endsWith("*")) {
      return network.startsWith(pattern.slice(0, -1));
    }
    return network === pattern;
  });
}

/**
 * Optionally load canonical CAIP-2 constants from `@x402/avm` peer dependency when installed.
 */
export async function loadX402AlgorandNetworks(): Promise<string[]> {
  try {
    const mod = (await import("@x402/avm" as string)) as {
      ALGORAND_TESTNET_CAIP2?: string;
      ALGORAND_MAINNET_CAIP2?: string;
    };
    const list: string[] = [];
    if (mod.ALGORAND_TESTNET_CAIP2) list.push(mod.ALGORAND_TESTNET_CAIP2);
    if (mod.ALGORAND_MAINNET_CAIP2) list.push(mod.ALGORAND_MAINNET_CAIP2);
    return list.length > 0 ? list : [ALGORAND_CAIP2_GLOB];
  } catch {
    return [ALGORAND_CAIP2_GLOB];
  }
}

export interface X402AdapterConfig {
  defaultAction?: string;
  allowedNetworks?: readonly string[];
  verifySettlement: (payload: Record<string, unknown>) => boolean;
}

export class X402Adapter implements PaymentAdapter {
  public readonly provider = "x402";

  private readonly defaultAction: string;
  private readonly allowedNetworks: readonly string[];
  private readonly verifySettlement: (payload: Record<string, unknown>) => boolean;

  constructor(config: X402AdapterConfig) {
    this.defaultAction = config.defaultAction ?? "api_call";
    this.allowedNetworks = config.allowedNetworks ?? [ALGORAND_CAIP2_GLOB];
    this.verifySettlement = config.verifySettlement;
  }

  parseWebhook(_rawBody: Buffer | string, headers: HeaderMap): ParseWebhookResult {
    try {
      const header =
        getHeader(headers, "x-payment-response") ?? getHeader(headers, "payment-response");
      if (!header) {
        return {
          ok: false,
          ignored: false,
          code: "MISSING_SIGNATURE",
          reason: "Missing X-PAYMENT-RESPONSE header",
        };
      }

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<
          string,
          unknown
        >;
      } catch {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_JSON",
          reason: "x402 response header is not valid base64 JSON",
        };
      }

      const network = typeof payload.network === "string" ? payload.network : "";
      if (!matchesAlgorandNetwork(network, this.allowedNetworks)) {
        return {
          ok: false,
          ignored: true,
          code: "UNSUPPORTED_NETWORK",
          reason: `x402 network "${network}" does not match allowed Algorand pattern`,
        };
      }

      if (!this.verifySettlement(payload)) {
        return {
          ok: false,
          ignored: false,
          code: "UNVERIFIED_SETTLEMENT",
          reason: "x402 settlement verification failed",
        };
      }

      const txId = typeof payload.transaction === "string" ? payload.transaction : "";
      const amountMinor = typeof payload.amount_minor === "number" ? payload.amount_minor : NaN;
      const currency = typeof payload.currency === "string" ? payload.currency : "USD";
      const action =
        typeof payload.action === "string" && payload.action.length > 0
          ? payload.action
          : this.defaultAction;

      const event = validatePaymentEvent({
        provider: "x402",
        payment_id: txId,
        amount_minor: amountMinor,
        currency: currency.toUpperCase(),
        action,
      });

      return { ok: true, event };
    } catch (err) {
      return {
        ok: false,
        ignored: false,
        code: "PARSE_ERROR",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export type X402SettlementKind = "SETTLEMENT_PENDING" | "SETTLED" | "FAILED" | "UNKNOWN";

export interface X402SettlementResult {
  kind: X402SettlementKind;
  paymentState: PaymentState;
  /** Always `false` when settlement is pending or ambiguous so callers never double-charge. */
  duplicatePaymentAllowed: false;
  shouldInitiateNewPayment: boolean;
  txHash?: string;
  network?: string;
  error?: string;
  raw: Record<string, unknown>;
}

export interface X402EvidenceSnapshot {
  headers: Record<string, string>;
  body: unknown;
}

const AUTHORITATIVE_X402_HEADERS = [
  "x-payment-response",
  "payment-response",
  "payment-required",
  "x-payment",
  "payment-signature",
  "idempotency-key",
  "x-request-id",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normStatus(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Detects `@x402/core >= 2.24.0` / `@x402/evm >= 2.23.0` native `settlement_pending`
 * response shapes so callers enter reconciliation instead of initiating duplicate payments.
 */
export function isSettlementPendingResponse(payload: unknown): boolean {
  const rec = asRecord(payload);
  if (!rec) return false;
  if (rec.success === true && normStatus(rec.status) === "settled") return false;

  if (rec.settlementPending === true || rec.settlement_pending === true) {
    return true;
  }

  const directStatuses = [
    normStatus(rec.status),
    normStatus(rec.state),
    normStatus(rec.error),
    normStatus(rec.errorReason),
    normStatus(rec.code),
  ];
  if (directStatuses.includes("settlement_pending")) {
    return true;
  }

  const nested = asRecord(rec.settlement);
  if (nested) {
    const nestedStatus = normStatus(nested.status ?? nested.state);
    if (nestedStatus === "pending" || nestedStatus === "settlement_pending") {
      return true;
    }
  }

  return false;
}

/**
 * Normalize an x402 facilitator settlement response into an orthogonal `PaymentState`
 * with explicit anti-double-payment flags.
 */
export function parseX402SettlementResult(payload: unknown): X402SettlementResult {
  const rec = asRecord(payload);
  if (!rec) {
    return {
      kind: "UNKNOWN",
      paymentState: "UNKNOWN",
      duplicatePaymentAllowed: false,
      shouldInitiateNewPayment: false,
      raw: {},
    };
  }

  const txHash =
    typeof rec.transaction === "string" && rec.transaction.length > 0
      ? rec.transaction
      : typeof rec.txHash === "string" && rec.txHash.length > 0
        ? rec.txHash
        : undefined;
  const network = typeof rec.network === "string" && rec.network.length > 0 ? rec.network : undefined;
  const error =
    typeof rec.error === "string"
      ? rec.error
      : typeof rec.errorReason === "string"
        ? rec.errorReason
        : undefined;

  if (isSettlementPendingResponse(rec)) {
    return {
      kind: "SETTLEMENT_PENDING",
      paymentState: "SETTLEMENT_PENDING",
      duplicatePaymentAllowed: false,
      shouldInitiateNewPayment: false,
      txHash,
      network,
      error,
      raw: rec,
    };
  }

  const status = normStatus(rec.status ?? rec.state);
  if (rec.success === true || status === "settled" || status === "confirmed") {
    return {
      kind: "SETTLED",
      paymentState: "SETTLED",
      duplicatePaymentAllowed: false,
      shouldInitiateNewPayment: false,
      txHash,
      network,
      raw: rec,
    };
  }

  if (rec.success === false && (status === "failed" || status === "rejected" || status === "invalid")) {
    return {
      kind: "FAILED",
      paymentState: "FAILED",
      duplicatePaymentAllowed: false,
      shouldInitiateNewPayment: false,
      txHash,
      network,
      error,
      raw: rec,
    };
  }

  return {
    kind: "UNKNOWN",
    paymentState: "UNKNOWN",
    duplicatePaymentAllowed: false,
    shouldInitiateNewPayment: false,
    txHash,
    network,
    error,
    raw: rec,
  };
}

/**
 * Compute canonical payment-terms fingerprint for an x402 resource request.
 */
export function buildX402PaymentTermsFingerprint(terms: PaymentTermsInput): string {
  return computePaymentTermsFingerprint(terms);
}

/**
 * Capture an authoritative x402 facilitator evidence snapshot and its deterministic SHA-256 hex.
 */
export function buildX402EvidenceSnapshot(
  headers: HeaderMap,
  body: unknown,
): { snapshot: X402EvidenceSnapshot; sha256_hex: string } {
  const capturedHeaders: Record<string, string> = {};
  for (const name of AUTHORITATIVE_X402_HEADERS) {
    const val = getHeader(headers, name);
    if (val !== undefined) {
      capturedHeaders[name] = val;
    }
  }

  let normalizedBody: unknown = body;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(body)) {
    const text = body.toString("utf8");
    try {
      normalizedBody = JSON.parse(text);
    } catch {
      normalizedBody = text;
    }
  } else if (typeof body === "string") {
    try {
      normalizedBody = JSON.parse(body);
    } catch {
      normalizedBody = body;
    }
  }

  const snapshot: X402EvidenceSnapshot = {
    headers: capturedHeaders,
    body: normalizedBody ?? null,
  };
  return {
    snapshot,
    sha256_hex: canonicalJsonHash(snapshot),
  };
}

export {
  DEFAULT_TESTNET_FACILITATOR_URL,
  TESTNET_USDC_ASA_ID,
  X402FacilitatorClient,
  type X402FacilitatorClientConfig,
  type X402FacilitatorSettleOutput,
  type X402FacilitatorVerifyResult,
  type X402PaymentRequirements,
} from "../x402/facilitatorClient.js";
