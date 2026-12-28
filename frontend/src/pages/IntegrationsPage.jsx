import CodeBlock from "../components/CodeBlock";

const READINESS_STAGES = [
  { key: "sdk", label: "SDK adapter available" },
  { key: "backend", label: "Backend integration configured" },
  { key: "testnet", label: "TestNet integration verified" },
  { key: "prod", label: "Production integration verified" },
];

const INTEGRATIONS = [
  {
    name: "Razorpay",
    summary: "Primary fiat/UPI integration",
    stages: {
      sdk: { label: "Available", tone: "ok" },
      backend: { label: "Wired (requires keys)", tone: "info" },
      testnet: { label: "Pending live E2E", tone: "warn" },
      prod: { label: "Not verified", tone: "" },
    },
    methods: "Webhook HMAC · Order Creation · Read-only Status Lookup",
    trust: "webhook_hmac / provider_api_lookup",
    desc: "Preserves exact paise minor units, enforces captured status in parseWebhook(), binds metadata_hash via orderStore, and supports GET /v1/payments/:id reconciliation.",
    pkg: "@algopayoracle/oracle-sdk/adapters",
    code: `import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";

const razorpay = new RazorpayAdapter({
  keyId: process.env.RAZORPAY_KEY_ID,
  keySecret: process.env.RAZORPAY_KEY_SECRET,
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  orderStore,
});

// Read-only reconciliation lookup (never creates a second charge)
const status = await razorpay.getPaymentStatus("pay_XXXXXXXX");`,
  },
  {
    name: "x402 Protocol",
    summary: "Alternative HTTP 402 rail",
    stages: {
      sdk: { label: "Available", tone: "ok" },
      backend: { label: "Opt-in route ready", tone: "info" },
      testnet: { label: "Mock-HTTP tested", tone: "warn" },
      prod: { label: "Not verified", tone: "" },
    },
    methods: "FacilitatorClient POST /verify & POST /settle · settlement_pending",
    trust: "x402_facilitator_settle",
    desc: "Distinct HTTP 402 protocol integration defaulting to https://facilitator.goplausible.xyz on TestNet (USDC ASA 10458941). Never treats header presence as settlement proof. Do not treat TestNet facilitator wiring as production readiness.",
    pkg: "@algopayoracle/oracle-sdk/adapters/x402",
    code: `import { X402FacilitatorClient } from "@algopayoracle/oracle-sdk/adapters/x402";

const facilitator = new X402FacilitatorClient({
  facilitatorUrl: process.env.X402_FACILITATOR_URL,
});

const verified = await facilitator.verify(payload, requirements);
if (!verified.isValid) throw new Error(verified.invalidReason);
const { settlement, provenance } = await facilitator.settle(payload, requirements);`,
  },
  {
    name: "Stripe",
    summary: "Card / global fiat rail",
    stages: {
      sdk: { label: "Available", tone: "ok" },
      backend: { label: "Webhook + lookup wired", tone: "info" },
      testnet: { label: "Not verified", tone: "" },
      prod: { label: "Not verified", tone: "" },
    },
    methods: "Webhook HMAC · Read-only PaymentIntent Lookup",
    trust: "webhook_hmac / provider_api_lookup",
    desc: "Timing-safe Stripe-Signature verification (no stripe runtime peerDep required), uses amount_received, and supports GET /v1/payment_intents/:id lookup when STRIPE_API_KEY is set.",
    pkg: "@algopayoracle/oracle-sdk/adapters",
    code: `import { StripeAdapter } from "@algopayoracle/oracle-sdk/adapters";

const stripe = new StripeAdapter({
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  apiKey: process.env.STRIPE_API_KEY,
});

const parsed = stripe.parseWebhook(req.rawBody, req.headers);`,
  },
  {
    name: "Custom Adapter",
    summary: "Bring your own payment source",
    stages: {
      sdk: { label: "Available", tone: "ok" },
      backend: { label: "User-configured", tone: "" },
      testnet: { label: "Integrator responsibility", tone: "" },
      prod: { label: "Integrator responsibility", tone: "" },
    },
    methods: "GenericHmacAdapter · Optional StatusLookupAdapter interface",
    trust: "Custom provenance verification_method",
    desc: "Connect any HMAC-signed payment source without modifying AlgoPay core. Implement parseWebhook() and optionally getPaymentStatus() for read-only reconciliation.",
    pkg: "@algopayoracle/oracle-sdk/adapters",
    code: `import { GenericHmacAdapter } from "@algopayoracle/oracle-sdk/adapters";

export const custom = new GenericHmacAdapter({
  provider: "custom",
  secret: process.env.CUSTOM_WEBHOOK_SECRET,
  signatureHeader: "x-custom-signature",
  extractEvent: (body) => ({
    provider: "custom",
    payment_id: body.id,
    amount_minor: body.amount_minor,
    currency: body.currency,
    action: body.action || "unlock",
  }),
});`,
  },
];

export default function IntegrationsPage() {
  return (
    <>
      <div className="ap-page-head">
        <div className="ap-container">
          <div className="ap-kicker">Integrations</div>
          <h1 className="ap-page-title">Capability-based payment adapters</h1>
          <p className="ap-page-lead">
            Keep your existing checkout and webhook stack. Statuses below explicitly separate SDK
            availability, backend wiring, TestNet verification, and production verification.
          </p>
        </div>
      </div>

      <section className="ap-section">
        <div className="ap-container" style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          {/* Honest 4-stage readiness matrix */}
          <div className="ap-table-wrap">
            <table className="ap-table">
              <caption>Integration readiness matrix (unit-tested adapters vs. live verified rails)</caption>
              <thead>
                <tr>
                  <th scope="col">Integration</th>
                  {READINESS_STAGES.map((st) => (
                    <th scope="col" key={st.key}>{st.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {INTEGRATIONS.map((item) => (
                  <tr key={item.name}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{item.name}</div>
                      <div style={{ fontSize: "0.78rem", color: "var(--ink-muted)" }}>{item.summary}</div>
                    </td>
                    {READINESS_STAGES.map((st) => {
                      const info = item.stages[st.key];
                      return (
                        <td key={st.key}>
                          <span className={`ap-badge ${info.tone ? `ap-badge--${info.tone}` : ""}`}>
                            {info.label}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {INTEGRATIONS.map((item) => (
            <div key={item.name} className="ap-card" style={{ padding: 24 }}>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 12,
                  marginBottom: 10,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <h2 style={{ fontSize: "1.25rem" }}>{item.name}</h2>
                  <span className="ap-badge">{item.summary}</span>
                </div>
                <code style={{ fontSize: "0.78rem" }}>{item.pkg}</code>
              </div>
              <p style={{ color: "var(--ink-secondary)", maxWidth: "72ch", marginBottom: 10 }}>
                {item.desc}
              </p>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: 16,
                  fontSize: "0.8125rem",
                  color: "var(--ink-muted)",
                  marginBottom: 16,
                }}
              >
                <span>
                  <strong style={{ color: "var(--ink)" }}>Capabilities:</strong> {item.methods}
                </span>
                <span>
                  <strong style={{ color: "var(--ink)" }}>Provenance:</strong>{" "}
                  <code>{item.trust}</code>
                </span>
              </div>
              <CodeBlock filename={`${item.name.toLowerCase().replace(/\s+/g, "-")}.js`} code={item.code} />
            </div>
          ))}

          <div className="ap-callout">
            Legacy PayU and PhonePe adapters remain in the repository for webhook parsing only and
            are intentionally outside the active integration roadmap until developer demand warrants
            expansion.
          </div>
        </div>
      </section>
    </>
  );
}
