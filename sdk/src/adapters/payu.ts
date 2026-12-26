/**
 * AlgoPay Oracle SDK — PayU Adapter (SHA-512 reverse hash verification, never-throw).
 */

import crypto from "node:crypto";
import { ConfigError } from "../errors.js";
import { validatePaymentEvent } from "../validate.js";
import {
  decimalToMinorUnits,
  type HeaderMap,
  type ParseWebhookResult,
  type PaymentAdapter,
} from "./types.js";

const HEX_RE = /^[0-9a-f]+$/i;

export interface PayUAdapterConfig {
  merchantKey: string;
  salt: string;
  defaultAction?: string;
  defaultCurrency?: string;
}

export class PayUAdapter implements PaymentAdapter {
  public readonly provider = "payu";

  private readonly merchantKey: string;
  private readonly salt: string;
  private readonly defaultAction: string;
  private readonly defaultCurrency: string;

  constructor(config: PayUAdapterConfig) {
    if (!config.merchantKey || !config.salt) {
      throw new ConfigError("PayUAdapter: merchantKey and salt are required");
    }
    this.merchantKey = config.merchantKey;
    this.salt = config.salt;
    this.defaultAction = config.defaultAction ?? "unlock";
    this.defaultCurrency = (config.defaultCurrency ?? "INR").toUpperCase();
  }

  parseWebhook(rawBody: Buffer | string, _headers: HeaderMap): ParseWebhookResult {
    try {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_JSON",
          reason: "PayU webhook body is not valid JSON",
        };
      }

      const providedHash = typeof body.hash === "string" ? body.hash : "";
      if (!providedHash || !HEX_RE.test(providedHash) || providedHash.length % 2 !== 0) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Missing or non-hex PayU hash",
        };
      }

      const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
      const status = str("status");
      const reverseParts = [
        this.salt,
        status,
        "",
        "",
        "",
        "",
        "",
        str("udf5"),
        str("udf4"),
        str("udf3"),
        str("udf2"),
        str("udf1"),
        str("email"),
        str("firstname"),
        str("productinfo"),
        str("amount"),
        str("txnid"),
        this.merchantKey,
      ];
      const expected = crypto.createHash("sha512").update(reverseParts.join("|")).digest();
      const received = Buffer.from(providedHash, "hex");
      if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "PayU SHA-512 reverse hash mismatch",
        };
      }

      if (status.toLowerCase() !== "success") {
        return {
          ok: false,
          ignored: true,
          code: "IGNORED_EVENT",
          reason: `Ignoring PayU status "${status}"`,
        };
      }

      const currency = (str("udf2") || this.defaultCurrency).toUpperCase();
      const action = str("udf1") || this.defaultAction;
      const amountMinor = decimalToMinorUnits(str("amount"), currency);

      const event = validatePaymentEvent({
        provider: "payu",
        payment_id: str("txnid"),
        amount_minor: amountMinor,
        currency,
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
