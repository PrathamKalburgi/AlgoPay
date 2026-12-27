import { useState, useEffect, useRef, useCallback } from "react";
import CrosshairRail from "../components/CrosshairRail";
import { formatMinorAmount, formatNetworkLabel, schemeBadge } from "../lib/format";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";
const DEMO_AMOUNT_MINOR = 10000; // ₹100.00 in paise
const DEMO_CURRENCY = "INR";

function useStoredAction(key, init) {
  const [val, setVal] = useState(() => {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : init;
    } catch {
      return init;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      /* ignore storage errors */
    }
  }, [key, val]);
  return [val, setVal];
}

// ── Actions ───────────────────────────────────────────────────────────────────
const ACTIONS = [
  {
    id: "unlock",
    label: "Research Report",
    amountMinor: DEMO_AMOUNT_MINOR,
    currency: DEMO_CURRENCY,
    teaser:
      "Premium technical research on post-quantum payment infrastructure — covering APC-2 framing, BullMQ settlement, and AVM verification.",
    content: [
      {
        h: "Executive Summary",
        t: "AlgoPay Oracle v2.0 bridges Web2 fiat payment rails to Algorand smart contracts using the algorithm-agile APC-2 credential standard, defaulting to Falcon-1024 post-quantum signatures.",
      },
      {
        h: "Technical Architecture",
        t: "Every payment event is bound to genesis_hash, app_id, scheme_id, minor-unit amount, and metadata_hash inside a length-prefixed SHA-256 digest. A decoupled Ed25519 hot wallet submits transactions while the smart contract verifies signatures on-chain and emits an ARC-28 PaymentVerifiedV2 event.",
      },
      {
        h: "Durable Production Pipeline",
        t: "Checkout callbacks and gateway webhooks coalesce onto a single Postgres settlements row keyed by canonical_id and one BullMQ job, streaming sanitized real-time progress back to the browser over capability-token SSE.",
      },
    ],
  },
  {
    id: "mint",
    label: "NFT Receipt",
    amountMinor: DEMO_AMOUNT_MINOR,
    currency: DEMO_CURRENCY,
    teaser:
      "Mint a cryptographic NFT receipt permanently tied to this payment. ARC-69 standard with immutable on-chain APC-2 attestation.",
  },
  {
    id: "vote",
    label: "DAO Vote",
    amountMinor: DEMO_AMOUNT_MINOR,
    currency: DEMO_CURRENCY,
    teaser:
      "Cast a verified on-chain vote. Payment proves identity and stake — no wallets, no gas, no crypto required from the voter.",
  },
];

// ── Pipeline steps (driven 1:1 by real SSE events) ────────────────────────────
const PIPE = [
  { id: "queued", num: "01", label: "Order Queued", sub: "Idempotent ledger & BullMQ job" },
  { id: "signing", num: "02", label: "Oracle Signing APC-2", sub: "Post-quantum / hybrid digest" },
  { id: "simulated", num: "03", label: "Simulated on AVM", sub: "Exact OpUp & MBR check" },
  { id: "submitting", num: "04", label: "Submitting to Chain", sub: "Decoupled fee-payer submission" },
  { id: "confirmed", num: "05", label: "Confirmed On-Chain", sub: "ARC-28 PaymentVerifiedV2 log" },
];

const STEP_INDEX = Object.fromEntries(PIPE.map((s, i) => [s.id, i]));

// ── APC-2 Credential Summary (no raw note dump) ───────────────────────────────
function APC2Summary({ credential }) {
  const badge = schemeBadge(credential?.scheme_id);
  const keyPrefix = credential?.oracle_key_id
    ? `${String(credential.oracle_key_id).slice(0, 16)}…`
    : "—";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, fontFamily: "var(--mono)", fontSize: "0.75rem" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ color: "var(--ink-muted-dark)" }}>scheme</span>
        <span
          className="status-badge"
          style={{
            color: badge.color,
            borderColor: badge.color,
            background: "rgba(255,255,255,0.04)",
          }}
        >
          {badge.label}
        </span>
      </div>
      {[
        ["oracle_key_id", keyPrefix],
        ["canonical_id", credential?.canonical_id || "—"],
        ["amount", formatMinorAmount(credential?.amount_minor, credential?.currency)],
        ["action", credential?.action || "—"],
        ["network", credential?.network ? formatNetworkLabel(credential.network) : "—"],
        ["app_id", credential?.app_id ? `#${credential.app_id}` : "—"],
      ].map(([k, v]) => (
        <div
          key={k}
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 12,
            borderBottom: "1px solid var(--border-dark)",
            paddingBottom: 6,
          }}
        >
          <span style={{ color: "var(--ink-muted-dark)" }}>{k}</span>
          <span
            style={{
              color: k === "canonical_id" ? "var(--lime)" : "#ffffff",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {v}
          </span>
        </div>
      ))}
    </div>
  );
}

// ── NFT card reveal ───────────────────────────────────────────────────────────
function NFTReveal({ txId, networkLabel }) {
  return (
    <div
      className="fi studio-card--obsidian"
      data-theme="dark"
      style={{ overflow: "hidden", maxWidth: 300, width: "100%", margin: "0 auto" }}
    >
      <div
        style={{
          height: 170,
          background: "linear-gradient(135deg, #1a2ffb 0%, #071bdf 55%, #000000 100%)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <svg width="48" height="48" viewBox="0 0 48 48" fill="none" aria-hidden="true">
          <circle cx="24" cy="24" r="18" stroke="#00d9e8" strokeWidth="2.5" />
          <path d="M14 24H34M24 14V34" stroke="#c1ff00" strokeWidth="2.5" strokeLinecap="round" />
        </svg>
        <div style={{ fontFamily: "var(--mono)", fontSize: "0.7rem", color: "#ffffff", letterSpacing: "0.14em" }}>
          ALGOPAY · RECEIPT
        </div>
      </div>
      <div style={{ padding: 18 }}>
        <div style={{ color: "#ffffff", fontWeight: 600, fontSize: "0.95rem", marginBottom: 4 }}>
          Payment Receipt NFT
        </div>
        <div style={{ color: "var(--ink-muted-dark)", fontFamily: "var(--mono)", fontSize: "0.75rem" }}>
          Token · {txId ? txId.slice(0, 12) : "—"}
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 12, flexWrap: "wrap" }}>
          {["ARC-69", "APC-2", networkLabel].filter(Boolean).map((tag) => (
            <span
              key={tag}
              className="status-badge"
              style={{
                color: "var(--lime)",
                borderColor: "var(--ok-border)",
                background: "var(--ok-bg)",
              }}
            >
              {tag}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── DAO vote reveal ───────────────────────────────────────────────────────────
function VoteReveal() {
  return (
    <div
      className="fi"
      style={{
        background: "var(--bg-light)",
        border: "1px solid var(--border-light)",
        borderRadius: "var(--radius-card)",
        padding: 24,
        maxWidth: 360,
        margin: "0 auto",
        width: "100%",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 14 }}>
        <div style={{ color: "#000000", fontWeight: 600, fontSize: "1rem" }}>Proposal #AIP-42</div>
        <span
          className="status-badge"
          style={{
            background: "var(--ok-bg)",
            color: "var(--ok-ink)",
            borderColor: "var(--ok-border)",
          }}
        >
          ✓ Recorded
        </span>
      </div>
      <div style={{ color: "var(--ink-muted-light)", fontSize: "0.875rem", marginBottom: 18, lineHeight: 1.55 }}>
        “Enable oracle-gated DAO actions on Algorand.”
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8, fontFamily: "var(--mono)", fontSize: "0.75rem" }}>
        <span style={{ color: "var(--ink-muted-light)" }}>FOR</span>
        <span style={{ color: "var(--blue)", fontWeight: 500 }}>74%</span>
      </div>
      <div style={{ height: 10, background: "var(--bg-light-muted)", borderRadius: 999, overflow: "hidden", marginBottom: 10 }}>
        <div style={{ height: "100%", width: "74%", background: "var(--blue)", borderRadius: 999 }} />
      </div>
      <div style={{ color: "var(--ok-ink)", fontFamily: "var(--mono)", fontSize: "0.75rem" }}>
        Vote attested on-chain
      </div>
    </div>
  );
}

// ── PipeStep (obsidian right telemetry console) ───────────────────────────────
function PipeStep({ step, done, active, failed }) {
  const borderColor = failed
    ? "var(--err-border)"
    : done
      ? "var(--ok-border)"
      : active
        ? "var(--blue)"
        : "var(--border-dark)";

  const bg = failed
    ? "var(--err-bg)"
    : done
      ? "var(--ok-bg)"
      : active
        ? "rgba(26, 47, 251, 0.16)"
        : "var(--bg-dark-surface)";

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "10px 14px",
        background: bg,
        border: `1px solid ${borderColor}`,
        borderRadius: 14,
        transition: "all 0.2s var(--ease-studio)",
      }}
    >
      <div
        style={{
          width: 30,
          height: 30,
          borderRadius: "50%",
          flexShrink: 0,
          background: failed
            ? "#ff4c41"
            : done
              ? "var(--lime)"
              : active
                ? "var(--blue)"
                : "var(--bg-dark-elevated)",
          border: `1px solid ${done || failed || active ? "transparent" : "var(--border-dark-strong)"}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontFamily: "var(--mono)",
          fontSize: "0.7rem",
          fontWeight: 600,
          color: done || failed ? "#000000" : "#ffffff",
        }}
      >
        {failed ? (
          "✗"
        ) : done ? (
          "✓"
        ) : active ? (
          <div
            style={{
              width: 12,
              height: 12,
              border: "2px solid #ffffff",
              borderTopColor: "transparent",
              borderRadius: "50%",
              animation: "spin 0.8s linear infinite",
            }}
          />
        ) : (
          step.num
        )}
      </div>

      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: "0.8125rem",
            fontWeight: 500,
            color: failed
              ? "var(--err-ink)"
              : done
                ? "var(--lime)"
                : active
                  ? "#ffffff"
                  : "var(--ink-muted-dark)",
          }}
        >
          {step.label}
        </div>
        <div
          style={{
            fontSize: "0.7rem",
            color: "var(--ink-muted-dark)",
            fontFamily: "var(--mono)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {step.sub}
        </div>
      </div>

      {done && (
        <span style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--lime)", flexShrink: 0 }}>
          done
        </span>
      )}
      {active && (
        <span style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--cyan-ribbon)", flexShrink: 0 }}>
          live
        </span>
      )}
      {failed && (
        <span style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--err-ink)", flexShrink: 0 }}>
          failed
        </span>
      )}
    </div>
  );
}

// ── InfraPane (obsidian rounded 20px developer console) ───────────────────────
function InfraPane({ logs, status, proof, explorerUrl, activeStep, doneSteps, failedStep }) {
  const logRef = useRef(null);
  const copyTimerRef = useRef(null);
  const [copiedJson, setCopiedJson] = useState(false);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const compColor = {
    order: "#6ee7ff",
    sse: "#c084fc",
    queued: "#6ee7ff",
    signing: "#c084fc",
    simulated: "#fbbf24",
    submitting: "#fbbf24",
    confirmed: "#c1ff00",
    failed: "#ff7b72",
  };

  const handleCopyProof = () => {
    navigator.clipboard?.writeText(JSON.stringify(proof, null, 2)).catch(() => {});
    setCopiedJson(true);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedJson(false), 1800);
  };

  return (
    <section
      className="studio-card--obsidian"
      data-theme="dark"
      aria-label="Real-time SSE infrastructure telemetry"
      style={{ display: "flex", flexDirection: "column", minHeight: 540, overflow: "hidden" }}
    >
      <div
        style={{
          padding: "16px 20px",
          borderBottom: "1px solid var(--border-dark)",
          background: "var(--bg-dark-surface)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          <span
            aria-hidden="true"
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background:
                status === "idle"
                  ? "var(--ink-muted-dark)"
                  : status === "success"
                    ? "var(--lime)"
                    : status === "failed"
                      ? "#ff4c41"
                      : "var(--cyan-ribbon)",
              animation: status === "running" ? "pulse 1s infinite" : "none",
            }}
          />
          <span style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", letterSpacing: "0.08em", color: "#ffffff" }}>
            REAL SSE INFRASTRUCTURE STREAM
          </span>
        </div>
        <span style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--ink-muted-dark)", letterSpacing: "0.08em" }}>
          DEVELOPER CONSOLE
        </span>
      </div>

      {status === "idle" && (
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: 32,
            gap: 0,
          }}
        >
          <div
            style={{
              color: "var(--ink-muted-dark)",
              fontFamily: "var(--mono)",
              fontSize: "0.72rem",
              letterSpacing: "0.1em",
              marginBottom: 24,
              textAlign: "center",
            }}
          >
            SYSTEM IDLE — AWAITING ORDER
          </div>
          {[
            "Create Order (amount_minor)",
            "Capability SSE Stream",
            "BullMQ Settlement Worker",
            "Algorand Verification",
          ].map((label, i) => (
            <div key={label} style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
              <div
                style={{
                  padding: "10px 22px",
                  border: "1px solid var(--border-dark-strong)",
                  borderRadius: 12,
                  fontFamily: "var(--mono)",
                  fontSize: "0.78rem",
                  color: "#ffffff",
                  background: "var(--bg-dark-surface)",
                  minWidth: 248,
                  textAlign: "center",
                }}
              >
                {label}
              </div>
              {i < 3 && (
                <div
                  aria-hidden="true"
                  style={{ width: 1, height: 18, background: "var(--border-dark-strong)", marginBlock: 2 }}
                />
              )}
            </div>
          ))}
        </div>
      )}

      {status !== "idle" && (
        <>
          <div
            style={{
              padding: "16px 18px",
              borderBottom: "1px solid var(--border-dark)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            {PIPE.map((s) => (
              <PipeStep
                key={s.id}
                step={s}
                done={doneSteps.includes(s.id)}
                active={activeStep === s.id}
                failed={failedStep === s.id}
              />
            ))}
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
              minHeight: 160,
              maxHeight: 280,
            }}
          >
            {logs.map((log, i) => (
              <div key={i} className="fi" style={{ display: "flex", gap: 10 }}>
                <span style={{ color: "var(--ink-muted-dark)", flexShrink: 0, fontSize: "0.7rem" }}>
                  {log.ts}
                </span>
                <span style={{ color: compColor[log.c] || "var(--ink-muted-dark)", flexShrink: 0, minWidth: 82 }}>
                  [{log.c}]
                </span>
                <span
                  style={{
                    color:
                      log.l === "success"
                        ? "var(--lime)"
                        : log.l === "error"
                          ? "var(--err-ink)"
                          : "#f0f1fa",
                    wordBreak: "break-word",
                  }}
                >
                  {log.m}
                </span>
              </div>
            ))}
            {status === "running" && (
              <div style={{ display: "flex", gap: 8, color: "var(--cyan-ribbon)", paddingTop: 6 }}>
                <span style={{ animation: "spin 0.8s linear infinite", display: "inline-block" }}>⟳</span>
                <span>awaiting worker SSE event…</span>
              </div>
            )}
          </div>
        </>
      )}

      {proof && (
        <div style={{ borderTop: "1px solid var(--border-dark)" }}>
          <div
            style={{
              padding: "10px 18px",
              background: "var(--bg-dark-surface)",
              borderBottom: "1px solid var(--border-dark)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
            }}
          >
            <span style={{ fontFamily: "var(--mono)", fontSize: "0.7rem", color: "var(--lime)", letterSpacing: "0.08em" }}>
              APC-2 CREDENTIAL SUMMARY
            </span>
            <button
              type="button"
              onClick={handleCopyProof}
              className="studio-pill studio-pill--ghost-dark"
              style={{ minHeight: 30, padding: "0 12px", fontSize: "0.68rem" }}
            >
              <span aria-live="polite">{copiedJson ? "Copied" : "Copy JSON"}</span>
            </button>
          </div>
          <div style={{ padding: "14px 18px" }}>
            <APC2Summary credential={proof} />
          </div>
        </div>
      )}

      {explorerUrl && (
        <div
          style={{
            padding: "14px 18px",
            borderTop: "1px solid var(--border-dark)",
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <a
            href={explorerUrl}
            target="_blank"
            rel="noreferrer"
            className="studio-pill studio-pill--white"
            style={{ flex: 1 }}
          >
            View on Lora ↗
          </a>
          <a href="#/dashboard" className="studio-pill studio-pill--ghost-dark">
            Dashboard →
          </a>
        </div>
      )}
    </section>
  );
}

// ── Main component ────────────────────────────────────────────────────────────
export default function DemoPage() {
  const [action, setAction] = useStoredAction("demo_action", "unlock");
  const [screen, setScreen] = useState("idle"); // idle | running | success | failed
  const [logs, setLogs] = useState([]);
  const [proof, setProof] = useState(null);
  const [txId, setTxId] = useState(null);
  const [explorerUrl, setExplorerUrl] = useState(null);
  const [error, setError] = useState(null);
  const [activeStep, setActiveStep] = useState(null);
  const [doneSteps, setDoneSteps] = useState([]);
  const [failedStep, setFailedStep] = useState(null);
  const [stats, setStats] = useState(null);

  const esRef = useRef(null);
  const activeStepRef = useRef(null);

  const closeStream = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
  }, []);

  useEffect(() => {
    fetch(`${API}/dashboard/stats`)
      .then((r) => r.json())
      .then((d) => {
        if (d && typeof d === "object") setStats(d);
      })
      .catch(() => {});
    return () => closeStream();
  }, [closeStream]);

  const selectedAction = ACTIONS.find((a) => a.id === action) || ACTIONS[0];
  const priceLabel = formatMinorAmount(selectedAction.amountMinor, selectedAction.currency);
  const networkLabel = stats?.network ? formatNetworkLabel(stats.network) : "—";

  const nowTs = () =>
    new Date().toLocaleTimeString(undefined, {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

  const addLog = useCallback((m, c = "sse", l = "info") => {
    setLogs((p) => [...p, { m, c, l, ts: nowTs() }]);
  }, []);

  const reset = useCallback(() => {
    closeStream();
    setScreen("idle");
    setLogs([]);
    setProof(null);
    setTxId(null);
    setExplorerUrl(null);
    setError(null);
    setActiveStep(null);
    activeStepRef.current = null;
    setDoneSteps([]);
    setFailedStep(null);
  }, [closeStream]);

  const loadRazorpay = () =>
    new Promise((res) => {
      if (window.Razorpay) return res(true);
      const s = document.createElement("script");
      s.src = "https://checkout.razorpay.com/v1/checkout.js";
      s.onload = () => res(true);
      s.onerror = () => res(false);
      document.body.appendChild(s);
    });

  const applyConfirmed = useCallback(
    (payload) => {
      closeStream();
      setDoneSteps(PIPE.map((s) => s.id));
      setActiveStep(null);
      activeStepRef.current = null;
      setFailedStep(null);
      if (payload.txId) setTxId(payload.txId);
      if (payload.apc2) setProof(payload.apc2);
      if (payload.explorerUrl) setExplorerUrl(payload.explorerUrl);
      setScreen("success");
    },
    [closeStream],
  );

  const openOrderStream = useCallback(
    (orderId, sseToken) => {
      closeStream();
      const streamUrl = `${API}/orders/${encodeURIComponent(orderId)}/events?token=${encodeURIComponent(sseToken)}`;
      const es = new EventSource(streamUrl);
      esRef.current = es;

      es.onopen = () => {
        addLog(`Connected to order event stream (${orderId})`, "sse");
      };

      es.onmessage = (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }

        const step = data.step || data.status;
        if (step === "failed") {
          closeStream();
          const errMsg = data.error || "Settlement failed";
          setFailedStep(activeStepRef.current || "submitting");
          setActiveStep(null);
          activeStepRef.current = null;
          setError(errMsg);
          setScreen("failed");
          addLog(errMsg, "failed", "error");
          return;
        }

        if (step === "confirmed") {
          addLog(
            `Confirmed on-chain${data.txId ? ` · txId=${data.txId.slice(0, 16)}…` : ""}`,
            "confirmed",
            "success",
          );
          applyConfirmed(data);
          return;
        }

        if (step && step in STEP_INDEX) {
          const idx = STEP_INDEX[step];
          setDoneSteps(PIPE.slice(0, idx).map((s) => s.id));
          setActiveStep(step);
          activeStepRef.current = step;
          addLog(`${step}${data.canonical_id ? ` · ${data.canonical_id}` : ""}`, step);
        }
      };

      es.onerror = () => {
        if (es.readyState === EventSource.CLOSED) {
          addLog("Order event stream closed", "sse", "error");
        }
      };
    },
    [addLog, applyConfirmed, closeStream],
  );

  const submitVerifyPayment = async (orderId, sseToken, razorpayFields = {}) => {
    setScreen("running");
    if (!esRef.current && sseToken) {
      openOrderStream(orderId, sseToken);
    }

    let response;
    let payload;
    try {
      response = await fetch(`${API}/verify-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          order_id: orderId,
          ...razorpayFields,
        }),
      });
      payload = await response.json();
    } catch (e) {
      closeStream();
      const errMsg = `Backend unreachable: ${e.message}`;
      addLog(errMsg, "failed", "error");
      setError(errMsg);
      setScreen("idle");
      return;
    }

    if (response.status === 200 && payload?.success) {
      if (payload.deduplicated) {
        addLog(`Deduplicated confirmed settlement (${payload.canonical_id})`, "confirmed", "success");
      } else {
        addLog(`Settlement confirmed (${payload.canonical_id || orderId})`, "confirmed", "success");
      }
      applyConfirmed(payload);
      return;
    }

    if (response.status === 202 && payload?.accepted) {
      const note = payload.deduplicated
        ? `Accepted (deduplicated) · status=${payload.status}`
        : `Accepted · jobId=${payload.jobId || "queued"}`;
      addLog(note, "queued");
      setActiveStep((cur) => {
        const next = cur || "queued";
        activeStepRef.current = next;
        return next;
      });
      return;
    }

    closeStream();
    const errMsg = payload?.error || payload?.message || `Verification failed (HTTP ${response.status})`;
    addLog(errMsg, "failed", "error");
    setError(errMsg);
    setScreen("failed");
  };

  const handlePay = async () => {
    reset();
    setScreen("running");

    let orderData;
    try {
      const res = await fetch(`${API}/create-order`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount_minor: selectedAction.amountMinor,
          currency: selectedAction.currency,
          action,
        }),
      });
      orderData = await res.json();
      if (!res.ok) {
        throw new Error(orderData?.error || `create-order failed (HTTP ${res.status})`);
      }
    } catch (e) {
      addLog(e.message, "order", "error");
      setError(e.message);
      setScreen("idle");
      return;
    }

    if (!orderData?.order_id || !orderData?.sse_token) {
      const msg = "Backend did not return order_id and sse_token.";
      addLog(msg, "order", "error");
      setError(msg);
      setScreen("idle");
      return;
    }

    addLog(
      `Order created: ${orderData.order_id} (${formatMinorAmount(orderData.amount_minor, orderData.currency)})`,
      "order",
    );

    if (orderData.provider === "demo" || !orderData.key_id) {
      openOrderStream(orderData.order_id, orderData.sse_token);
      await submitVerifyPayment(orderData.order_id, orderData.sse_token, {});
      return;
    }

    const loaded = await loadRazorpay();
    if (!loaded) {
      setError("Failed to load Razorpay checkout script.");
      setScreen("idle");
      return;
    }

    setScreen("idle");
    new window.Razorpay({
      key: orderData.key_id,
      amount: orderData.amount_minor,
      currency: orderData.currency,
      name: "AlgoPay Oracle",
      description: selectedAction.label,
      order_id: orderData.order_id,
      theme: { color: "#1a2ffb" },
      handler: (res) => {
        openOrderStream(orderData.order_id, orderData.sse_token);
        submitVerifyPayment(orderData.order_id, orderData.sse_token, {
          razorpay_order_id: res.razorpay_order_id,
          razorpay_payment_id: res.razorpay_payment_id,
          razorpay_signature: res.razorpay_signature,
        });
      },
      modal: {
        ondismiss: () => {
          closeStream();
        },
      },
    }).open();
  };

  return (
    <main
      data-theme="light"
      style={{
        minHeight: "100vh",
        background: "var(--bg-light)",
        color: "var(--ink-dark)",
        paddingTop: 92,
        paddingBottom: 64,
      }}
    >
      <div className="studio-container">
        <CrosshairRail label="Live Settlement Demo · APC-2" style={{ marginBottom: 20 }} />

        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 20,
            flexWrap: "wrap",
            marginBottom: 28,
          }}
        >
          <div>
            <h1 className="display-sub" style={{ marginBottom: 6 }}>
              Pay → Queue → Sign APC-2 → Verify
            </h1>
            <p style={{ color: "var(--ink-muted-light)", fontSize: "0.9375rem" }}>
              Real capability-token SSE streaming from backend settlement to Algorand {networkLabel}.
            </p>
          </div>

          <div
            role="group"
            aria-label="Choose demo workflow"
            style={{
              display: "inline-flex",
              flexWrap: "wrap",
              gap: 6,
              padding: 4,
              borderRadius: "var(--radius-pill)",
              background: "var(--bg-light-muted)",
              border: "1px solid var(--border-light)",
            }}
          >
            {ACTIONS.map((a) => {
              const active = action === a.id;
              return (
                <button
                  key={a.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setAction(a.id);
                    reset();
                  }}
                  className="studio-pill"
                  style={{
                    minHeight: 36,
                    padding: "0 16px",
                    background: active ? "#000000" : "transparent",
                    color: active ? "#ffffff" : "#000000",
                    borderColor: "transparent",
                    fontSize: "0.75rem",
                  }}
                >
                  {a.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="demo-split">
          {/* LEFT: Light Consumer Pane */}
          <section
            className="studio-card"
            aria-label="Consumer checkout view"
            style={{ display: "flex", flexDirection: "column", minHeight: 540, overflow: "hidden" }}
          >
            <div
              style={{
                padding: "16px 22px",
                borderBottom: "1px solid var(--border-light)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: "1rem" }}>AlgoPay {selectedAction.label}</div>
                <div style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", color: "var(--ink-muted-light)" }}>
                  Consumer view · one-time fiat checkout
                </div>
              </div>
              <span
                className="status-badge"
                style={{
                  background: screen === "success" ? "var(--ok-bg)" : "var(--bg-light)",
                  color: screen === "success" ? "var(--ok-ink)" : "var(--ink-muted-light)",
                  borderColor: screen === "success" ? "var(--ok-border)" : "var(--border-light)",
                }}
              >
                {screen === "success" ? "✓ Verified" : priceLabel}
              </span>
            </div>

            <div style={{ flex: 1, padding: 26, position: "relative", overflowY: "auto" }}>
              {screen === "success" && (
                <div
                  className="fi"
                  style={{
                    marginBottom: 24,
                    padding: "12px 16px",
                    background: "var(--ok-bg)",
                    border: "1px solid var(--ok-border)",
                    borderRadius: 14,
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontWeight: 700, color: "var(--ok-ink)", fontSize: "1rem" }}>✓</span>
                  <div style={{ flex: 1, minWidth: 160 }}>
                    <div style={{ color: "var(--ok-ink)", fontWeight: 600, fontSize: "0.875rem" }}>
                      Access Granted
                    </div>
                    <div style={{ color: "var(--ink-muted-light)", fontFamily: "var(--mono)", fontSize: "0.72rem" }}>
                      Verified on Algorand · {txId?.slice(0, 14)}…
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={reset}
                    className="studio-pill studio-pill--ghost-light"
                    style={{ minHeight: 32, padding: "0 14px", fontSize: "0.7rem" }}
                  >
                    Reset
                  </button>
                </div>
              )}

              {action === "unlock" && (
                <div
                  style={{
                    filter: screen === "success" ? "none" : "blur(6px)",
                    transition: "filter 0.5s ease",
                    userSelect: screen === "success" ? "auto" : "none",
                  }}
                >
                  {selectedAction.content?.map((section) => (
                    <div key={section.h} style={{ marginBottom: 22 }}>
                      <h2 style={{ fontWeight: 600, fontSize: "0.95rem", marginBottom: 8 }}>
                        {section.h}
                      </h2>
                      <p style={{ color: "var(--ink-muted-light)", fontSize: "0.875rem", lineHeight: 1.7 }}>
                        {section.t}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {action === "mint" && (
                <div
                  style={{
                    filter: screen === "success" ? "none" : "blur(6px)",
                    transition: "filter 0.5s ease",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    minHeight: 280,
                  }}
                >
                  {screen === "success" ? (
                    <NFTReveal txId={txId} networkLabel={stats?.network ? networkLabel : null} />
                  ) : (
                    <p style={{ textAlign: "center", color: "var(--ink-muted-light)", maxWidth: 320, fontSize: "0.9rem" }}>
                      {selectedAction.teaser}
                    </p>
                  )}
                </div>
              )}

              {action === "vote" && (
                <div
                  style={{
                    filter: screen === "success" ? "none" : "blur(6px)",
                    transition: "filter 0.5s ease",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    minHeight: 280,
                  }}
                >
                  {screen === "success" ? (
                    <VoteReveal />
                  ) : (
                    <p style={{ textAlign: "center", color: "var(--ink-muted-light)", maxWidth: 320, fontSize: "0.9rem" }}>
                      {selectedAction.teaser}
                    </p>
                  )}
                </div>
              )}

              {screen !== "success" && (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    background: "rgba(255, 255, 255, 0.84)",
                    backdropFilter: "blur(4px)",
                    gap: 14,
                    padding: 32,
                    textAlign: "center",
                  }}
                >
                  {(screen === "idle" || screen === "failed") && (
                    <>
                      <div
                        className="eyebrow"
                        style={{ color: screen === "failed" ? "var(--err-ink)" : "var(--blue)" }}
                      >
                        {screen === "failed" ? "Settlement Failed" : "Locked Content"}
                      </div>
                      <div style={{ fontSize: "1.5rem", fontWeight: 600 }}>
                        {priceLabel} · {selectedAction.label}
                      </div>
                      <p style={{ color: "var(--ink-muted-light)", fontSize: "0.9rem", maxWidth: 340, lineHeight: 1.6 }}>
                        {selectedAction.teaser}
                      </p>
                      {error && (
                        <div
                          role="alert"
                          style={{
                            color: "var(--err-ink)",
                            background: "var(--err-bg)",
                            border: "1px solid var(--err-border)",
                            borderRadius: 12,
                            padding: "8px 14px",
                            fontFamily: "var(--mono)",
                            fontSize: "0.75rem",
                            maxWidth: 360,
                          }}
                        >
                          {error}
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={handlePay}
                        className="studio-pill studio-pill--cobalt"
                        style={{ minHeight: 46, padding: "0 32px", fontSize: "0.875rem", marginTop: 4 }}
                      >
                        {screen === "failed" ? `Retry ${priceLabel}` : `Pay ${priceLabel}`}
                      </button>
                      <div style={{ fontFamily: "var(--mono)", fontSize: "0.7rem", color: "var(--ink-muted-light)", letterSpacing: "0.08em" }}>
                        UPI · RAZORPAY · ALGORAND {stats?.network ? networkLabel.toUpperCase() : "ORACLE"}
                      </div>
                    </>
                  )}
                  {screen === "running" && (
                    <>
                      <div
                        style={{
                          width: 30,
                          height: 30,
                          border: "2.5px solid var(--bg-light-muted)",
                          borderTopColor: "var(--blue)",
                          borderRadius: "50%",
                          animation: "spin 0.85s linear infinite",
                        }}
                      />
                      <div style={{ color: "var(--ink-dark)", fontFamily: "var(--mono)", fontSize: "0.8125rem" }}>
                        Streaming settlement status…
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* RIGHT: Obsidian Developer Console */}
          <InfraPane
            logs={logs}
            status={screen}
            proof={proof}
            explorerUrl={explorerUrl}
            activeStep={activeStep}
            doneSteps={doneSteps}
            failedStep={failedStep}
          />
        </div>
      </div>
    </main>
  );
}
