import { useState, useEffect, useRef, useCallback } from "react";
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
    icon: "📄",
    label: "Research Report",
    amountMinor: DEMO_AMOUNT_MINOR,
    currency: DEMO_CURRENCY,
    teaser:
      "Premium AI research on post-quantum payment infrastructure — including APC-2 framing, BullMQ settlement, and AVM verification.",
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
    icon: "🖼",
    label: "NFT Receipt",
    amountMinor: DEMO_AMOUNT_MINOR,
    currency: DEMO_CURRENCY,
    teaser:
      "Mint a cryptographic NFT receipt permanently tied to this payment. ARC-69 standard with immutable on-chain APC-2 attestation.",
  },
  {
    id: "vote",
    icon: "🗳",
    label: "DAO Vote",
    amountMinor: DEMO_AMOUNT_MINOR,
    currency: DEMO_CURRENCY,
    teaser:
      "Cast a verified on-chain vote. Payment proves identity and stake — no wallets, no gas, no crypto required from the voter.",
  },
];

// ── Pipeline steps (driven 1:1 by real SSE events) ────────────────────────────
const PIPE = [
  { id: "queued",     icon: "📥", label: "Order Queued",        sub: "Idempotent ledger & BullMQ job" },
  { id: "signing",    icon: "✦",  label: "Oracle Signing APC-2", sub: "Post-quantum / hybrid digest"  },
  { id: "simulated",  icon: "◈",  label: "Simulated on AVM",    sub: "Exact OpUp & MBR check"         },
  { id: "submitting", icon: "⛓",  label: "Submitting to Chain", sub: "Decoupled fee-payer submission" },
  { id: "confirmed",  icon: "✓",  label: "Confirmed On-Chain",  sub: "ARC-28 PaymentVerifiedV2 log"   },
];

const STEP_INDEX = Object.fromEntries(PIPE.map((s, i) => [s.id, i]));

// ── APC-2 Credential Summary (no raw note dump) ───────────────────────────────
function APC2Summary({ credential }) {
  const badge = schemeBadge(credential?.scheme_id);
  const keyPrefix = credential?.oracle_key_id
    ? `${String(credential.oracle_key_id).slice(0, 16)}…`
    : "—";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, fontFamily: "var(--mono)", fontSize: 11 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ color: "var(--text2)" }}>scheme</span>
        <span
          style={{
            padding: "2px 8px",
            borderRadius: 10,
            background: `${badge.color}18`,
            color: badge.color,
            border: `1px solid ${badge.color}40`,
            fontSize: 10,
            fontWeight: 600,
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
        <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 12, borderBottom: "1px solid var(--border2)", paddingBottom: 4 }}>
          <span style={{ color: "var(--text2)" }}>{k}</span>
          <span style={{ color: k === "canonical_id" ? "var(--accent)" : "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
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
    <div className="si" style={{ borderRadius: "var(--rl)", overflow: "hidden", border: "1px solid rgba(0,229,160,.2)", maxWidth: 260, margin: "0 auto" }}>
      <div style={{ height: 160, background: "linear-gradient(135deg,#0A1F1C,#0A2E24,#061814)", display: "flex", alignItems: "center", justifyContent: "center", position: "relative", overflow: "hidden" }}>
        <div style={{ position: "absolute", inset: 0, background: "radial-gradient(circle at 50% 50%,rgba(0,229,160,.08),transparent 70%)" }} />
        <div style={{ textAlign: "center", zIndex: 1 }}>
          <div style={{ fontSize: 40, marginBottom: 8 }}>⬡</div>
          <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--accent)", letterSpacing: "2px" }}>ALGOPAY · RECEIPT</div>
        </div>
      </div>
      <div style={{ background: "#0A1410", padding: "14px 16px" }}>
        <div style={{ color: "var(--text)", fontWeight: 700, fontSize: 14, marginBottom: 4 }}>Payment Receipt NFT</div>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>Token · {txId ? txId.slice(0, 10) : "—"}</div>
        <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
          {["ARC-69", "APC-2", networkLabel].filter(Boolean).map((t) => (
            <span key={t} style={{ background: "var(--accent-dim)", color: "var(--accent)", border: "1px solid var(--border)", borderRadius: 4, padding: "2px 7px", fontSize: 10, fontFamily: "var(--mono)" }}>
              {t}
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
    <div className="si" style={{ background: "var(--elevated)", border: "1px solid var(--border)", borderRadius: "var(--rl)", padding: 24, maxWidth: 340, margin: "0 auto", width: "100%" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
        <div style={{ color: "var(--text)", fontWeight: 700, fontSize: 15 }}>Proposal #AIP-42</div>
        <span style={{ background: "var(--accent-dim)", color: "var(--accent)", border: "1px solid var(--border)", borderRadius: 20, padding: "3px 12px", fontSize: 10, fontFamily: "var(--mono)" }}>RECORDED</span>
      </div>
      <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 12, marginBottom: 18, lineHeight: 1.5 }}>"Enable oracle-gated DAO actions on Algorand"</div>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
        <span style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>FOR</span>
        <span style={{ color: "var(--accent)", fontFamily: "var(--mono)", fontSize: 11, fontWeight: 600 }}>74%</span>
      </div>
      <div style={{ height: 7, background: "var(--border2)", borderRadius: 4, overflow: "hidden", marginBottom: 8 }}>
        <div style={{ height: "100%", width: "74%", background: "linear-gradient(90deg,var(--accent),var(--blue))", borderRadius: 4 }} />
      </div>
      <div style={{ color: "var(--text3)", fontFamily: "var(--mono)", fontSize: 11 }}>Your vote recorded · on-chain ✓</div>
    </div>
  );
}

// ── PipeStep ──────────────────────────────────────────────────────────────────
function PipeStep({ step, done, active, failed }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 11,
        padding: "8px 13px",
        background: failed
          ? "rgba(248,113,113,.08)"
          : done
            ? "var(--accent-dim)"
            : active
              ? "rgba(56,189,248,.07)"
              : "var(--elevated)",
        border: `1px solid ${
          failed
            ? "rgba(248,113,113,.35)"
            : done
              ? "var(--border)"
              : active
                ? "rgba(56,189,248,.25)"
                : "var(--border2)"
        }`,
        borderRadius: "var(--r)",
        transition: "all .25s",
      }}
    >
      <div
        style={{
          width: 28,
          height: 28,
          borderRadius: "50%",
          flexShrink: 0,
          background: failed
            ? "var(--red)"
            : done
              ? "var(--accent)"
              : active
                ? "rgba(56,189,248,.1)"
                : "var(--card)",
          border: `1px solid ${done || failed ? "transparent" : active ? "rgba(56,189,248,.4)" : "var(--border2)"}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 11,
        }}
      >
        {failed ? (
          <span style={{ color: "#040810", fontWeight: 700 }}>✗</span>
        ) : done ? (
          <span style={{ color: "#040810", fontWeight: 700 }}>✓</span>
        ) : active ? (
          <div style={{ width: 11, height: 11, border: "2px solid var(--blue)", borderTop: "2px solid transparent", borderRadius: "50%", animation: "spin .8s linear infinite" }} />
        ) : (
          <span style={{ color: "var(--text2)" }}>{step.icon}</span>
        )}
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: failed ? "var(--red)" : done ? "var(--accent)" : active ? "var(--blue)" : "var(--text2)" }}>
          {step.label}
        </div>
        <div style={{ fontSize: 10, color: "var(--text2)", fontFamily: "var(--mono)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {step.sub}
        </div>
      </div>
      {done && <span style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--accent)", opacity: 0.65, flexShrink: 0 }}>done</span>}
      {active && <span style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--blue)", animation: "pulse 1.2s infinite", flexShrink: 0 }}>live</span>}
      {failed && <span style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--red)", flexShrink: 0 }}>failed</span>}
    </div>
  );
}

// ── InfraPane ─────────────────────────────────────────────────────────────────
function InfraPane({ logs, status, proof, explorerUrl, activeStep, doneSteps, failedStep }) {
  const logRef = useRef(null);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  const compColor = {
    order: "var(--blue)",
    sse: "var(--purple)",
    queued: "var(--blue)",
    signing: "var(--purple)",
    simulated: "var(--amber)",
    submitting: "var(--amber)",
    confirmed: "var(--accent)",
    failed: "var(--red)",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "var(--bg)" }}>
      <div style={{ padding: "13px 18px", borderBottom: "1px solid var(--border)", background: "var(--elevated)", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: status === "idle" ? "var(--text3)" : status === "success" ? "var(--accent)" : status === "failed" ? "var(--red)" : "var(--amber)",
              animation: status === "running" ? "pulse 1s infinite" : "none",
            }}
          />
          <span style={{ fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1.2px", color: "var(--text2)" }}>
            REAL SSE INFRASTRUCTURE STREAM
          </span>
        </div>
        <span style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--text3)", letterSpacing: "1px" }}>DEVELOPER VIEW</span>
      </div>

      {status === "idle" && (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 32, gap: 0 }}>
          <div style={{ color: "var(--text3)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1.5px", marginBottom: 24 }}>
            SYSTEM IDLE — AWAITING ORDER
          </div>
          {["Create Order (amount_minor)", "Capability SSE Stream", "BullMQ Settlement Worker", "Algorand Verification"].map((s, i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
              <div style={{ padding: "9px 24px", border: "1px solid var(--border)", borderRadius: 8, fontFamily: "var(--mono)", fontSize: 12, color: "var(--text3)", background: "var(--elevated)", minWidth: 230, textAlign: "center" }}>
                {s}
              </div>
              {i < 3 && <div style={{ width: 1, height: 20, background: "var(--border)", margin: "2px 0" }} />}
            </div>
          ))}
        </div>
      )}

      {status !== "idle" && (
        <>
          <div style={{ padding: "14px 16px", borderBottom: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}>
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

          <div ref={logRef} style={{ flex: 1, overflowY: "auto", padding: "10px 16px", fontFamily: "var(--mono)", fontSize: 11, lineHeight: 1.85, minHeight: 0 }}>
            {logs.map((log, i) => (
              <div key={i} className="fi" style={{ display: "flex", gap: 8 }}>
                <span style={{ color: "var(--text3)", flexShrink: 0, fontSize: 10 }}>{log.ts}</span>
                <span style={{ color: compColor[log.c] || "var(--text2)", flexShrink: 0, minWidth: 78 }}>[{log.c}]</span>
                <span style={{ color: log.l === "success" ? "var(--accent)" : log.l === "error" ? "var(--red)" : "var(--text2)", wordBreak: "break-word" }}>
                  {log.m}
                </span>
              </div>
            ))}
            {status === "running" && (
              <div style={{ display: "flex", gap: 8, color: "var(--text3)", paddingTop: 4, animation: "pulse 1.2s infinite" }}>
                <span style={{ animation: "spin .8s linear infinite", display: "inline-block" }}>⟳</span>
                <span>awaiting worker SSE event…</span>
              </div>
            )}
          </div>
        </>
      )}

      {proof && (
        <div style={{ borderTop: "1px solid var(--border)", flexShrink: 0 }}>
          <div style={{ padding: "7px 16px", background: "var(--elevated)", borderBottom: "1px solid var(--border)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--accent)", letterSpacing: "1px" }}>
              APC-2 CREDENTIAL SUMMARY
            </span>
            <button
              onClick={() => navigator.clipboard.writeText(JSON.stringify(proof, null, 2))}
              style={{ padding: "3px 8px", background: "transparent", border: "1px solid var(--accent)", borderRadius: 4, color: "var(--accent)", cursor: "pointer", fontSize: 9, fontFamily: "var(--mono)" }}
            >
              ⧉ Copy APC-2 JSON
            </button>
          </div>
          <div style={{ padding: "12px 16px", background: "var(--bg)" }}>
            <APC2Summary credential={proof} />
          </div>
        </div>
      )}

      {explorerUrl && (
        <div style={{ padding: "11px 16px", borderTop: "1px solid var(--border)", display: "flex", gap: 8, flexShrink: 0 }}>
          <a href={explorerUrl} target="_blank" rel="noreferrer" style={{ flex: 1, padding: "9px 0", background: "var(--accent-dim)", border: "1px solid var(--border)", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 12, color: "var(--accent)", textDecoration: "none", textAlign: "center" }}>
            View on Lora ↗
          </a>
          <a href="#/dashboard" style={{ padding: "9px 14px", background: "var(--elevated)", border: "1px solid var(--border2)", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 12, color: "var(--text2)", textDecoration: "none", whiteSpace: "nowrap" }}>
            Dashboard →
          </a>
        </div>
      )}
    </div>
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
      .then((d) => { if (d && typeof d === "object") setStats(d); })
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
          addLog(
            `${step}${data.canonical_id ? ` · ${data.canonical_id}` : ""}`,
            step,
          );
        }
      };

      es.onerror = () => {
        // EventSource closes permanently only on fatal state or explicit close.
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
      theme: { color: "#00E5A0" },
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
    <div style={{ paddingTop: 56, minHeight: "100vh" }}>
      <div style={{ borderBottom: "1px solid var(--border)", background: "var(--surface)", padding: "14px 28px", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div>
          <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--text2)", letterSpacing: "1.5px", marginBottom: 3 }}>
            LIVE INFRASTRUCTURE DEMO · APC-2
          </div>
          <div style={{ fontSize: 14, fontWeight: 700 }}>Pay → Queue → Sign APC-2 → Verify On-Chain</div>
        </div>

        <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
          {ACTIONS.map((a) => (
            <button
              key={a.id}
              onClick={() => {
                setAction(a.id);
                reset();
              }}
              style={{
                padding: "6px 15px",
                border: "1px solid",
                borderColor: action === a.id ? "var(--accent)" : "var(--border2)",
                background: action === a.id ? "var(--accent-dim)" : "transparent",
                color: action === a.id ? "var(--accent)" : "var(--text2)",
                borderRadius: 7,
                fontFamily: "var(--mono)",
                fontSize: 11,
                cursor: "pointer",
                transition: "all .15s",
              }}
            >
              {a.icon} {a.label}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--mono)", fontSize: 11, color: "var(--text2)" }}>
          <div style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--accent)", animation: "pulse 2s infinite" }} />
          {networkLabel}
        </div>
      </div>

      <div className="demo-split" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", minHeight: "calc(100vh - 104px)" }}>
        {/* LEFT: Consumer pane */}
        <div style={{ borderRight: "1px solid var(--border)", display: "flex", flexDirection: "column" }}>
          <div style={{ padding: "18px 26px", borderBottom: "1px solid var(--border)", background: "var(--surface)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ width: 34, height: 34, borderRadius: 8, background: "var(--elevated)", border: "1px solid var(--border2)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17 }}>
                {selectedAction.icon}
              </div>
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>AlgoPay {selectedAction.label}</div>
                <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>Premium access · one-time payment</div>
              </div>
            </div>
          </div>

          <div style={{ flex: 1, padding: 26, position: "relative", overflowY: "auto", overflowX: "hidden" }}>
            {screen === "success" && (
              <div className="si" style={{ marginBottom: 24, padding: "10px 16px", background: "rgba(0,229,160,.07)", border: "1px solid rgba(0,229,160,.28)", borderRadius: "var(--r)", display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 16, color: "var(--accent)" }}>✓</span>
                <div>
                  <div style={{ color: "var(--accent)", fontWeight: 700, fontSize: 13 }}>Access Granted</div>
                  <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11 }}>
                    Verified on Algorand · {txId?.slice(0, 14)}…
                  </div>
                </div>
                <button onClick={reset} style={{ marginLeft: "auto", padding: "4px 12px", background: "transparent", border: "1px solid var(--border2)", borderRadius: 6, color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 11, cursor: "pointer" }}>
                  Reset
                </button>
              </div>
            )}

            {action === "unlock" && (
              <div style={{ filter: screen === "success" ? "none" : "blur(6px)", transition: "filter .7s ease", userSelect: screen === "success" ? "auto" : "none" }}>
                {selectedAction.content?.map((section, i) => (
                  <div key={i} style={{ marginBottom: 22 }}>
                    <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8, color: "var(--text)" }}>{section.h}</div>
                    <div style={{ color: "var(--text2)", fontSize: 13, lineHeight: 1.75 }}>{section.t}</div>
                  </div>
                ))}
              </div>
            )}

            {action === "mint" && (
              <div style={{ filter: screen === "success" ? "none" : "blur(6px)", transition: "filter .7s ease", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 260 }}>
                {screen === "success" ? (
                  <NFTReveal txId={txId} networkLabel={stats?.network ? networkLabel : null} />
                ) : (
                  <div style={{ textAlign: "center", color: "var(--text2)", fontSize: 13, lineHeight: 1.7 }}>
                    <div style={{ fontSize: 38, marginBottom: 14 }}>🖼</div>
                    {selectedAction.teaser}
                  </div>
                )}
              </div>
            )}

            {action === "vote" && (
              <div style={{ filter: screen === "success" ? "none" : "blur(6px)", transition: "filter .7s ease", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 260 }}>
                {screen === "success" ? (
                  <VoteReveal />
                ) : (
                  <div style={{ textAlign: "center", color: "var(--text2)", fontSize: 13, lineHeight: 1.7 }}>
                    <div style={{ fontSize: 38, marginBottom: 14 }}>🗳</div>
                    {selectedAction.teaser}
                  </div>
                )}
              </div>
            )}

            {screen !== "success" && (
              <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", background: "rgba(4,8,16,.72)", backdropFilter: "blur(2px)", gap: 14, padding: 32 }}>
                {(screen === "idle" || screen === "failed") && (
                  <>
                    <div style={{ fontSize: 30 }}>{screen === "failed" ? "⚠️" : "🔒"}</div>
                    <div style={{ color: "var(--text)", fontWeight: 600, fontSize: 16, textAlign: "center" }}>
                      {priceLabel} · {selectedAction.label}
                    </div>
                    <div style={{ color: "var(--text2)", fontSize: 13, textAlign: "center", maxWidth: 320, lineHeight: 1.65 }}>
                      {selectedAction.teaser}
                    </div>
                    {error && (
                      <div style={{ color: "var(--red)", fontFamily: "var(--mono)", fontSize: 12, textAlign: "center", maxWidth: 320 }}>
                        {error}
                      </div>
                    )}
                    <button onClick={handlePay} style={{ padding: "13px 36px", background: "var(--accent)", color: "#040810", border: "none", borderRadius: "var(--r)", fontWeight: 700, fontSize: 16, cursor: "pointer", fontFamily: "var(--sans)", marginTop: 4 }}>
                      {screen === "failed" ? `Retry ${priceLabel}` : `Pay ${priceLabel}`}
                    </button>
                    <div style={{ color: "var(--text3)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px" }}>
                      UPI · RAZORPAY · ALGORAND {stats?.network ? networkLabel.toUpperCase() : "ORACLE"}
                    </div>
                  </>
                )}
                {screen === "running" && (
                  <>
                    <div style={{ width: 30, height: 30, border: "2px solid var(--accent-dim)", borderTop: "2px solid var(--accent)", borderRadius: "50%", animation: "spin .9s linear infinite" }} />
                    <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 13 }}>
                      Streaming settlement status…
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT: Real SSE InfraPane */}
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

      <style>{`@media (max-width:900px){.demo-split{grid-template-columns:1fr !important}}`}</style>
    </div>
  );
}
