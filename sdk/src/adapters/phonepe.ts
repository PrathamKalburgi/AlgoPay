/**
 * AlgoPay Oracle SDK — PhonePe Adapter (SHA-256 `X-VERIFY` header, never-throw).
 */

import crypto from "node:crypto";
import { ConfigError } from "../errors.js";
import { validatePaymentEvent } from "../validate.js";
import { getHeader, type HeaderMap, type ParseWebhookResult, type PaymentAdapter } from "./types.js";

const HEX_RE = /^[0-9a-f]+$/i;

export interface PhonePeAdapterConfig {
  saltKey: string;
  saltIndex: string | number;
  defaultAction?: string;
}

export class PhonePeAdapter implements PaymentAdapter {
  public readonly provider = "phonepe";

  private readonly saltKey: string;
  private readonly saltIndex: string;
  private readonly defaultAction: string;

  constructor(config: PhonePeAdapterConfig) {
    if (!config.saltKey || config.saltIndex === undefined || config.saltIndex === "") {
      throw new ConfigError("PhonePeAdapter: saltKey and saltIndex are required");
    }
    this.saltKey = config.saltKey;
    this.saltIndex = String(config.saltIndex);
    this.defaultAction = config.defaultAction ?? "unlock";
  }

  parseWebhook(rawBody: Buffer | string, headers: HeaderMap): ParseWebhookResult {
    try {
      const xVerify = getHeader(headers, "x-verify");
      if (!xVerify) {
        return {
          ok: false,
          ignored: false,
          code: "MISSING_SIGNATURE",
          reason: "Missing X-VERIFY header",
        };
      }

      const [sigHex, idx] = xVerify.split("###");
      if (!sigHex || !HEX_RE.test(sigHex) || sigHex.length % 2 !== 0 || idx !== this.saltIndex) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Malformed X-VERIFY header or saltIndex mismatch",
        };
      }

      let outer: Record<string, unknown>;
      try {
        outer = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_JSON",
          reason: "PhonePe webhook body is not valid JSON",
        };
      }

      const responseB64 = typeof outer.response === "string" ? outer.response : "";
      if (!responseB64) {
        return {
          ok: false,
          ignored: false,
          code: "MALFORMED_PAYLOAD",
          reason: "Missing base64 response field",
        };
      }

      const expected = crypto.createHash("sha256").update(responseB64 + this.saltKey).digest();
      const received = Buffer.from(sigHex, "hex");
      if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "PhonePe X-VERIFY SHA-256 mismatch",
        };
      }

      const inner = JSON.parse(Buffer.from(responseB64, "base64").toString("utf8")) as {
        success?: boolean;
        code?: string;
        data?: Record<string, unknown>;
      };
      if (!inner.success || inner.code !== "PAYMENT_SUCCESS") {
        return {
          ok: false,
          ignored: true,
          code: "IGNORED_EVENT",
          reason: `Ignoring PhonePe code "${String(inner.code)}"`,
        };
      }

      const data = inner.data ?? {};
      const paymentId = typeof data.transactionId === "string" ? data.transactionId : "";
      const amountMinor = typeof data.amount === "number" ? data.amount : NaN;
      const event = validatePaymentEvent({
        provider: "phonepe",
        payment_id: paymentId,
        amount_minor: amountMinor,
        currency: "INR",
        action: this.defaultAction,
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
