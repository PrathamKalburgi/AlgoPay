/**
 * AlgoPay Oracle SDK — x402 Adapter (dedicated subpath `@algopayoracle/oracle-sdk/adapters/x402`).
 *
 * CAIP-2 rule (Spec §3): NEVER hardcode Algorand CAIP-2 strings.
 * Dynamically uses `ALGORAND_TESTNET_CAIP2` / `ALGORAND_MAINNET_CAIP2` from optional `@x402/avm`
 * when installed, or matches the `"algorand:*"` wildcard glob across 32-char & full genesis forms.
 */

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
