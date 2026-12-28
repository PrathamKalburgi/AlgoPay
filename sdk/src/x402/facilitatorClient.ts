/**
 * Real HTTP x402 Facilitator Client (`/verify` + `/settle`).
 *
 * Strictly separated from demo/simulation routes. Never accepts header presence
 * or client-supplied simulation flags as settlement proof.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import {
  loadX402AlgorandNetworks,
  matchesAlgorandNetwork,
  parseX402SettlementResult,
  type X402SettlementResult,
} from "../adapters/x402.js";
import { bytesToHex, utf8Encode } from "../bytes.js";
import type { PaymentProvenance } from "../authContext.js";
import { ConfigError } from "../errors.js";

export const DEFAULT_TESTNET_FACILITATOR_URL = "https://facilitator.goplausible.xyz" as const;
export const TESTNET_USDC_ASA_ID = 10458941 as const;

export interface X402PaymentRequirements {
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amount: string;
  resource?: string;
  maxTimeoutSeconds?: number;
}

export interface X402FacilitatorVerifyResult {
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
  raw: Record<string, unknown>;
}

export interface X402FacilitatorSettleOutput {
  settlement: X402SettlementResult;
  provenance: PaymentProvenance;
}

export interface X402FacilitatorClientConfig {
  /** Base facilitator URL (defaults to `DEFAULT_TESTNET_FACILITATOR_URL`). */
  facilitatorUrl?: string;
  /** Allowed CAIP-2 network patterns (defaults to dynamic `@x402/avm` or `"algorand:*"`). */
  allowedNetworks?: readonly string[];
  /** Request timeout in ms (defaults to 15_000). */
  timeoutMs?: number;
  /** Optional custom fetch implementation for deterministic tests. */
  fetchImpl?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export class X402FacilitatorClient {
  public readonly facilitatorUrl: string;
  private readonly allowedNetworks?: readonly string[];
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: X402FacilitatorClientConfig = {}) {
    const base = (config.facilitatorUrl ?? DEFAULT_TESTNET_FACILITATOR_URL).trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) {
      throw new ConfigError(`X402FacilitatorClient: invalid facilitatorUrl "${base}"`);
    }
    this.facilitatorUrl = base;
    this.allowedNetworks = config.allowedNetworks;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  private async getAllowedNetworks(): Promise<readonly string[]> {
    if (this.allowedNetworks && this.allowedNetworks.length > 0) return this.allowedNetworks;
    return loadX402AlgorandNetworks();
  }

  private async postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.facilitatorUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = asRecord(JSON.parse(text));
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        return {
          success: false,
          isValid: false,
          status: res.status === 202 ? "settlement_pending" : "failed",
          error: parsed?.error ?? parsed?.invalidReason ?? `HTTP ${res.status}`,
          httpStatus: res.status,
          ...(parsed ?? {}),
        };
      }
      return parsed ?? { success: false, isValid: false, error: "non_json_response" };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Call facilitator `POST /verify` against exact server-side payment requirements.
   */
  async verify(
    paymentPayload: unknown,
    paymentRequirements: X402PaymentRequirements,
  ): Promise<X402FacilitatorVerifyResult> {
    const allowed = await this.getAllowedNetworks();
    if (!matchesAlgorandNetwork(paymentRequirements.network, allowed)) {
      return {
        isValid: false,
        invalidReason: `network "${paymentRequirements.network}" is not in allowed Algorand networks`,
        raw: {},
      };
    }

    const raw = await this.postJson("/verify", {
      paymentPayload,
      paymentRequirements,
    });
    const isValid = raw.isValid === true;
    return {
      isValid,
      payer: typeof raw.payer === "string" ? raw.payer : undefined,
      invalidReason:
        typeof raw.invalidReason === "string"
          ? raw.invalidReason
          : typeof raw.error === "string"
            ? raw.error
            : undefined,
      raw,
    };
  }

  /**
   * Call facilitator `POST /settle` and normalize into `X402SettlementResult` + `PaymentProvenance`.
   */
  async settle(
    paymentPayload: unknown,
    paymentRequirements: X402PaymentRequirements,
  ): Promise<X402FacilitatorSettleOutput> {
    const raw = await this.postJson("/settle", {
      paymentPayload,
      paymentRequirements,
    });
    const settlement = parseX402SettlementResult(raw);
    const verifierHost = new URL(this.facilitatorUrl).host;
    const evidenceDigest = bytesToHex(sha256(utf8Encode(JSON.stringify(raw))));
    const provenance: PaymentProvenance = {
      source: "x402",
      verification_method: "x402_facilitator_settle",
      verifier_id: `x402:${verifierHost}`,
      source_reference: settlement.txHash ?? `pending:${evidenceDigest.slice(0, 16)}`,
      source_network: settlement.network ?? paymentRequirements.network,
      evidence_digest: evidenceDigest,
      settlement_certainty: settlement.kind === "SETTLED" ? "final" : "pending",
      raw_status: settlement.kind.toLowerCase(),
      observed_at: Math.floor(Date.now() / 1000),
    };
    return { settlement, provenance };
  }
}
