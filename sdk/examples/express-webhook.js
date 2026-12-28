/**
 * AlgoPay SDK v2.2+ ESM Webhook Adapter example (Razorpay HMAC + StatusLookupAdapter).
 */
import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";
import { InMemoryOrderStore } from "@algopayoracle/oracle-sdk/stores";

const orderStore = new InMemoryOrderStore();
const razorpay = new RazorpayAdapter({
  keyId: process.env.RAZORPAY_KEY_ID,
  keySecret: process.env.RAZORPAY_KEY_SECRET ?? "demo_secret",
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "demo_wh_secret",
  orderStore,
});

export function handleRazorpayWebhook(rawBody, headers) {
  const result = razorpay.parseWebhook(rawBody, headers);
  if (!result.ok) {
    return { status: result.ignored ? 200 : 401, body: result };
  }
  // result.event contains normalized PaymentEventV2 (exact minor units)
  // result.provenance preserves verification_method="webhook_hmac", evidence_digest, raw_status
  return { status: 200, body: { event: result.event, provenance: result.provenance } };
}
