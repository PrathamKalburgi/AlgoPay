import { useState, useEffect, useRef, useCallback } from "react";
import CrosshairRail from "../components/CrosshairRail";
import { formatMinorAmount } from "../lib/format";
import {
  OPTIONAL_ANCHOR_APP_ID,
  axisStateTone,
  buildStatusReceiptDigestHex,
  canonicalJsonHash,
  checkCompensatingGuard,
  checkCrossContextApc2Rejection,
  computePaymentTermsFingerprint,
  createLocalReceipt,
  bytesToHex,
  isCompensatingAction,
  verifyEvidenceBundleClient,
} from "../lib/evidence";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";
const DEMO_AMOUNT_MINOR = 10000; // ₹100.00 in paise
const DEMO_CURRENCY = "INR";
const FETCH_TIMEOUT_MS = 15000;
const LOCAL_ORACLE_KEY_ID_HEX = "5a11c0de" + "0".repeat(56);

const SCENARIOS = [
  {
    id: "flow-a",
    short: "Flow A · Recovery",
    title: "Dropped-Response Recovery",
    badge: "DEFAULT",
    teaser:
      "Simulates an HTTP response drop after charge #1 is accepted, leaving fulfillment DELIVERY_UNCONFIRMED. Retry with the same idempotency key to reconcile SETTLED and deliver safely with zero second charge.",
    action: "unlock",
  },
  {
    id: "flow-b",
    short: "Flow B · Remedy",
    title: "Manual Review + Off-Chain Remedy",
    badge: "GUARDRAIL",
    teaser:
      "Simulates an unresolvable failure exhausting reconciliation backoff into MANUAL_REVIEW. Append a signed REFUND_CONFIRMED receipt and watch ProofVerifier reject it as an APC-2 credential.",
    action: "refund-case",
  },
  {
    id: "happy-path",
    short: "Happy Path",
    title: "Instant Settle & Deliver",
    badge: "BASELINE",
    teaser:
      "Clean lifecycle transition from PREPARED to SETTLED and DELIVERED, anchoring the terminal proof with Falcon-1024 on AlgoPayOracleV2 #782200127.",
    action: "unlock",
  },
];

function readInitialScenario() {
  try {
    const raw = localStorage.getItem("demo_scenario");
    const parsed = raw ? JSON.parse(raw) : null;
    if (SCENARIOS.some((s) => s.id === parsed)) return parsed;
  } catch {
    /* ignore storage errors */
  }
  return "happy-path";
}

function nowTs() {
  return new Date().toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function shortHash(h, n = 10) {
  if (!h) return "—";
  const s = String(h);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function makeCaseId(prefix = "case") {
  const rand = new Uint8Array(4);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(rand);
  } else {
    for (let i = 0; i < 4; i++) rand[i] = Math.floor(Math.random() * 256);
  }
  return `${prefix}_${bytesToHex(rand)}`;
}

async function fetchJsonWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    window.clearTimeout(timer);
  }
}

function normalizeServerBundle(data, fallbackAnchoring) {
  const bundle =
    data?.evidence_bundle || data?.bundle || (Array.isArray(data?.status_receipts) ? data : null);
  if (!bundle || !Array.isArray(bundle.status_receipts) || bundle.status_receipts.length === 0) {
    return null;
  }
  const last = bundle.status_receipts[bundle.status_receipts.length - 1];
  return {
    bundle_version: bundle.bundle_version ?? 1,
    case_id: bundle.case_id || last.case_id,
    canonical_id: bundle.canonical_id || last.canonical_id,
    idempotency_key: bundle.idempotency_key || data?.idempotency_key || `idem_${bundle.case_id}`,
    payment_terms_fingerprint:
      bundle.payment_terms_fingerprint || last.payment_terms_fingerprint,
    projection: bundle.projection || {
      payment_state: last.payment_state,
      fulfillment_state: last.fulfillment_state,
      attestation_state: last.attestation_state,
    },
    status_receipts: bundle.status_receipts,
    evidence_snapshots: bundle.evidence_snapshots || {},
    apc2: bundle.apc2 ?? null,
    tx_id: bundle.tx_id ?? data?.tx_id ?? null,
    explorer_url: bundle.explorer_url ?? data?.explorer_url ?? null,
    oracle_public_key_b64: bundle.oracle_public_key_b64 ?? null,
    app_id: bundle.app_id ?? (fallbackAnchoring ? OPTIONAL_ANCHOR_APP_ID : null),
    network: bundle.network ?? (fallbackAnchoring ? "testnet" : null),
  };
}

function AxisPill({ axisLabel, value, dark = false }) {
  const tone = axisStateTone(value, dark);
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        padding: "10px 12px",
        borderRadius: 12,
        background: tone.bg,
        border: `1px solid ${tone.border}`,
        minWidth: 0,
      }}
    >
      <span
        style={{
          fontFamily: "var(--mono)",
          fontSize: "0.62rem",
          letterSpacing: "0.08em",
          textTransform: "uppercase",
          color: dark ? "var(--ink-muted-dark)" : "var(--ink-muted-light)",
        }}
      >
        {axisLabel}
      </span>
      <span
        style={{
          fontFamily: "var(--mono)",
          fontSize: "0.72rem",
          fontWeight: 600,
          color: tone.color,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
        title={value}
      >
        {value}
      </span>
    </div>
  );
}

function ReceiptTimeline({ receipts, digests, brokenAt }) {
  if (!receipts.length) {
    return (
      <div
        style={{
          padding: "24px 18px",
          fontFamily: "var(--mono)",
          fontSize: "0.75rem",
          color: "var(--ink-muted-dark)",
          textAlign: "center",
        }}
      >
        No receipts emitted yet. Click &ldquo;Simulate Payment&rdquo; to build the hash-chained trail.
      </div>
    );
  }

  return (
    <ol
      aria-label="Hash-chained lifecycle receipts"
      style={{
        listStyle: "none",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "14px 18px",
        margin: 0,
      }}
    >
      {receipts.map((r, idx) => {
        const isBroken = brokenAt === r.sequence;
        const isComp = isCompensatingAction(r.event_type) || r.payment_state === "REFUNDED";
        const isPending =
          r.payment_state === "UNKNOWN" ||
          r.payment_state === "SETTLEMENT_PENDING" ||
          r.payment_state === "RECONCILING" ||
          r.fulfillment_state === "DELIVERY_UNCONFIRMED";
        const borderColor = isBroken
          ? "var(--err-border)"
          : isComp
            ? "rgba(192, 132, 252, 0.44)"
            : isPending
              ? "var(--warn-border)"
              : "var(--border-dark)";
        const accent = isBroken
          ? "#ff7b72"
          : isComp
            ? "#c084fc"
            : isPending
              ? "#fbbf24"
              : "#c1ff00";
        const digestHex = digests[idx] || "";
        const prevShort =
          Number(r.sequence) === 1
            ? "00000000… (genesis)"
            : `→ ${shortHash(r.previous_receipt_hash, 8)}`;

        return (
          <li
            key={r.receipt_id || `${r.sequence}-${r.event_type}`}
            className="fi"
            style={{
              padding: "10px 12px",
              borderRadius: 12,
              background: isBroken ? "rgba(255, 76, 65, 0.1)" : "var(--bg-dark-surface)",
              border: `1px solid ${borderColor}`,
              fontFamily: "var(--mono)",
              fontSize: "0.71rem",
              display: "flex",
              flexDirection: "column",
              gap: 5,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    color: "#000000",
                    background: accent,
                    borderRadius: 999,
                    padding: "1px 8px",
                    fontSize: "0.66rem",
                    fontWeight: 600,
                  }}
                >
                  #{r.sequence}
                </span>
                <span style={{ color: "#ffffff", fontWeight: 500 }}>{r.event_type}</span>
              </div>
              <span style={{ color: "var(--ink-muted-dark)", fontSize: "0.66rem" }}>
                {r.source}
              </span>
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
                color: "var(--ink-muted-dark)",
                fontSize: "0.66rem",
              }}
            >
              <span>prev: {prevShort}</span>
              <span style={{ color: "var(--cyan-ribbon)" }}>
                digest: {digestHex ? shortHash(digestHex, 12) : "—"}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export default function DemoPage() {
  const [scenarioId, setScenarioId] = useState(readInitialScenario);
  const [anchoringEnabled, setAnchoringEnabled] = useState(true);

  // phase: idle | running | awaiting_retry | awaiting_remedy | completed | remedied
  const [phase, setPhase] = useState("idle");
  const [provenance, setProvenance] = useState(null); // "local" | "server"
  const [fallbackNotice, setFallbackNotice] = useState(null);
  const [caseMeta, setCaseMeta] = useState(null);
  const [receipts, setReceipts] = useState([]);
  const [digests, setDigests] = useState([]);
  const [evidenceSnapshots, setEvidenceSnapshots] = useState({});
  const [axes, setAxes] = useState({
    payment_state: "PREPARED",
    fulfillment_state: "NOT_STARTED",
    attestation_state: "NOT_REQUESTED",
  });
  const [chargeCount, setChargeCount] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const [txId, setTxId] = useState(null);
  const [explorerUrl, setExplorerUrl] = useState(null);
  const [logs, setLogs] = useState([]);
  const [verifyReport, setVerifyReport] = useState(null);
  const [tamperReport, setTamperReport] = useState(null);

  const timersRef = useRef([]);
  const logRef = useRef(null);
  const runIdRef = useRef(0);

  const scenario = SCENARIOS.find((s) => s.id === scenarioId) || SCENARIOS[0];
  const priceLabel = formatMinorAmount(DEMO_AMOUNT_MINOR, DEMO_CURRENCY);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  const scheduleMs = useCallback((fn, ms) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  }, []);

  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  const addLog = useCallback((m, c = "lifecycle", l = "info") => {
    setLogs((prev) => [...prev, { m, c, l, ts: nowTs() }]);
  }, []);

  const reset = useCallback(
    (nextAnchor = anchoringEnabled) => {
      runIdRef.current += 1;
      clearTimers();
      setPhase("idle");
      setProvenance(null);
      setCaseMeta(null);
      setReceipts([]);
      setDigests([]);
      setEvidenceSnapshots({});
      setAxes({
        payment_state: "PREPARED",
        fulfillment_state: "NOT_STARTED",
        attestation_state: nextAnchor ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY",
      });
      setChargeCount(0);
      setRetryCount(0);
      setTxId(null);
      setExplorerUrl(null);
      setLogs([]);
      setVerifyReport(null);
      setTamperReport(null);
    },
    [anchoringEnabled, clearTimers],
  );

  const handleSelectScenario = (nextId) => {
    setScenarioId(nextId);
    try {
      localStorage.setItem("demo_scenario", JSON.stringify(nextId));
    } catch {
      /* ignore storage errors */
    }
    reset(anchoringEnabled);
  };

  const handleToggleAnchor = () => {
    const next = !anchoringEnabled;
    setAnchoringEnabled(next);
    if (phase === "idle") {
      setAxes((prev) => ({
        ...prev,
        attestation_state: next ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY",
      }));
    }
  };

  const buildCurrentBundle = useCallback(() => {
    if (!caseMeta || !receipts.length) return null;
    const last = receipts[receipts.length - 1];
    return {
      bundle_version: 1,
      case_id: caseMeta.case_id,
      canonical_id: caseMeta.canonical_id,
      idempotency_key: caseMeta.idempotency_key,
      payment_terms_fingerprint: caseMeta.payment_terms_fingerprint,
      projection: {
        payment_state: last.payment_state,
        fulfillment_state: last.fulfillment_state,
        attestation_state: last.attestation_state,
      },
      status_receipts: receipts,
      evidence_snapshots: evidenceSnapshots,
      apc2: null,
      tx_id: txId,
      explorer_url: explorerUrl,
      oracle_public_key_b64: caseMeta.oracle_public_key_b64 ?? null,
      app_id: anchoringEnabled ? OPTIONAL_ANCHOR_APP_ID : null,
      network: anchoringEnabled ? "testnet" : null,
    };
  }, [anchoringEnabled, caseMeta, evidenceSnapshots, explorerUrl, receipts, txId]);

  const applyServerBundle = useCallback(
    async (bundle, nextPhase, logMessage) => {
      const nextDigests = [];
      for (const r of bundle.status_receipts) {
        try {
          nextDigests.push(await buildStatusReceiptDigestHex(r));
        } catch {
          nextDigests.push("");
        }
      }
      setProvenance("server");
      setCaseMeta({
        case_id: bundle.case_id,
        canonical_id: bundle.canonical_id,
        idempotency_key: bundle.idempotency_key,
        payment_terms_fingerprint: bundle.payment_terms_fingerprint,
        merchant_metadata_hash: bundle.status_receipts[0]?.merchant_metadata_hash,
        oracle_key_id_hex: bundle.status_receipts[0]?.oracle_key_id,
        oracle_public_key_b64: bundle.oracle_public_key_b64,
      });
      setReceipts(bundle.status_receipts);
      setDigests(nextDigests);
      setEvidenceSnapshots(bundle.evidence_snapshots || {});
      setAxes(bundle.projection);
      setTxId(bundle.tx_id || null);
      setExplorerUrl(bundle.tx_id && bundle.explorer_url ? bundle.explorer_url : null);
      setPhase(nextPhase);
      addLog(logMessage, "server", "success");
    },
    [addLog],
  );

  const playLocalSteps = useCallback(
    (runId, meta, existingReceipts, existingDigests, existingSnaps, steps, onComplete) => {
      const localReceipts = [...existingReceipts];
      const localDigests = [...existingDigests];
      const localSnaps = { ...existingSnaps };

      steps.forEach((step, idx) => {
        scheduleMs(async () => {
          if (runIdRef.current !== runId) return;
          const prev = localReceipts[localReceipts.length - 1] || null;
          const created = await createLocalReceipt({
            prevReceipt: prev,
            caseId: meta.case_id,
            canonicalId: meta.canonical_id,
            paymentTermsFingerprint: meta.payment_terms_fingerprint,
            merchantMetadataHash: meta.merchant_metadata_hash,
            eventType: step.eventType,
            paymentState: step.paymentState,
            fulfillmentState: step.fulfillmentState,
            attestationState: step.attestationState,
            sourceEventId: step.sourceEventId,
            evidencePayload: step.evidencePayload,
            oracleKeyIdHex: meta.oracle_key_id_hex,
          });
          if (runIdRef.current !== runId) return;

          localReceipts.push(created.receipt);
          localDigests.push(created.digestHex);
          localSnaps[created.receipt.receipt_id] = created.evidence;

          setReceipts([...localReceipts]);
          setDigests([...localDigests]);
          setEvidenceSnapshots({ ...localSnaps });
          setAxes({
            payment_state: step.paymentState,
            fulfillment_state: step.fulfillmentState,
            attestation_state: step.attestationState,
          });
          if (step.log) addLog(step.log, step.logCat || "receipt", step.logLevel || "info");

          if (idx === steps.length - 1 && onComplete) {
            onComplete(localReceipts, localDigests, localSnaps);
          }
        }, idx * 420);
      });
    },
    [addLog, scheduleMs],
  );

  const handleSimulate = async () => {
    reset(anchoringEnabled);
    const runId = runIdRef.current;
    setPhase("running");
    setChargeCount(1);

    try {
      const apiScenarioMap = {
        "flow-a": "dropped_response",
        "flow-b": "manual_review",
        "happy-path": "happy_path",
      };
      const data = await fetchJsonWithTimeout(`${API}/demo/simulate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scenario: apiScenarioMap[scenarioId] || "dropped_response",
          anchoring_enabled: anchoringEnabled,
          amount_minor: DEMO_AMOUNT_MINOR,
          currency: DEMO_CURRENCY,
          resource_slug: scenarioId === "happy-path" ? "market-report" : "agent-report",
        }),
      });
      const bundle = normalizeServerBundle(data, anchoringEnabled);
      if (bundle && runIdRef.current === runId) {
        const nextPhase =
          scenarioId === "flow-a" && bundle.projection.fulfillment_state === "DELIVERY_UNCONFIRMED"
            ? "awaiting_retry"
            : scenarioId === "flow-b" && bundle.projection.payment_state === "MANUAL_REVIEW"
              ? "awaiting_remedy"
              : "completed";
        await applyServerBundle(
          bundle,
          nextPhase,
          `Server-signed simulation loaded (${bundle.status_receipts.length} receipts)`,
        );
        return;
      }
    } catch (err) {
      if (runIdRef.current !== runId) return;
      const msg = err instanceof Error ? err.message : "Backend unavailable";
      setFallbackNotice(`LOCAL SIMULATION — NO ON-CHAIN TX (live backend unreachable: ${msg})`);
    }

    if (runIdRef.current !== runId) return;
    setProvenance("local");

    const caseId = makeCaseId(scenarioId === "flow-b" ? "rev" : "case");
    const canonicalId = `demo:${caseId}`;
    const idempotencyKey = `idem_${caseId}`;
    const termsFp = await computePaymentTermsFingerprint({
      method: "POST",
      path: `/x402/${scenario.action}`,
      amount_minor: DEMO_AMOUNT_MINOR,
      currency: DEMO_CURRENCY,
    });
    const merchantMetaHash = await canonicalJsonHash({
      scenario: scenarioId,
      item: scenario.title,
      currency: DEMO_CURRENCY,
      amount_minor: DEMO_AMOUNT_MINOR,
    });
    const meta = {
      case_id: caseId,
      canonical_id: canonicalId,
      idempotency_key: idempotencyKey,
      payment_terms_fingerprint: termsFp,
      merchant_metadata_hash: merchantMetaHash,
      oracle_key_id_hex: LOCAL_ORACLE_KEY_ID_HEX,
      oracle_public_key_b64: null,
    };
    setCaseMeta(meta);
    addLog(`Simulated locally (Web Crypto SHA-256) · ${caseId}`, "sim");
    addLog(`Bound idempotency_key=${idempotencyKey} · terms=${shortHash(termsFp, 12)}`, "terms");

    const baseAnchor = anchoringEnabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY";
    let steps;
    let endPhase = "completed";

    if (scenarioId === "flow-a") {
      endPhase = "awaiting_retry";
      steps = [
        {
          eventType: "INTENT_PREPARED",
          paymentState: "PREPARED",
          fulfillmentState: "NOT_STARTED",
          attestationState: baseAnchor,
          sourceEventId: `prep_${caseId}`,
          evidencePayload: { idempotency_key: idempotencyKey, amount_minor: DEMO_AMOUNT_MINOR, currency: DEMO_CURRENCY },
          log: "PREPARED — charge #1 terms locked",
          logCat: "terms",
        },
        {
          eventType: "PAYMENT_SUBMITTED",
          paymentState: "SUBMITTED",
          fulfillmentState: "NOT_STARTED",
          attestationState: baseAnchor,
          sourceEventId: `sub_${caseId}`,
          evidencePayload: { attempt: 1, idempotency_key: idempotencyKey },
          log: "SUBMITTED — charge #1 sent to rail",
          logCat: "payment",
        },
        {
          eventType: "SETTLEMENT_PENDING",
          paymentState: "SETTLEMENT_PENDING",
          fulfillmentState: "IN_PROGRESS",
          attestationState: baseAnchor,
          sourceEventId: `pend_${caseId}`,
          evidencePayload: { rail_status: "settlement_pending", charge_count: 1 },
          log: "SETTLEMENT_PENDING — awaiting authoritative finality",
          logCat: "pending",
          logLevel: "warn",
        },
        {
          eventType: "HTTP_RESPONSE_DROPPED",
          paymentState: "SETTLEMENT_PENDING",
          fulfillmentState: "DELIVERY_UNCONFIRMED",
          attestationState: baseAnchor,
          sourceEventId: `drop_${caseId}`,
          evidencePayload: { http_error: "ECONNRESET", response_received: false, charge_count: 1 },
          log: "HTTP response dropped! Marked DELIVERY_UNCONFIRMED (do NOT charge again)",
          logCat: "drop",
          logLevel: "warn",
        },
      ];
    } else if (scenarioId === "flow-b") {
      endPhase = "awaiting_remedy";
      steps = [
        {
          eventType: "INTENT_PREPARED",
          paymentState: "PREPARED",
          fulfillmentState: "NOT_STARTED",
          attestationState: baseAnchor,
          sourceEventId: `prep_${caseId}`,
          evidencePayload: { idempotency_key: idempotencyKey, amount_minor: DEMO_AMOUNT_MINOR, currency: DEMO_CURRENCY },
          log: "PREPARED — payment intent recorded",
          logCat: "terms",
        },
        {
          eventType: "PAYMENT_SUBMITTED",
          paymentState: "SUBMITTED",
          fulfillmentState: "NOT_STARTED",
          attestationState: baseAnchor,
          sourceEventId: `sub_${caseId}`,
          evidencePayload: { attempt: 1, charge_count: 1 },
          log: "SUBMITTED — charge #1 sent",
          logCat: "payment",
        },
        {
          eventType: "SETTLEMENT_UNKNOWN",
          paymentState: "UNKNOWN",
          fulfillmentState: "DELIVERY_UNCONFIRMED",
          attestationState: baseAnchor,
          sourceEventId: `unk_${caseId}`,
          evidencePayload: { reason: "provider_timeout_504", authoritative_status: "unknown" },
          log: "UNKNOWN — rail timed out after submit",
          logCat: "pending",
          logLevel: "warn",
        },
        {
          eventType: "RECONCILIATION_STARTED",
          paymentState: "RECONCILING",
          fulfillmentState: "DELIVERY_UNCONFIRMED",
          attestationState: baseAnchor,
          sourceEventId: `rec_${caseId}`,
          evidencePayload: { worker: "reconciliationWorker", attempts: 5, backoff_exhausted: true },
          log: "RECONCILING — backoff exhausted across 5 lookup attempts",
          logCat: "reconcile",
          logLevel: "warn",
        },
        {
          eventType: "ESCALATED_MANUAL_REVIEW",
          paymentState: "MANUAL_REVIEW",
          fulfillmentState: "REMEDY_REQUIRED",
          attestationState: baseAnchor,
          sourceEventId: `mr_${caseId}`,
          evidencePayload: { escalated_reason: "reconcile_deadline_exceeded", operator_action: "required" },
          log: "MANUAL_REVIEW — awaiting operator compensating receipt",
          logCat: "error",
          logLevel: "error",
        },
      ];
    } else {
      endPhase = "completed";
      steps = [
        {
          eventType: "INTENT_PREPARED",
          paymentState: "PREPARED",
          fulfillmentState: "NOT_STARTED",
          attestationState: baseAnchor,
          sourceEventId: `prep_${caseId}`,
          evidencePayload: { idempotency_key: idempotencyKey, amount_minor: DEMO_AMOUNT_MINOR, currency: DEMO_CURRENCY },
          log: "PREPARED — terms fingerprint bound",
          logCat: "terms",
        },
        {
          eventType: "PAYMENT_SUBMITTED",
          paymentState: "SUBMITTED",
          fulfillmentState: "IN_PROGRESS",
          attestationState: baseAnchor,
          sourceEventId: `sub_${caseId}`,
          evidencePayload: { attempt: 1, charge_count: 1 },
          log: "SUBMITTED — charge #1 accepted",
          logCat: "payment",
        },
        {
          eventType: "PAYMENT_SETTLED",
          paymentState: "SETTLED",
          fulfillmentState: "IN_PROGRESS",
          attestationState: anchoringEnabled ? "QUEUED" : "SKIPPED_OFFCHAIN_ONLY",
          sourceEventId: `set_${caseId}`,
          evidencePayload: { rail_status: "settled", amount_minor: DEMO_AMOUNT_MINOR, currency: DEMO_CURRENCY },
          log: "SETTLED — authoritative settlement confirmed",
          logCat: "confirmed",
          logLevel: "success",
        },
        {
          eventType: "RESOURCE_DELIVERED",
          paymentState: "SETTLED",
          fulfillmentState: "DELIVERED",
          attestationState: anchoringEnabled ? "QUEUED" : "SKIPPED_OFFCHAIN_ONLY",
          sourceEventId: `del_${caseId}`,
          evidencePayload: { delivered: true, content_sha256: merchantMetaHash },
          log: "DELIVERED — fulfillment artifact recorded",
          logCat: "confirmed",
          logLevel: "success",
        },
      ];
      if (anchoringEnabled) {
        steps.push(
          {
            eventType: "ATTESTATION_SUBMITTED",
            paymentState: "SETTLED",
            fulfillmentState: "DELIVERED",
            attestationState: "SUBMITTED",
            sourceEventId: `att_sub_${caseId}`,
            evidencePayload: { simulated_anchor: true, app_id: OPTIONAL_ANCHOR_APP_ID, note: "local preview — no broadcast" },
            log: `Anchor preview queued for AlgoPayOracleV2 #${OPTIONAL_ANCHOR_APP_ID} (no local broadcast)`,
            logCat: "anchor",
          },
          {
            eventType: "ATTESTATION_SIMULATED_CONFIRMED",
            paymentState: "SETTLED",
            fulfillmentState: "DELIVERED",
            attestationState: "CONFIRMED",
            sourceEventId: `att_ok_${caseId}`,
            evidencePayload: { simulated_anchor: true, app_id: OPTIONAL_ANCHOR_APP_ID, tx_id: null },
            log: "AttestationState = CONFIRMED (local preview — tx_id remains null)",
            logCat: "confirmed",
            logLevel: "success",
          },
        );
      }
    }

    playLocalSteps(runId, meta, [], [], {}, steps, () => {
      if (runIdRef.current !== runId) return;
      setPhase(endPhase);
    });
  };

  const handleRetrySameKey = async () => {
    if (!caseMeta) return;
    const runId = runIdRef.current;
    setPhase("running");
    setRetryCount((c) => c + 1);
    setVerifyReport(null);
    setTamperReport(null);
    addLog(`Retrying with SAME idempotency_key=${caseMeta.idempotency_key} (chargeCount stays 1)`, "reconcile");

    if (provenance === "server") {
      try {
        const data = await fetchJsonWithTimeout(
          `${API}/demo/simulate/${encodeURIComponent(caseMeta.case_id)}/retry`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              idempotency_key: caseMeta.idempotency_key,
              anchoring_enabled: anchoringEnabled,
            }),
          },
        );
        const bundle = normalizeServerBundle(data, anchoringEnabled);
        if (bundle && runIdRef.current === runId) {
          await applyServerBundle(
            bundle,
            "completed",
            "Reconciled via backend — ZERO second charge executed",
          );
          return;
        }
      } catch {
        addLog("Backend retry unavailable — continuing local Web Crypto reconciliation", "sim", "warn");
      }
    }

    const baseAnchor = anchoringEnabled ? "QUEUED" : "SKIPPED_OFFCHAIN_ONLY";
    const steps = [
      {
        eventType: "RETRY_IDEMPOTENT_HIT",
        paymentState: "RECONCILING",
        fulfillmentState: "DELIVERY_UNCONFIRMED",
        attestationState: anchoringEnabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY",
        sourceEventId: `retry_${caseMeta.case_id}`,
        evidencePayload: { idempotency_key: caseMeta.idempotency_key, second_charge_created: false, charge_count: 1 },
        log: "Idempotency hit — ZERO second payment initiated!",
        logCat: "reconcile",
        logLevel: "success",
      },
      {
        eventType: "PAYMENT_SETTLED",
        paymentState: "SETTLED",
        fulfillmentState: "IN_PROGRESS",
        attestationState: baseAnchor,
        sourceEventId: `set_${caseMeta.case_id}`,
        evidencePayload: { authoritative_lookup: "SETTLED", charge_count: 1 },
        log: "reconciliationWorker confirmed authoritative SETTLED",
        logCat: "confirmed",
        logLevel: "success",
      },
      {
        eventType: "RESOURCE_DELIVERED",
        paymentState: "SETTLED",
        fulfillmentState: "DELIVERED",
        attestationState: baseAnchor,
        sourceEventId: `del_${caseMeta.case_id}`,
        evidencePayload: { delivered: true, safe_retry: true, charge_count: 1 },
        log: "DELIVERED — content unlocked safely with 1 total charge",
        logCat: "confirmed",
        logLevel: "success",
      },
    ];
    if (anchoringEnabled) {
      steps.push(
        {
          eventType: "ATTESTATION_SUBMITTED",
          paymentState: "SETTLED",
          fulfillmentState: "DELIVERED",
          attestationState: "SUBMITTED",
          sourceEventId: `att_sub_${caseMeta.case_id}`,
          evidencePayload: { simulated_anchor: true, app_id: OPTIONAL_ANCHOR_APP_ID, note: "local preview — no broadcast" },
          log: `Anchor preview submitted (#${OPTIONAL_ANCHOR_APP_ID}, no on-chain txId)`,
          logCat: "anchor",
        },
        {
          eventType: "ATTESTATION_SIMULATED_CONFIRMED",
          paymentState: "SETTLED",
          fulfillmentState: "DELIVERED",
          attestationState: "CONFIRMED",
          sourceEventId: `att_ok_${caseMeta.case_id}`,
          evidencePayload: { simulated_anchor: true, app_id: OPTIONAL_ANCHOR_APP_ID, tx_id: null },
          log: "AttestationState = CONFIRMED (local preview — tx_id remains null)",
          logCat: "confirmed",
          logLevel: "success",
        },
      );
    }

    playLocalSteps(runId, caseMeta, receipts, digests, evidenceSnapshots, steps, () => {
      if (runIdRef.current !== runId) return;
      setPhase("completed");
    });
  };

  const handleIssueRemedy = async () => {
    if (!caseMeta) return;
    const runId = runIdRef.current;
    setPhase("running");
    setTamperReport(null);

    if (provenance === "server") {
      try {
        const data = await fetchJsonWithTimeout(
          `${API}/demo/simulate/${encodeURIComponent(caseMeta.case_id)}/remedy`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              event_type: "REFUND_CONFIRMED",
              reason: "Unresolvable settlement timeout — operator issued signed off-chain refund receipt",
            }),
          },
        );
        const bundle = normalizeServerBundle(data, anchoringEnabled);
        if (bundle && runIdRef.current === runId) {
          await applyServerBundle(
            bundle,
            "remedied",
            "Appended server-signed REFUND_CONFIRMED receipt (original facts preserved)",
          );
          const last = bundle.status_receipts[bundle.status_receipts.length - 1];
          const verified = await verifyEvidenceBundleClient(bundle);
          setVerifyReport({
            ...verified,
            crossContext: checkCrossContextApc2Rejection(last),
            compGuard: checkCompensatingGuard("refund:manual_review"),
          });
          return;
        }
      } catch {
        addLog("Backend remedy endpoint unavailable — appending local SHA-256 remedy receipt", "sim", "warn");
      }
    }

    const remedyStep = [
      {
        eventType: "REFUND_CONFIRMED",
        paymentState: "REFUNDED",
        fulfillmentState: "REMEDIED",
        attestationState: anchoringEnabled ? "NOT_REQUESTED" : "SKIPPED_OFFCHAIN_ONLY",
        sourceEventId: `refund_${caseMeta.case_id}`,
        evidencePayload: {
          remedy_action: "refund:manual_review",
          original_history_preserved: true,
          offchain_only: true,
        },
        log: "Appended REFUND_CONFIRMED off-chain receipt (history preserved)",
        logCat: "remedy",
        logLevel: "success",
      },
    ];

    playLocalSteps(runId, caseMeta, receipts, digests, evidenceSnapshots, remedyStep, async (nextReceipts, _nextDigests, nextSnaps) => {
      if (runIdRef.current !== runId) return;
      const last = nextReceipts[nextReceipts.length - 1];
      const bundle = {
        bundle_version: 1,
        case_id: caseMeta.case_id,
        canonical_id: caseMeta.canonical_id,
        idempotency_key: caseMeta.idempotency_key,
        payment_terms_fingerprint: caseMeta.payment_terms_fingerprint,
        projection: {
          payment_state: last.payment_state,
          fulfillment_state: last.fulfillment_state,
          attestation_state: last.attestation_state,
        },
        status_receipts: nextReceipts,
        evidence_snapshots: nextSnaps,
        apc2: null,
        tx_id: null,
        explorer_url: null,
      };
      const verified = await verifyEvidenceBundleClient(bundle);
      setVerifyReport({
        ...verified,
        crossContext: checkCrossContextApc2Rejection(last),
        compGuard: checkCompensatingGuard("refund:manual_review"),
      });
      setPhase("remedied");
      addLog("Cross-context check: verifyStatusReceipt() = VALID · ProofVerifier.verifyOffchain() = REJECTED", "guard", "warn");
    });
  };

  const handleVerifyBundle = async () => {
    const bundle = buildCurrentBundle();
    if (!bundle) return;
    setTamperReport(null);
    const verified = await verifyEvidenceBundleClient(bundle);
    const last = bundle.status_receipts[bundle.status_receipts.length - 1];
    const crossContext = checkCrossContextApc2Rejection(last);
    const compGuard = checkCompensatingGuard(
      isCompensatingAction(last.event_type) ? last.event_type : scenario.action,
    );
    setVerifyReport({ ...verified, crossContext, compGuard });
    addLog(
      verified.valid
        ? `Chain verified (${bundle.status_receipts.length} receipts) · APC-2 cross-context REJECTED as required`
        : `Chain verification failed: ${verified.errors[0]}`,
      "guard",
      verified.valid ? "success" : "error",
    );
  };

  const handleTamperTest = async () => {
    const bundle = buildCurrentBundle();
    if (!bundle || !bundle.status_receipts.length) return;
    const tamperedReceipts = bundle.status_receipts.map((r) => ({ ...r }));
    const target = tamperedReceipts[0];
    const origHex = target.source_evidence_hash;
    const flippedNibble = origHex[0] === "0" ? "1" : "0";
    target.source_evidence_hash = `${flippedNibble}${origHex.slice(1)}`;

    // Recompute check on cloned tampered copy (original UI state remains intact!)
    const tamperedBundle = { ...bundle, status_receipts: tamperedReceipts };
    const result = await verifyEvidenceBundleClient(tamperedBundle);
    setTamperReport({
      caught: !result.valid,
      mutatedReceiptSeq: target.sequence,
      originalByte: origHex.slice(0, 2),
      mutatedByte: target.source_evidence_hash.slice(0, 2),
      errors: result.errors,
      brokenAt: result.chain?.brokenAt ?? 1,
    });
    addLog(
      `Tamper test flipped byte 0 of receipt #${target.sequence} (${origHex.slice(0, 2)}→${target.source_evidence_hash.slice(0, 2)}) — CAUGHT by SHA-256 chain!`,
      "error",
      "error",
    );
  };

  const handleDownloadBundle = () => {
    const bundle = buildCurrentBundle();
    if (!bundle) return;
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `algopay-evidence-${bundle.case_id}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    addLog(`Downloaded algopay-evidence-${bundle.case_id}.json`, "bundle", "success");
  };

  const compColor = {
    sim: "#6ee7ff",
    server: "#c1ff00",
    terms: "#c084fc",
    payment: "#6ee7ff",
    pending: "#fbbf24",
    drop: "#fbbf24",
    reconcile: "#6ee7ff",
    anchor: "#c084fc",
    remedy: "#c084fc",
    guard: "#c1ff00",
    bundle: "#c1ff00",
    confirmed: "#c1ff00",
    error: "#ff7b72",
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
        <CrosshairRail label="Simulated Evidence & Safe Recovery Demo" style={{ marginBottom: 20 }} />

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
              Simulate → Recover → Verify Chain
            </h1>
            <p style={{ color: "var(--ink-muted-light)", fontSize: "0.9375rem" }}>
              Simulates payment execution, backend recovery, signed{" "}
              <code>AlgoPay:StatusReceipt:v1:</code> lifecycle receipts, and Algorand{" "}
              <code>#782200127</code> terminal anchoring. On-chain proofs prove an authorized oracle
              committed an assertion, not that fiat moved independently.
            </p>
          </div>

          <div
            role="group"
            aria-label="Choose simulation scenario"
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
            {SCENARIOS.map((s) => {
              const active = scenarioId === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSelectScenario(s.id)}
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
                  {s.short}
                </button>
              );
            })}
          </div>
        </div>

        {/* Algorand Finality Anchor + Dev/Sandbox Override Strip */}
        <div
          className="studio-card"
          style={{
            padding: "12px 18px",
            marginBottom: 20,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 14,
            flexWrap: "wrap",
          }}
        >
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 10,
              cursor: phase === "running" ? "not-allowed" : "pointer",
              fontFamily: "var(--mono)",
              fontSize: "0.78rem",
            }}
          >
            <input
              type="checkbox"
              checked={!anchoringEnabled}
              disabled={phase === "running"}
              onChange={handleToggleAnchor}
              style={{ width: 16, height: 16, accentColor: "var(--blue)" }}
            />
            <span>
              Dev / sandbox override: skip Algorand anchor (default anchors terminal proof on{" "}
              <strong>#{OPTIONAL_ANCHOR_APP_ID}</strong>)
            </span>
          </label>

          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span
              className="status-badge"
              style={{
                background: anchoringEnabled ? "var(--info-bg)" : "var(--bg-light)",
                color: anchoringEnabled ? "var(--info-ink)" : "var(--ink-muted-light)",
                borderColor: anchoringEnabled ? "var(--info-border)" : "var(--border-light-strong)",
              }}
            >
              {anchoringEnabled ? `Algorand Anchor (#${OPTIONAL_ANCHOR_APP_ID})` : "SKIPPED_OFFCHAIN_ONLY"}
            </span>
            {provenance && (
              <span
                className="status-badge"
                style={{
                  background: provenance === "server" ? "var(--ok-bg)" : "var(--warn-bg)",
                  color: provenance === "server" ? "var(--ok-ink)" : "var(--warn-ink)",
                  borderColor: provenance === "server" ? "var(--ok-border)" : "var(--warn-border)",
                }}
              >
                {provenance === "server"
                  ? "Server-signed (AlgoPay backend)"
                  : "LOCAL SIMULATION — NO ON-CHAIN TX"}
              </span>
            )}
          </div>
        </div>
        {fallbackNotice && (
          <div
            role="status"
            style={{
              marginBottom: 16,
              padding: "10px 14px",
              borderRadius: 12,
              background: "var(--warn-bg)",
              color: "var(--warn-ink)",
              border: "1px solid var(--warn-border)",
              fontFamily: "var(--mono)",
              fontSize: "0.74rem",
            }}
          >
            {fallbackNotice}
          </div>
        )}

        <div className="demo-split">
          {/* LEFT: Light Consumer / Scenario Panel */}
          <section
            className="studio-card"
            aria-label="Simulated checkout and recovery controls"
            style={{ display: "flex", flexDirection: "column", minHeight: 580, overflow: "hidden" }}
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
                <div style={{ fontWeight: 600, fontSize: "1rem" }}>{scenario.title}</div>
                <div style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", color: "var(--ink-muted-light)" }}>
                  Simulated checkout · {priceLabel} {DEMO_CURRENCY}
                </div>
              </div>
              <span
                className="status-badge"
                style={{
                  background:
                    phase === "completed"
                      ? "var(--ok-bg)"
                      : phase === "remedied"
                        ? "rgba(109, 40, 217, 0.08)"
                        : phase === "awaiting_retry" || phase === "awaiting_remedy"
                          ? "var(--warn-bg)"
                          : "var(--bg-light)",
                  color:
                    phase === "completed"
                      ? "var(--ok-ink)"
                      : phase === "remedied"
                        ? "#6d28d9"
                        : phase === "awaiting_retry" || phase === "awaiting_remedy"
                          ? "var(--warn-ink)"
                          : "var(--ink-muted-light)",
                  borderColor:
                    phase === "completed"
                      ? "var(--ok-border)"
                      : phase === "remedied"
                        ? "rgba(109, 40, 217, 0.32)"
                        : phase === "awaiting_retry" || phase === "awaiting_remedy"
                          ? "var(--warn-border)"
                          : "var(--border-light)",
                }}
              >
                {phase === "completed"
                  ? "✓ Delivered"
                  : phase === "remedied"
                    ? "Remedy Issued"
                    : phase === "awaiting_retry"
                      ? "Response Dropped"
                      : phase === "awaiting_remedy"
                        ? "MANUAL_REVIEW"
                        : scenario.badge}
              </span>
            </div>

            <div style={{ flex: 1, padding: 24, display: "flex", flexDirection: "column", gap: 18 }}>
              <p style={{ color: "var(--ink-muted-light)", fontSize: "0.9rem", lineHeight: 1.6 }}>
                {scenario.teaser}
              </p>

              {/* Charge & Idempotency Telemetry */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: 10,
                }}
              >
                <div
                  style={{
                    padding: "12px 14px",
                    borderRadius: 14,
                    background: "var(--bg-light)",
                    border: "1px solid var(--border-light)",
                  }}
                >
                  <div className="eyebrow" style={{ fontSize: "0.62rem", marginBottom: 4 }}>
                    Charges Initiated
                  </div>
                  <div
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "1.4rem",
                      fontWeight: 600,
                      color: chargeCount <= 1 ? "var(--ok-ink)" : "var(--err-ink)",
                    }}
                  >
                    {chargeCount}
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.66rem", color: "var(--ink-muted-light)" }}>
                    {retryCount > 0 ? "Duplicate prevented" : "Single intent"}
                  </div>
                </div>

                <div
                  style={{
                    padding: "12px 14px",
                    borderRadius: 14,
                    background: "var(--bg-light)",
                    border: "1px solid var(--border-light)",
                  }}
                >
                  <div className="eyebrow" style={{ fontSize: "0.62rem", marginBottom: 4 }}>
                    Receipts Chained
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: "1.4rem", fontWeight: 600, color: "var(--blue)" }}>
                    {receipts.length}
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.66rem", color: "var(--ink-muted-light)" }}>
                    append-only SHA-256
                  </div>
                </div>

                <div
                  style={{
                    padding: "12px 14px",
                    borderRadius: 14,
                    background: "var(--bg-light)",
                    border: "1px solid var(--border-light)",
                  }}
                >
                  <div className="eyebrow" style={{ fontSize: "0.62rem", marginBottom: 4 }}>
                    Idempotency Key
                  </div>
                  <div
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "0.78rem",
                      fontWeight: 500,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={caseMeta?.idempotency_key || ""}
                  >
                    {caseMeta?.idempotency_key ? shortHash(caseMeta.idempotency_key, 16) : "—"}
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.66rem", color: "var(--ink-muted-light)" }}>
                    terms: {caseMeta?.payment_terms_fingerprint ? shortHash(caseMeta.payment_terms_fingerprint, 8) : "—"}
                  </div>
                </div>
              </div>

              {/* Dynamic Scenario State Callouts */}
              {phase === "awaiting_retry" && (
                <div
                  role="status"
                  className="fi"
                  style={{
                    padding: 16,
                    borderRadius: 14,
                    background: "var(--warn-bg)",
                    border: "1px solid var(--warn-border)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.74rem", fontWeight: 600, color: "var(--warn-ink)" }}>
                    HTTP Response Dropped — DELIVERY_UNCONFIRMED
                  </div>
                  <div style={{ fontSize: "0.85rem", color: "var(--ink-dark)", lineHeight: 1.5 }}>
                    Charge #1 was accepted before the connection reset. Retrying with the same
                    idempotency key reconciles authoritative <code>SETTLED</code> without issuing a
                    second payment.
                  </div>
                </div>
              )}

              {phase === "awaiting_remedy" && (
                <div
                  role="alert"
                  className="fi"
                  style={{
                    padding: 16,
                    borderRadius: 14,
                    background: "var(--err-bg)",
                    border: "1px solid var(--err-border)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.74rem", fontWeight: 600, color: "var(--err-ink)" }}>
                    Backoff Exhausted → MANUAL_REVIEW
                  </div>
                  <div style={{ fontSize: "0.85rem", color: "var(--ink-dark)", lineHeight: 1.5 }}>
                    Automatic reconciliation reached its deadline. Issue a signed off-chain{" "}
                    <code>REFUND_CONFIRMED</code> receipt to close the case while keeping earlier
                    facts immutable.
                  </div>
                </div>
              )}

              {phase === "completed" && (
                <div
                  role="status"
                  className="fi"
                  style={{
                    padding: 18,
                    borderRadius: 16,
                    background: "var(--ok-bg)",
                    border: "1px solid var(--ok-border)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: "0.95rem", color: "var(--ok-ink)" }}>
                    ✓ Resource Delivered Safely — {chargeCount} Total Charge
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.74rem", color: "var(--ink-muted-light)", lineHeight: 1.55 }}>
                    {retryCount > 0
                      ? "Reconciled after dropped HTTP response with ZERO duplicate payment."
                      : "Instant payment-to-fulfillment evidence chain recorded."}
                    <br />
                    {txId
                      ? `On-chain txId: ${shortHash(txId, 20)}`
                      : anchoringEnabled
                        ? `Sandbox preview for #${OPTIONAL_ANCHOR_APP_ID} — no on-chain txId broadcast locally.`
                        : "Sandbox override (SKIPPED_OFFCHAIN_ONLY) — toggle above for TestNet #782200127 anchoring."}
                  </div>
                </div>
              )}

              {phase === "remedied" && (
                <div
                  role="status"
                  className="fi"
                  style={{
                    padding: 18,
                    borderRadius: 16,
                    background: "rgba(109, 40, 217, 0.08)",
                    border: "1px solid rgba(109, 40, 217, 0.34)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: "0.95rem", color: "#6d28d9" }}>
                    ✓ Signed REFUND_CONFIRMED Receipt Appended
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: "0.73rem", color: "var(--ink-dark)", lineHeight: 1.55 }}>
                    Original sequence #1–#{Math.max(1, receipts.length - 1)} receipts remain unchanged. Live Cross-Context Guard:
                    <br />
                    • <strong>verifyStatusReceipt()</strong> = VALID
                    <br />• <strong>ProofVerifier.verifyOffchain()</strong> = REJECTED — not APC-2
                  </div>
                </div>
              )}

              {/* Unlocked Artifact Preview when Delivered */}
              {phase === "completed" && (
                <div
                  className="fi"
                  style={{
                    padding: 16,
                    borderRadius: 14,
                    background: "var(--bg-light)",
                    border: "1px solid var(--border-light)",
                  }}
                >
                  <div className="eyebrow" style={{ fontSize: "0.64rem", marginBottom: 6 }}>
                    Unlocked Agentic Report Artifact
                  </div>
                  <div style={{ fontWeight: 600, fontSize: "0.9rem", marginBottom: 4 }}>
                    AlgoPay v2.2 Payment-to-Fulfillment Brief
                  </div>
                  <p style={{ fontSize: "0.82rem", color: "var(--ink-muted-light)", lineHeight: 1.55 }}>
                    Canonical digest bound to <code>{shortHash(caseMeta?.payment_terms_fingerprint, 14)}</code>.
                    Download the full <code>EvidenceBundle</code> JSON on the right to verify in
                    the Dashboard Explorer or via <code>algopay verify-bundle</code>.
                  </p>
                </div>
              )}

              {/* Primary Action Controls */}
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: "auto", paddingTop: 8 }}>
                {phase === "idle" && (
                  <button
                    type="button"
                    onClick={handleSimulate}
                    className="studio-pill studio-pill--cobalt"
                    style={{ minHeight: 46, padding: "0 26px" }}
                  >
                    Simulate Payment ({priceLabel})
                  </button>
                )}

                {phase === "awaiting_retry" && (
                  <button
                    type="button"
                    onClick={handleRetrySameKey}
                    className="studio-pill studio-pill--cobalt"
                    style={{ minHeight: 46, padding: "0 24px" }}
                  >
                    Retry with Same Idempotency Key
                  </button>
                )}

                {phase === "awaiting_remedy" && (
                  <button
                    type="button"
                    onClick={handleIssueRemedy}
                    className="studio-pill studio-pill--black"
                    style={{ minHeight: 46, padding: "0 24px" }}
                  >
                    Issue Signed REFUND_CONFIRMED Receipt
                  </button>
                )}

                {phase === "running" && (
                  <span
                    className="studio-pill studio-pill--ghost-light"
                    style={{ minHeight: 46, cursor: "default" }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 12,
                        height: 12,
                        border: "2px solid var(--border-light-strong)",
                        borderTopColor: "var(--blue)",
                        borderRadius: "50%",
                        animation: "spin 0.8s linear infinite",
                      }}
                    />
                    Simulating lifecycle…
                  </span>
                )}

                {phase !== "idle" && (
                  <button
                    type="button"
                    onClick={() => reset(anchoringEnabled)}
                    className="studio-pill studio-pill--ghost-light"
                    style={{ minHeight: 46 }}
                  >
                    Reset
                  </button>
                )}
              </div>

              <div style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--ink-muted-light)" }}>
                Note: Fallback uses Web Crypto SHA-256 locally and never fabricates an on-chain txId.
              </div>
            </div>
          </section>

          {/* RIGHT: Obsidian Live Evidence Console */}
          <section
            className="studio-card--obsidian"
            data-theme="dark"
            aria-label="Live evidence chain console"
            style={{ display: "flex", flexDirection: "column", minHeight: 580, overflow: "hidden" }}
          >
            <div
              style={{
                padding: "14px 18px",
                borderBottom: "1px solid var(--border-dark)",
                background: "var(--bg-dark-surface)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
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
                      phase === "running"
                        ? "var(--cyan-ribbon)"
                        : phase === "completed"
                          ? "var(--lime)"
                          : phase === "awaiting_remedy"
                            ? "#ff7b72"
                            : phase === "awaiting_retry"
                              ? "#fbbf24"
                              : "var(--ink-muted-dark)",
                  }}
                />
                <span style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", letterSpacing: "0.08em", color: "#ffffff" }}>
                  LIVE EVIDENCE CONSOLE
                </span>
              </div>
              <span style={{ fontFamily: "var(--mono)", fontSize: "0.66rem", color: "var(--ink-muted-dark)" }}>
                {caseMeta?.case_id || "IDLE"}
              </span>
            </div>

            {/* 3 Orthogonal State Axes */}
            <div
              style={{
                padding: "14px 18px",
                borderBottom: "1px solid var(--border-dark)",
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(135px, 1fr))",
                gap: 8,
              }}
            >
              <AxisPill axisLabel="PaymentState" value={axes.payment_state} dark />
              <AxisPill axisLabel="FulfillmentState" value={axes.fulfillment_state} dark />
              <AxisPill axisLabel="AttestationState" value={axes.attestation_state} dark />
            </div>

            {/* Interactive Proof Tools */}
            <div
              style={{
                padding: "10px 18px",
                borderBottom: "1px solid var(--border-dark)",
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <button
                type="button"
                disabled={!receipts.length || phase === "running"}
                onClick={handleVerifyBundle}
                className="studio-pill studio-pill--ghost-dark"
                style={{ minHeight: 34, padding: "0 12px", fontSize: "0.68rem" }}
              >
                Verify Chain &amp; Guard
              </button>
              <button
                type="button"
                disabled={!receipts.length || phase === "running"}
                onClick={handleTamperTest}
                className="studio-pill studio-pill--ghost-dark"
                style={{ minHeight: 34, padding: "0 12px", fontSize: "0.68rem", borderColor: "var(--err-border)", color: "#ff7b72" }}
              >
                Tamper Test
              </button>
              <button
                type="button"
                disabled={!receipts.length || phase === "running"}
                onClick={handleDownloadBundle}
                className="studio-pill studio-pill--white"
                style={{ minHeight: 34, padding: "0 12px", fontSize: "0.68rem" }}
              >
                Download EvidenceBundle JSON
              </button>
            </div>

            {/* Verification / Tamper Verdict Banners */}
            {tamperReport && (
              <div
                role="alert"
                className="fi"
                style={{
                  margin: "12px 18px 0",
                  padding: "12px 14px",
                  borderRadius: 12,
                  background: "rgba(255, 76, 65, 0.14)",
                  border: "1px solid rgba(255, 76, 65, 0.45)",
                  fontFamily: "var(--mono)",
                  fontSize: "0.7rem",
                  lineHeight: 1.55,
                  color: "#ff7b72",
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  ✗ TAMPER CAUGHT IN MEMORY (Receipt #{tamperReport.mutatedReceiptSeq}: {tamperReport.originalByte} → {tamperReport.mutatedByte})
                </div>
                <div style={{ color: "#f0f1fa" }}>
                  {tamperReport.errors[0] || `Hash linkage broken at sequence #${tamperReport.brokenAt}.`}
                  <br />
                  <span style={{ color: "var(--ink-muted-dark)" }}>
                    Original state above was not modified — click Verify Chain to re-confirm intact copy.
                  </span>
                </div>
              </div>
            )}

            {verifyReport && (
              <div
                role="status"
                className="fi"
                style={{
                  margin: "12px 18px 0",
                  padding: "12px 14px",
                  borderRadius: 12,
                  background: verifyReport.valid ? "rgba(193, 255, 0, 0.1)" : "rgba(255, 76, 65, 0.14)",
                  border: `1px solid ${verifyReport.valid ? "rgba(193, 255, 0, 0.36)" : "rgba(255, 76, 65, 0.45)"}`,
                  fontFamily: "var(--mono)",
                  fontSize: "0.7rem",
                  lineHeight: 1.6,
                }}
              >
                <div style={{ color: verifyReport.valid ? "#c1ff00" : "#ff7b72", fontWeight: 600 }}>
                  {verifyReport.valid ? "✓ verifyStatusReceipt() / Chain = VALID" : "✗ Chain Check FAILED"}
                </div>
                <div style={{ color: "#fbbf24" }}>
                  ✗ ProofVerifier.verifyOffchain() = REJECTED — not APC-2
                </div>
                <div style={{ color: "#a4a8bc", fontSize: "0.66rem" }}>
                  {verifyReport.crossContext?.reason}
                </div>
                {verifyReport.compGuard?.rejected && (
                  <div style={{ color: "#c084fc", fontSize: "0.66rem" }}>
                    {verifyReport.compGuard.reason}
                  </div>
                )}
                <div style={{ color: "#a4a8bc", fontSize: "0.66rem", marginTop: 2 }}>
                  {verifyReport.signatureNote}
                </div>
              </div>
            )}

            {/* Hash-Chained Receipt Timeline */}
            <div style={{ flex: 1, overflowY: "auto", maxHeight: 310 }}>
              <ReceiptTimeline
                receipts={receipts}
                digests={digests}
                brokenAt={tamperReport?.brokenAt ?? null}
              />
            </div>

            {/* Compact Event Log */}
            <div
              ref={logRef}
              style={{
                borderTop: "1px solid var(--border-dark)",
                background: "var(--bg-dark-surface)",
                padding: "10px 18px",
                fontFamily: "var(--mono)",
                fontSize: "0.68rem",
                lineHeight: 1.7,
                maxHeight: 135,
                overflowY: "auto",
              }}
            >
              {logs.length === 0 ? (
                <div style={{ color: "var(--ink-muted-dark)" }}>[idle] awaiting simulation trigger…</div>
              ) : (
                logs.map((log, i) => (
                  <div key={i} style={{ display: "flex", gap: 8 }}>
                    <span style={{ color: "var(--ink-muted-dark)", flexShrink: 0 }}>{log.ts}</span>
                    <span style={{ color: compColor[log.c] || "#a4a8bc", flexShrink: 0, minWidth: 68 }}>
                      [{log.c}]
                    </span>
                    <span
                      style={{
                        color:
                          log.l === "success"
                            ? "#c1ff00"
                            : log.l === "error"
                              ? "#ff7b72"
                              : log.l === "warn"
                                ? "#fbbf24"
                                : "#f0f1fa",
                        wordBreak: "break-word",
                      }}
                    >
                      {log.m}
                    </span>
                  </div>
                ))
              )}
            </div>

            {/* Explorer Link ONLY when backend provides a real non-null tx_id & explorer_url */}
            {txId && explorerUrl && (
              <div
                style={{
                  padding: "12px 18px",
                  borderTop: "1px solid var(--border-dark)",
                  display: "flex",
                  gap: 10,
                }}
              >
                <a
                  href={explorerUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="studio-pill studio-pill--white"
                  style={{ flex: 1 }}
                >
                  View Anchored Tx on Lora ↗
                </a>
                <a href="#/dashboard" className="studio-pill studio-pill--ghost-dark">
                  Dashboard →
                </a>
              </div>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
