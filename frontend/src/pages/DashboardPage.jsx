import { useState, useEffect, useRef } from "react";
import CrosshairRail from "../components/CrosshairRail";
import WalletGovernancePanel from "../components/WalletGovernancePanel";
import { formatMinorAmount, formatNetworkLabel, schemeBadge } from "../lib/format";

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
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState({ provider: "", search: "" });
  const [selected, setSelected] = useState(null);

  const networkLabel = stats?.network ? formatNetworkLabel(stats.network) : "—";

  const loadTxns = () => {
    setLoading(true);
    fetch(`${API}/dashboard/transactions?limit=50`)
      .then((r) => r.json())
      .then((d) => {
        setTxns(d.transactions || []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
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
          label="Total Verified"
          value={stats?.total_verified ?? "—"}
          accent="var(--ok-ink)"
          sub={stats?.network ? `on Algorand ${networkLabel}` : "on-chain count"}
        />
        <StatCard label="Loaded Rows" value={txns.length} sub="from settlements ledger" />
        <StatCard
          label="Active Oracles"
          value={stats?.active_oracle_count ?? stats?.oracle_count ?? "—"}
          sub="active registry keys"
        />
        <StatCard
          label="Contract"
          value={stats?.app_id ? `#${stats.app_id}` : "—"}
          accent="var(--blue)"
          sub={networkLabel}
        />
      </div>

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
//  TAB 2 — Verification Explorer (GET /verify-proof/:txId + POST /dashboard/verify-offchain)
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
        let credential;
        try {
          credential = JSON.parse(input);
        } catch {
          setError("Invalid JSON — check the pasted APC-2 credential block.");
          setLoading(false);
          return;
        }
        const data = await fetch(`${API}/dashboard/verify-offchain`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ credential, proof: credential }),
        }).then((r) => r.json());
        setResult(data);
      } else {
        const data = await fetch(`${API}/verify-proof/${encodeURIComponent(input)}`).then((r) => r.json());
        setResult(data);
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
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 900 }}>
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 14 }}>
          Enter TxID or Paste APC-2 JSON Credential
        </div>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
          <textarea
            aria-label="Algorand transaction ID or APC-2 JSON credential"
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            placeholder={"TXID (52-char Algorand transaction ID)\n\n— or —\n\nPaste an APC-2 JSON credential here to verify offline"}
            rows={4}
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
            {loading ? "Verifying…" : "Verify Proof"}
          </button>
        </div>
        {error && (
          <div role="alert" style={{ marginTop: 12, color: "var(--err-ink)", fontFamily: "var(--mono)", fontSize: "0.78rem" }}>
            {error}
          </div>
        )}
      </section>

      {result && (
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
              Connect. Public unauthenticated /events is disabled in v2.0.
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
//  TAB 4 — SDK Setup (v2.0 / APC-2)
// ─────────────────────────────────────────────────────────────────────────────
const SDK_SNIPPETS = {
  node: `// npm install @algopayoracle/oracle-sdk
import {
  AlgoPayClient,
  FalconOracleSigner,
} from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSecretKey(secretKeyBytes);
const client = new AlgoPayClient({
  signer,
  feePayer: { addr: feePayerAddr, transactionSigner: feePayerSigner },
  network:  process.env.ALGO_NETWORK || "testnet",
  appId:    Number(process.env.ALGO_APP_ID),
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
import { createRedisOrderStore } from "@algopayoracle/oracle-sdk/stores";

const adapter = new RazorpayAdapter({
  keyId:      process.env.RAZORPAY_KEY_ID,
  keySecret:  process.env.RAZORPAY_KEY_SECRET,
  orderStore: createRedisOrderStore(redis),
});

app.post("/webhook/razorpay", async (req, res) => {
  const event = adapter.parseWebhook(req.rawBody, req.headers["x-razorpay-signature"]);
  if (!event) return res.status(401).end();

  // Deduplicate in Postgres (ON CONFLICT canonical_id) & enqueue BullMQ job
  await enqueueSettlement(event);
  res.status(200).json({ ok: true });
});`,

  verify: `// Browser-safe subpath: zero Node built-ins, zero algosdk overhead
import {
  buildApc2Digest,
  validateAPC2Structure,
} from "@algopayoracle/oracle-sdk/verify";

const check = validateAPC2Structure(credential);
if (!check.valid) {
  throw new Error(check.errors.join(", "));
}`,
};

function SDKTab() {
  const [lang, setLang] = useState("node");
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
              ["node", "Falcon-1024"],
              ["razorpay", "Webhook + BullMQ"],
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
          ["REDIS_URL", "production", "BullMQ queue & Algorand order-event Pub/Sub"],
          ["DATABASE_URL", "production", "Postgres settlements & orders ledger"],
          ["ALGO_APP_ID", "required", "Deployed AlgoPayOracleV2 contract App ID"],
          ["FEE_PAYER_MNEMONIC", "required", "Decoupled Ed25519 hot fee-payer wallet"],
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
              Inspect settlements, verify APC-2 proofs, manage registry keys, and stream isolated admin logs.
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
