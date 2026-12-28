import { useState, useEffect, useRef } from "react";
import CrosshairRail from "../components/CrosshairRail";
import WalletGovernancePanel from "../components/WalletGovernancePanel";
import { formatMinorAmount, formatNetworkLabel, schemeBadge } from "../lib/format";
import {
  OPTIONAL_ANCHOR_APP_ID,
  axisStateTone,
  checkCompensatingGuard,
  checkCrossContextApc2Rejection,
  isCompensatingAction,
  verifyEvidenceBundleClient,
  verifyReceiptChainClient,
} from "../lib/evidence";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";

const STATUS_STYLE = {
  confirmed: { color: "var(--ok-ink)", bg: "var(--ok-bg)", border: "var(--ok-border)" },
  queued: { color: "var(--info-ink)", bg: "var(--info-bg)", border: "var(--info-border)" },
  signing: { color: "#6d28d9", bg: "rgba(109, 40, 217, 0.08)", border: "rgba(109, 40, 217, 0.3)" },
  submitting: { color: "var(--warn-ink)", bg: "var(--warn-bg)", border: "var(--warn-border)" },
  failed: { color: "var(--err-ink)", bg: "var(--err-bg)", border: "var(--err-border)" },
  dead_letter: { color: "var(--err-ink)", bg: "var(--err-bg)", border: "var(--err-border)" },
};

function Badge({ children, color = "var(--ink-muted-light)", bg = "var(--bg-light)", border = "var(--border-light)" }) {
  return (
    <span className="status-badge" style={{ color, background: bg, borderColor: border }}>
      {children}
    </span>
  );
}

function StatCard({ label, value, sub, accent }) {
  return (
    <div className="studio-card" style={{ padding: "18px 20px" }}>
      <div className="eyebrow" style={{ fontSize: "0.68rem", marginBottom: 8 }}>
        {label}
      </div>
      <div
        style={{
          fontSize: "clamp(1.5rem, 2.2vw, 2rem)",
          fontWeight: 600,
          color: accent || "#000000",
          fontFamily: "var(--mono)",
          marginBottom: 4,
        }}
      >
        {value ?? "—"}
      </div>
      {sub && (
        <div style={{ color: "var(--ink-muted-light)", fontFamily: "var(--mono)", fontSize: "0.72rem" }}>
          {sub}
        </div>
      )}
    </div>
  );
}

function Spinner({ size = 16 }) {
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block",
        width: size,
        height: size,
        border: "2px solid var(--border-light)",
        borderTopColor: "var(--blue)",
        borderRadius: "50%",
        animation: "spin 0.8s linear infinite",
        flexShrink: 0,
      }}
    />
  );
}

const TABS = [
  { id: "txns", label: "Transactions" },
  { id: "explorer", label: "Verification Explorer" },
  { id: "oracle", label: "Governance" },
  { id: "logs", label: "Admin Logs" },
  { id: "sdk", label: "SDK Setup" },
];

// ─────────────────────────────────────────────────────────────────────────────
//  TAB 1 — Transactions (Postgres settlements ledger, semantic responsive table)
// ─────────────────────────────────────────────────────────────────────────────
function TxnsTab({ stats }) {
  const [txns, setTxns] = useState([]);
  const [cases, setCases] = useState([]);
  const [casesLoading, setCasesLoading] = useState(true);
  const [selectedCase, setSelectedCase] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState({ provider: "", search: "" });
  const [selected, setSelected] = useState(null);

  const networkLabel = stats?.network ? formatNetworkLabel(stats.network) : "—";

  const loadTxns = () => {
    setLoading(true);
    setCasesLoading(true);
    fetch(`${API}/dashboard/transactions?limit=50`)
      .then((r) => r.json())
      .then((d) => {
        setTxns(d.transactions || []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
    fetch(`${API}/cases`)
      .then((r) => (r.ok ? r.json() : { cases: [] }))
      .then((d) => {
        setCases(Array.isArray(d?.cases) ? d.cases : Array.isArray(d) ? d : []);
        setCasesLoading(false);
      })
      .catch(() => {
        setCases([]);
        setCasesLoading(false);
      });
  };

  useEffect(() => {
    let cancelled = false;
    fetch(`${API}/dashboard/transactions?limit=50`)
      .then((r) => r.json())
      .then((d) => {
        if (!cancelled) {
          setTxns(d.transactions || []);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    fetch(`${API}/cases`)
      .then((r) => (r.ok ? r.json() : { cases: [] }))
      .then((d) => {
        if (!cancelled) {
          setCases(Array.isArray(d?.cases) ? d.cases : Array.isArray(d) ? d : []);
          setCasesLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCases([]);
          setCasesLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const filtered = txns.filter((t) => {
    if (filter.provider && t.provider !== filter.provider) return false;
    if (filter.search) {
      const s = filter.search.toLowerCase();
      return (
        t.canonical_id?.toLowerCase().includes(s) ||
        t.txId?.toLowerCase().includes(s) ||
        t.payment_id?.toLowerCase().includes(s) ||
        t.order_id?.toLowerCase().includes(s)
      );
    }
    return true;
  });

  const providers = [...new Set(txns.map((t) => t.provider).filter(Boolean))];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: 12,
        }}
      >
        <StatCard
          label="Anchored Verified"
          value={stats?.total_verified ?? "—"}
          accent="var(--ok-ink)"
          sub={stats?.network ? `on ${networkLabel}` : "Algorand finality"}
        />
        <StatCard
          label="Recovery Cases"
          value={casesLoading ? "—" : cases.length}
          sub="3-axis state projections"
        />
        <StatCard
          label="Active Oracles"
          value={stats?.active_oracle_count ?? stats?.oracle_count ?? "—"}
          sub="Falcon + Hybrid registry"
        />
        <StatCard
          label="Anchor App"
          value={stats?.app_id ? `#${stats.app_id}` : `#${OPTIONAL_ANCHOR_APP_ID}`}
          accent="var(--blue)"
          sub="AlgoPayOracleV2 (default ON)"
        />
      </div>

      {/* 3-Axis Recovery Cases Table (graceful empty state when /cases unavailable) */}
      <section aria-label="Payment-to-fulfillment recovery cases">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
            marginBottom: 10,
            flexWrap: "wrap",
          }}
        >
          <div className="eyebrow">Recovery Cases · 3-Axis Projections</div>
          <a href="#/demo" className="link-underline" style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--blue)" }}>
            Simulate case in Demo →
          </a>
        </div>
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="cases-table-caption"
          className="table-wrapper"
        >
          <table className="studio-table">
            <caption id="cases-table-caption" className="visually-hidden">
              Payment-to-fulfillment recovery cases with orthogonal PaymentState, FulfillmentState, and AttestationState
            </caption>
            <thead>
              <tr>
                <th scope="col">Case ID</th>
                <th scope="col">PaymentState</th>
                <th scope="col">FulfillmentState</th>
                <th scope="col">AttestationState</th>
                <th scope="col">Receipts</th>
                <th scope="col">Idempotency Key</th>
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {casesLoading && (
                <tr>
                  <td colSpan={7} style={{ padding: 24, textAlign: "center" }}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 10, fontFamily: "var(--mono)", fontSize: "0.8rem", color: "var(--ink-muted-light)" }}>
                      <Spinner /> Loading recovery cases…
                    </span>
                  </td>
                </tr>
              )}
              {!casesLoading && cases.length === 0 && (
                <tr>
                  <td colSpan={7} style={{ padding: 24, textAlign: "center", fontFamily: "var(--mono)", fontSize: "0.78rem", color: "var(--ink-muted-light)" }}>
                    No recovery cases reported by backend yet — run Flow A or Flow B in the Live Demo to generate an EvidenceBundle JSON.
                  </td>
                </tr>
              )}
              {!casesLoading &&
                cases.map((c, idx) => {
                  const id = c.case_id || `case_${idx}`;
                  const payTone = axisStateTone(c.payment_state, false);
                  const fulTone = axisStateTone(c.fulfillment_state, false);
                  const attTone = axisStateTone(c.attestation_state, false);
                  const isSelected = selectedCase?.case_id === c.case_id;
                  const toggle = () => setSelectedCase(isSelected ? null : c);
                  const ts = c.updated_at || c.created_at;
                  return (
                    <tr key={id} data-selected={isSelected ? "true" : "false"} onClick={toggle}>
                      <th scope="row" title={id}>
                        <button
                          type="button"
                          className="row-select-btn"
                          aria-expanded={isSelected}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggle();
                          }}
                        >
                          {id}
                        </button>
                      </th>
                      <td data-label="PaymentState">
                        <Badge color={payTone.color} bg={payTone.bg} border={payTone.border}>
                          {c.payment_state || "—"}
                        </Badge>
                      </td>
                      <td data-label="FulfillmentState">
                        <Badge color={fulTone.color} bg={fulTone.bg} border={fulTone.border}>
                          {c.fulfillment_state || "—"}
                        </Badge>
                      </td>
                      <td data-label="AttestationState">
                        <Badge color={attTone.color} bg={attTone.bg} border={attTone.border}>
                          {c.attestation_state || "SKIPPED_OFFCHAIN_ONLY"}
                        </Badge>
                      </td>
                      <td data-label="Receipts" style={{ fontFamily: "var(--mono)" }}>
                        {c.last_sequence ?? c.receipt_count ?? "—"}
                      </td>
                      <td data-label="Idempotency Key" style={{ fontFamily: "var(--mono)", fontSize: "0.72rem" }}>
                        {c.idempotency_key ? `${String(c.idempotency_key).slice(0, 14)}…` : "—"}
                      </td>
                      <td data-label="Updated" style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", color: "var(--ink-muted-light)", whiteSpace: "nowrap" }}>
                        {ts ? new Date(ts).toLocaleTimeString(undefined, { hour12: false }) : "—"}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
        {selectedCase && (
          <div className="studio-card" style={{ marginTop: 10, padding: 18, fontFamily: "var(--mono)", fontSize: "0.74rem" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <span className="eyebrow" style={{ color: "var(--blue)" }}>Case Projection · {selectedCase.case_id}</span>
              <button
                type="button"
                onClick={() => setSelectedCase(null)}
                className="studio-pill studio-pill--ghost-light"
                style={{ minHeight: 28, padding: "0 10px", fontSize: "0.7rem" }}
              >
                Close ×
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8 }}>
              <div>canonical_id: <strong>{selectedCase.canonical_id || "—"}</strong></div>
              <div>terms_fp: <strong>{selectedCase.payment_terms_fingerprint ? `${String(selectedCase.payment_terms_fingerprint).slice(0, 16)}…` : "—"}</strong></div>
              <div>tx_id: <strong>{selectedCase.tx_id || "off-chain only"}</strong></div>
              <div>amount: <strong>{formatMinorAmount(selectedCase.amount_minor, selectedCase.currency)}</strong></div>
            </div>
          </div>
        )}
      </section>

      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <input
          aria-label="Filter transactions"
          placeholder="Search by canonical_id, payment_id, order_id, txId…"
          value={filter.search}
          onChange={(e) => setFilter((f) => ({ ...f, search: e.target.value }))}
          className="studio-input"
          style={{ flex: 1, minWidth: 220, background: "#ffffff" }}
        />
        <select
          aria-label="Filter by payment provider"
          value={filter.provider}
          onChange={(e) => setFilter((f) => ({ ...f, provider: e.target.value }))}
          className="studio-input"
          style={{ width: "auto", minWidth: 160, background: "#ffffff" }}
        >
          <option value="">All providers</option>
          {providers.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={loadTxns}
          className="studio-pill studio-pill--black"
          style={{ minHeight: 44 }}
        >
          ↻ Refresh
        </button>
      </div>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby="settlements-table-caption"
        className="table-wrapper"
      >
        <table className="studio-table">
          <caption id="settlements-table-caption" className="visually-hidden">
            Verified payment settlements ledger
          </caption>
          <thead>
            <tr>
              <th scope="col">Canonical ID</th>
              <th scope="col">Provider</th>
              <th scope="col">Scheme</th>
              <th scope="col">Amount</th>
              <th scope="col">Status</th>
              <th scope="col">Tx ID</th>
              <th scope="col">Time</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={7} style={{ padding: 32, textAlign: "center" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 10, fontFamily: "var(--mono)", fontSize: "0.8125rem", color: "var(--ink-muted-light)" }}>
                    <Spinner /> Loading settlements ledger…
                  </span>
                </td>
              </tr>
            )}

            {!loading && filtered.length === 0 && (
              <tr>
                <td colSpan={7} style={{ padding: 32, textAlign: "center", fontFamily: "var(--mono)", fontSize: "0.8125rem", color: "var(--ink-muted-light)" }}>
                  {txns.length === 0
                    ? "No verified settlements yet — run a demo payment first."
                    : "No results match the current filter."}
                </td>
              </tr>
            )}

            {!loading &&
              filtered.map((t, i) => {
                const rowKey = t.canonical_id || t.txId || String(i);
                const badge = schemeBadge(t.scheme_id);
                const statusColors = STATUS_STYLE[t.status] || {
                  color: "var(--ink-muted-light)",
                  bg: "var(--bg-light)",
                  border: "var(--border-light)",
                };
                const isSelected = selected?.canonical_id === t.canonical_id && selected?.txId === t.txId;
                const timeSource = t.confirmed_at || t.created_at;
                const toggleSelect = () => setSelected(isSelected ? null : t);

                return (
                  <tr
                    key={rowKey}
                    data-selected={isSelected ? "true" : "false"}
                    onClick={toggleSelect}
                  >
                    <th scope="row" title={t.canonical_id}>
                      <button
                        type="button"
                        className="row-select-btn"
                        aria-expanded={isSelected}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelect();
                        }}
                      >
                        {t.canonical_id}
                      </button>
                    </th>
                    <td data-label="Provider">
                      <Badge color="#000000" bg="var(--bg-light)" border="var(--border-light-strong)">
                        {t.provider || "—"}
                      </Badge>
                    </td>
                    <td data-label="Scheme">
                      <Badge color={badge.color} bg="transparent" border={badge.color}>
                        {badge.label}
                      </Badge>
                    </td>
                    <td data-label="Amount" style={{ fontFamily: "var(--mono)", whiteSpace: "nowrap" }}>
                      {formatMinorAmount(t.amount_minor, t.currency)}
                    </td>
                    <td data-label="Status">
                      <Badge color={statusColors.color} bg={statusColors.bg} border={statusColors.border}>
                        {t.status || "—"}
                      </Badge>
                    </td>
                    <td data-label="Tx ID" style={{ fontFamily: "var(--mono)", fontSize: "0.75rem" }}>
                      {t.txId && t.explorer_url ? (
                        <a
                          href={t.explorer_url}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="link-underline"
                          style={{ color: "var(--blue)" }}
                        >
                          {t.txId.slice(0, 10)}…
                        </a>
                      ) : t.txId ? (
                        `${t.txId.slice(0, 10)}…`
                      ) : (
                        "—"
                      )}
                    </td>
                    <td data-label="Time" style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--ink-muted-light)", whiteSpace: "nowrap" }}>
                      {timeSource ? new Date(timeSource).toLocaleTimeString(undefined, { hour12: false }) : "—"}
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>

      {selected && (
        <section className="studio-card" style={{ overflow: "hidden" }} aria-label="Settlement details">
          <div
            style={{
              padding: "14px 20px",
              borderBottom: "1px solid var(--border-light)",
              background: "var(--bg-light-muted)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <span className="eyebrow" style={{ color: "var(--blue)" }}>
              Settlement Detail
            </span>
            <button
              type="button"
              onClick={() => setSelected(null)}
              aria-label="Close settlement detail"
              className="studio-pill studio-pill--ghost-light"
              style={{ minHeight: 30, padding: "0 12px", fontSize: "0.75rem" }}
            >
              Close ×
            </button>
          </div>
          <div
            style={{
              padding: 22,
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
              gap: 24,
            }}
          >
            <div>
              <div className="eyebrow" style={{ fontSize: "0.68rem", marginBottom: 12 }}>
                APC-2 Fields
              </div>
              {[
                ["canonical_id", selected.canonical_id],
                ["payment_id", selected.payment_id],
                ["order_id", selected.order_id || "—"],
                ["amount", formatMinorAmount(selected.amount_minor, selected.currency)],
                ["action", selected.action],
                ["provider", selected.provider],
                ["scheme", schemeBadge(selected.scheme_id).label],
                ["oracle_key_id", selected.oracle_key_id ? `${String(selected.oracle_key_id).slice(0, 18)}…` : "—"],
              ].map(([k, v]) => (
                <div
                  key={k}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    padding: "7px 0",
                    borderBottom: "1px solid var(--border-light)",
                    gap: 12,
                    fontFamily: "var(--mono)",
                    fontSize: "0.75rem",
                  }}
                >
                  <span style={{ color: "var(--ink-muted-light)" }}>{k}</span>
                  <span style={{ textAlign: "right", overflow: "hidden", textOverflow: "ellipsis" }}>{v}</span>
                </div>
              ))}
            </div>

            <div>
              <div className="eyebrow" style={{ fontSize: "0.68rem", marginBottom: 12 }}>
                On-Chain Data
              </div>
              {[
                ["status", selected.status || "—"],
                ["txId", selected.txId || "—"],
                ["confirmed_at", selected.confirmed_at ? new Date(selected.confirmed_at).toLocaleString() : "—"],
                ["network", networkLabel],
              ].map(([k, v]) => (
                <div
                  key={k}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    padding: "7px 0",
                    borderBottom: "1px solid var(--border-light)",
                    gap: 12,
                    fontFamily: "var(--mono)",
                    fontSize: "0.75rem",
                  }}
                >
                  <span style={{ color: "var(--ink-muted-light)" }}>{k}</span>
                  <span style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", textAlign: "right" }}>
                    {v}
                  </span>
                </div>
              ))}
              {selected.explorer_url && (
                <div style={{ marginTop: 16 }}>
                  <a
                    href={selected.explorer_url}
                    target="_blank"
                    rel="noreferrer"
                    className="studio-pill studio-pill--cobalt"
                    style={{ width: "100%" }}
                  >
                    View on Lora Explorer ↗
                  </a>
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  TAB 2 — Verification Explorer (TXID + APC-2 JSON + EvidenceBundle JSON)
// ─────────────────────────────────────────────────────────────────────────────
function ExplorerTab({ stats }) {
  const [inputVal, setInputVal] = useState("");
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const explorerBase = stats?.explorer_base ? stats.explorer_base.replace(/\/+$/, "") : "";

  const verify = async () => {
    const input = inputVal.trim();
    if (!input) return;
    setLoading(true);
    setResult(null);
    setError("");
    try {
      if (input.startsWith("{")) {
        let parsed;
        try {
          parsed = JSON.parse(input);
        } catch {
          setError("Invalid JSON — paste an APC-2 credential, EvidenceBundle, or StatusReceipt.");
          setLoading(false);
          return;
        }

        // Branch A: EvidenceBundle JSON verified client-side via Web Crypto SHA-256
        if (parsed && (Array.isArray(parsed.status_receipts) || parsed.bundle_version === 1)) {
          const check = await verifyEvidenceBundleClient(parsed);
          setResult({
            mode: "evidence_bundle",
            valid: check.valid,
            reason: check.valid ? undefined : check.errors.join(" · "),
            bundle: parsed,
            check,
          });
          setLoading(false);
          return;
        }

        // Branch B: Standalone SettlementStatusReceipt -> chain check + cross-context APC-2 rejection
        if (parsed && parsed.receipt_version !== undefined) {
          const chain = await verifyReceiptChainClient([parsed]);
          const crossContext = checkCrossContextApc2Rejection(parsed);
          const compGuard = checkCompensatingGuard(parsed.event_type);
          setResult({
            mode: "status_receipt",
            valid: chain.valid,
            reason: chain.valid ? undefined : chain.errors.join(" · "),
            receipt: parsed,
            chain,
            crossContext,
            compGuard,
          });
          setLoading(false);
          return;
        }

        // Branch C: APC-2 credential -> server verify-offchain (+ local compensating guard note)
        if (isCompensatingAction(parsed?.action)) {
          setResult({
            mode: "apc2",
            valid: false,
            reason: `Compensating action "${parsed.action}" rejected by default; pass { allowCompensating: true } explicitly.`,
            credential: parsed,
          });
          setLoading(false);
          return;
        }

        const data = await fetch(`${API}/dashboard/verify-offchain`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ credential: parsed, proof: parsed }),
        }).then((r) => r.json());
        setResult({ ...data, mode: "apc2" });
      } else {
        const data = await fetch(`${API}/verify-proof/${encodeURIComponent(input)}`).then((r) => r.json());
        setResult({ ...data, mode: "txid" });
      }
    } catch (e) {
      setError(e.message);
    }
    setLoading(false);
  };

  const isJsonInput = inputVal.trim().startsWith("{");
  const record = result?.event || result?.credential || null;
  const badge = schemeBadge(record?.scheme_id);
  const resolvedTxId = result?.txId || (!isJsonInput ? inputVal.trim() : "");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 920 }}>
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 14 }}>
          Verify TxID, APC-2 JSON, or EvidenceBundle JSON
        </div>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
          <textarea
            aria-label="Algorand transaction ID, APC-2 JSON credential, or EvidenceBundle JSON"
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            placeholder={"TXID (52-char Algorand transaction ID)\n\n— or —\n\nPaste an APC-2 JSON credential or EvidenceBundle JSON (downloaded from Live Demo)\n\nEvidenceBundle hash chains are verified locally via Web Crypto SHA-256."}
            rows={5}
            className="studio-input"
            style={{ flex: 1, minWidth: 260, resize: "vertical", lineHeight: 1.6, background: "var(--bg-light)" }}
          />
          <button
            type="button"
            onClick={verify}
            disabled={loading || !inputVal.trim()}
            className="studio-pill studio-pill--cobalt"
            style={{ minHeight: 44 }}
          >
            {loading ? "Verifying…" : "Verify"}
          </button>
        </div>
        <div style={{ marginTop: 10, fontFamily: "var(--mono)", fontSize: "0.72rem", color: "var(--ink-muted-light)" }}>
          Tip: download <code>algopay-evidence-&lt;caseId&gt;.json</code> from{" "}
          <a href="#/demo" style={{ color: "var(--blue)" }}>Live Demo</a> and paste it here to verify receipt chain linkage, <code>payment_terms_fingerprint</code>, and compensating-action guards offline.
        </div>
        {error && (
          <div role="alert" style={{ marginTop: 12, color: "var(--err-ink)", fontFamily: "var(--mono)", fontSize: "0.78rem" }}>
            {error}
          </div>
        )}
      </section>

      {result && result.mode === "evidence_bundle" && (
        <section className="studio-card" style={{ overflow: "hidden" }}>
          <div
            style={{
              padding: "16px 22px",
              background: result.valid ? "var(--ok-bg)" : "var(--err-bg)",
              borderBottom: "1px solid var(--border-light)",
              display: "flex",
              alignItems: "center",
              gap: 14,
            }}
          >
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: "50%",
                background: result.valid ? "var(--ok-ink)" : "var(--err-ink)",
                color: "#ffffff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              {result.valid ? "✓" : "✗"}
            </div>
            <div>
              <div style={{ fontWeight: 600, fontSize: "0.95rem", color: result.valid ? "var(--ok-ink)" : "var(--err-ink)" }}>
                {result.valid
                  ? `Digest & Hash-Chain Valid (${result.check.chain?.count ?? 0} receipts — sig unchecked in browser)`
                  : "EvidenceBundle Verification Failed"}
              </div>
              <div style={{ color: "var(--ink-muted-light)", fontFamily: "var(--mono)", fontSize: "0.73rem", marginTop: 2 }}>
                {result.valid ? result.check.signatureNote : result.reason}
              </div>
            </div>
          </div>

          <div style={{ padding: 22, display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
              {["payment_state", "fulfillment_state", "attestation_state"].map((axis) => {
                const val = result.bundle?.projection?.[axis] || "—";
                const tone = axisStateTone(val, false);
                return (
                  <div key={axis} style={{ padding: "10px 12px", borderRadius: 12, background: tone.bg, border: `1px solid ${tone.border}` }}>
                    <div className="eyebrow" style={{ fontSize: "0.62rem", marginBottom: 4 }}>{axis}</div>
                    <div style={{ fontFamily: "var(--mono)", fontSize: "0.76rem", fontWeight: 600, color: tone.color }}>{val}</div>
                  </div>
                );
              })}
            </div>

            <div style={{ fontFamily: "var(--mono)", fontSize: "0.74rem", display: "grid", gap: 6 }}>
              <div>case_id: <strong>{result.bundle?.case_id || "—"}</strong></div>
              <div>payment_terms_fingerprint: <strong>{result.bundle?.payment_terms_fingerprint ? `${String(result.bundle.payment_terms_fingerprint).slice(0, 28)}…` : "—"}</strong></div>
              <div>on-chain tx_id: <strong>{result.bundle?.tx_id || "none (off-chain only)"}</strong></div>
              <div style={{ color: "var(--warn-ink)" }}>
                Cross-context check: ProofVerifier.verifyOffchain(statusReceipt) = <strong>REJECTED — not APC-2</strong>
              </div>
            </div>

            {result.check?.warnings?.length > 0 && (
              <div style={{ padding: "10px 14px", borderRadius: 12, background: "var(--warn-bg)", border: "1px solid var(--warn-border)", color: "var(--warn-ink)", fontFamily: "var(--mono)", fontSize: "0.74rem" }}>
                {result.check.warnings.map((w, i) => (
                  <div key={i}>⚠ {w}</div>
                ))}
              </div>
            )}

            {result.check?.errors?.length > 0 && (
              <div role="alert" style={{ padding: "10px 14px", borderRadius: 12, background: "var(--err-bg)", border: "1px solid var(--err-border)", color: "var(--err-ink)", fontFamily: "var(--mono)", fontSize: "0.74rem" }}>
                {result.check.errors.map((err, i) => (
                  <div key={i}>✗ {err}</div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {result && result.mode === "status_receipt" && (
        <section className="studio-card" style={{ padding: 22, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontWeight: 600, fontSize: "0.95rem", color: result.valid ? "var(--ok-ink)" : "var(--err-ink)" }}>
            {result.valid ? "✓ StatusReceipt Structure & Digest Valid" : `✗ StatusReceipt Invalid: ${result.reason}`}
          </div>
          <div style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--warn-ink)" }}>
            Cross-context check: <strong>ProofVerifier.verifyOffchain() = REJECTED — not APC-2</strong> ({result.crossContext?.reason})
          </div>
          {result.compGuard?.rejected && (
            <div style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "#6d28d9" }}>
              {result.compGuard.reason}
            </div>
          )}
        </section>
      )}

      {result && (result.mode === "apc2" || result.mode === "txid") && (
        <section className="studio-card" style={{ overflow: "hidden" }}>
          <div
            style={{
              padding: "16px 22px",
              background: result.valid ? "var(--ok-bg)" : "var(--err-bg)",
              borderBottom: "1px solid var(--border-light)",
              display: "flex",
              alignItems: "center",
              gap: 14,
            }}
          >
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: "50%",
                background: result.valid ? "var(--ok-ink)" : "var(--err-ink)",
                color: "#ffffff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                flexShrink: 0,
              }}
            >
              {result.valid ? "✓" : "✗"}
            </div>
            <div>
              <div style={{ fontWeight: 600, fontSize: "0.95rem", color: result.valid ? "var(--ok-ink)" : "var(--err-ink)" }}>
                {result.valid
                  ? isJsonInput
                    ? "Credential Valid — Verified Off-Chain"
                    : "Proof Valid — ARC-28 PaymentVerifiedV2 Verified On-Chain"
                  : "Verification Failed"}
              </div>
              <div style={{ color: "var(--ink-muted-light)", fontFamily: "var(--mono)", fontSize: "0.75rem", marginTop: 2 }}>
                {result.valid
                  ? `${badge.label}${record?.oracle_key_id ? ` · key ${String(record.oracle_key_id).slice(0, 14)}…` : ""}`
                  : result.reason || "Invalid proof or credential"}
              </div>
            </div>
          </div>

          {record && (
            <div
              style={{
                padding: 22,
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
                gap: 24,
              }}
            >
              <div>
                <div className="eyebrow" style={{ fontSize: "0.68rem", marginBottom: 12 }}>
                  {result.event ? "ARC-28 Event Fields" : "APC-2 Credential Fields"}
                </div>
                {[
                  ["canonical_id", record.canonical_id || "—"],
                  ["action", record.action || "—"],
                  ["amount", formatMinorAmount(record.amount_minor, record.currency)],
                  ["currency", record.currency || "—"],
                  ["scheme", badge.label],
                ].map(([k, v]) => (
                  <div
                    key={k}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      padding: "7px 0",
                      borderBottom: "1px solid var(--border-light)",
                      gap: 12,
                      fontFamily: "var(--mono)",
                      fontSize: "0.75rem",
                    }}
                  >
                    <span style={{ color: "var(--ink-muted-light)" }}>{k}</span>
                    <span style={{ color: k === "canonical_id" ? "var(--blue)" : "#000000", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", textAlign: "right" }}>
                      {v}
                    </span>
                  </div>
                ))}
              </div>

              <div>
                <div className="eyebrow" style={{ fontSize: "0.68rem", marginBottom: 12 }}>
                  Cryptographic Metadata
                </div>
                {[
                  ["oracle_key_id", record.oracle_key_id ? `${String(record.oracle_key_id).slice(0, 20)}…` : "—"],
                  ["metadata_hash", record.metadata_hash ? `${String(record.metadata_hash).slice(0, 20)}…` : "—"],
                  ["timestamp", record.timestamp ? new Date(Number(record.timestamp) * 1000).toLocaleString() : "—"],
                  ["expires_at", record.expires_at ? new Date(Number(record.expires_at) * 1000).toLocaleString() : "—"],
                  ["signer_bitmask", record.signer_bitmask !== undefined ? String(record.signer_bitmask) : "0"],
                ].map(([k, v]) => (
                  <div
                    key={k}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      padding: "7px 0",
                      borderBottom: "1px solid var(--border-light)",
                      gap: 12,
                      fontFamily: "var(--mono)",
                      fontSize: "0.75rem",
                    }}
                  >
                    <span style={{ color: "var(--ink-muted-light)" }}>{k}</span>
                    <span>{v}</span>
                  </div>
                ))}

                {!isJsonInput && resolvedTxId && explorerBase && (
                  <div style={{ marginTop: 16 }}>
                    <a
                      href={`${explorerBase}/transaction/${encodeURIComponent(resolvedTxId)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="studio-pill studio-pill--black"
                      style={{ width: "100%" }}
                    >
                      View on Lora ↗
                    </a>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  TAB 3 — Isolated Admin Logs (runtime operator URL + memory-only Bearer token)
// ─────────────────────────────────────────────────────────────────────────────
function LogsTab() {
  const [adminUrl, setAdminUrl] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [logs, setLogs] = useState([]);
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("idle"); // idle | connecting | connected | disconnected
  const [errMsg, setErrMsg] = useState("");

  const logRef = useRef(null);
  const pausedRef = useRef(false);
  const abortRef = useRef(null);

  const disconnect = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setStatus("idle");
  };

  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort();
      setSessionToken("");
    };
  }, []);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    if (!paused && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs, paused]);

  const connect = async () => {
    const url = adminUrl.trim();
    const token = sessionToken.trim();
    if (!url || !token) {
      setErrMsg("Provide both the isolated admin stream URL and short-lived session token.");
      return;
    }

    disconnect();
    setErrMsg("");
    setStatus("connecting");
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch(url, {
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`Admin stream rejected connection (HTTP ${res.status})`);
      }

      setStatus("connected");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() || "";

        for (const chunk of chunks) {
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            if (pausedRef.current) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const entry = JSON.parse(raw);
              setLogs((prev) => [...prev.slice(-300), entry]);
            } catch {
              /* ignore heartbeat */
            }
          }
        }
      }

      if (!controller.signal.aborted) setStatus("disconnected");
    } catch (e) {
      if (e?.name !== "AbortError") {
        setErrMsg(e?.message || "Failed to connect to admin event stream.");
        setStatus("disconnected");
      }
    }
  };

  const levelColor = { info: "#f0f1fa", warn: "#fbbf24", error: "#ff7b72", system: "#6ee7ff" };
  const visible = logs.filter((l) => {
    if (!filter) return true;
    return JSON.stringify(l).toLowerCase().includes(filter.toLowerCase());
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <section className="studio-card" style={{ padding: 20 }}>
        <div className="eyebrow" style={{ marginBottom: 12 }}>
          Isolated Admin Event Stream (Memory-Only Session Token)
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <input
            aria-label="Isolated admin stream URL"
            value={adminUrl}
            onChange={(e) => setAdminUrl(e.target.value)}
            placeholder="http://127.0.0.1:5001/admin/events"
            className="studio-input"
            style={{ flex: 1, minWidth: 220 }}
          />
          <input
            aria-label="Short-lived Bearer session token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={sessionToken}
            onChange={(e) => setSessionToken(e.target.value)}
            placeholder="Short-lived session token (cleared on unmount)"
            className="studio-input"
            style={{ flex: 1, minWidth: 220 }}
          />
          {status === "connected" || status === "connecting" ? (
            <button
              type="button"
              onClick={disconnect}
              className="studio-pill studio-pill--danger"
              style={{ minHeight: 44 }}
            >
              Disconnect
            </button>
          ) : (
            <button
              type="button"
              onClick={connect}
              disabled={!adminUrl.trim() || !sessionToken.trim()}
              className="studio-pill studio-pill--cobalt"
              style={{ minHeight: 44 }}
            >
              Connect
            </button>
          )}
        </div>
        {errMsg && (
          <div role="alert" style={{ marginTop: 10, color: "var(--err-ink)", fontFamily: "var(--mono)", fontSize: "0.75rem" }}>
            {errMsg}
          </div>
        )}
      </section>

      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <Badge
          color={
            status === "connected"
              ? "var(--ok-ink)"
              : status === "connecting"
                ? "var(--warn-ink)"
                : status === "disconnected"
                  ? "var(--err-ink)"
                  : "var(--ink-muted-light)"
          }
          bg={
            status === "connected"
              ? "var(--ok-bg)"
              : status === "connecting"
                ? "var(--warn-bg)"
                : status === "disconnected"
                  ? "var(--err-bg)"
                  : "#ffffff"
          }
          border="var(--border-light-strong)"
        >
          ● {status}
        </Badge>
        <input
          aria-label="Filter log stream"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter logs…"
          className="studio-input"
          style={{ flex: 1, minWidth: 180, background: "#ffffff" }}
        />
        <button
          type="button"
          onClick={() => setPaused((p) => !p)}
          className={paused ? "studio-pill studio-pill--cobalt" : "studio-pill studio-pill--ghost-light"}
          style={{ minHeight: 44 }}
        >
          {paused ? "▶ Resume" : "⏸ Pause"}
        </button>
        <button
          type="button"
          onClick={() => setLogs([])}
          className="studio-pill studio-pill--ghost-light"
          style={{ minHeight: 44 }}
        >
          Clear
        </button>
        <span style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--ink-muted-light)" }}>
          {visible.length} entries
        </span>
      </div>

      {/* Crisp #000 Obsidian Terminal Card */}
      <section
        className="studio-card--obsidian"
        data-theme="dark"
        aria-label="Admin log stream terminal"
        style={{ display: "flex", flexDirection: "column", minHeight: 380, maxHeight: "60vh", overflow: "hidden" }}
      >
        <div
          style={{
            padding: "12px 18px",
            borderBottom: "1px solid var(--border-dark)",
            background: "var(--bg-dark-surface)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", color: "#ffffff" }}>
            adminApp — redacted log stream
          </span>
          <span style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--lime)" }}>
            MEMORY-ONLY
          </span>
        </div>

        <div
          ref={logRef}
          style={{
            flex: 1,
            overflowY: "auto",
            padding: "14px 18px",
            fontFamily: "var(--mono)",
            fontSize: "0.75rem",
            lineHeight: 1.8,
          }}
        >
          {visible.length === 0 && (
            <div style={{ color: "var(--ink-muted-dark)", padding: "20px 0" }}>
              Enter your private adminApp stream URL and short-lived session token above, then click
              Connect. Public unauthenticated /events is disabled in v2.2.
            </div>
          )}
          {visible.map((l, i) => (
            <div
              key={i}
              style={{
                display: "flex",
                gap: 10,
                borderBottom: "1px solid var(--border-dark)",
                padding: "4px 0",
              }}
            >
              <span style={{ color: "var(--ink-muted-dark)", flexShrink: 0 }}>
                {String(l.ts || l.time || "").slice(11, 19) || "--:--:--"}
              </span>
              <span
                style={{
                  color: levelColor[l.level] || "var(--ink-muted-dark)",
                  flexShrink: 0,
                  width: 44,
                }}
              >
                {String(l.level || "INFO").toUpperCase().slice(0, 4)}
              </span>
              <span style={{ color: levelColor[l.level] || "#f0f1fa", flex: 1, wordBreak: "break-word" }}>
                {l.msg || l.message || JSON.stringify(l)}
              </span>
              {l.requestId && (
                <span style={{ color: "var(--cyan-ribbon)", flexShrink: 0, fontSize: "0.68rem" }}>
                  {String(l.requestId).slice(0, 8)}
                </span>
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  TAB 4 — SDK Setup (v2.2 / StatusReceipt + APC-2)
// ─────────────────────────────────────────────────────────────────────────────
const SDK_SNIPPETS = {
  evidence: `// Signed off-chain lifecycle receipts (AlgoPay:StatusReceipt:v1:)
// Use anchoringEnabled: false only for local dev/sandbox overrides.
import {
  AlgoPayClient,
  computePaymentTermsFingerprint,
  verifyEvidenceBundle,
  isCompensatingAction,
} from "@algopayoracle/oracle-sdk";

const client = new AlgoPayClient({ signer, anchoringEnabled: false });

const termsFp = computePaymentTermsFingerprint({
  method: "POST",
  path: "/x402/report",
  amount_minor: 10050,
  currency: "INR",
});

const receipt = await client.signStatusReceipt({
  receipt_id: "rcpt_01", case_id: "case_01", canonical_id: "demo:case_01",
  sequence: 1, event_type: "SETTLEMENT_PENDING",
  payment_state: "SETTLEMENT_PENDING", fulfillment_state: "DELIVERY_UNCONFIRMED",
  attestation_state: "SKIPPED_OFFCHAIN_ONLY",
  observed_at: Math.floor(Date.now() / 1000), source: "reconciler",
  source_event_id: "ev_01", payment_terms_fingerprint: termsFp,
  merchant_metadata_hash, source_evidence_hash, previous_receipt_hash: "0".repeat(64),
});

const verified = verifyEvidenceBundle(bundle, { expectedOraclePublicKey });
console.log(verified.valid, isCompensatingAction("refund:manual"));`,

  node: `// Algorand TestNet finality anchoring (AlgoPayOracleV2 #782200127)
import {
  AlgoPayClient,
  FalconOracleSigner,
} from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSeed(seedBytes);
const client = new AlgoPayClient({
  signer,
  anchoringEnabled: true,
  feePayer: { addr: feePayerAddr, transactionSigner: feePayerSigner },
  network:  process.env.ALGO_NETWORK || "testnet",
  appId:    Number(process.env.ALGO_APP_ID || 782200127),
});

const result = await client.verifyAndCommit({
  payment_id:   "pay_XXXXXXX",
  amount_minor: 10050, // ₹100.50 in paise (exact ISO-4217 minor units)
  currency:     "INR",
  action:       "unlock",
  provider:     "razorpay",
});

console.log(result.txId, result.credential.scheme_id);`,

  razorpay: `import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";
import { createOrderStore } from "@algopayoracle/oracle-sdk/stores";

const adapter = new RazorpayAdapter({
  keyId:      process.env.RAZORPAY_KEY_ID,
  keySecret:  process.env.RAZORPAY_KEY_SECRET,
  orderStore: createOrderStore({ redisClient: redis }),
});

app.post("/webhook/razorpay", async (req, res) => {
  const result = adapter.parseWebhook(req.rawBody, req.headers);
  if (!result.ok) return res.status(result.ignored ? 200 : 401).end();

  // Persist PaymentState + outbox row atomically (FOR UPDATE SKIP LOCKED)
  await enqueueSettlement(result.event);
  res.status(200).json({ ok: true });
});`,

  verify: `// Browser-safe subpath: zero Node built-ins, zero algosdk overhead
import {
  buildStatusReceiptDigest,
  verifyReceiptChain,
  validateAPC2Structure,
  isCompensatingAction,
} from "@algopayoracle/oracle-sdk/verify";

// Status receipts & compensating actions NEVER verify as terminal APC-2 proofs
if (isCompensatingAction(action)) throw new Error("Compensating action rejected");
const check = validateAPC2Structure(credential);
if (!check.valid) throw new Error(check.errors.join(", "));`,
};

function SDKTab() {
  const [lang, setLang] = useState("evidence");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = () => {
    navigator.clipboard?.writeText(SDK_SNIPPETS[lang]).catch(() => {});
    setCopied(true);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 900 }}>
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 12 }}>
          Install Package
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            background: "var(--bg-light)",
            border: "1px solid var(--border-light-strong)",
            borderRadius: "var(--radius-input)",
            padding: "13px 18px",
            fontFamily: "var(--mono)",
            fontSize: "0.875rem",
          }}
        >
          <span style={{ color: "var(--blue)" }}>$</span>
          <span style={{ color: "#000000" }}>npm install @algopayoracle/oracle-sdk</span>
        </div>
        <div style={{ marginTop: 14, display: "flex", gap: 14, flexWrap: "wrap", fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--ink-muted-light)" }}>
          {["Node ≥20", "TypeScript", "APC-2 / Falcon-1024", "Browser /verify", "MIT License"].map((item) => (
            <span key={item}>
              <span style={{ color: "var(--ok-ink)" }}>✓</span> {item}
            </span>
          ))}
        </div>
      </section>

      <section className="studio-card--obsidian" data-theme="dark" style={{ overflow: "hidden" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            borderBottom: "1px solid var(--border-dark)",
            background: "var(--bg-dark-surface)",
            padding: "0 14px",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", overflowX: "auto" }}>
            {[
              ["evidence", "Off-Chain Evidence"],
              ["node", "Anchor #782200127"],
              ["razorpay", "Webhook + Outbox"],
              ["verify", "Browser /verify"],
            ].map(([k, l]) => (
              <button
                key={k}
                type="button"
                onClick={() => setLang(k)}
                style={{
                  padding: "12px 16px",
                  border: 0,
                  borderBlockEnd: lang === k ? "2px solid var(--lime)" : "2px solid transparent",
                  background: "transparent",
                  color: lang === k ? "var(--lime)" : "var(--ink-muted-dark)",
                  fontFamily: "var(--mono)",
                  fontSize: "0.78rem",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {l}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="studio-pill studio-pill--ghost-dark"
            style={{ minHeight: 30, padding: "0 12px", fontSize: "0.68rem" }}
          >
            <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
        <div style={{ padding: "20px 22px", overflowX: "auto" }}>
          <pre
            style={{
              fontFamily: "var(--mono)",
              fontSize: "0.8rem",
              lineHeight: 1.75,
              color: "#f0f1fa",
              margin: 0,
            }}
          >
            {SDK_SNIPPETS[lang]}
          </pre>
        </div>
      </section>

      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 14 }}>
          Production Env Vars (Backend)
        </div>
        {[
          ["ALGOPAY_ANCHOR_ENABLED", "optional", "Defaults ON when ALGO_APP_ID is set. Set false only as dev/sandbox override"],
          ["DATABASE_URL", "production", "Postgres payment_cases, status_receipts & outbox_jobs ledger"],
          ["REDIS_URL", "production", "BullMQ reconciliation/attestation queues & SSE wake-up pings"],
          ["ALGO_APP_ID", "production", "AlgoPayOracleV2 app ID (TestNet: 782200127); enables anchoring by default"],
          ["FEE_PAYER_MNEMONIC", "production", "Required whenever anchoring is enabled"],
          ["SSE_TOKEN_SECRET", "required", "HMAC secret for scoped /orders/:id/events tokens"],
          ["ALLOWED_ORIGINS", "production", "CORS origin allowlist"],
          ["ADMIN_PORT", "optional", "Isolated operational adminApp port (default: 5001)"],
        ].map(([k, badge, desc]) => (
          <div
            key={k}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              padding: "10px 0",
              borderBottom: "1px solid var(--border-light)",
              flexWrap: "wrap",
            }}
          >
            <code style={{ color: "var(--blue)", fontFamily: "var(--mono)", fontSize: "0.78rem", minWidth: 210 }}>
              {k}
            </code>
            <Badge
              color={
                badge === "required"
                  ? "var(--err-ink)"
                  : badge === "production"
                    ? "var(--warn-ink)"
                    : "var(--ink-muted-light)"
              }
              bg={
                badge === "required"
                  ? "var(--err-bg)"
                  : badge === "production"
                    ? "var(--warn-bg)"
                    : "var(--bg-light)"
              }
              border={
                badge === "required"
                  ? "var(--err-border)"
                  : badge === "production"
                    ? "var(--warn-border)"
                    : "var(--border-light)"
              }
            >
              {badge}
            </Badge>
            <span style={{ color: "var(--ink-muted-light)", fontSize: "0.875rem" }}>{desc}</span>
          </div>
        ))}
      </section>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  ROOT — Accessible ARIA tablist (single row, arrow keys, forced-colors safe)
// ─────────────────────────────────────────────────────────────────────────────
export default function DashboardPage() {
  const [tab, setTab] = useState("txns");
  const [stats, setStats] = useState(null);
  const tabRefs = useRef({});

  useEffect(() => {
    fetch(`${API}/dashboard/stats`)
      .then((r) => r.json())
      .then(setStats)
      .catch(() => {});
    const id = setInterval(() => {
      fetch(`${API}/dashboard/stats`)
        .then((r) => r.json())
        .then(setStats)
        .catch(() => {});
    }, 30000);
    return () => clearInterval(id);
  }, []);

  const selectTab = (nextId, moveFocus = false) => {
    setTab(nextId);
    const el = tabRefs.current[nextId];
    if (el) {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (moveFocus) el.focus();
    }
  };

  const handleTabKeyDown = (e, idx) => {
    let nextIdx;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TABS.length - 1;
    else return;

    e.preventDefault();
    selectTab(TABS[nextIdx].id, true);
  };

  const networkLabel = stats?.network ? formatNetworkLabel(stats.network) : "Connecting…";

  return (
    <main
      data-theme="light"
      style={{
        minHeight: "100vh",
        background: "var(--bg-light)",
        color: "var(--ink-dark)",
        paddingTop: 92,
        paddingBottom: 72,
      }}
    >
      <div className="studio-container">
        <CrosshairRail label="Developer Console" style={{ marginBottom: 18 }} />

        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 20,
            flexWrap: "wrap",
            marginBottom: 24,
          }}
        >
          <div>
            <h1 className="display-sub" style={{ marginBottom: 6 }}>
              Oracle Dashboard
            </h1>
            <p style={{ color: "var(--ink-muted-light)", fontSize: "0.9375rem" }}>
              Inspect 3-axis recovery cases, verify APC-2 or EvidenceBundle proofs, manage registry keys, and stream isolated admin logs.
            </p>
          </div>

          <div
            style={{
              display: "flex",
              gap: 14,
              flexWrap: "wrap",
              alignItems: "center",
              padding: "10px 16px",
              background: "#ffffff",
              border: "1px solid var(--border-light)",
              borderRadius: "var(--radius-pill)",
              fontFamily: "var(--mono)",
              fontSize: "0.75rem",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span className="pill-dot pill-dot--live-light" aria-hidden="true" />
              {networkLabel}
            </span>
            <span style={{ color: "var(--ink-muted-light)" }}>
              Paused: <strong style={{ color: stats?.paused ? "var(--warn-ink)" : "#000000" }}>{stats?.paused ? "YES" : "NO"}</strong>
            </span>
            <span style={{ color: "var(--ink-muted-light)" }}>
              Immutable: <strong style={{ color: stats?.immutable ? "var(--ok-ink)" : "#000000" }}>{stats?.immutable ? "YES" : "NO"}</strong>
            </span>
          </div>
        </div>

        {/* Accessible ARIA Tablist */}
        <div
          role="tablist"
          aria-label="Dashboard sections"
          className="tabs-bar"
        >
          {TABS.map((t, idx) => {
            const isSelected = tab === t.id;
            return (
              <button
                key={t.id}
                ref={(el) => {
                  tabRefs.current[t.id] = el;
                }}
                id={`dash-tab-${t.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                tabIndex={isSelected ? 0 : -1}
                onClick={() => selectTab(t.id, false)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        {/* Active Tabpanel (styling on inner wrapper per Modern Web Guidance) */}
        <div
          role="tabpanel"
          id="dash-panel"
          aria-labelledby={`dash-tab-${tab}`}
          tabIndex={0}
        >
          <div className="tab-panel-inner">
            {tab === "txns" && <TxnsTab stats={stats} />}
            {tab === "explorer" && <ExplorerTab stats={stats} />}
            {tab === "oracle" && <WalletGovernancePanel stats={stats} />}
            {tab === "logs" && <LogsTab />}
            {tab === "sdk" && <SDKTab />}
          </div>
        </div>
      </div>
    </main>
  );
}
