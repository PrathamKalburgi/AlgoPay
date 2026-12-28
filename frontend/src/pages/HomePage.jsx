import { useState } from "react";
import CodeBlock from "../components/CodeBlock";

const FLOW_RAILS = {
  razorpay: {
    label: "Razorpay",
    step1Title: "Razorpay payment",
    step1Badge: "Verified",
    step1Meta: "INR payment · Webhook HMAC & API lookup verified",
    step2Title: "APC-2 authorization",
    step2Badge: "Signed",
    step2Meta: "Application · Beneficiary · Action · Amount bound in metadata_hash",
    step3Title: "Algorand entitlement",
    step3Badge: "Enforced",
    step3Meta: "Oracle #782200127 verified · Single-use replay protected",
  },
  x402: {
    label: "x402",
    step1Title: "x402 facilitator settlement",
    step1Badge: "Settled",
    step1Meta: "TestNet USDC (ASA 10458941) · Mock-HTTP tested",
    step2Title: "APC-2 authorization",
    step2Badge: "Signed",
    step2Meta: "Resource terms · Payer · Network · Provenance hash bound",
    step3Title: "Algorand entitlement",
    step3Badge: "Enforced",
    step3Meta: "Oracle #782200127 verified · ARC-28 PaymentVerifiedV2 logged",
  },
  stripe: {
    label: "Stripe",
    step1Title: "Stripe PaymentIntent",
    step1Badge: "Verified",
    step1Meta: "amount_received · Webhook HMAC & GET status lookup",
    step2Title: "APC-2 authorization",
    step2Badge: "Signed",
    step2Meta: "Application · Beneficiary · Action · Minor units bound",
    step3Title: "Algorand entitlement",
    step3Badge: "Enforced",
    step3Meta: "Oracle #782200127 verified · Non-transferable box record",
  },
};

const QUICKSTART_TABS = [
  {
    id: "install",
    label: "Install",
    code: `npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.3/algopayoracle-oracle-sdk-2.3.0.tgz`,
  },
  {
    id: "auth-ctx",
    label: "Scoped Authorization",
    code: `import {
  hashAuthorizationContextHex,
  hashPaymentProvenance,
  computePaymentTermsFingerprint,
} from "@algopayoracle/oracle-sdk";

const termsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/api/pass",
  amount_minor: 5000,
  currency: "INR",
  payTo: "app:782200127",
});

const authContextHash = hashAuthorizationContextHex({
  oracle_app_id: 782200127,
  genesis_hash: genesisHashB64,
  target_app_id: consumingAppId, // raw uint64 (0 for off-chain-only)
  beneficiary: buyerAlgoAddress, // raw 32-byte pubkey in preimage
  application_id: "app:entitlement-pass",
  action: "pass:access",
  currency: "INR",
  amount_minor: 5000,
  canonical_id: "razorpay:pay_XXXX",
  payment_terms_fingerprint: termsFp,
  provenance_hash: hashPaymentProvenance(provenance),
  issued_at: nowSecs,
  expires_at: nowSecs + 600,
});`,
  },
  {
    id: "webhook-sign-submit",
    label: "Webhook → Sign → Submit",
    code: `import crypto from "node:crypto";
import algosdk from "algosdk";
import { AlgoPayClient, FalconOracleSigner } from "@algopayoracle/oracle-sdk";
import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";

// 1. Verify webhook HMAC
const razorpay = new RazorpayAdapter({ keySecret: process.env.RAZORPAY_WEBHOOK_SECRET });
const parsed = razorpay.parseWebhook(rawBody, headers);
if (!parsed.ok) throw new Error(parsed.reason);

// 2. Sign & submit using YOUR registered oracle key and contract
const acct = algosdk.mnemonicToSecretKey(process.env.FEE_PAYER_MNEMONIC);
const client = new AlgoPayClient({
  signer: FalconOracleSigner.fromSeed(Buffer.from(process.env.ORACLE_FALCON_SEED_HEX, "hex")),
  feePayer: { addr: acct.addr.toString(), transactionSigner: algosdk.makeBasicAccountTransactionSigner(acct) },
  network: "testnet",
  appId: Number(process.env.ALGO_APP_ID),
});
const { txId } = await client.verifyAndCommit(parsed.event);`,
  },
  {
    id: "verify-cli",
    label: "Verify Bundle",
    code: `npx algopay verify-bundle evidence.json \\
  --expected-pubkey <ORACLE_PUBKEY_B64_OR_HEX> \\
  --on-chain --expected-app-id 782200127`,
  },
];

const ENTITLEMENT_PAYLOAD_SAMPLE = `{
  "oracle_app_id": 782200127,
  "target_app_id": 782200999,
  "application_id": "app:entitlement-pass",
  "beneficiary": "VUXFD5...7OQNQQ",
  "action": "pass:access",
  "currency": "INR",
  "amount_minor": 5000,
  "canonical_id": "razorpay:pay_Q9xK3...",
  "metadata_hash": "<sha256('AlgoPay:AuthContext:v1:' || ...)>"
}`;

const ENTITLEMENT_CHECK_SNIPPET = `# examples/entitlement-pass/contracts/EntitlementPass.py
assert idx < Txn.group_index
oracle_txn = gtxn.ApplicationCallTransaction(idx)
assert oracle_txn.app_id.id == self.oracle_app_id
log0 = oracle_txn.logs(UInt64(0))
assert op.extract(log0, 0, 4) == b"\\x0e\\x78\\x88\\x9e"  # PaymentVerifiedV2

# Reconstruct Option A binary preimage using Global.current_application_id
assert op.extract(log0, 68, 32) == op.sha256(preimage)
assert box_key not in self.entitlements  # single-claim replay lock`;

export default function HomePage() {
  const [railKey, setRailKey] = useState("razorpay");
  const rail = FLOW_RAILS[railKey];

  return (
    <>
      {/* Hero */}
      <section className="ap-hero">
        <div className="ap-container ap-hero-grid">
          <div>
            <div className="ap-kicker">Payments to permissions for Algorand</div>
            <h1 className="ap-hero-title">Turn successful payments into on-chain permissions.</h1>
            <p className="ap-hero-sub">
              Connect Razorpay, Stripe, or x402 to your Algorand application. AlgoPay verifies the
              payment and creates a signed authorization your smart contract can check before
              granting access or executing an action.
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 18 }}>
              <span className="ap-badge ap-badge--ok">Verify payments</span>
              <span className="ap-badge ap-badge--info">Issue permissions</span>
              <span className="ap-badge ap-badge--ok">Enforce on-chain</span>
            </div>
            <div className="ap-hero-actions">
              <a href="#/docs" className="ap-btn ap-btn--primary">
                Run it locally
              </a>
              <a href="#/demo" className="ap-btn ap-btn--secondary">
                Try the sandbox
              </a>
            </div>
            <p style={{ fontSize: "0.82rem", color: "var(--ink-muted)", marginTop: 14 }}>
              Open-source &amp; self-hosted (Node 20+). Your backend builds <code>metadata_hash</code>{" "}
              and signs with your own oracle key; <code>#782200127</code> is our TestNet demo instance.
            </p>
          </div>

          <div className="ap-flow-panel" aria-label="Payment to Algorand authorization flow">
            <div className="ap-flow-header">
              <span>Illustrative flow (not live verification)</span>
              <span className="ap-badge">Sample · TestNet</span>
            </div>

            <div
              role="tablist"
              aria-label="Preview payment rail"
              style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}
            >
              {Object.entries(FLOW_RAILS).map(([key, item]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={railKey === key}
                  onClick={() => setRailKey(key)}
                  className={
                    railKey === key
                      ? "ap-btn ap-btn--primary ap-btn--sm"
                      : "ap-btn ap-btn--secondary ap-btn--sm"
                  }
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="ap-flow-steps" role="tabpanel">
              <div className="ap-flow-step">
                <div>
                  <div className="ap-flow-step-title">{rail.step1Title}</div>
                  <div className="ap-flow-step-meta">{rail.step1Meta}</div>
                </div>
                <span className="ap-badge ap-badge--ok">{rail.step1Badge}</span>
              </div>

              <div className="ap-flow-connector">Verify · Sign · Authorize</div>

              <div className="ap-flow-step">
                <div>
                  <div className="ap-flow-step-title">{rail.step2Title}</div>
                  <div className="ap-flow-step-meta">{rail.step2Meta}</div>
                </div>
                <span className="ap-badge ap-badge--info">{rail.step2Badge}</span>
              </div>

              <div className="ap-flow-connector">Enforce · Grant · Verify</div>

              <div className="ap-flow-step">
                <div>
                  <div className="ap-flow-step-title">{rail.step3Title}</div>
                  <div className="ap-flow-step-meta">{rail.step3Meta}</div>
                </div>
                <span className="ap-badge ap-badge--ok">{rail.step3Badge}</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3-stage core architecture */}
      <section className="ap-section">
        <div className="ap-container">
          <div style={{ maxWidth: "56ch", marginBottom: 28 }}>
            <div className="ap-kicker">How it works</div>
            <h2 style={{ fontSize: "clamp(1.45rem, 2.5vw, 1.9rem)", marginTop: 6, letterSpacing: "-0.02em" }}>
              Cross-rail payments without trusting a private webhook database
            </h2>
            <p style={{ color: "var(--ink-secondary)", marginTop: 10 }}>
              AlgoPay does not replace Razorpay, Stripe, or x402 facilitators. It turns their
              verified payment evidence into scoped credentials that Algorand contracts can check
              independently.
            </p>
          </div>

          <div className="ap-grid-3">
            <div className="ap-card" style={{ padding: 22 }}>
              <div className="ap-kicker">1. Customer pays</div>
              <h3 style={{ marginTop: 8, fontSize: "1.05rem" }}>Use your existing provider</h3>
              <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginTop: 8 }}>
                Customer pays using an existing payment provider — Razorpay, Stripe, or x402. Keep
                your checkout and payment rails as they are.
              </p>
            </div>
            <div className="ap-card" style={{ padding: 22 }}>
              <div className="ap-kicker">2. AlgoPay verifies</div>
              <h3 style={{ marginTop: 8, fontSize: "1.05rem" }}>Create a signed authorization</h3>
              <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginTop: 8 }}>
                AlgoPay verifies the payment and creates a signed permission tied to your app, the
                buyer, what they paid for, and the exact amount.
              </p>
            </div>
            <div className="ap-card" style={{ padding: 22 }}>
              <div className="ap-kicker">3. Algorand enforces</div>
              <h3 style={{ marginTop: 8, fontSize: "1.05rem" }}>Grant the benefit on-chain</h3>
              <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginTop: 8 }}>
                Your Algorand contract checks that authorization once and grants the pass, quota,
                or action — with no double redemption.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Flagship outcome: Razorpay -> AlgoPay -> APC-2 -> EntitlementPass */}
      <section className="ap-section ap-section--white">
        <div className="ap-container">
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 16, marginBottom: 24, alignItems: "end" }}>
            <div style={{ maxWidth: "60ch" }}>
              <div className="ap-kicker">Under the hood · Razorpay → EntitlementPass</div>
              <h2 style={{ fontSize: "clamp(1.4rem, 2.4vw, 1.85rem)", marginTop: 6, letterSpacing: "-0.02em" }}>
                See the signed permission and contract check
              </h2>
              <p style={{ color: "var(--ink-secondary)", marginTop: 8 }}>
                Underneath the simple flow, AlgoPay binds the payment to one app and buyer inside an{" "}
                <code>APC-2</code> credential (<code>AuthorizationContextV1</code>). Any relayer can
                submit it; only the buyer can redeem the pass.
              </p>
            </div>
            <a href="#/examples" className="ap-btn ap-btn--secondary ap-btn--sm">
              Open full EntitlementPass example →
            </a>
          </div>

          <div className="ap-grid-2">
            <div>
              <div className="eyebrow" style={{ marginBottom: 8 }}>
                1. Scoped authorization committed to APC-2
              </div>
              <CodeBlock filename="AuthorizationContextV1 (sample payload)" code={ENTITLEMENT_PAYLOAD_SAMPLE} />
            </div>
            <div>
              <div className="eyebrow" style={{ marginBottom: 8 }}>
                2. Consuming contract verification (PuyaPy)
              </div>
              <CodeBlock filename="EntitlementPass.py" code={ENTITLEMENT_CHECK_SNIPPET} />
            </div>
          </div>
        </div>
      </section>

      {/* Quickstart code */}
      <section className="ap-section">
        <div className="ap-container">
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 16, marginBottom: 24, alignItems: "end" }}>
            <div style={{ maxWidth: "54ch" }}>
              <div className="ap-kicker">Quickstart</div>
              <h2 style={{ fontSize: "clamp(1.4rem, 2.4vw, 1.85rem)", marginTop: 6, letterSpacing: "-0.02em" }}>
                Add scoped payment verification in minutes
              </h2>
            </div>
            <a href="#/docs" className="ap-btn ap-btn--secondary ap-btn--sm">
              Read complete quickstart →
            </a>
          </div>
          <CodeBlock tabs={QUICKSTART_TABS} />
        </div>
      </section>

      {/* Honest trust boundary table */}
      <section className="ap-section">
        <div className="ap-container">
          <div style={{ maxWidth: "60ch", marginBottom: 22 }}>
            <div className="ap-kicker">Trust model</div>
            <h2 style={{ fontSize: "clamp(1.4rem, 2.4vw, 1.85rem)", marginTop: 6, letterSpacing: "-0.02em" }}>
              What each layer verifies
            </h2>
            <p style={{ color: "var(--ink-secondary)", marginTop: 8 }}>
              Algorand proves an authorized oracle committed an assertion at a confirmed round — not
              that an off-chain bank transfer occurred independently.
            </p>
          </div>

          <div className="ap-table-wrap">
            <table className="ap-table">
              <caption>Responsibility split across the deployed oracle contract and consuming apps</caption>
              <thead>
                <tr>
                  <th scope="col">Guarantee</th>
                  <th scope="col">AlgoPayOracleV2 (#782200127)</th>
                  <th scope="col">Consuming Algorand App</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Signature, oracle status &amp; expiry</td>
                  <td><span className="ap-badge ap-badge--ok">Enforced on-chain</span></td>
                  <td>Checks atomic oracle transaction succeeded</td>
                </tr>
                <tr>
                  <td>Currency, min/max amount &amp; scheme policy</td>
                  <td><span className="ap-badge ap-badge--ok">Enforced on-chain</span></td>
                  <td>Asserts minimum required for entitlement</td>
                </tr>
                <tr>
                  <td>Global replay lock (<code>r:</code> box)</td>
                  <td><span className="ap-badge ap-badge--ok">Enforced on-chain</span></td>
                  <td>Maintains single-use entitlement box</td>
                </tr>
                <tr>
                  <td>Audience (<code>target_app_id</code>) &amp; <code>beneficiary</code></td>
                  <td><span className="ap-badge ap-badge--warn">Opaque metadata_hash</span></td>
                  <td><span className="ap-badge ap-badge--info">Must recompute &amp; assert hash</span></td>
                </tr>
                <tr>
                  <td>Non-transferable &amp; revocable entitlement</td>
                  <td>Not handled by oracle</td>
                  <td><span className="ap-badge ap-badge--info">Enforced via app box + revoke()</span></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Navigation cards */}
      <section className="ap-section ap-section--white">
        <div className="ap-container">
          <div className="ap-grid-4">
            {[
              { title: "Docs", desc: "Install, architecture, scoping, and security notes.", href: "#/docs" },
              { title: "Integrations", desc: "Razorpay, x402, Stripe, and custom adapters.", href: "#/integrations" },
              { title: "API Reference", desc: "REST endpoints, request schemas, and error codes.", href: "#/api" },
              { title: "Console", desc: "Overview, authorizations, verification tool, and governance.", href: "#/dashboard" },
            ].map((item) => (
              <a
                key={item.title}
                href={item.href}
                className="ap-card"
                style={{ padding: 20, textDecoration: "none", display: "flex", flexDirection: "column", gap: 6 }}
              >
                <div style={{ fontWeight: 600, fontSize: "1rem", color: "var(--ink)" }}>{item.title} →</div>
                <div style={{ color: "var(--ink-secondary)", fontSize: "0.875rem" }}>{item.desc}</div>
              </a>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
