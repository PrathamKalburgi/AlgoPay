import { useState, useEffect, useCallback, useMemo } from "react";
import CodeBlock from "../components/CodeBlock";
import WalletGovernancePanel from "../components/WalletGovernancePanel";
import { verifyEvidenceBundleClient, verifyReceiptChainClient } from "../lib/evidence";
import { formatMinorAmount, formatNetworkLabel, schemeBadge } from "../lib/format";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";

const CONSOLE_TABS = [
  { id: "overview", label: "Applications & Overview" },
  { id: "authorizations", label: "Authorizations" },
  { id: "verify", label: "Evidence & Verification" },
  { id: "setup", label: "SDK Setup" },
  { id: "admin", label: "Oracle Admin (Advanced)" },
];

const SDK_SETUP_TABS = [
  {
    id: "auth",
    label: "Scoped Auth",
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
});

const authContextHash = hashAuthorizationContextHex({
  oracle_app_id: 782200127,
  genesis_hash: genesisHashB64,
  target_app_id: consumingAppId,
  beneficiary: buyerAlgoAddress,
  application_id: "app:entitlement-pass",
  action: "pass:access",
  currency: "INR",
  amount_minor: 5000,
  canonical_id: "razorpay:pay_XXXX",
  payment_terms_fingerprint: termsFp,
  provenance_hash: hashPaymentProvenance(provenance),
  issued_at: Math.floor(Date.now() / 1000),
  expires_at: Math.floor(Date.now() / 1000) + 600,
});`,
  },
  {
    id: "anchor",
    label: "Anchor #782200127",
    code: `import { AlgoPayClient, FalconOracleSigner } from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSeed(seedBytes);
const client = new AlgoPayClient({
  signer,
  anchoringEnabled: true,
  feePayer: { addr: feePayerAddr, transactionSigner: feePayerSigner },
  network: process.env.ALGO_NETWORK || "testnet",
  appId: Number(process.env.ALGO_APP_ID || 782200127),
});

const result = await client.verifyAndCommit({
  payment_id: "pay_XXXXXXX",
  amount_minor: 10050,
  currency: "INR",
  action: "unlock",
  provider: "razorpay",
});`,
  },
  {
    id: "webhook",
    label: "Webhook + Outbox",
    code: `import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";
import { createOrderStore } from "@algopayoracle/oracle-sdk/stores";

const adapter = new RazorpayAdapter({
  keyId: process.env.RAZORPAY_KEY_ID,
  keySecret: process.env.RAZORPAY_KEY_SECRET,
  orderStore: createOrderStore({ redisClient: redis }),
});

app.post("/webhook/razorpay", async (req, res) => {
  const result = adapter.parseWebhook(req.rawBody, req.headers);
  if (!result.ok) return res.status(result.ignored ? 200 : 401).end();

  await enqueueSettlement(result.event);
  res.status(200).json({ ok: true });
});`,
  },
];

function statusTone(state) {
  const s = String(state || "").toUpperCase();
  if (s === "CONFIRMED" || s === "SETTLED" || s === "DELIVERED") return "ok";
  if (s === "FAILED" || s === "DEAD_LETTER" || s === "REVERSED" || s === "REFUNDED") return "err";
  if (s === "MANUAL_REVIEW" || s === "SETTLEMENT_PENDING" || s === "UNKNOWN" || s === "PENDING") return "warn";
  return "info";
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function VerificationTool() {
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);

  const handleVerify = async () => {
    const raw = input.trim();
    if (!raw) return;
    setLoading(true);
    setResult(null);

    try {
      // 1. 52-char Algorand Transaction ID -> backend indexer check
      if (/^[A-Z2-7]{52}$/.test(raw)) {
        const res = await fetch(`${API}/verify-proof/${encodeURIComponent(raw)}`);
        const data = await res.json();
        setResult({
          mode: "On-chain TxID (via API)",
          valid: Boolean(data?.valid),
          signatureVerified: Boolean(data?.valid),
          detail: data?.valid
            ? `Confirmed round ${data.confirmedRound ?? "—"} · ${data.event?.canonical_id ?? ""}`
            : data?.reason || data?.error || "On-chain verification failed",
          raw: data,
        });
        return;
      }

      // 2. JSON payload (EvidenceBundle, StatusReceipt, or APC-2)
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        setResult({
          mode: "Parse error",
          valid: false,
          detail: "Enter a 52-character Algorand TxID or valid JSON (EvidenceBundle, StatusReceipt, or APC-2).",
        });
        return;
      }

      if (parsed && Array.isArray(parsed.status_receipts)) {
        const check = await verifyEvidenceBundleClient(parsed);
        setResult({
          mode: "EvidenceBundle (local browser check)",
          valid: Boolean(check.valid),
          signatureVerified: false,
          detail: check.valid
            ? `Structure, digests, and hash chain match (${check.chain?.count ?? 0} receipts). Signature NOT checked in the browser — run npx algopay verify-bundle --expected-pubkey to verify the cryptographic signature.`
            : check.reason || "Bundle validation failed",
          raw: check,
        });
        return;
      }

      if (parsed && (parsed.receipt_version === 1 || parsed.receipt_version === 2)) {
        const check = await verifyReceiptChainClient([parsed]);
        setResult({
          mode: "StatusReceipt (local browser check)",
          valid: Boolean(check.valid),
          signatureVerified: false,
          detail: check.valid
            ? "Structure and digest match. Signature NOT checked in the browser. Lifecycle receipts are never accepted as final APC-2 payment proofs."
            : check.reason || "StatusReceipt validation failed",
          raw: check,
        });
        return;
      }

      // 3. Fallback: APC-2 off-chain verify via API
      const res = await fetch(`${API}/dashboard/verify-offchain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed),
      });
      const data = await res.json();
      setResult({
        mode: "APC-2 off-chain (via API)",
        valid: Boolean(data?.valid),
        signatureVerified: Boolean(data?.valid),
        detail: data?.valid
          ? `APC-2 signature verified (version ${data.version ?? "2"})`
          : data?.reason || data?.error || "APC-2 verification failed",
        raw: data,
      });
    } catch (err) {
      setResult({
        mode: "Verification error",
        valid: false,
        detail: err instanceof Error ? err.message : "Could not reach verification API",
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div className="ap-card" style={{ padding: 22 }}>
        <h2 style={{ fontSize: "1.15rem", marginBottom: 6 }}>Verification Tool</h2>
        <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem", marginBottom: 14 }}>
          Paste an exported <code>EvidenceBundle</code> JSON, a <code>StatusReceipt</code>, an{" "}
          <code>APC-2</code> credential, or a 52-character Algorand transaction ID.
        </p>
        <label htmlFor="verify-input" className="sr-only">
          EvidenceBundle JSON, StatusReceipt, APC-2 proof, or Algorand TxID
        </label>
        <textarea
          id="verify-input"
          className="ap-textarea"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder='{"bundle_version": 1, ...} or 52-char Algorand TxID'
        />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 12, alignItems: "center" }}>
          <button
            type="button"
            className="ap-btn ap-btn--primary"
            onClick={handleVerify}
            disabled={loading || !input.trim()}
          >
            {loading ? "Verifying…" : "Verify"}
          </button>
          <span style={{ fontSize: "0.8rem", color: "var(--ink-muted)" }}>
            Full Falcon-1024/Ed25519 signature verification requires{" "}
            <code>npx algopay verify-bundle --expected-pubkey &lt;key&gt;</code>.
          </span>
        </div>
      </div>

      {result && (
        <div
          role="status"
          className="ap-card"
          style={{
            padding: 20,
            borderColor: !result.valid
              ? "var(--err-border)"
              : result.signatureVerified
                ? "var(--ok-border)"
                : "var(--warn-border)",
            background: !result.valid
              ? "var(--err-bg)"
              : result.signatureVerified
                ? "var(--ok-bg)"
                : "var(--warn-bg)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6, flexWrap: "wrap" }}>
            <span
              className={`ap-badge ${
                !result.valid
                  ? "ap-badge--err"
                  : result.signatureVerified
                    ? "ap-badge--ok"
                    : "ap-badge--warn"
              }`}
            >
              {!result.valid
                ? "Invalid"
                : result.signatureVerified
                  ? "Cryptographic signature verified"
                  : "Structure valid · Signature not checked"}
            </span>
            <strong style={{ fontSize: "0.9rem" }}>{result.mode}</strong>
          </div>
          <p style={{ fontSize: "0.875rem", color: "var(--ink)" }}>{result.detail}</p>
        </div>
      )}
    </div>
  );
}

export default function DashboardPage() {
  const [tab, setTab] = useState("overview");
  const [stats, setStats] = useState(null);
  const [cases, setCases] = useState([]);
  const [txns, setTxns] = useState([]);
  const [apiError, setApiError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [providerFilter, setProviderFilter] = useState("all");

  const loadData = useCallback(async () => {
    setLoading(true);
    setApiError(null);
    const errors = [];
    try {
      const [sRes, cRes, tRes] = await Promise.all([
        fetch(`${API}/dashboard/stats`),
        fetch(`${API}/cases?limit=50`),
        fetch(`${API}/dashboard/transactions?limit=50`),
      ]);
      if (sRes.ok) {
        setStats(await sRes.json());
      } else {
        setStats(null);
        errors.push(`/dashboard/stats (${sRes.status})`);
      }
      if (cRes.ok) {
        const d = await cRes.json();
        setCases(Array.isArray(d?.cases) ? d.cases : []);
      } else {
        setCases([]);
        errors.push(`/cases (${cRes.status})`);
      }
      if (tRes.ok) {
        const d = await tRes.json();
        setTxns(Array.isArray(d?.transactions) ? d.transactions : []);
      } else {
        setTxns([]);
        errors.push(`/dashboard/transactions (${tRes.status})`);
      }
      if (errors.length > 0) setApiError(`API unavailable: ${errors.join(", ")}`);
    } catch (err) {
      setStats(null);
      setCases([]);
      setTxns([]);
      setApiError(
        `Unable to reach backend API (${err instanceof Error ? err.message : "network error"}). Showing live empty states instead of placeholder metrics.`,
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const errors = [];
      let nextStats = null;
      let nextCases = [];
      let nextTxns = [];
      let errMsg = null;
      try {
        const [sRes, cRes, tRes] = await Promise.all([
          fetch(`${API}/dashboard/stats`),
          fetch(`${API}/cases?limit=50`),
          fetch(`${API}/dashboard/transactions?limit=50`),
        ]);
        if (sRes.ok) nextStats = await sRes.json();
        else errors.push(`/dashboard/stats (${sRes.status})`);
        if (cRes.ok) {
          const d = await cRes.json();
          nextCases = Array.isArray(d?.cases) ? d.cases : [];
        } else errors.push(`/cases (${cRes.status})`);
        if (tRes.ok) {
          const d = await tRes.json();
          nextTxns = Array.isArray(d?.transactions) ? d.transactions : [];
        } else errors.push(`/dashboard/transactions (${tRes.status})`);
        if (errors.length > 0) errMsg = `API unavailable: ${errors.join(", ")}`;
      } catch (err) {
        errMsg = `Unable to reach backend API (${err instanceof Error ? err.message : "network error"}). Showing live empty states instead of placeholder metrics.`;
      }
      if (cancelled) return;
      setStats(nextStats);
      setCases(nextCases);
      setTxns(nextTxns);
      setApiError(errMsg);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Normalize cases and legacy transactions into a single searchable authorization list.
  const rows = useMemo(() => {
    const byCanonical = new Map();
    for (const c of cases) {
      byCanonical.set(c.canonical_id, {
        key: c.case_id,
        case_id: c.case_id,
        canonical_id: c.canonical_id,
        application_id: c.application_id || (c.target_app_id ? `app:${c.target_app_id}` : "Unscoped"),
        provider: c.provider,
        beneficiary: c.beneficiary || "—",
        action: c.action,
        amount: formatMinorAmount(c.amount_minor, c.currency),
        status: c.attestation_state !== "NOT_REQUESTED" ? c.attestation_state : c.payment_state,
        tx_id: c.tx_id || null,
        explorer_url: c.explorer_url || null,
        scheme_id: c.apc2?.scheme_id ?? null,
        created_at: c.created_at,
      });
    }
    for (const t of txns) {
      if (byCanonical.has(t.canonical_id)) continue;
      byCanonical.set(t.canonical_id, {
        key: t.canonical_id,
        case_id: null,
        canonical_id: t.canonical_id,
        application_id: "Legacy settlement",
        provider: t.provider,
        beneficiary: "—",
        action: t.action,
        amount: formatMinorAmount(t.amount_minor, t.currency),
        status: t.status,
        tx_id: t.txId || null,
        explorer_url: t.explorer_url || null,
        scheme_id: t.scheme_id ?? null,
        created_at: t.created_at,
      });
    }
    return [...byCanonical.values()].filter((r) => {
      if (providerFilter !== "all" && String(r.provider).toLowerCase() !== providerFilter) {
        return false;
      }
      if (!search.trim()) return true;
      const q = search.trim().toLowerCase();
      return (
        String(r.canonical_id).toLowerCase().includes(q) ||
        String(r.action).toLowerCase().includes(q) ||
        String(r.beneficiary).toLowerCase().includes(q) ||
        String(r.tx_id || "").toLowerCase().includes(q)
      );
    });
  }, [cases, txns, search, providerFilter]);

  const pendingCount = cases.filter((c) =>
    ["SETTLEMENT_PENDING", "UNKNOWN", "RECONCILING", "MANUAL_REVIEW"].includes(c.payment_state),
  ).length;

  const seenProviders = useMemo(
    () => new Set(rows.map((r) => String(r.provider || "").toLowerCase())),
    [rows],
  );

  // Derive application-centric view strictly from real recorded cases/transactions.
  const applications = useMemo(() => {
    const map = new Map();
    for (const r of rows) {
      const appKey = r.application_id || "Unscoped";
      const cur = map.get(appKey) || {
        id: appKey,
        count: 0,
        actions: new Set(),
        providers: new Set(),
      };
      cur.count += 1;
      if (r.action) cur.actions.add(r.action);
      if (r.provider) cur.providers.add(String(r.provider).toLowerCase());
      map.set(appKey, cur);
    }
    return [...map.values()];
  }, [rows]);

  const exportCaseEvidence = async (caseId) => {
    try {
      const res = await fetch(`${API}/cases/${encodeURIComponent(caseId)}/evidence`);
      if (!res.ok) return;
      const bundle = await res.json();
      downloadJson(`algopay-evidence-${caseId}.json`, bundle);
    } catch {
      // handled silently if network drops during download
    }
  };

  const workspaceLabel = stats?.network ? formatNetworkLabel(stats.network) : "—";

  return (
    <>
      <div className="ap-page-head">
        <div className="ap-container" style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "end", gap: 16 }}>
          <div>
            <div className="ap-kicker">AlgoPay Console · Workspace: {workspaceLabel}</div>
            <h1 className="ap-page-title">Developer Console</h1>
            <p className="ap-page-lead">
              Inspect verified authorizations, provider activity, offline evidence bundles, and
              oracle administration.
            </p>
          </div>
          <button
            type="button"
            className="ap-btn ap-btn--secondary ap-btn--sm"
            onClick={loadData}
            disabled={loading}
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      <div className="ap-container ap-split-layout">
        <aside className="ap-sidebar" aria-label="Console navigation">
          <div className="ap-sidebar-label">Console</div>
          {CONSOLE_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className="ap-sidebar-btn"
              aria-current={tab === t.id ? "true" : undefined}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </aside>

        <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
          {apiError && (
            <div className="ap-callout ap-callout--warn" role="alert">
              {apiError}
            </div>
          )}

          {tab === "overview" && (
            <>
              <div className="ap-grid-4">
                <div className="ap-card" style={{ padding: 18 }}>
                  <div className="eyebrow">Observed Applications</div>
                  <div className="ap-tabular" style={{ fontSize: "1.45rem", fontWeight: 700, marginTop: 6 }}>
                    {stats || rows.length > 0 ? applications.length : "—"}
                  </div>
                </div>
                <div className="ap-card" style={{ padding: 18 }}>
                  <div className="eyebrow">Issued Authorizations</div>
                  <div className="ap-tabular" style={{ fontSize: "1.45rem", fontWeight: 700, marginTop: 6 }}>
                    {stats ? stats.total_verified : "—"}
                  </div>
                </div>
                <div className="ap-card" style={{ padding: 18 }}>
                  <div className="eyebrow">Pending Verification</div>
                  <div className="ap-tabular" style={{ fontSize: "1.45rem", fontWeight: 700, marginTop: 6 }}>
                    {stats || cases.length > 0 ? pendingCount : "—"}
                  </div>
                </div>
                <div className="ap-card" style={{ padding: 18 }}>
                  <div className="eyebrow">Oracle Contract</div>
                  <div className="ap-tabular" style={{ fontSize: "1.2rem", fontWeight: 700, marginTop: 10 }}>
                    {stats?.app_id ? `#${stats.app_id}` : "—"}
                  </div>
                </div>
              </div>

              <div className="ap-card" style={{ padding: 20 }}>
                <h2 style={{ fontSize: "1.05rem", marginBottom: 6 }}>Applications &amp; permitted actions</h2>
                <p style={{ fontSize: "0.85rem", color: "var(--ink-muted)", marginBottom: 14 }}>
                  Derived strictly from recorded authorizations returned by the API (app registration and API-key IAM are not yet part of this console).
                </p>
                {applications.length === 0 ? (
                  <div style={{ fontSize: "0.875rem", color: "var(--ink-muted)", padding: "8px 0" }}>
                    {apiError
                      ? "Unavailable while the backend API cannot be reached."
                      : "No application-scoped authorizations recorded yet."}
                  </div>
                ) : (
                  <div className="ap-grid-2">
                    {applications.map((app) => (
                      <div
                        key={app.id}
                        style={{
                          padding: 14,
                          borderRadius: 10,
                          border: "1px solid var(--border)",
                          background: "var(--bg)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <code style={{ fontSize: "0.8rem", fontWeight: 600 }}>{app.id}</code>
                          <span className="ap-badge ap-badge--info ap-tabular">{app.count} auths</span>
                        </div>
                        <div style={{ fontSize: "0.78rem", color: "var(--ink-muted)" }}>
                          Actions: {[...app.actions].join(", ") || "—"}
                        </div>
                        <div style={{ fontSize: "0.78rem", color: "var(--ink-muted)" }}>
                          Providers: {[...app.providers].join(", ") || "—"}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="ap-card" style={{ padding: 20 }}>
                <h2 style={{ fontSize: "1.05rem", marginBottom: 12 }}>Payment integrations</h2>
                <p style={{ fontSize: "0.85rem", color: "var(--ink-muted)", marginBottom: 14 }}>
                  Reflects live records returned by the connected API (never assumed connected).
                </p>
                <div className="ap-grid-3">
                  {["razorpay", "x402", "stripe"].map((p) => {
                    const seen = seenProviders.has(p);
                    return (
                      <div
                        key={p}
                        style={{
                          padding: 14,
                          borderRadius: 10,
                          border: "1px solid var(--border)",
                          background: "var(--bg)",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                        }}
                      >
                        <span style={{ fontWeight: 600, textTransform: "capitalize" }}>{p}</span>
                        <span className={`ap-badge ${seen ? "ap-badge--ok" : ""}`}>
                          {seen ? "Active in records" : apiError ? "Unknown" : "No events yet"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="ap-card" style={{ padding: 20 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, gap: 10, flexWrap: "wrap" }}>
                  <h2 style={{ fontSize: "1.05rem" }}>Contract state</h2>
                  <button
                    type="button"
                    className="ap-btn ap-btn--secondary ap-btn--sm"
                    onClick={() => setTab("admin")}
                  >
                    Oracle Admin →
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                  <span className="ap-badge">
                    Paused: {stats ? (stats.paused ? "Yes" : "No") : "—"}
                  </span>
                  <span className="ap-badge">
                    Immutable: {stats ? (stats.immutable ? "Yes" : "No") : "—"}
                  </span>
                  <span className="ap-badge">
                    Scheme: {stats ? schemeBadge(stats.scheme_id).label : "—"}
                  </span>
                </div>
              </div>
            </>
          )}

          {(tab === "overview" || tab === "authorizations") && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
                <label htmlFor="auth-search" className="sr-only">
                  Search authorizations
                </label>
                <input
                  id="auth-search"
                  className="ap-input"
                  style={{ maxWidth: 340 }}
                  placeholder="Search canonical ID, action, beneficiary, or txID…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <label htmlFor="provider-filter" className="sr-only">
                  Filter by provider
                </label>
                <select
                  id="provider-filter"
                  className="ap-input"
                  style={{ width: "auto", minWidth: 150 }}
                  value={providerFilter}
                  onChange={(e) => setProviderFilter(e.target.value)}
                >
                  <option value="all">All providers</option>
                  <option value="razorpay">Razorpay</option>
                  <option value="x402">x402</option>
                  <option value="stripe">Stripe</option>
                  <option value="demo">Demo</option>
                </select>
              </div>

              <div className="ap-table-wrap">
                <table className="ap-table">
                  <caption>Recent authorizations ({rows.length} shown)</caption>
                  <thead>
                    <tr>
                      <th scope="col">Source / ID</th>
                      <th scope="col">Application</th>
                      <th scope="col">Permitted Action</th>
                      <th scope="col">Amount</th>
                      <th scope="col">Beneficiary</th>
                      <th scope="col">Status</th>
                      <th scope="col">Evidence / Tx</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 ? (
                      <tr>
                        <td colSpan={7} style={{ color: "var(--ink-muted)", padding: 24, textAlign: "center" }}>
                          {loading
                            ? "Loading live records…"
                            : apiError
                              ? "No data loaded because the backend API could not be reached."
                              : "No authorizations match the current filter."}
                        </td>
                      </tr>
                    ) : (
                      rows.map((r) => (
                        <tr key={r.key}>
                          <td>
                            <div style={{ fontWeight: 500, fontSize: "0.82rem", textTransform: "capitalize" }}>
                              {r.provider}
                            </div>
                            <code style={{ fontSize: "0.75rem" }}>{r.canonical_id}</code>
                          </td>
                          <td><code style={{ fontSize: "0.74rem" }}>{r.application_id}</code></td>
                          <td><code>{r.action}</code></td>
                          <td className="ap-tabular">{r.amount}</td>
                          <td>
                            {r.beneficiary === "—" ? (
                              "—"
                            ) : (
                              <code style={{ fontSize: "0.72rem" }}>
                                {r.beneficiary.slice(0, 6)}…{r.beneficiary.slice(-6)}
                              </code>
                            )}
                          </td>
                          <td>
                            <span className={`ap-badge ap-badge--${statusTone(r.status)}`}>
                              {r.status}
                            </span>
                          </td>
                          <td>
                            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                              {r.explorer_url ? (
                                <a
                                  href={r.explorer_url}
                                  target="_blank"
                                  rel="noreferrer"
                                  style={{ color: "var(--accent)", fontFamily: "var(--mono)", fontSize: "0.75rem" }}
                                >
                                  {r.tx_id?.slice(0, 8)}… ↗
                                </a>
                              ) : (
                                <span style={{ color: "var(--ink-muted)" }}>—</span>
                              )}
                              {r.case_id && (
                                <button
                                  type="button"
                                  className="ap-btn ap-btn--secondary ap-btn--sm"
                                  onClick={() => exportCaseEvidence(r.case_id)}
                                >
                                  Export
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === "verify" && <VerificationTool />}

          {tab === "setup" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <h2 style={{ fontSize: "1.15rem", marginBottom: 6 }}>SDK Setup</h2>
                <p style={{ color: "var(--ink-secondary)", fontSize: "0.9rem" }}>
                  Copy-ready integration snippets verified against{" "}
                  <code>@algopayoracle/oracle-sdk</code>.
                </p>
              </div>
              <CodeBlock tabs={SDK_SETUP_TABS} />
            </div>
          )}

          {tab === "admin" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div className="ap-callout">
                <strong>Advanced Oracle Administration:</strong> Manage registered oracle keys,
                policies, MBR float, and contract locks directly from Pera, Defly, or Lute. Zero
                admin keys are stored on the server.
              </div>
              <WalletGovernancePanel stats={stats} onTxSuccess={loadData} />
            </div>
          )}
        </div>
      </div>
    </>
  );
}
