import { useState } from "react";
import CodeBlock from "../components/CodeBlock";

const DOC_SECTIONS = [
  { id: "quickstart", label: "Complete Quickstart" },
  { id: "schemas", label: "Request & Response Schemas" },
  { id: "errors", label: "Errors & Retry Semantics" },
  { id: "providers", label: "Provider Verification" },
  { id: "contract", label: "Consuming Contract" },
  { id: "deploy", label: "Env & Deployment" },
  { id: "architecture", label: "Architecture & Scoping" },
  { id: "security", label: "Security & Cryptography" },
];

export default function DocsPage() {
  const [section, setSection] = useState("quickstart");

  return (
    <>
      <div className="ap-page-head">
        <div className="ap-container">
          <div className="ap-kicker">Documentation</div>
          <h1 className="ap-page-title">Build with AlgoPay</h1>
          <p className="ap-page-lead">
            Practical guides, schemas, provider verification rules, consuming-contract code, and
            deployment configuration so you can reproduce the full Razorpay → Algorand flow.
          </p>
        </div>
      </div>

      <div className="ap-container ap-split-layout">
        <aside className="ap-sidebar" aria-label="Documentation sections">
          <div className="ap-sidebar-label">Guide</div>
          {DOC_SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="ap-sidebar-btn"
              aria-current={section === item.id ? "true" : undefined}
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </aside>

        <article className="ap-prose">
          {section === "quickstart" && (
            <>
              <h2>Integration Pattern (fill in env &amp; signer)</h2>
              <p>
                For an immediately runnable script with zero placeholders, run{" "}
                <code>node sdk/examples/quickstart.js</code>. Below is the full server-side
                pattern once your signer, RPC client, and provider keys are configured:
              </p>
              <CodeBlock
                filename="1. install & run bundled ESM example"
                code={`npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.3/algopayoracle-oracle-sdk-2.3.0.tgz

# Or from a clone of the repo:
node sdk/examples/quickstart.js`}
              />
              <h3>2. End-to-end scoped authorization flow (Razorpay)</h3>
              <CodeBlock
                filename="quickstart-scoped.mjs"
                code={`import {
  AlgoPayClient,
  FalconOracleSigner,
  computePaymentTermsFingerprint,
  hashAuthorizationContextHex,
  hashPaymentProvenance,
  hexToBytes,
} from "@algopayoracle/oracle-sdk";

const now = Math.floor(Date.now() / 1000);
const provenance = {
  source: "razorpay",
  verification_method: "webhook_hmac",
  verifier_id: "razorpay:webhook-v1",
  source_reference: "pay_Q9xK3example",
  evidence_digest: rawBodySha256Hex,
  settlement_certainty: "final",
  raw_status: "captured",
  observed_at: now,
};

const termsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/api/entitlement",
  amount_minor: 5000,
  currency: "INR",
  payTo: "app:782200127",
});

// Commit target_app_id + beneficiary into opaque 32B APC-2 metadata_hash
const authContextHashHex = hashAuthorizationContextHex({
  oracle_app_id: 782200127,
  genesis_hash: genesisHashB64,
  target_app_id: entitlementAppId, // 0 for off-chain-only apps
  beneficiary: buyerAlgoAddress,
  application_id: "app:entitlement-pass",
  action: "pass:access",
  currency: "INR",
  amount_minor: 5000,
  canonical_id: "razorpay:pay_Q9xK3example",
  payment_terms_fingerprint: termsFp,
  provenance_hash: hashPaymentProvenance(provenance),
  issued_at: now,
  expires_at: now + 600,
});

const result = await client.verifyAndCommit({
  provider: "razorpay",
  payment_id: "pay_Q9xK3example",
  amount_minor: 5000,
  currency: "INR",
  action: "pass:access",
  metadata_hash: hexToBytes(authContextHashHex),
});`}
              />
              <h3>3. Verify exported evidence offline or on-chain</h3>
              <CodeBlock
                filename="cli"
                code={`npx algopay verify-bundle evidence.json \\
  --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX> \\
  --on-chain --expected-app-id 782200127`}
              />
              <div className="ap-callout ap-callout--warn">
                Verification fails closed without <code>--expected-pubkey</code> (or{" "}
                <code>expectedOraclePublicKey</code>). Pass <code>--allow-untrusted-self-key</code>{" "}
                strictly for local debugging.
              </div>
            </>
          )}

          {section === "schemas" && (
            <>
              <h2>Request &amp; Response Schemas</h2>
              <h3>POST /create-order</h3>
              <CodeBlock
                filename="request -> response"
                code={`// Request
{
  "amount_minor": 5000,          // positive integer (paise for INR)
  "currency": "INR",             // 3-letter ISO-4217
  "action": "pass:access",       // non-empty, never "*"
  "metadata_hash": "<64-hex>"    // optional auth_context_hash
}

// Response 200
{
  "order_id": "order_Rzp123",
  "amount_minor": 5000,
  "currency": "INR",
  "key_id": "rzp_test_...",
  "sse_token": "<short-lived token>"
}`}
              />
              <h3>POST /verify-payment</h3>
              <CodeBlock
                filename="request -> response (202 queued / 200 already confirmed)"
                code={`// Request (client never supplies authoritative amount/action/metadata_hash)
{
  "razorpay_order_id": "order_Rzp123",
  "razorpay_payment_id": "pay_Rzp456",
  "razorpay_signature": "<even-length hex HMAC>"
}

// Response 202
{
  "accepted": true,
  "deduplicated": false,
  "canonical_id": "razorpay:pay_Rzp456",
  "status": "queued",
  "jobId": "razorpay_pay_Rzp456"
}`}
              />
              <h3>GET /cases/:caseId/evidence (EvidenceBundle)</h3>
              <CodeBlock
                filename="EvidenceBundle"
                code={`{
  "bundle_version": 1,
  "case_id": "case_...",
  "canonical_id": "razorpay:pay_Rzp456",
  "payment_terms_fingerprint": "<64-hex>",
  "application_id": "app:entitlement-pass",
  "target_app_id": 782200999,
  "beneficiary": "<58-char Algorand address>",
  "auth_context_hash": "<64-hex>",
  "provenance_hash": "<64-hex>",
  "projection": {
    "payment_state": "SETTLED",
    "fulfillment_state": "DELIVERED",
    "attestation_state": "CONFIRMED"
  },
  "status_receipts": [ /* hash-chained StatusReceipt v1 or v2 */ ],
  "evidence_snapshots": { "<receipt_id>": { ... } },
  "apc2": { /* optional terminal APC2Credential */ },
  "tx_id": "<52-char Algorand txID or null>"
}`}
              />
            </>
          )}

          {section === "errors" && (
            <>
              <h2>Error Handling &amp; Retry Semantics</h2>
              <ul>
                <li>
                  <strong>Always send <code>Idempotency-Key</code>:</strong> Retrying with the same
                  key and identical terms returns the existing case without creating a second
                  payment or <code>402</code> challenge.
                </li>
                <li>
                  <strong><code>409 TERMS_MISMATCH</code>:</strong> Mutating{" "}
                  <code>amount_minor</code> or <code>currency</code> under an already-used
                  idempotency key fails deterministically.
                </li>
                <li>
                  <strong><code>settlement_pending</code> (202):</strong> Never initiate a second
                  charge. The case enters <code>SETTLEMENT_PENDING</code> and enqueues a read-only{" "}
                  <code>reconcile-payment</code> job with exponential backoff (5 attempts max before
                  escalating to <code>MANUAL_REVIEW</code>).
                </li>
                <li>
                  <strong><code>401</code> / <code>402</code>:</strong> Invalid HMAC signature,
                  missing operator token (<code>POST /cases/:caseId/remedy</code>), or facilitator
                  rejection — do not retry blindly without fixing auth/payment payload.
                </li>
                <li>
                  <strong><code>429</code>:</strong> Express rate limiter keyed by real client IP (
                  <code>app.set(&quot;trust proxy&quot;, 1)</code> enabled behind Render/reverse
                  proxies). Back off using the <code>RateLimit-*</code> headers.
                </li>
              </ul>
              <CodeBlock
                filename="safe-retry.js"
                code={`async function callPaidEndpoint(url, idempotencyKey, headers) {
  const res = await fetch(url, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": idempotencyKey },
  });
  if (res.status === 202) {
    // Poll case status or subscribe to SSE; NEVER start a new payment
    return { pending: true, body: await res.json() };
  }
  if (res.status === 409) {
    throw new Error("Terms mismatch for existing Idempotency-Key");
  }
  if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
  return { pending: false, body: await res.json() };
}`}
              />
            </>
          )}

          {section === "providers" && (
            <>
              <h2>Provider Verification Requirements</h2>
              <div className="ap-table-wrap">
                <table className="ap-table">
                  <thead>
                    <tr>
                      <th scope="col">Rail</th>
                      <th scope="col">Required Verification</th>
                      <th scope="col">Reconciliation Lookup</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td><strong>Razorpay</strong></td>
                      <td>
                        Raw-body HMAC-SHA256 (<code>X-Razorpay-Signature</code>),{" "}
                        <code>entity.status === &quot;captured&quot;</code>, exact paise integer,{" "}
                        <code>orderStore.consume(order_id)</code> for client callbacks.
                      </td>
                      <td><code>GET /v1/payments/:id</code> (Basic auth)</td>
                    </tr>
                    <tr>
                      <td><strong>Stripe</strong></td>
                      <td>
                        Raw-body <code>Stripe-Signature</code> (<code>t=...,v1=...</code> within
                        300s skew), uses <code>amount_received</code> instead of requested{" "}
                        <code>amount</code>.
                      </td>
                      <td><code>GET /v1/payment_intents/:id</code> (Bearer <code>STRIPE_API_KEY</code>)</td>
                    </tr>
                    <tr>
                      <td><strong>x402</strong></td>
                      <td>
                        Valid base64 payload submitted to facilitator <code>POST /verify</code> and{" "}
                        <code>POST /settle</code> against exact server-defined{" "}
                        <code>paymentRequirements</code>. Header presence alone is never accepted.
                      </td>
                      <td>Facilitator <code>settlement_pending</code> polling / backoff</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p>
                Every normalized event records explicit <code>PaymentProvenance</code> (
                <code>source</code>, <code>verification_method</code>, <code>verifier_id</code>,{" "}
                <code>evidence_digest</code>, <code>settlement_certainty</code>,{" "}
                <code>raw_status</code>).
              </p>
            </>
          )}

          {section === "contract" && (
            <>
              <h2>Consuming Contract Example (<code>EntitlementPass.py</code>)</h2>
              <p>
                Full source lives at{" "}
                <code>examples/entitlement-pass/contracts/EntitlementPass.py</code> (compiled
                ARC-56 and TEAL artifacts are checked into{" "}
                <code>examples/entitlement-pass/contracts/build/</code>). It leaves TestNet oracle{" "}
                <code>#782200127</code> completely unchanged.
              </p>
              <CodeBlock
                filename="compile & parity test"
                code={`# Compile with PuyaPy 5.10.1
& "contracts\\.venv\\Scripts\\puyapy.exe" \\
  examples\\entitlement-pass\\contracts\\EntitlementPass.py \\
  --out-dir examples\\entitlement-pass\\contracts\\build \\
  --output-arc56

# Verify Python <-> TypeScript AuthorizationContextV1 binary hash parity
& "contracts\\.venv\\Scripts\\python.exe" -m pytest \\
  examples\\entitlement-pass\\tests\\test_auth_context_parity.py -v`}
              />
              <ol>
                <li>
                  Submit atomic group <code>[gtxn[0]: #782200127.verify_payment, gtxn[1]: EntitlementPass.claim_entitlement(oracle_txn_index=0, ...)]</code>.
                  Any gasless relayer may send it because the box is bound to{" "}
                  <code>beneficiary</code>.
                </li>
                <li>
                  Contract asserts <code>oracle_txn_index &lt; Txn.group_index</code>, checks exact
                  selector <code>0x0e78889e</code> on <code>logs(0)</code> (never{" "}
                  <code>last_log</code>), and checks <code>sha256(preimage) == log.metadata_hash</code>.
                </li>
                <li>
                  <code>redeem(canonical_id)</code> enforces{" "}
                  <code>Txn.sender == box.beneficiary</code> and transitions{" "}
                  <code>ACTIVE (1) → REDEEMED (2)</code>.
                </li>
                <li>
                  <code>revoke(canonical_id, reason_hash)</code> is admin/revoker-only for fiat
                  refunds or chargebacks.
                </li>
              </ol>
            </>
          )}

          {section === "deploy" && (
            <>
              <h2>Environment Configuration &amp; Deployment</h2>
              <div className="ap-table-wrap">
                <table className="ap-table">
                  <thead>
                    <tr>
                      <th scope="col">Variable</th>
                      <th scope="col">Required in Prod</th>
                      <th scope="col">Purpose</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr><td><code>DATABASE_URL</code></td><td>Yes</td><td>PostgreSQL URL (e.g. Supabase Session Pooler; auto SSL &amp; <code>schema_migrations</code> advisory lock).</td></tr>
                    <tr><td><code>REDIS_URL</code></td><td>Yes</td><td>Redis / Valkey URL for BullMQ queues, order locks, and SSE wakeups.</td></tr>
                    <tr><td><code>ALGO_APP_ID</code></td><td>When anchoring</td><td>Deployed <code>AlgoPayOracleV2</code> ID (TestNet: <code>782200127</code>).</td></tr>
                    <tr><td><code>ALGOPAY_ANCHOR_ENABLED</code></td><td>No (auto)</td><td>Defaults to <code>true</code> when <code>ALGO_APP_ID</code> is set; set <code>false</code> only for sandbox override.</td></tr>
                    <tr><td><code>FEE_PAYER_MNEMONIC</code></td><td>When anchoring</td><td>Decoupled Ed25519 hot fee-payer (never holds admin keys).</td></tr>
                    <tr><td><code>ORACLE_FALCON_SEED_HEX</code></td><td>Yes (Falcon)</td><td>Persistent Falcon-1024 signing seed (or encrypted envelope payload).</td></tr>
                    <tr><td><code>ALLOWED_ORIGINS</code></td><td>Yes</td><td>Comma-separated frontend origins allowed by CORS.</td></tr>
                    <tr><td><code>SSE_TOKEN_SECRET</code></td><td>Yes</td><td>HMAC secret for short-lived SSE tokens.</td></tr>
                    <tr><td><code>DEMO_MODE</code></td><td>Must be <code>false</code></td><td>Unmounts <code>/demo/simulate/*</code> and disables legacy simulated x402 routes.</td></tr>
                    <tr><td><code>READ_API_KEY</code> / <code>PUBLIC_READ_ENABLED</code></td><td>Yes (in prod)</td><td>Protects <code>/cases*</code> &amp; <code>/dashboard/transactions</code> in production unless explicitly opted into synthetic public reads.</td></tr>
                    <tr><td><code>X402_FACILITATOR_URL</code> / <code>X402_PAY_TO</code></td><td>For x402</td><td>Enables <code>/x402/v2/resource/:slug</code> (defaults TestNet facilitator to <code>https://facilitator.goplausible.xyz</code>).</td></tr>
                  </tbody>
                </table>
              </div>
              <p>
                Set <code>RUN_EMBEDDED_WORKER=true</code> only on single-service deployments so a
                single <code>OutboxPublisher</code> polls PostgreSQL safely.
              </p>
            </>
          )}

          {section === "architecture" && (
            <>
              <h2>Architecture &amp; Scoping</h2>
              <p>
                <code>AuthorizationContextV1</code> uses a fixed-layout binary preimage (
                <code>"AlgoPay:AuthContext:v1:"</code>) with raw 8-byte big-endian{" "}
                <code>target_app_id</code> and raw 32-byte <code>beneficiary</code> pubkey bytes —
                zero JSON escaping and zero uint64-to-ASCII conversion inside AVM.
              </p>
              <p>
                Intermediate lifecycle events are hash-chained under{" "}
                <code>AlgoPay:StatusReceipt:v2:</code> (keeping v1 read-only verifiable) and always
                fail <code>ProofVerifier.verifyOffchain()</code> so transient statuses can never
                impersonate terminal <code>APC-2</code> proofs.
              </p>
            </>
          )}

          {section === "security" && (
            <>
              <h2>Security &amp; Cryptography</h2>
              <ul>
                <li><strong>Falcon-1024 (Scheme 2, default):</strong> Lattice post-quantum signature verified natively on Algorand (1,793 B pubkey).</li>
                <li><strong>Hybrid Ed25519 + Falcon-1024 (Scheme 4):</strong> Dual-signature verification above policy <code>hybrid_threshold_minor</code>.</li>
                <li><strong>BLS12-381 Quorum (Scheme 3):</strong> Deferred and excluded from active policy masks on <code>#782200127</code> (<code>mask = 10</code>).</li>
                <li><strong>No <code>txn.note</code> overflow:</strong> On-chain verification reads ARC-28 <code>PaymentVerifiedV2</code> logs (<code>0x0e78889e</code>), never <code>txn.note</code>.</li>
                <li><strong>Wallet governance:</strong> Contract admin actions run directly from Pera, Defly, or Lute — no admin private keys on the server.</li>
              </ul>
              <div className="ap-callout">
                Algorand proofs confirm an authorized oracle committed an assertion at a confirmed
                round — not that fiat funds moved independently. On-chain key governance does not
                make a single oracle signer decentralized.
              </div>
            </>
          )}
        </article>
      </div>
    </>
  );
}
