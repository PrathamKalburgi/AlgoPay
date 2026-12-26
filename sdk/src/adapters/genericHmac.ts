/**
 * AlgoPay Oracle SDK — GenericHmacAdapter (configurable header, algo, prefix, extractor).
 */

import crypto from "node:crypto";
import { ConfigError } from "../errors.js";
import { validatePaymentEvent, type PaymentEventV2Input } from "../validate.js";
import { getHeader, type HeaderMap, type ParseWebhookResult, type PaymentAdapter } from "./types.js";

const HEX_RE = /^[0-9a-f]+$/i;

export interface GenericHmacAdapterConfig {
  provider: string;
  secret: string;
  signatureHeader: string;
  signaturePrefix?: string;
  algorithm?: "sha256" | "sha512";
  extractEvent: (body: unknown) => PaymentEventV2Input | null;
}

export class GenericHmacAdapter implements PaymentAdapter {
  public readonly provider: string;

  private readonly secret: string;
  private readonly signatureHeader: string;
  private readonly signaturePrefix: string;
  private readonly algorithm: "sha256" | "sha512";
  private readonly extractEvent: (body: unknown) => PaymentEventV2Input | null;

  constructor(config: GenericHmacAdapterConfig) {
    if (!config.provider || !config.secret || !config.signatureHeader) {
      throw new ConfigError("GenericHmacAdapter: provider, secret, and signatureHeader are required");
    }
    if (typeof config.extractEvent !== "function") {
      throw new ConfigError("GenericHmacAdapter: extractEvent callback is required");
    }
    this.provider = config.provider;
    this.secret = config.secret;
    this.signatureHeader = config.signatureHeader;
    this.signaturePrefix = config.signaturePrefix ?? "";
    this.algorithm = config.algorithm ?? "sha256";
    this.extractEvent = config.extractEvent;
  }

  parseWebhook(rawBody: Buffer | string, headers: HeaderMap): ParseWebhookResult {
    try {
      const headerVal = getHeader(headers, this.signatureHeader);
      if (!headerVal) {
        return {
          ok: false,
          ignored: false,
          code: "MISSING_SIGNATURE",
          reason: `Missing ${this.signatureHeader} header`,
        };
      }

      if (this.signaturePrefix && !headerVal.startsWith(this.signaturePrefix)) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: `Signature header missing expected prefix "${this.signaturePrefix}"`,
        };
      }

      const hexSig = this.signaturePrefix
        ? headerVal.slice(this.signaturePrefix.length)
        : headerVal;
      if (!HEX_RE.test(hexSig) || hexSig.length % 2 !== 0) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: "Signature is not valid even-length hex",
        };
      }

      const expected = crypto.createHmac(this.algorithm, this.secret).update(rawBody).digest();
      const received = Buffer.from(hexSig, "hex");
      if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_SIGNATURE",
          reason: `${this.provider} HMAC signature mismatch`,
        };
      }

      let body: unknown;
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return {
          ok: false,
          ignored: false,
          code: "INVALID_JSON",
          reason: "Webhook body is not valid JSON",
        };
      }

      const extracted = this.extractEvent(body);
      if (!extracted) {
        return {
          ok: false,
          ignored: true,
          code: "IGNORED_EVENT",
          reason: "Extractor returned null for this webhook event",
        };
      }

      const event = validatePaymentEvent({
        ...extracted,
        provider: extracted.provider ?? this.provider,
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
