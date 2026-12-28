/**
 * AlgoPay Oracle SDK — Stripe Adapter v2 (exact minor units, never-throw parseWebhook).
 */

import crypto from "node:crypto";
import { hexToBytes, bytesToHex } from "../bytes.js";
import { hashPaymentProvenance, type PaymentProvenance } from "../authContext.js";
import { ConfigError } from "../errors.js";
import { validatePaymentEvent } from "../validate.js";
import {
  getHeader,
  type HeaderMap,
  type ParseWebhookResult,
  type PaymentAdapter,
  type PaymentStatusLookupResult,
  type StatusLookupAdapter,
} from "./types.js";

const HEX_RE = /^[0-9a-f]+$/i;

export interface StripeAdapterConfig {
  webhookSecret: string;
  apiKey?: string;
  defaultAction?: string;
  toleranceSecs?: number;
  fetchImpl?: typeof fetch;
}

export class StripeAdapter implements PaymentAdapter, StatusLookupAdapter {
  public readonly provider = "stripe";

  private readonly webhookSecret: string;
  private readonly apiKey?: string;
  private readonly defaultAction: string;
  private readonly toleranceSecs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: StripeAdapterConfig) {
    if (!config.webhookSecret) {
      throw new ConfigError("StripeAdapter: webhookSecret is required");
    }
    this.webhookSecret = config.webhookSecret;
    this.apiKey = config.apiKey;
    this.defaultAction = config.defaultAction ?? "unlock";
    this.toleranceSecs = config.toleranceSecs ?? 300;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  /**
   * Verify `Stripe-Signature` (`t=...,v1=...`) via timing-safe HMAC-SHA256 without requiring
   * the optional `stripe` peer dependency at runtime. Never throws!
   */
  parseWebhook(rawBody: Buffer | string, headers: HeaderMap): ParseWebhookResult {
    try {
      const sigHeader = getHeader(headers, "stripe-signature");
      if (!sigHeader) {
        return {
          ok: false,
          ignored: false,
          code: "MISSING_SIGNATURE",
          reason: "Missing Stripe-Signature header",
        };
      }

      const parts = sigHeader.split(",").map((p) => p.trim());
      const tsPart = parts.find((p) => p.startsWith("t="))?.slice(2);
      const v1Sigs = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));

      if (!tsPart || !/^\d+$/.test(tsPart) || v1Sigs.length === 0) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Malformed Stripe-Signature header",
        };
      }

      const ts = Number(tsPart);
      const now = Math.floor(Date.now() / 1000);
      if (this.toleranceSecs > 0 && Math.abs(now - ts) > this.toleranceSecs) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Stripe webhook timestamp outside tolerance",
        };
      }

      const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
      const expected = crypto
        .createHmac("sha256", this.webhookSecret)
        .update(`${tsPart}.${rawText}`)
        .digest();

      const sigValid = v1Sigs.some((sig) => {
        if (!HEX_RE.test(sig) || sig.length % 2 !== 0) return false;
        const received = Buffer.from(sig, "hex");
        return expected.length === received.length && crypto.timingSafeEqual(expected, received);
      });

      if (!sigValid) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Stripe webhook signature mismatch",
        };
      }

      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_JSON",
          reason: "Webhook body is not valid JSON",
        };
      }

      if (evt.type !== "payment_intent.succeeded") {
        return {
          ok: false,
          ignored: true,
          code: "IGNORED_EVENT",
          reason: `Ignoring event "${String(evt.type)}"`,
        };
      }

      const intent = (evt.data as { object?: Record<string, unknown> } | undefined)?.object;
      if (!intent || typeof intent.id !== "string" || typeof intent.amount !== "number") {
        return {
          ok: false,
          ignored: false,
          code: "MALFORMED_PAYLOAD",
          reason: "Missing payment intent id or amount",
        };
      }

      const meta = (intent.metadata ?? {}) as Record<string, unknown>;
      const action =
        typeof meta.action === "string" && meta.action.length > 0
          ? meta.action
          : this.defaultAction;
      let metadataHash: Uint8Array | undefined;
      if (
        meta.metadata_hash !== undefined &&
        meta.metadata_hash !== null &&
        meta.metadata_hash !== ""
      ) {
        if (
          typeof meta.metadata_hash !== "string" ||
          !HEX_RE.test(meta.metadata_hash) ||
          meta.metadata_hash.length !== 64
        ) {
          return {
            ok: false,
            ignored: false,
            code: "MALFORMED_PAYLOAD",
            reason: "metadata.metadata_hash must be a 64-character hex string",
          };
        }
        metadataHash = hexToBytes(meta.metadata_hash);
      }

      const rawAmount =
        typeof intent.amount_received === "number" && intent.amount_received > 0
          ? intent.amount_received
          : intent.amount;
      if (typeof rawAmount !== "number" || !Number.isSafeInteger(rawAmount) || rawAmount <= 0) {
        return {
          ok: false,
          ignored: false,
          code: "MALFORMED_PAYLOAD",
          reason: "Missing positive payment intent amount_received",
        };
      }
      const event = validatePaymentEvent({
        provider: "stripe",
        payment_id: intent.id,
        amount_minor: rawAmount,
        currency: typeof intent.currency === "string" ? intent.currency.toUpperCase() : "USD",
        action,
        metadata_hash: metadataHash,
      });
      const evidenceDigest = bytesToHex(crypto.createHash("sha256").update(rawText).digest());
      const provenance: PaymentProvenance = {
        source: "stripe",
        verification_method: "webhook_hmac",
        verifier_id: "stripe:webhook-v1",
        source_reference: intent.id,
        evidence_digest: evidenceDigest,
        settlement_certainty: "final",
        raw_status: typeof intent.status === "string" ? intent.status : "succeeded",
        observed_at: typeof evt.created === "number" ? evt.created : Math.floor(Date.now() / 1000),
      };
      return { ok: true, event, provenance };
    } catch (err) {
      return {
        ok: false,
        ignored: false,
        code: "PARSE_ERROR",
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Read-only PaymentIntent status lookup via Stripe REST API (`GET /v1/payment_intents/:id`).
   */
  async getPaymentStatus(paymentIntentId: string): Promise<PaymentStatusLookupResult> {
    if (!this.apiKey) {
      return {
        status: "UNKNOWN",
        source: "stripe-api",
        source_event_id: `stripe:${paymentIntentId}:no_api_key`,
        raw: { error: "Stripe apiKey is not configured" },
      };
    }
    const res = await this.fetchImpl(
      `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${this.apiKey}` },
      },
    );
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      return {
        status: "UNKNOWN",
        source: "stripe-api",
        source_event_id: `stripe:${paymentIntentId}:http_${res.status}`,
        raw: { http_status: res.status },
      };
    }
    const rawStatus = typeof data.status === "string" ? data.status.toLowerCase() : "unknown";
    const status =
      rawStatus === "succeeded"
        ? "SETTLED"
        : rawStatus === "canceled" || rawStatus === "requires_payment_method"
          ? "FAILED"
          : rawStatus === "processing" || rawStatus === "requires_capture"
            ? "PENDING"
            : "UNKNOWN";
    const evidenceDigest = bytesToHex(
      crypto.createHash("sha256").update(JSON.stringify(data)).digest(),
    );
    const provenance: PaymentProvenance = {
      source: "stripe",
      verification_method: "provider_api_lookup",
      verifier_id: "stripe:api-v1",
      source_reference: paymentIntentId,
      evidence_digest: evidenceDigest,
      settlement_certainty: status === "SETTLED" ? "final" : "pending",
      raw_status: rawStatus,
      observed_at: Math.floor(Date.now() / 1000),
    };
    return {
      status,
      source: "stripe-api",
      source_event_id: `stripe:${paymentIntentId}:${rawStatus}:${hashPaymentProvenance(provenance).slice(0, 12)}`,
      provenance,
      raw: {
        id: data.id,
        status: rawStatus,
        amount_received: data.amount_received,
        currency: data.currency,
      },
    };
  }
}
