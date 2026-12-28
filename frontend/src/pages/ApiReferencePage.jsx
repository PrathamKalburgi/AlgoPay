import CodeBlock from "../components/CodeBlock";

const ENDPOINTS = [
  { method: "GET", path: "/health/live", auth: "Public", desc: "Liveness check returning network and demo_mode flag." },
  { method: "GET", path: "/health/ready", auth: "Public", desc: "Readiness checks for Postgres, Redis, algod, fee-payer balance, and MBR headroom." },
  { method: "POST", path: "/create-order", auth: "Public (set prices server-side!)", desc: "Create a server-bound Razorpay order with exact minor units and metadata_hash. Do not trust caller-supplied prices in production." },
  { method: "GET", path: "/orders/:orderId/status", auth: "SSE token", desc: "Check settlement status for an order created via /create-order." },
  { method: "GET", path: "/orders/:orderId/events", auth: "SSE token", desc: "Stream real-time settlement step events for an order (Server-Sent Events)." },
  { method: "POST", path: "/verify-payment", auth: "Public", desc: "Verify client checkout signature against orderStore, confirm provider capture, and enqueue idempotent settlement." },
  { method: "POST", path: "/webhook/:provider", auth: "HMAC", desc: "Raw-body HMAC webhook intake (razorpay, stripe, payu, phonepe, generic). Mirrors verified events to payment_cases + StatusReceipt v2." },
  { method: "POST", path: "/x402/v2/resource/:slug", auth: "x402", desc: "Real x402 resource endpoint backed by FacilitatorClient /verify + /settle (mounted when facilitator is configured)." },
  { method: "GET", path: "/cases", auth: "Read key (prod)", desc: "List payment cases with three-axis states. Requires READ_API_KEY unless PUBLIC_READ_ENABLED=true." },
  { method: "GET", path: "/cases/:caseId", auth: "Read key (prod)", desc: "Fetch summary for one payment case including tx_id and auth_context_hash." },
  { method: "GET", path: "/cases/:caseId/evidence", auth: "Read key (prod)", desc: "Export self-contained EvidenceBundle JSON for offline verification." },
  { method: "GET", path: "/cases/:caseId/events", auth: "Read key (prod)", desc: "Cursor-based SSE replay of append-only case evidence events." },
  { method: "POST", path: "/cases/:caseId/remedy", auth: "Operator", desc: "Append a compensating event (REFUND_CONFIRMED, PAYMENT_REVERSED, REMEDY_ISSUED). Requires operator session in production." },
  { method: "GET", path: "/dashboard/stats", auth: "Public", desc: "Live oracle contract flags, total_verified, oracle_count, network, and app_id." },
  { method: "GET", path: "/dashboard/transactions", auth: "Read key (prod)", desc: "Paginated settlement attestations with status/provider filters and explorer links." },
  { method: "GET", path: "/verify-proof/:txId", auth: "Public", desc: "Verify an Algorand transaction ID on-chain against PaymentVerifiedV2 ARC-28 logs." },
  { method: "POST", path: "/dashboard/verify-offchain", auth: "Public", desc: "Verify an APC-2 credential against the backend signer (supports Falcon-1024 and Hybrid)." },
];

export default function ApiReferencePage() {
  return (
    <>
      <div className="ap-page-head">
        <div className="ap-container">
          <div className="ap-kicker">API Reference</div>
          <h1 className="ap-page-title">REST endpoints &amp; response contracts</h1>
          <p className="ap-page-lead">
            Exact endpoints implemented in the AlgoPay backend service. Production deploys run with{" "}
            <code>DEMO_MODE=false</code>, unmounting <code>/demo/simulate/*</code> and returning{" "}
            <code>503</code> on legacy simulated routes.
          </p>
        </div>
      </div>

      <section className="ap-section">
        <div className="ap-container" style={{ display: "flex", flexDirection: "column", gap: 28 }}>
          <div className="ap-table-wrap">
            <table className="ap-table">
              <caption>Backend REST endpoints (base URL configured via VITE_API_URL)</caption>
              <thead>
                <tr>
                  <th scope="col">Method</th>
                  <th scope="col">Path</th>
                  <th scope="col">Auth</th>
                  <th scope="col">Description</th>
                </tr>
              </thead>
              <tbody>
                {ENDPOINTS.map((ep) => (
                  <tr key={`${ep.method} ${ep.path}`}>
                    <td>
                      <span
                        className={`ap-badge ${
                          ep.method === "GET" ? "ap-badge--info" : "ap-badge--ok"
                        }`}
                      >
                        {ep.method}
                      </span>
                    </td>
                    <td>
                      <code>{ep.path}</code>
                    </td>
                    <td>{ep.auth}</td>
                    <td style={{ color: "var(--ink-secondary)" }}>{ep.desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="ap-grid-2">
            <div>
              <h2 style={{ fontSize: "1.125rem", marginBottom: 10 }}>
                402 Payment Required (<code>POST /x402/v2/resource/:slug</code>)
              </h2>
              <CodeBlock
                filename="response 402"
                code={`HTTP/1.1 402 Payment Required
PAYMENT-REQUIRED: <base64({ accepts: [...] })>

{
  "error": "payment_required",
  "accepts": [{
    "scheme": "exact",
    "network": "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=",
    "asset": "10458941",
    "payTo": "<APP_OR_MERCHANT_ADDRESS>",
    "amount": "500000",
    "resource": "/x402/v2/resource/market-report"
  }]
}`}
              />
            </div>

            <div>
              <h2 style={{ fontSize: "1.125rem", marginBottom: 10 }}>
                Common Error Codes
              </h2>
              <CodeBlock
                filename="errors"
                code={`401  Invalid HMAC signature, missing operator token, or expired order
402  Missing/invalid x402 payment header or facilitator rejected settlement
404  Unknown case, provider, or unmounted /demo/simulate route (DEMO_MODE=false)
409  TERMS_MISMATCH (mutated amount/currency under existing Idempotency-Key)
429  Rate limit exceeded (trust proxy enabled behind reverse proxies)
503  Legacy simulated x402 disabled or unconfigured payment provider`}
              />
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
