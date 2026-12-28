/**
 * AlgoPay SDK v2.2+ ESM Custom PaymentAdapter example.
 * Implement `parseWebhook(rawBody, headers)` and optionally `getPaymentStatus(paymentId)`.
 */
import { GenericHmacAdapter } from "@algopayoracle/oracle-sdk/adapters";

export const customAdapter = new GenericHmacAdapter({
  provider: "custom",
  secret: process.env.CUSTOM_WEBHOOK_SECRET ?? "replace_me",
  signatureHeader: "x-custom-signature",
  extractEvent(body) {
    if (!body || typeof body.id !== "string" || typeof body.amount_minor !== "number") {
      return null;
    }
    return {
      provider: "custom",
      payment_id: body.id,
      amount_minor: body.amount_minor,
      currency: typeof body.currency === "string" ? body.currency : "USD",
      action: typeof body.action === "string" ? body.action : "unlock",
    };
  },
});
