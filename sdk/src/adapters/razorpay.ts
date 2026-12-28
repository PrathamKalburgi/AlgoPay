/**
 * AlgoPay Oracle SDK — Razorpay Adapter v2 (exact minor units, server-bound metadata).
 */

import crypto from "node:crypto";
import { bytesToHex, hexToBytes, utf8ByteLength } from "../bytes.js";
import { hashPaymentProvenance, type PaymentProvenance } from "../authContext.js";
import { ConfigError, ProviderAuthError } from "../errors.js";
import type { OrderStore } from "../stores/types.js";
import {
  CONTROL_CHAR_RE,
  CURRENCY_RE,
  MAX_ACTION_BYTES,
  validatePaymentEvent,
  type PaymentEventV2,
} from "../validate.js";
import {
  getHeader,
  type HeaderMap,
  type ParseWebhookResult,
  type PaymentAdapter,
  type PaymentStatusLookupResult,
  type StatusLookupAdapter,
} from "./types.js";

const HEX_RE = /^[0-9a-f]+$/i;

export interface RazorpayAdapterConfig {
  keyId?: string;
  keySecret: string;
  webhookSecret?: string;
  orderStore?: OrderStore;
  defaultAction?: string;
  fetchImpl?: typeof fetch;
}

export interface CreateRazorpayOrderInput {
  amount_minor: number;
  currency?: string;
  action?: string;
  metadata_hash?: Uint8Array;
  receipt?: string;
}

export interface CreatedRazorpayOrder {
  order_id: string;
  amount_minor: number;
  currency: string;
  action: string;
  metadata_hash_hex: string;
  key_id: string;
}

export class RazorpayAdapter implements PaymentAdapter, StatusLookupAdapter {
  public readonly provider = "razorpay";

  private readonly keyId?: string;
  private readonly keySecret: string;
  private readonly webhookSecret: string;
  private readonly orderStore?: OrderStore;
  private readonly defaultAction: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: RazorpayAdapterConfig) {
    if (!config.keySecret) {
      throw new ConfigError("RazorpayAdapter: keySecret is required");
    }
    this.keyId = config.keyId;
    this.keySecret = config.keySecret;
    this.webhookSecret = config.webhookSecret ?? config.keySecret;
    this.orderStore = config.orderStore;
    this.defaultAction = config.defaultAction ?? "unlock";
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  /**
   * Verify and normalize a Razorpay webhook (`payment.captured`). Never throws!
   * Preserves exact integer minor units (`p.amount` — NO `/ 100` rounding!).
   */
  parseWebhook(rawBody: Buffer | string, headers: HeaderMap): ParseWebhookResult {
    try {
      const signature = getHeader(headers, "x-razorpay-signature");
      if (!signature) {
        return {
          ok: false,
          ignored: false,
          code: "MISSING_SIGNATURE",
          reason: "Missing X-Razorpay-Signature header",
        };
      }
      if (!HEX_RE.test(signature) || signature.length % 2 !== 0) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Signature is not valid even-length hex",
        };
      }

      const expected = crypto.createHmac("sha256", this.webhookSecret).update(rawBody).digest();
      const received = Buffer.from(signature, "hex");
      if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Razorpay webhook HMAC mismatch",
        };
      }

      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_JSON",
          reason: "Webhook body is not valid JSON",
        };
      }

      if (body.event !== "payment.captured") {
        return {
          ok: false,
          ignored: true,
          code: "IGNORED_EVENT",
          reason: `Ignoring event "${String(body.event)}"`,
        };
      }

      const entity = (
        body.payload as { payment?: { entity?: Record<string, unknown> } } | undefined
      )?.payment?.entity;
      if (!entity || typeof entity.id !== "string" || typeof entity.amount !== "number") {
        return {
          ok: false,
          ignored: false,
          code: "MALFORMED_PAYLOAD",
          reason: "Missing payment entity id or amount",
        };
      }
      if (entity.status !== undefined && entity.status !== "captured") {
        return {
          ok: false,
          ignored: true,
          code: "IGNORED_STATUS",
          reason: `Ignoring Razorpay payment status "${String(entity.status)}" (expected "captured")`,
        };
      }

      const notes = (entity.notes ?? {}) as Record<string, unknown>;
      const action =
        typeof notes.action === "string" && notes.action.length > 0
          ? notes.action
          : this.defaultAction;

      let metadataHash: Uint8Array | undefined;
      if (
        notes.metadata_hash !== undefined &&
        notes.metadata_hash !== null &&
        notes.metadata_hash !== ""
      ) {
        if (
          typeof notes.metadata_hash !== "string" ||
          !HEX_RE.test(notes.metadata_hash) ||
          notes.metadata_hash.length !== 64
        ) {
          return {
            ok: false,
            ignored: false,
            code: "MALFORMED_PAYLOAD",
            reason: "notes.metadata_hash must be a 64-character hex string",
          };
        }
        metadataHash = hexToBytes(notes.metadata_hash);
      }

      const event = validatePaymentEvent({
        provider: "razorpay",
        payment_id: entity.id,
        amount_minor: entity.amount,
        currency: typeof entity.currency === "string" ? entity.currency : "INR",
        action,
        metadata_hash: metadataHash,
      });

      const evidenceDigest = bytesToHex(crypto.createHash("sha256").update(rawBody).digest());
      const provenance: PaymentProvenance = {
        source: "razorpay",
        verification_method: "webhook_hmac",
        verifier_id: "razorpay:webhook-v1",
        source_reference: entity.id,
        evidence_digest: evidenceDigest,
        settlement_certainty: "final",
        raw_status: typeof entity.status === "string" ? entity.status : "captured",
        observed_at:
          typeof entity.created_at === "number"
            ? entity.created_at
            : Math.floor(Date.now() / 1000),
      };
      const orderId = typeof entity.order_id === "string" ? entity.order_id : undefined;

      return { ok: true, event, provenance, order_id: orderId };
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
   * Verify a Razorpay client checkout callback.
   * - Enforces `/^[0-9a-f]+$/i` + even-length hex check (Phase 0 carryover).
   * - Resolves authoritative `amount_minor`, `currency`, `action`, and `metadata_hash`
   *   strictly from `orderStore.consume(orderId)` (ignores client overrides).
   */
  async parseClientPayment(input: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    action?: string;
    metadata_hash?: Uint8Array;
  }): Promise<PaymentEventV2> {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = input;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new ProviderAuthError("razorpay", "missing required payment fields");
    }
    if (!HEX_RE.test(razorpay_signature) || razorpay_signature.length % 2 !== 0) {
      throw new ProviderAuthError("razorpay", "signature is not valid even-length hex");
    }

    const expected = crypto
      .createHmac("sha256", this.keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest();
    const received = Buffer.from(razorpay_signature, "hex");
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
      throw new ProviderAuthError("razorpay", "payment signature mismatch");
    }

    if (!this.orderStore) {
      throw new ConfigError(
        "RazorpayAdapter: orderStore is required for parseClientPayment — amount_minor cannot be trusted from client",
      );
    }

    const record = await this.orderStore.consume(razorpay_order_id);
    if (!record) {
      throw new ProviderAuthError(
        "razorpay",
        `order "${razorpay_order_id}" not found or already used — call createOrder first`,
      );
    }

    const metadataHash = record.metadata_hash_hex
      ? hexToBytes(record.metadata_hash_hex)
      : new Uint8Array(32);

    return validatePaymentEvent({
      provider: "razorpay",
      payment_id: razorpay_payment_id,
      amount_minor: record.amount_minor,
      currency: record.currency,
      action: record.action || this.defaultAction,
      metadata_hash: metadataHash,
    });
  }

  /**
   * Create a Razorpay order forwarding exact `amount_minor` (NO `* 100`!).
   * Locks `{ amount_minor, currency, action, metadata_hash_hex }` in both `orderStore` and Razorpay `notes`.
   */
  async createOrder(input: CreateRazorpayOrderInput): Promise<CreatedRazorpayOrder> {
    if (!this.keyId) {
      throw new ConfigError("RazorpayAdapter: keyId is required for createOrder");
    }
    if (!Number.isSafeInteger(input.amount_minor) || input.amount_minor <= 0) {
      throw new ConfigError("RazorpayAdapter: amount_minor must be a positive safe integer");
    }

    const currency = (input.currency ?? "INR").toUpperCase();
    if (!CURRENCY_RE.test(currency)) {
      throw new ConfigError(
        `RazorpayAdapter: currency must be a 3-letter ISO-4217 code (got "${currency}")`,
      );
    }
    const action = input.action ?? this.defaultAction;
    if (typeof action !== "string" || action.length === 0) {
      throw new ConfigError("RazorpayAdapter: action must be a non-empty string");
    }
    if (action === "*") {
      throw new ConfigError('RazorpayAdapter: action "*" is reserved');
    }
    if (CONTROL_CHAR_RE.test(action)) {
      throw new ConfigError("RazorpayAdapter: action must not contain control characters");
    }
    if (utf8ByteLength(action) > MAX_ACTION_BYTES) {
      throw new ConfigError(`RazorpayAdapter: action must be <= ${MAX_ACTION_BYTES} UTF-8 bytes`);
    }

    const metadataHash = input.metadata_hash ?? new Uint8Array(32);
    if (metadataHash.byteLength !== 32) {
      throw new ConfigError("RazorpayAdapter: metadata_hash must be 32 bytes");
    }
    const metadataHashHex = bytesToHex(metadataHash);

    const payload = {
      amount: input.amount_minor,
      currency,
      receipt: input.receipt ?? `algopay_${Date.now()}`,
      notes: {
        action,
        metadata_hash: metadataHashHex,
      },
    };

    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64");
    const res = await this.fetchImpl("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify(payload),
    });

    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok || typeof data.id !== "string") {
      throw new ProviderAuthError("razorpay", `order creation failed: ${JSON.stringify(data)}`);
    }

    if (this.orderStore) {
      await this.orderStore.set(data.id, {
        amount_minor: input.amount_minor,
        currency,
        action,
        metadata_hash_hex: metadataHashHex,
      });
    }

    return {
      order_id: data.id,
      amount_minor: input.amount_minor,
      currency,
      action,
      metadata_hash_hex: metadataHashHex,
      key_id: this.keyId,
    };
  }

  /**
   * Read-only payment status lookup via Razorpay REST API (`GET /v1/payments/:id`).
   * Never initiates a charge or capture.
   */
  async getPaymentStatus(paymentId: string): Promise<PaymentStatusLookupResult> {
    if (!this.keyId) {
      return {
        status: "UNKNOWN",
        source: "razorpay-api",
        source_event_id: `razorpay:${paymentId}:no_key_id`,
        raw: { error: "Razorpay keyId is not configured" },
      };
    }
    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64");
    const res = await this.fetchImpl(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
      {
        method: "GET",
        headers: { Authorization: `Basic ${auth}` },
      },
    );
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      return {
        status: "UNKNOWN",
        source: "razorpay-api",
        source_event_id: `razorpay:${paymentId}:http_${res.status}`,
        raw: { http_status: res.status },
      };
    }
    const rawStatus = typeof data.status === "string" ? data.status.toLowerCase() : "unknown";
    const status =
      rawStatus === "captured"
        ? "SETTLED"
        : rawStatus === "failed"
          ? "FAILED"
          : rawStatus === "authorized" || rawStatus === "created" || rawStatus === "pending"
            ? "PENDING"
            : "UNKNOWN";
    const evidenceDigest = bytesToHex(
      crypto.createHash("sha256").update(JSON.stringify(data)).digest(),
    );
    const provenance: PaymentProvenance = {
      source: "razorpay",
      verification_method: "provider_api_lookup",
      verifier_id: "razorpay:api-v1",
      source_reference: paymentId,
      evidence_digest: evidenceDigest,
      settlement_certainty: status === "SETTLED" ? "final" : "pending",
      raw_status: rawStatus,
      observed_at: Math.floor(Date.now() / 1000),
    };
    return {
      status,
      source: "razorpay-api",
      source_event_id: `razorpay:${paymentId}:${rawStatus}:${hashPaymentProvenance(provenance).slice(0, 12)}`,
      provenance,
      raw: {
        id: data.id,
        order_id: data.order_id,
        status: rawStatus,
        amount: data.amount,
        currency: data.currency,
        method: data.method,
      },
    };
  }
}
