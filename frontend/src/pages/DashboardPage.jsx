import { useState, useEffect, useRef } from "react";
import WalletGovernancePanel from "../components/WalletGovernancePanel";
import { formatMinorAmount, formatNetworkLabel, schemeBadge } from "../lib/format";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";

// ── Shared primitives ─────────────────────────────────────────────────────────
const Pill = ({ children, color = "var(--accent)" }) => (
  <span style={{ padding: "2px 9px", background: `${color}12`, color, border: `1px solid ${color}28`, borderRadius: 12, fontFamily: "var(--mono)", fontSize: 10, whiteSpace: "nowrap" }}>
    {children}
  </span>
);

const Card = ({ children, style }) => (
  <div style={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: "var(--rl)", ...style }}>
    {children}
  </div>
);

const StatCard = ({ label, value, sub, accent }) => (
  <Card style={{ padding: "18px 20px" }}>
    <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 8 }}>{label}</div>
    <div style={{ fontSize: 28, fontWeight: 700, color: accent || "var(--text)", fontFamily: "var(--mono)", marginBottom: 4 }}>{value ?? "—"}</div>
    {sub && <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>{sub}</div>}
  </Card>
);

function Spinner({ size = 16 }) {
  return <div style={{ width: size, height: size, border: "2px solid var(--border)", borderTop: "2px solid var(--accent)", borderRadius: "50%", animation: "spin .8s linear infinite", flexShrink: 0 }} />;
}

const STATUS_COLOR = {
  confirmed: "var(--accent)",
  queued: "var(--blue)",
  signing: "var(--purple)",
  submitting: "var(--amber)",
  failed: "var(--red)",
  dead_letter: "var(--red)",
};

const TABS = [
  { id: "txns",     label: "Transactions" },
  { id: "explorer", label: "Verification Explorer" },
  { id: "oracle",   label: "Governance" },
  { id: "logs",     label: "Admin Logs" },
  { id: "sdk",      label: "SDK Setup" },
];

// ─────────────────────────────────────────────────────────────────────────────
//  TAB 1 — Transactions (Postgres settlements ledger)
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
  const providerColor = (p) =>
    p === "razorpay" ? "var(--blue)" : p === "demo" ? "var(--purple)" : p === "stripe" ? "var(--amber)" : "var(--text2)";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 12 }}>
        <StatCard label="TOTAL VERIFIED" value={stats?.total_verified ?? "—"} accent="var(--accent)" sub={stats?.network ? `on Algorand ${networkLabel}` : "on-chain count"} />
        <StatCard label="LOADED ROWS" value={txns.length} sub="from settlements ledger" />
        <StatCard label="ACTIVE ORACLES" value={stats?.active_oracle_count ?? stats?.oracle_count ?? "—"} sub="active registry keys" />
        <StatCard label="CONTRACT" value={stats?.app_id ? `#${stats.app_id}` : "—"} sub={networkLabel} />
      </div>

      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <input
          placeholder="Search by canonical_id, payment_id, order_id, txId…"
          value={filter.search}
          onChange={(e) => setFilter((f) => ({ ...f, search: e.target.value }))}
          style={{ flex: 1, minWidth: 220, padding: "9px 14px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text)", fontFamily: "var(--mono)", fontSize: 12, outline: "none" }}
        />
        <select
          value={filter.provider}
          onChange={(e) => setFilter((f) => ({ ...f, provider: e.target.value }))}
          style={{ padding: "9px 14px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text)", fontFamily: "var(--mono)", fontSize: 12, outline: "none" }}
        >
          <option value="">All providers</option>
          {providers.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
        <button
          onClick={loadTxns}
          style={{ padding: "9px 16px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 12, cursor: "pointer" }}
        >
          ↻ Refresh
        </button>
      </div>

      <Card style={{ overflowX: "auto" }}>
        <div style={{ minWidth: 780 }}>
          <div style={{ display: "grid", gridTemplateColumns: "2fr 0.8fr 1.2fr 0.9fr 0.8fr 1fr 0.8fr", gap: 8, padding: "10px 18px", borderBottom: "1px solid var(--border)", background: "var(--elevated)" }}>
            {["Canonical ID", "Provider", "Scheme", "Amount", "Status", "Tx ID", "Time"].map((h) => (
              <div key={h} style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px" }}>{h}</div>
            ))}
          </div>

          {loading && (
            <div style={{ padding: 32, display: "flex", alignItems: "center", justifyContent: "center", gap: 12 }}>
              <Spinner /> <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 12 }}>Loading settlements ledger…</span>
            </div>
          )}

          {!loading && filtered.length === 0 && (
            <div style={{ padding: 32, textAlign: "center", color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 12 }}>
              {txns.length === 0 ? "No verified settlements yet — run a demo payment first" : "No results match the filter"}
            </div>
          )}

          {!loading &&
            filtered.map((t, i) => {
              const rowKey = t.canonical_id || t.txId || String(i);
              const badge = schemeBadge(t.scheme_id);
              const isSelected = selected?.canonical_id === t.canonical_id && selected?.txId === t.txId;
              const timeSource = t.confirmed_at || t.created_at;
              return (
                <div
                  key={rowKey}
                  onClick={() => setSelected(isSelected ? null : t)}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "2fr 0.8fr 1.2fr 0.9fr 0.8fr 1fr 0.8fr",
                    gap: 8,
                    alignItems: "center",
                    padding: "12px 18px",
                    borderBottom: i < filtered.length - 1 ? "1px solid var(--border2)" : "none",
                    cursor: "pointer",
                    transition: "background .15s",
                    background: isSelected ? "var(--accent-dim)" : "transparent",
                  }}
                  onMouseEnter={(e) => {
                    if (!isSelected) e.currentTarget.style.background = "var(--elevated)";
                  }}
                  onMouseLeave={(e) => {
                    if (!isSelected) e.currentTarget.style.background = "transparent";
                  }}
                >
                  <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--accent)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {t.canonical_id}
                  </div>
                  <div><Pill color={providerColor(t.provider)}>{t.provider || "—"}</Pill></div>
                  <div><Pill color={badge.color}>{badge.label}</Pill></div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--text)" }}>
                    {formatMinorAmount(t.amount_minor, t.currency)}
                  </div>
                  <div><Pill color={STATUS_COLOR[t.status] || "var(--text2)"}>{t.status || "—"}</Pill></div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--text2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {t.txId && t.explorer_url ? (
                      <a href={t.explorer_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} style={{ color: "var(--blue)", textDecoration: "none" }}>
                        {t.txId.slice(0, 10)}…
                      </a>
                    ) : t.txId ? (
                      `${t.txId.slice(0, 10)}…`
                    ) : (
                      "—"
                    )}
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--text2)" }}>
                    {timeSource ? new Date(timeSource).toLocaleTimeString(undefined, { hour12: false }) : "—"}
                  </div>
                </div>
              );
            })}
        </div>
      </Card>

      {selected && (
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "12px 18px", borderBottom: "1px solid var(--border)", background: "var(--elevated)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--accent)", letterSpacing: "1px" }}>SETTLEMENT DETAIL</span>
            <button onClick={() => setSelected(null)} style={{ background: "transparent", border: "none", color: "var(--text2)", cursor: "pointer", fontSize: 16 }}>×</button>
          </div>
          <div style={{ padding: 20, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 20 }}>
            <div>
              <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 12 }}>APC-2 FIELDS</div>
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
                <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid var(--border2)", gap: 12 }}>
                  <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>{k}</span>
                  <span style={{ color: "var(--text)", fontFamily: "var(--mono)", fontSize: 11, textAlign: "right", overflow: "hidden", textOverflow: "ellipsis" }}>{v}</span>
                </div>
              ))}
            </div>
            <div>
              <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 12 }}>ON-CHAIN DATA</div>
              {[
                ["status", selected.status || "—"],
                ["txId", selected.txId || "—"],
                ["confirmed_at", selected.confirmed_at ? new Date(selected.confirmed_at).toLocaleString() : "—"],
                ["network", networkLabel],
              ].map(([k, v]) => (
                <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid var(--border2)", gap: 12 }}>
                  <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>{k}</span>
                  <span style={{ color: "var(--text)", fontFamily: "var(--mono)", fontSize: 11, maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", textAlign: "right" }}>{v}</span>
                </div>
              ))}
              {selected.explorer_url && (
                <div style={{ marginTop: 14 }}>
                  <a href={selected.explorer_url} target="_blank" rel="noreferrer" style={{ display: "block", padding: "9px 0", background: "var(--accent-dim)", border: "1px solid var(--border)", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 12, color: "var(--accent)", textDecoration: "none", textAlign: "center" }}>
                    View on Lora Explorer ↗
                  </a>
                </div>
              )}
            </div>
          </div>
        </Card>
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
          setError("Invalid JSON — check the pasted APC-2 credential block");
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
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 820 }}>
      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 16 }}>
          ENTER TXID OR PASTE APC-2 JSON CREDENTIAL
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <textarea
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            placeholder={"TXID (52-char Algorand transaction ID)\n\n— or —\n\nPaste an APC-2 JSON credential here to verify offline"}
            rows={4}
            style={{ flex: 1, minWidth: 260, padding: "11px 16px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text)", fontFamily: "var(--mono)", fontSize: 12, outline: "none", resize: "vertical", lineHeight: 1.6 }}
          />
          <button
            onClick={verify}
            disabled={loading || !inputVal.trim()}
            style={{ padding: "11px 24px", background: "var(--accent)", color: "#040810", border: "none", borderRadius: "var(--r)", fontFamily: "var(--sans)", fontWeight: 700, fontSize: 13, cursor: loading ? "default" : "pointer", opacity: loading || !inputVal.trim() ? 0.6 : 1, alignSelf: "flex-start" }}
          >
            {loading ? "Verifying…" : "Verify Proof"}
          </button>
        </div>
        {error && <div style={{ marginTop: 12, color: "var(--red)", fontFamily: "var(--mono)", fontSize: 12 }}>{error}</div>}
      </Card>

      {result && (
        <Card style={{ overflow: "hidden" }}>
          <div style={{ padding: "14px 20px", background: result.valid ? "var(--accent-dim)" : "rgba(248,113,113,.05)", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ width: 32, height: 32, borderRadius: "50%", background: result.valid ? "var(--accent)" : "var(--red)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <span style={{ color: "#040810", fontWeight: 700, fontSize: 14 }}>{result.valid ? "✓" : "✗"}</span>
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14, color: result.valid ? "var(--accent)" : "var(--red)" }}>
                {result.valid
                  ? isJsonInput
                    ? "Credential Valid — Verified Off-Chain"
                    : "Proof Valid — ARC-28 PaymentVerifiedV2 Verified On-Chain"
                  : "Verification Failed"}
              </div>
              <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11, marginTop: 2 }}>
                {result.valid
                  ? `${badge.label}${record?.oracle_key_id ? ` · key ${String(record.oracle_key_id).slice(0, 14)}…` : ""}`
                  : result.reason || "Invalid proof or credential"}
              </div>
            </div>
          </div>

          {record && (
            <div style={{ padding: 20, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 20 }}>
              <div>
                <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 12 }}>
                  {result.event ? "ARC-28 EVENT FIELDS" : "APC-2 CREDENTIAL FIELDS"}
                </div>
                {[
                  ["canonical_id", record.canonical_id || "—"],
                  ["action", record.action || "—"],
                  ["amount", formatMinorAmount(record.amount_minor, record.currency)],
                  ["currency", record.currency || "—"],
                  ["scheme", badge.label],
                ].map(([k, v]) => (
                  <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid var(--border2)", gap: 12 }}>
                    <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>{k}</span>
                    <span style={{ color: k === "canonical_id" ? "var(--accent)" : "var(--text)", fontFamily: "var(--mono)", fontSize: 11, maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", textAlign: "right" }}>
                      {v}
                    </span>
                  </div>
                ))}
              </div>
              <div>
                <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 12 }}>
                  CRYPTOGRAPHIC METADATA
                </div>
                {[
                  ["oracle_key_id", record.oracle_key_id ? `${String(record.oracle_key_id).slice(0, 20)}…` : "—"],
                  ["metadata_hash", record.metadata_hash ? `${String(record.metadata_hash).slice(0, 20)}…` : "—"],
                  ["timestamp", record.timestamp ? new Date(Number(record.timestamp) * 1000).toLocaleString() : "—"],
                  ["expires_at", record.expires_at ? new Date(Number(record.expires_at) * 1000).toLocaleString() : "—"],
                  ["signer_bitmask", record.signer_bitmask !== undefined ? String(record.signer_bitmask) : "0"],
                ].map(([k, v]) => (
                  <div key={k} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid var(--border2)", gap: 12 }}>
                    <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>{k}</span>
                    <span style={{ color: "var(--text)", fontFamily: "var(--mono)", fontSize: 11 }}>{v}</span>
                  </div>
                ))}

                {!isJsonInput && resolvedTxId && explorerBase && (
                  <div style={{ marginTop: 14 }}>
                    <a
                      href={`${explorerBase}/transaction/${encodeURIComponent(resolvedTxId)}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{ display: "block", padding: "9px 0", background: "var(--accent-dim)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--accent)", fontFamily: "var(--mono)", fontSize: 12, textDecoration: "none", textAlign: "center" }}
                    >
                      View on Lora ↗
                    </a>
                  </div>
                )}
              </div>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  TAB 3 — Isolated Admin Logs (runtime operator URL + short-lived session token)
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

  const levelColor = { info: "var(--text2)", warn: "var(--amber)", error: "var(--red)", system: "var(--blue)" };
  const visible = logs.filter((l) => {
    if (!filter) return true;
    return JSON.stringify(l).toLowerCase().includes(filter.toLowerCase());
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14, height: "calc(100vh - 180px)" }}>
      <Card style={{ padding: 16 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 10 }}>
          ISOLATED ADMIN EVENT STREAM (MEMORY-ONLY SESSION TOKEN)
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <input
            value={adminUrl}
            onChange={(e) => setAdminUrl(e.target.value)}
            placeholder="http://127.0.0.1:5001/admin/events"
            style={{ flex: 1, minWidth: 220, padding: "8px 12px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text)", fontFamily: "var(--mono)", fontSize: 11, outline: "none" }}
          />
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={sessionToken}
            onChange={(e) => setSessionToken(e.target.value)}
            placeholder="Short-lived session token (cleared on unmount)"
            style={{ flex: 1, minWidth: 220, padding: "8px 12px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text)", fontFamily: "var(--mono)", fontSize: 11, outline: "none" }}
          />
          {status === "connected" || status === "connecting" ? (
            <button onClick={disconnect} style={{ padding: "8px 16px", background: "transparent", color: "var(--red)", border: "1px solid rgba(248,113,113,.35)", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 11, cursor: "pointer" }}>
              Disconnect
            </button>
          ) : (
            <button onClick={connect} disabled={!adminUrl.trim() || !sessionToken.trim()} style={{ padding: "8px 16px", background: "var(--accent)", color: "#040810", border: "none", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700, cursor: "pointer", opacity: !adminUrl.trim() || !sessionToken.trim() ? 0.55 : 1 }}>
              Connect
            </button>
          )}
        </div>
        {errMsg && <div style={{ marginTop: 8, color: "var(--red)", fontFamily: "var(--mono)", fontSize: 11 }}>{errMsg}</div>}
      </Card>

      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <div style={{ width: 7, height: 7, borderRadius: "50%", background: status === "connected" ? "var(--accent)" : status === "connecting" ? "var(--amber)" : status === "disconnected" ? "var(--red)" : "var(--text3)", animation: status === "connected" ? "pulse 2s infinite" : "none" }} />
          <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--text2)" }}>{status}</span>
        </div>
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter logs…"
          style={{ flex: 1, minWidth: 180, padding: "8px 13px", background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", color: "var(--text)", fontFamily: "var(--mono)", fontSize: 11, outline: "none" }}
        />
        <button onClick={() => setPaused((p) => !p)} style={{ padding: "8px 16px", background: paused ? "var(--accent-dim)" : "var(--elevated)", color: paused ? "var(--accent)" : "var(--text2)", border: `1px solid ${paused ? "var(--border)" : "var(--border2)"}`, borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 11, cursor: "pointer" }}>
          {paused ? "▶ Resume" : "⏸ Pause"}
        </button>
        <button onClick={() => setLogs([])} style={{ padding: "8px 14px", background: "transparent", color: "var(--text2)", border: "1px solid var(--border2)", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 11, cursor: "pointer" }}>
          Clear
        </button>
        <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--text2)" }}>{visible.length} entries</span>
      </div>

      <Card style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column" }}>
        <div style={{ padding: "8px 16px", borderBottom: "1px solid var(--border)", background: "var(--elevated)", display: "flex", gap: 7, alignItems: "center" }}>
          {["#EF4444", "#FBBF24", "#00E5A0"].map((c, i) => (
            <div key={i} style={{ width: 10, height: 10, borderRadius: "50%", background: c, opacity: 0.6 }} />
          ))}
          <span style={{ marginLeft: 8, fontFamily: "var(--mono)", fontSize: 11, color: "var(--text2)" }}>
            adminApp — redacted log stream
          </span>
        </div>

        <div ref={logRef} style={{ flex: 1, overflowY: "auto", padding: "10px 16px", fontFamily: "var(--mono)", fontSize: 11, lineHeight: 1.85 }}>
          {visible.length === 0 && (
            <div style={{ color: "var(--text3)", padding: "20px 0" }}>
              Enter your private adminApp stream URL and short-lived session token above, then click Connect. Public unauthenticated /events is disabled in v2.0.
            </div>
          )}
          {visible.map((l, i) => (
            <div key={i} style={{ display: "flex", gap: 10, borderBottom: "1px solid var(--border2)", padding: "2px 0" }}>
              <span style={{ color: "var(--text3)", flexShrink: 0 }}>{String(l.ts || l.time || "").slice(11, 19) || "--:--:--"}</span>
              <span style={{ color: levelColor[l.level] || "var(--text2)", flexShrink: 0, width: 42 }}>{String(l.level || "INFO").toUpperCase().slice(0, 4)}</span>
              <span style={{ color: l.level === "error" ? "var(--red)" : l.level === "warn" ? "var(--amber)" : "var(--text2)", flex: 1 }}>
                {l.msg || l.message || JSON.stringify(l)}
              </span>
              {l.requestId && <span style={{ color: "var(--text3)", flexShrink: 0, fontSize: 10 }}>{String(l.requestId).slice(0, 8)}</span>}
            </div>
          ))}
        </div>
      </Card>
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

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 820 }}>
      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 14 }}>INSTALL</div>
        <div style={{ display: "flex", alignItems: "center", gap: 16, background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--r)", padding: "13px 18px", fontFamily: "var(--mono)", fontSize: 14 }}>
          <span style={{ color: "var(--accent)" }}>$</span>
          <span style={{ color: "var(--text)" }}>npm install @algopayoracle/oracle-sdk</span>
        </div>
        <div style={{ marginTop: 12, display: "flex", gap: 12, flexWrap: "wrap" }}>
          {[["Node ≥20", "✓"], ["TypeScript", "✓"], ["APC-2 / Falcon-1024", "✓"], ["Browser /verify", "✓"], ["MIT License", "✓"]].map(([l, v]) => (
            <div key={l} style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>
              <span style={{ color: "var(--accent)" }}>{v}</span>{l}
            </div>
          ))}
        </div>
      </Card>

      <Card style={{ overflow: "hidden" }}>
        <div style={{ display: "flex", borderBottom: "1px solid var(--border)", overflowX: "auto" }}>
          {[["node", "Falcon-1024"], ["razorpay", "Webhook + BullMQ"], ["verify", "Browser /verify"]].map(([k, l]) => (
            <button
              key={k}
              onClick={() => setLang(k)}
              style={{
                padding: "10px 20px",
                border: "none",
                borderRight: "1px solid var(--border)",
                background: lang === k ? "var(--elevated)" : "transparent",
                color: lang === k ? "var(--accent)" : "var(--text2)",
                fontFamily: "var(--mono)",
                fontSize: 12,
                cursor: "pointer",
                borderBottom: lang === k ? "2px solid var(--accent)" : "2px solid transparent",
                whiteSpace: "nowrap",
              }}
            >
              {l}
            </button>
          ))}
        </div>
        <div style={{ padding: "18px 20px", background: "var(--bg)", overflowX: "auto" }}>
          <pre style={{ fontFamily: "var(--mono)", fontSize: 12, lineHeight: 1.75, color: "var(--text2)", margin: 0 }}>
            {SDK_SNIPPETS[lang]}
          </pre>
        </div>
      </Card>

      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 14 }}>
          PRODUCTION ENV VARS (BACKEND)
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
          <div key={k} style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 0", borderBottom: "1px solid var(--border2)", flexWrap: "wrap" }}>
            <code style={{ color: "var(--accent)", fontFamily: "var(--mono)", fontSize: 12, width: 220, flexShrink: 0 }}>{k}</code>
            <Pill color={badge === "required" ? "var(--red)" : badge === "production" ? "var(--amber)" : "var(--text2)"}>{badge}</Pill>
            <span style={{ color: "var(--text2)", fontSize: 12 }}>{desc}</span>
          </div>
        ))}
      </Card>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
//  ROOT
// ─────────────────────────────────────────────────────────────────────────────
export default function DashboardPage() {
  const [tab, setTab] = useState("txns");
  const [stats, setStats] = useState(null);

  useEffect(() => {
    fetch(`${API}/dashboard/stats`).then((r) => r.json()).then(setStats).catch(() => {});
    const id = setInterval(() => {
      fetch(`${API}/dashboard/stats`).then((r) => r.json()).then(setStats).catch(() => {});
    }, 30000);
    return () => clearInterval(id);
  }, []);

  return (
    <div style={{ paddingTop: 56, minHeight: "100vh" }}>
      <nav className="dash-mobile-tabs" aria-label="Dashboard sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              padding: "7px 12px",
              background: tab === t.id ? "var(--accent-dim)" : "transparent",
              color: tab === t.id ? "var(--accent)" : "var(--text2)",
              border: "1px solid " + (tab === t.id ? "var(--border)" : "var(--border2)"),
              borderRadius: "var(--r)",
              fontFamily: "var(--mono)",
              fontSize: 11,
              cursor: "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
              transition: "all .15s",
            }}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <div className="dash-grid" style={{ display: "grid", gridTemplateColumns: "200px 1fr", minHeight: "calc(100vh - 56px)" }}>
        <div className="dash-sidebar" style={{ borderRight: "1px solid var(--border)", background: "var(--surface)", padding: "24px 0" }}>
          <div style={{ padding: "0 16px 20px", borderBottom: "1px solid var(--border)", marginBottom: 12 }}>
            <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 9, letterSpacing: "1.5px", marginBottom: 10 }}>
              DEVELOPER DASHBOARD
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <div style={{ width: 7, height: 7, borderRadius: "50%", background: stats ? "var(--accent)" : "var(--text3)", animation: stats ? "pulse 2s infinite" : "none" }} />
              <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--text2)" }}>
                {stats ? formatNetworkLabel(stats.network) : "Connecting…"}
              </span>
            </div>
          </div>

          <nav style={{ padding: "0 10px" }}>
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  textAlign: "left",
                  background: tab === t.id ? "var(--accent-dim)" : "transparent",
                  color: tab === t.id ? "var(--accent)" : "var(--text2)",
                  border: "1px solid " + (tab === t.id ? "var(--border)" : "transparent"),
                  borderRadius: "var(--r)",
                  fontFamily: "var(--mono)",
                  fontSize: 12,
                  cursor: "pointer",
                  marginBottom: 3,
                  transition: "all .15s",
                }}
              >
                {t.label}
              </button>
            ))}
          </nav>

          {stats && (
            <div style={{ padding: "20px 16px 0", borderTop: "1px solid var(--border)", marginTop: 16 }}>
              <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 9, letterSpacing: "1.5px", marginBottom: 12 }}>
                QUICK STATS
              </div>
              {[
                ["Verified", stats.total_verified ?? "—"],
                ["Active", stats.active_oracle_count ?? stats.oracle_count ?? "—"],
                ["App ID", stats.app_id ? `#${stats.app_id}` : "—"],
                ["Paused", stats.paused ? "YES" : "NO"],
                ["Immutable", stats.immutable ? "YES" : "NO"],
              ].map(([l, v]) => (
                <div key={l} style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", borderBottom: "1px solid var(--border2)" }}>
                  <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10 }}>{l}</span>
                  <span style={{ color: "var(--accent)", fontFamily: "var(--mono)", fontSize: 10, fontWeight: 600 }}>{v}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ padding: 28, overflowY: "auto" }}>
          {tab === "txns" && <TxnsTab stats={stats} />}
          {tab === "explorer" && <ExplorerTab stats={stats} />}
          {tab === "oracle" && <WalletGovernancePanel stats={stats} />}
          {tab === "logs" && <LogsTab />}
          {tab === "sdk" && <SDKTab />}
        </div>
      </div>
    </div>
  );
}
