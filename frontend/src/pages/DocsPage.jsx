import { useState } from "react";
import CodeBlock from "../components/CodeBlock";

const DOC_SECTIONS = [
  { id: "quickstart", label: "Quickstart" },
  { id: "architecture", label: "Architecture" },
  { id: "auth-context", label: "Scoped Authorization" },
  { id: "evidence", label: "Evidence & StatusReceipt" },
  { id: "security", label: "Security & Cryptography" },
  { id: "reliability", label: "Reliability & Recovery" },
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
            Guides for turning verified external payments into Algorand-enforced authorizations,
            with honest trust boundaries and deterministic verification.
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
              <h2>Installation &amp; Quickstart</h2>
              <p>
                Install the TypeScript SDK from the GitHub Release tarball (Node.js 20+ required
                for full server signing; browsers can import{" "}
                <code>@algopayoracle/oracle-sdk/verify</code>).
              </p>
              <CodeBlock
                filename="terminal"
                code={`npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.2/algopayoracle-oracle-sdk-2.2.0.tgz`}
              />
              <h3>1. Verify an incoming payment</h3>
              <p>
                Use the rail-specific adapter (<code>RazorpayAdapter</code>,{" "}
                <code>StripeAdapter</code>, or <code>X402FacilitatorClient</code>) to authenticate
                the external payment and extract normalized minor-unit fields plus{" "}
                <code>PaymentProvenance</code>.
              </p>
              <h3>2. Compute the scoped authorization hash</h3>
              <p>
                Pass the consuming contract ID, beneficiary address, action, amount, and provenance
                hash into <code>hashAuthorizationContextHex()</code>, then commit that 32-byte
                digest as <code>APC-2 metadata_hash</code>.
              </p>
              <h3>3. Verify offline or on-chain</h3>
              <CodeBlock
                filename="cli"
                code={`npx algopay verify-bundle evidence.json \\
  --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX> \\
  --on-chain --expected-app-id 782200127`}
              />
              <div className="ap-callout ap-callout--warn">
                Always pin <code>--expected-pubkey</code> (or <code>expectedOraclePublicKey</code>)
                in production. Verification fails closed without a trusted key; pass{" "}
                <code>--allow-untrusted-self-key</code> only for local debugging.
              </div>
            </>
          )}

          {section === "architecture" && (
            <>
              <h2>Four-Layer Architecture</h2>
              <p>
                AlgoPay separates payment execution, orchestration reliability, lifecycle evidence,
                and on-chain finality so each layer stays minimal and auditable:
              </p>
              <ol>
                <li>
                  <strong>External Payment Sources:</strong> Razorpay, Stripe, or x402 facilitators
                  execute and settle payments. AlgoPay never replaces their checkouts.
                </li>
                <li>
                  <strong>Evidence Adapters &amp; x402 Extension:</strong> Authenticate webhooks,
                  perform read-only status lookups, or call facilitator{" "}
                  <code>/verify</code> and <code>/settle</code> endpoints.
                </li>
                <li>
                  <strong>AlgoPay Core (Backend &amp; SDK):</strong> Tracks idempotency,
                  three-axis lifecycle state, transactional outbox durability, signed{" "}
                  <code>StatusReceipt</code> chains, and <code>APC-2</code> signing.
                </li>
                <li>
                  <strong>Algorand Enforcement:</strong> <code>AlgoPayOracleV2</code>{" "}
                  (<code>#782200127</code> on TestNet) checks signatures, policies, and replay
                  locks. Consuming contracts enforce audience, beneficiary, and entitlement rules.
                </li>
              </ol>
              <div className="ap-callout ap-callout--info">
                <strong>No <code>txn.note</code> overflow:</strong> Falcon-1024 and Hybrid
                signatures exceed Algorand&apos;s 1,024-byte <code>txn.note</code> limit. On-chain
                verification relies exclusively on ARC-28 <code>PaymentVerifiedV2</code> logs (
                <code>0x0e78889e</code>), <code>applicationId</code>, and{" "}
                <code>confirmedRound</code>.
              </div>
            </>
          )}

          {section === "auth-context" && (
            <>
              <h2>Scoped Authorization (<code>AuthorizationContextV1</code>)</h2>
              <p>
                A bare &ldquo;payment succeeded&rdquo; proof can be replayed across apps or claimed by
                the wrong account. <code>AuthorizationContextV1</code> commits the full scope into a
                fixed-layout binary preimage hashed into <code>APC-2 metadata_hash</code> without
                changing the deployed <code>#782200127</code> contract ABI.
              </p>
              <CodeBlock
                filename="sdk/src/authContext.ts (binary layout)"
                code={`"AlgoPay:AuthContext:v1:"
  || uint64BE(oracle_app_id)     // e.g. 782200127
  || genesis_hash[32]            // network binding
  || uint64BE(target_app_id)     // raw uint64 (0 for off-chain-only)
  || beneficiary[32]             // raw Algorand pubkey bytes
  || len16 + utf8(application_id)
  || len16 + utf8(action)
  || currency[3]                 // ISO-4217 uppercase
  || uint64BE(amount_minor)
  || len16 + utf8(canonical_id)
  || payment_terms_fingerprint[32]
  || merchant_metadata_hash[32]
  || provenance_hash[32]
  || uint64BE(issued_at)
  || uint64BE(expires_at)`}
              />
              <p>
                Because <code>AlgoPayOracleV2</code> treats <code>metadata_hash</code> as opaque
                bytes, consuming contracts <strong>must</strong> reconstruct this preimage using{" "}
                <code>Global.current_application_id.id</code> and assert equality against{" "}
                <code>gtxn[oracle_txn_index].logs(0)[68:100]</code>.
              </p>
            </>
          )}

          {section === "evidence" && (
            <>
              <h2>Evidence &amp; <code>StatusReceipt</code> v2</h2>
              <p>
                Intermediate lifecycle events (<code>PREPARED</code>,{" "}
                <code>SETTLEMENT_PENDING</code>, <code>UNKNOWN</code>,{" "}
                <code>DELIVERY_UNCONFIRMED</code>, <code>REFUND_CONFIRMED</code>) are recorded as
                append-only, hash-chained receipts under{" "}
                <code>AlgoPay:StatusReceipt:v2:</code> (with legacy v1 remaining read-only
                verifiable).
              </p>
              <ul>
                <li>
                  <strong>Strict domain separation:</strong> A <code>StatusReceipt</code> never
                  embeds an <code>APC-2</code> credential and is always rejected by{" "}
                  <code>ProofVerifier.verifyOffchain()</code>.
                </li>
                <li>
                  <strong>Compensating actions:</strong> Refunds, chargebacks, reversals, and
                  remedies are appended as compensating events and rejected as payment-success
                  proofs by default unless <code>allowCompensating: true</code> is explicitly set.
                </li>
                <li>
                  <strong>Scoped bindings:</strong> v2 receipts bind <code>application_id</code>,{" "}
                  <code>beneficiary</code>, <code>auth_context_hash</code>, and{" "}
                  <code>provenance_hash</code> directly into the signed digest.
                </li>
              </ul>
            </>
          )}

          {section === "security" && (
            <>
              <h2>Security &amp; Cryptography</h2>
              <p>
                Post-quantum security is built into the oracle layer without dominating your
                application code:
              </p>
              <ul>
                <li>
                  <strong>Falcon-1024 (Scheme 2, default):</strong> Lattice-based post-quantum
                  signatures verified natively on Algorand with 1,793-byte public keys.
                </li>
                <li>
                  <strong>Hybrid Ed25519 + Falcon-1024 (Scheme 4):</strong> Dual-signature policy
                  threshold verification inside a single contract call for high-value payments.
                </li>
                <li>
                  <strong>Ed25519 (Scheme 1, legacy):</strong> Supported for policy-allowed legacy
                  verification.
                </li>
                <li>
                  <strong>BLS12-381 Quorum (Scheme 3):</strong> Deferred and excluded from active
                  policy masks on TestNet <code>#782200127</code> (<code>mask = 10</code>).
                </li>
                <li>
                  <strong>Wallet governance:</strong> Contract admin actions run directly from Pera,
                  Defly, or Lute; no admin private keys live on the backend.
                </li>
              </ul>
              <div className="ap-callout">
                On-chain key governance does not make a single oracle signer decentralized, and an
                on-chain proof confirms an authorized oracle assertion rather than native fiat
                settlement.
              </div>
            </>
          )}

          {section === "reliability" && (
            <>
              <h2>Reliability &amp; Recovery Engine</h2>
              <p>
                Under the hood, AlgoPay tracks three independent axes —{" "}
                <code>PaymentState</code>, <code>FulfillmentState</code>, and{" "}
                <code>AttestationState</code> — backed by a PostgreSQL transactional outbox (
                <code>FOR UPDATE SKIP LOCKED</code>).
              </p>
              <ul>
                <li>
                  Read-only reconciliation workers (<code>RazorpayAdapter.getPaymentStatus</code>,{" "}
                  <code>StripeAdapter.getPaymentStatus</code>) resolve ambiguous outcomes without
                  initiating a second charge.
                </li>
                <li>
                  Replay crash recovery scans ARC-28 <code>PaymentVerifiedV2</code> logs before
                  marking an attestation attempt failed, and never overwrites a confirmed row with{" "}
                  <code>dead_letter</code>.
                </li>
                <li>
                  See the interactive sandbox in <a href="#/examples">Examples</a> to inspect a
                  dropped-response recovery case and refund remedy receipt.
                </li>
              </ul>
            </>
          )}
        </article>
      </div>
    </>
  );
}
