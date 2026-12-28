import CodeBlock from "../components/CodeBlock";

export default function ExamplesPage() {
  return (
    <>
      <div className="ap-page-head">
        <div className="ap-container">
          <div className="ap-kicker">Examples</div>
          <h1 className="ap-page-title">Reference integrations</h1>
          <p className="ap-page-lead">
            Adoptable patterns built against the live TestNet oracle{" "}
            <code>#782200127</code> — starting with a consuming Algorand smart contract that
            enforces beneficiary-bound, single-use, revocable entitlements.
          </p>
        </div>
      </div>

      <section className="ap-section">
        <div className="ap-container" style={{ display: "flex", flexDirection: "column", gap: 22 }}>
          <div className="ap-card" style={{ padding: 24 }}>
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 10, alignItems: "center", marginBottom: 10 }}>
              <h2 style={{ fontSize: "1.3rem" }}>EntitlementPass — Digital Pass Example</h2>
              <span className="ap-badge ap-badge--ok">Live on TestNet · #782329563</span>
            </div>
            <p style={{ color: "var(--ink)", fontSize: "0.98rem", maxWidth: "70ch", marginBottom: 14 }}>
              A customer purchases a digital pass. The Algorand contract checks that the payment
              authorization belongs to that customer, issues a non-transferable pass, allows only
              that customer to redeem it, and supports revocation if the payment is refunded.
            </p>
            <details style={{ marginBottom: 16 }}>
              <summary style={{ cursor: "pointer", fontWeight: 600, fontSize: "0.9rem", color: "var(--accent)", marginBottom: 10 }}>
                Under the hood: contract checks &amp; atomic group details
              </summary>
              <ul style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
                <li>Source: <code>examples/entitlement-pass/contracts/EntitlementPass.py</code> (compiled PuyaPy + ARC-56 artifacts).</li>
                <li>Asserts <code>oracle_txn_index &lt; Txn.group_index</code> and exact selector <code>0x0e78889e</code> on <code>gtxn[oracle_txn_index].logs(0)</code>.</li>
                <li>Reconstructs <code>AuthorizationContextV1</code> binary preimage on-chain with <code>Global.current_application_id.id</code> and raw 32-byte <code>beneficiary</code>.</li>
                <li>Supports gasless relayers on <code>claim_entitlement()</code>; enforces <code>Txn.sender == box.beneficiary</code> and expiry on <code>redeem()</code>.</li>
                <li>Non-transferable box record (<code>0.0517 ALGO</code> MBR) with admin/revoker-only <code>revoke()</code>.</li>
              </ul>
            </details>
            <CodeBlock
              filename="compile & parity test"
              code={`# Compiled artifacts live in examples/entitlement-pass/contracts/build/
& "contracts\\.venv\\Scripts\\puyapy.exe" examples\\entitlement-pass\\contracts\\EntitlementPass.py --out-dir examples\\entitlement-pass\\contracts\\build --output-arc56

# Verify Python <-> TypeScript AuthorizationContextV1 binary hash parity
& "contracts\\.venv\\Scripts\\python.exe" -m pytest examples\\entitlement-pass\\tests\\test_auth_context_parity.py -v`}
            />
          </div>

          <div className="ap-grid-2">
            <div className="ap-card" style={{ padding: 22 }}>
              <h2 style={{ fontSize: "1.125rem", marginBottom: 8 }}>Paid API (x402)</h2>
              <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginBottom: 14 }}>
                Server returns <code>402 Payment Required</code>, calls real facilitator{" "}
                <code>/verify</code> and <code>/settle</code>, normalizes{" "}
                <code>settlement_pending</code> without double-charging, and feeds verified outcomes
                into the same authorization core.
              </p>
              <a href="#/integrations" className="ap-btn ap-btn--secondary ap-btn--sm">
                View x402 adapter →
              </a>
            </div>

            <div className="ap-card" style={{ padding: 22 }}>
              <h2 style={{ fontSize: "1.125rem", marginBottom: 8 }}>Offline Proof Verification</h2>
              <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginBottom: 14 }}>
                Run <code>sdk/examples/quickstart.js</code> or the CLI bundle verifier to confirm
                hash-chained <code>StatusReceipt</code> v2 signatures and verify that receipts are
                always rejected as <code>APC-2</code> proofs.
              </p>
              <CodeBlock filename="terminal" code={`node sdk/examples/quickstart.js`} />
            </div>
          </div>

          <div className="ap-card" style={{ padding: 22, display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 16 }}>
            <div>
              <div className="ap-kicker">Dedicated Integration Example</div>
              <h2 style={{ fontSize: "1.125rem", marginTop: 4 }}>Interactive Recovery Sandbox</h2>
              <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginTop: 4 }}>
                Explore dropped-response idempotency and compensating refund receipts in the browser
                sandbox (clearly watermarked when running locally without backend access).
              </p>
            </div>
            <a href="#/demo" className="ap-btn ap-btn--secondary">
              Open sandbox →
            </a>
          </div>
        </div>
      </section>
    </>
  );
}
