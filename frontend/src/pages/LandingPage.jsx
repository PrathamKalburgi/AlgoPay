import { useState, useEffect, useRef } from "react";
import CrosshairRail from "../components/CrosshairRail";
import StudioCanvas from "../components/StudioCanvas";
import { formatNetworkLabel } from "../lib/format";

const API = import.meta.env.VITE_API_URL || "http://localhost:5000";
const REPO_URL = "https://github.com/PrathamKalburgi/AlgoPay-Oracle";
const INSTALL_CMD = "npm i @algopayoracle/oracle-sdk";

const DIY_WEEKS = [
  {
    week: "Week 01",
    title: "Ingestion & Ledger",
    items: [
      "Verify raw-body gateway HMAC signatures",
      "Model Postgres idempotency settlements table",
      "Add BullMQ retries & crash recovery workers",
    ],
  },
  {
    week: "Week 02",
    title: "PQ Cryptography",
    items: [
      "Build length-prefixed APC-2 digest framing",
      "Manage Falcon-1024 & Hybrid signer keys",
      "Enforce policy-based replay lock retention",
    ],
  },
  {
    week: "Week 03",
    title: "AVM Contract",
    items: [
      "Author AVM v12 contract & ARC-28 logs",
      "Calibrate OpUp opcode budgets & box MBR",
      "Wire decoupled hot fee-payer wallet",
    ],
  },
  {
    week: "Week 04",
    title: "Governance & UI",
    items: [
      "Build wallet-signed governance controls",
      "Isolate capability SSE & admin log streams",
      "Package SDK, tests & verification docs",
    ],
  },
];

const SDK_SNIPPET = `import { AlgoPayClient, FalconOracleSigner } from "@algopayoracle/oracle-sdk";

const signer = FalconOracleSigner.fromSecretKey(secretKeyBytes);
const client = new AlgoPayClient({
  signer,
  feePayer: { addr: feePayerAddr, transactionSigner: feePayerSigner },
  network: "testnet",
  appId: Number(process.env.ALGO_APP_ID),
});

const result = await client.verifyAndCommit({
  payment_id: "pay_XXXXXXX", amount_minor: 10050, currency: "INR", action: "unlock",
});`;

const PIPELINE_STEPS = [
  { step: "01", title: "User Payment", sub: "UPI · Razorpay · Stripe · x402" },
  { step: "02", title: "Queue & Ledger", sub: "Postgres canonical_id + BullMQ" },
  { step: "03", title: "OracleSigner", sub: "Falcon-1024 signs APC-2 digest" },
  { step: "04", title: "AlgoPayOracleV2", sub: "On-chain AVM v12 verification" },
  { step: "05", title: "ARC-28 Confirmed", sub: "PaymentVerifiedV2 event emitted" },
];

const USE_CASES = [
  {
    id: "unlock",
    meta: "INR MINOR UNITS · ACTION: UNLOCK",
    title: "UPI Research Unlock",
    body: "Gate reports, software downloads, or memberships behind a single fiat payment verified on Algorand.",
    href: "#/demo",
    demoAction: "unlock",
    art: "unlock",
  },
  {
    id: "mint",
    meta: "ARC-69 ATTESTATION · ACTION: MINT",
    title: "ARC-69 NFT Receipt",
    body: "Issue permanent cryptographic payment receipts tied to the exact settlement digest with zero wallet prompts.",
    href: "#/demo",
    demoAction: "mint",
    art: "mint",
  },
  {
    id: "vote",
    meta: "ZERO-WALLET GOVERNANCE · ACTION: VOTE",
    title: "Fiat-Backed DAO Vote",
    body: "Prove stake and record proposal votes on-chain immediately after standard fiat checkout completes.",
    href: "#/demo",
    demoAction: "vote",
    art: "vote",
  },
  {
    id: "x402",
    meta: "METERED APIS · HTTP 402 SETTLEMENT",
    title: "HTTP 402 / x402 API Paywall",
    body: "Verify per-request fiat or stable-value receipts off-chain via /verify or settle directly on AlgoPayOracleV2.",
    href: "#/dashboard",
    art: "x402",
  },
];

const PQ_METRICS = [
  {
    tag: "DEFAULT · SCHEME 2",
    title: "Falcon-1024",
    metric: "1,700",
    unit: "AVM opcode cost",
    detail: "Lattice-based post-quantum signatures verified natively on Algorand with 1,793-byte keys.",
    highlight: true,
  },
  {
    tag: "HIGH-VALUE · SCHEME 4",
    title: "Hybrid Ed25519+Falcon",
    metric: "2-sig",
    unit: "dual verification",
    detail: "Policy threshold triggers simultaneous classical and post-quantum checks inside a single contract call.",
    highlight: false,
  },
  {
    tag: "QUORUM · SCHEME 3",
    title: "BLS12-381 t-of-n",
    metric: "96 B",
    unit: "G2 aggregate key",
    detail: "Multi-oracle threshold attestation with compact aggregate signatures and signer bitmask audit logs.",
    highlight: false,
  },
  {
    tag: "2027 ROADMAP · SCHEMES 5 & 6",
    title: "ML-DSA-65 / Falcon-512",
    metric: "Ready",
    unit: "reserved slots",
    detail: "Algorithm-agile APC-2 registry reserves scheme IDs so contracts evolve without breaking existing proofs.",
    highlight: false,
  },
];

function UseCaseArt({ variant }) {
  if (variant === "unlock") {
    return (
      <div
        className="usecase-thumb"
        style={{
          background: "#000000",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 28,
        }}
      >
        <svg viewBox="0 0 400 250" width="100%" height="100%" aria-hidden="true">
          <rect x="28" y="34" width="220" height="182" rx="16" fill="#0b0b12" stroke="rgba(255,255,255,0.2)" />
          <rect x="50" y="62" width="120" height="12" rx="6" fill="#ffffff" />
          <rect x="50" y="88" width="176" height="8" rx="4" fill="rgba(255,255,255,0.22)" />
          <rect x="50" y="106" width="160" height="8" rx="4" fill="rgba(255,255,255,0.22)" />
          <rect x="50" y="124" width="140" height="8" rx="4" fill="rgba(255,255,255,0.16)" />
          <rect x="50" y="160" width="96" height="28" rx="14" fill="#c1ff00" />
          <circle cx="308" cy="125" r="56" fill="#1a2ffb" />
          <path d="M286 125H330M308 103V147" stroke="#ffffff" strokeWidth="6" strokeLinecap="round" />
        </svg>
      </div>
    );
  }
  if (variant === "mint") {
    return (
      <div
        className="usecase-thumb"
        style={{
          background: "linear-gradient(135deg, #1a2ffb 0%, #071bdf 55%, #000000 100%)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 28,
        }}
      >
        <svg viewBox="0 0 400 250" width="100%" height="100%" aria-hidden="true">
          <rect x="112" y="20" width="176" height="210" rx="18" fill="#ffffff" />
          <rect x="128" y="36" width="144" height="118" rx="12" fill="#000000" />
          <circle cx="200" cy="95" r="34" fill="none" stroke="#00d9e8" strokeWidth="5" />
          <path d="M180 95H220M200 75V115" stroke="#c1ff00" strokeWidth="5" strokeLinecap="round" />
          <rect x="128" y="172" width="94" height="10" rx="5" fill="#000000" />
          <rect x="128" y="192" width="124" height="8" rx="4" fill="#4c5163" opacity="0.45" />
          <circle cx="260" cy="196" r="10" fill="#1a2ffb" />
        </svg>
      </div>
    );
  }
  if (variant === "vote") {
    return (
      <div
        className="usecase-thumb"
        style={{
          background: "#e4e6ef",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 28,
        }}
      >
        <svg viewBox="0 0 400 250" width="100%" height="100%" aria-hidden="true">
          <rect x="44" y="42" width="312" height="166" rx="18" fill="#ffffff" stroke="rgba(0,0,0,0.14)" />
          <rect x="72" y="76" width="110" height="12" rx="6" fill="#000000" />
          <rect x="72" y="106" width="256" height="22" rx="11" fill="#e4e6ef" />
          <rect x="72" y="106" width="190" height="22" rx="11" fill="#1a2ffb" />
          <rect x="72" y="144" width="256" height="22" rx="11" fill="#e4e6ef" />
          <rect x="72" y="144" width="68" height="22" rx="11" fill="#000000" />
          <circle cx="314" cy="82" r="10" fill="#0a7a2f" />
        </svg>
      </div>
    );
  }
  return (
    <div
      className="usecase-thumb"
      style={{
        background: "#0b0b12",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 28,
      }}
    >
      <svg viewBox="0 0 400 250" width="100%" height="100%" aria-hidden="true">
        <line x1="20" y1="125" x2="380" y2="125" stroke="rgba(255,255,255,0.14)" strokeWidth="2" />
        <rect x="46" y="64" width="96" height="122" rx="14" fill="#161824" stroke="#00d9e8" strokeWidth="2" />
        <text x="94" y="133" textAnchor="middle" fill="#00d9e8" fontFamily="monospace" fontSize="28" fontWeight="600">
          402
        </text>
        <path d="M158 125H242" stroke="#1a2ffb" strokeWidth="4" strokeLinecap="round" />
        <polygon points="240,115 258,125 240,135" fill="#1a2ffb" />
        <rect x="262" y="64" width="96" height="122" rx="14" fill="#8832f7" />
        <text x="310" y="133" textAnchor="middle" fill="#ffffff" fontFamily="monospace" fontSize="28" fontWeight="600">
          200
        </text>
      </svg>
    </div>
  );
}

function CopyButton({ text, label = "Copy", light = false }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`studio-pill ${light ? "studio-pill--ghost-light" : "studio-pill--ghost-dark"}`}
      style={{ minHeight: 34, padding: "0 14px", fontSize: "0.72rem" }}
    >
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </button>
  );
}

function BuildToggle() {
  const [mode, setMode] = useState("sdk");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
      <div
        role="group"
        aria-label="Compare integration effort"
        style={{
          display: "inline-flex",
          padding: 4,
          borderRadius: "var(--radius-pill)",
          background: "var(--bg-light-muted)",
          border: "1px solid var(--border-light)",
          alignSelf: "flex-start",
          flexWrap: "wrap",
          gap: 4,
        }}
      >
        {[
          ["sdk", "AlgoPay Oracle (5 min)"],
          ["diy", "Build yourself (~4 weeks)"],
        ].map(([id, label]) => {
          const active = mode === id;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              onClick={() => setMode(id)}
              className="studio-pill"
              style={{
                minHeight: 38,
                background: active ? "#000000" : "transparent",
                color: active ? "#ffffff" : "#000000",
                borderColor: "transparent",
              }}
            >
              {label}
            </button>
          );
        })}
      </div>

      {mode === "diy" ? (
        <div
          className="fi"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))",
            gap: 16,
          }}
        >
          {DIY_WEEKS.map((w) => (
            <div key={w.week} className="studio-card" style={{ padding: 24 }}>
              <div
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.72rem",
                  letterSpacing: "0.08em",
                  color: "var(--err-ink)",
                  marginBottom: 8,
                }}
              >
                {w.week}
              </div>
              <h3 style={{ fontSize: "1.125rem", fontWeight: 600, marginBottom: 14 }}>
                {w.title}
              </h3>
              <ul style={{ listStyle: "none", display: "flex", flexDirection: "column", gap: 10 }}>
                {w.items.map((item) => (
                  <li
                    key={item}
                    style={{
                      fontSize: "0.875rem",
                      color: "var(--ink-muted-light)",
                      lineHeight: 1.5,
                      display: "flex",
                      gap: 8,
                    }}
                  >
                    <span aria-hidden="true" style={{ color: "var(--ink-dark)" }}>
                      —
                    </span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <div className="fi studio-card--obsidian" data-theme="dark" style={{ overflow: "hidden" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              padding: "14px 20px",
              borderBottom: "1px solid var(--border-dark)",
              background: "var(--bg-dark-surface)",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: "var(--lime)",
                }}
                aria-hidden="true"
              />
              <span style={{ fontFamily: "var(--mono)", fontSize: "0.78rem", color: "#ffffff" }}>
                oracle.ts
              </span>
              <span style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", color: "var(--ink-muted-dark)" }}>
                @algopayoracle/oracle-sdk v2.0
              </span>
            </div>
            <CopyButton text={SDK_SNIPPET} label="Copy snippet" />
          </div>
          <div style={{ padding: "22px 24px", overflowX: "auto" }}>
            <pre
              style={{
                fontFamily: "var(--mono)",
                fontSize: "0.8125rem",
                lineHeight: 1.75,
                color: "#f0f1fa",
                margin: 0,
              }}
            >
              {SDK_SNIPPET}
            </pre>
          </div>
          <div
            style={{
              padding: "14px 24px",
              borderTop: "1px solid var(--border-dark)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
              fontFamily: "var(--mono)",
              fontSize: "0.75rem",
              color: "var(--ink-muted-dark)",
            }}
          >
            <span>APC-2 signed · AVM simulated · ARC-28 emitted</span>
            <span style={{ color: "var(--lime)" }}>11 lines · ~5 min setup</span>
          </div>
        </div>
      )}
    </div>
  );
}

export default function LandingPage({ onHeaderThemeChange }) {
  const [stats, setStats] = useState(null);
  const [footerCopied, setFooterCopied] = useState(false);
  const pageRef = useRef(null);
  const footerTimerRef = useRef(null);

  useEffect(() => {
    fetch(`${API}/dashboard/stats`)
      .then((r) => r.json())
      .then((d) => {
        if (d && typeof d === "object") setStats(d);
      })
      .catch(() => {});
    return () => {
      if (footerTimerRef.current) window.clearTimeout(footerTimerRef.current);
    };
  }, []);

  // Automatically invert header polarity across light (#f0f1fa / #fff) and obsidian (#000) bands
  useEffect(() => {
    if (!onHeaderThemeChange || !pageRef.current) return;
    const sections = pageRef.current.querySelectorAll("[data-header-polarity]");
    if (!sections.length) return;

    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const polarity = entry.target.getAttribute("data-header-polarity");
            if (polarity === "dark" || polarity === "light") {
              onHeaderThemeChange(polarity);
            }
          }
        }
      },
      { rootMargin: "-42px 0px -88% 0px", threshold: 0 },
    );

    sections.forEach((sec) => io.observe(sec));
    return () => {
      io.disconnect();
      onHeaderThemeChange("light");
    };
  }, [onHeaderThemeChange]);

  const networkLabel = stats?.network ? formatNetworkLabel(stats.network) : "TestNet";

  const handleUseCaseClick = (demoAction) => {
    if (!demoAction) return;
    try {
      localStorage.setItem("demo_action", JSON.stringify(demoAction));
    } catch {
      /* ignore storage errors */
    }
  };

  const handleFooterCopy = () => {
    navigator.clipboard?.writeText(INSTALL_CMD).catch(() => {});
    setFooterCopied(true);
    if (footerTimerRef.current) window.clearTimeout(footerTimerRef.current);
    footerTimerRef.current = window.setTimeout(() => setFooterCopied(false), 1800);
  };

  return (
    <main ref={pageRef} style={{ background: "var(--bg-light)", color: "var(--ink-dark)" }}>
      {/* ── 1. HERO (#f0f1fa) ───────────────────────────────────────────── */}
      <section
        data-theme="light"
        data-header-polarity="light"
        style={{
          background: "var(--bg-light)",
          color: "var(--ink-dark)",
          paddingTop: "clamp(104px, 12vh, 140px)",
          paddingBottom: "clamp(28px, 4vh, 48px)",
          minHeight: "100svh",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          gap: "clamp(28px, 4vh, 48px)",
        }}
      >
        <div className="studio-container">
          <div className="studio-grid" style={{ alignItems: "end" }}>
            <div className="col-span-5" style={{ display: "flex", flexDirection: "column", gap: 22 }}>
              <div className="eyebrow">AlgoPay Oracle v2.0 · APC-2</div>
              <h1 className="display-hero">
                We turn fiat payments into post-quantum on-chain proofs.
              </h1>
              <p className="body-lead" style={{ maxWidth: 480 }}>
                Users pay with UPI, Razorpay, Stripe, PayU, PhonePe, or x402. Smart contracts on
                Algorand verify Falcon-1024 credentials directly — zero wallets or gas prompts.
              </p>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", paddingTop: 4 }}>
                <a href="#/demo" className="studio-pill studio-pill--black">
                  <span>Open Live Demo</span>
                  <span className="pill-dot pill-dot--live" aria-hidden="true" />
                </a>
                <a href="#/dashboard" className="studio-pill studio-pill--ghost-light">
                  Dashboard
                </a>
              </div>
            </div>

            <div className="col-span-7">
              <div
                className="studio-card--obsidian"
                data-theme="dark"
                style={{
                  position: "relative",
                  height: "clamp(320px, 46vh, 480px)",
                  overflow: "hidden",
                }}
              >
                <StudioCanvas variant="lattice" intensity={1} />
                <div
                  style={{
                    position: "absolute",
                    inset: "auto 20px 20px 20px",
                    display: "flex",
                    alignItems: "flex-end",
                    justifyContent: "space-between",
                    gap: 16,
                    flexWrap: "wrap",
                    pointerEvents: "none",
                  }}
                >
                  <div>
                    <div
                      style={{
                        fontFamily: "var(--mono)",
                        fontSize: "0.7rem",
                        letterSpacing: "0.1em",
                        color: "var(--lime)",
                        textTransform: "uppercase",
                        marginBottom: 4,
                      }}
                    >
                      Live Settlement Stage
                    </div>
                    <div style={{ fontSize: "clamp(1rem, 1.4vw, 1.25rem)", fontWeight: 500 }}>
                      Algorand {networkLabel} · Falcon-1024 Default
                    </div>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      gap: 16,
                      padding: "10px 14px",
                      borderRadius: 14,
                      background: "rgba(11, 11, 18, 0.82)",
                      border: "1px solid var(--border-dark)",
                      fontFamily: "var(--mono)",
                      fontSize: "0.75rem",
                    }}
                  >
                    <div>
                      <div style={{ color: "var(--ink-muted-dark)", fontSize: "0.65rem" }}>VERIFIED</div>
                      <div style={{ color: "#ffffff", fontWeight: 500 }}>
                        {stats?.total_verified ?? "—"}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "var(--ink-muted-dark)", fontSize: "0.65rem" }}>ORACLES</div>
                      <div style={{ color: "#ffffff", fontWeight: 500 }}>
                        {stats?.active_oracle_count ?? stats?.oracle_count ?? "—"}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: "var(--ink-muted-dark)", fontSize: "0.65rem" }}>APP ID</div>
                      <div style={{ color: "var(--cyan-ribbon)", fontWeight: 500 }}>
                        {stats?.app_id ? `#${stats.app_id}` : "—"}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="studio-container">
          <CrosshairRail label="Scroll to explore" />
        </div>
      </section>

      {/* ── 2. THESIS WITH SWEEPING RIBBON (#f0f1fa) ────────────────────── */}
      <section
        data-theme="light"
        data-header-polarity="light"
        style={{
          position: "relative",
          background: "var(--bg-light)",
          color: "var(--ink-dark)",
          paddingBlock: "clamp(72px, 11vw, 152px)",
          overflow: "hidden",
        }}
      >
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            opacity: 0.72,
          }}
        >
          <StudioCanvas variant="ribbon" />
        </div>

        <div className="studio-container" style={{ position: "relative", zIndex: 1 }}>
          <h2 className="display-section" style={{ maxWidth: "16ch", marginBottom: "clamp(36px, 6vw, 72px)" }}>
            Fiat verified on-chain. Crypto invisible to users.
          </h2>

          <div className="studio-grid" style={{ alignItems: "center" }}>
            <div className="col-span-5">
              <div className="studio-card--obsidian" data-theme="dark" style={{ padding: 24 }}>
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.7rem",
                    letterSpacing: "0.08em",
                    textTransform: "uppercase",
                    color: "var(--cyan-ribbon)",
                    marginBottom: 16,
                  }}
                >
                  APC-2 Canonical Framing
                </div>
                {[
                  ["domain", "algopay:apc2:v2"],
                  ["genesis_hash", "SGO1GKSzyE7IEPItTxCByw9x8Fmn…"],
                  ["app_id", stats?.app_id ? `#${stats.app_id}` : "uint64"],
                  ["amount_minor", "10050 (₹100.50 INR)"],
                  ["scheme_id", "2 · Falcon-1024 PQ"],
                ].map(([k, v], i, arr) => (
                  <div
                    key={k}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 12,
                      paddingBlock: 9,
                      borderBottom: i < arr.length - 1 ? "1px solid var(--border-dark)" : "none",
                      fontFamily: "var(--mono)",
                      fontSize: "0.76rem",
                    }}
                  >
                    <span style={{ color: "var(--ink-muted-dark)" }}>{k}</span>
                    <span style={{ color: k === "scheme_id" ? "var(--lime)" : "#ffffff", textAlign: "right" }}>
                      {v}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="col-span-7" style={{ display: "flex", flexDirection: "column", gap: 22 }}>
              <p style={{ fontSize: "clamp(1.125rem, 1.8vw, 1.5rem)", lineHeight: 1.48, maxWidth: "46ch" }}>
                Every settled payment is length-prefixed, hashed with SHA-256, and signed by a
                registered oracle key. Your smart contract verifies the signature and emits an ARC-28
                event — no trusted database flag required.
              </p>
              <div>
                <a href="#/demo" className="studio-pill studio-pill--cobalt">
                  <span className="pill-dot" aria-hidden="true" />
                  <span>Try Live Settlement</span>
                </a>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── 3. PIPELINE RAIL (#f0f1fa) ──────────────────────────────────── */}
      <section
        data-theme="light"
        data-header-polarity="light"
        style={{
          background: "var(--bg-light)",
          color: "var(--ink-dark)",
          paddingBlock: "clamp(48px, 7vw, 88px)",
        }}
      >
        <div className="studio-container">
          <CrosshairRail label="Verification Pipeline" style={{ marginBottom: 28 }} />
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
              gap: 14,
            }}
          >
            {PIPELINE_STEPS.map((item) => (
              <div
                key={item.step}
                className="studio-card"
                style={{ padding: 20, display: "flex", flexDirection: "column", gap: 10 }}
              >
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.72rem",
                    color: "var(--blue)",
                    fontWeight: 500,
                  }}
                >
                  {item.step}
                </div>
                <div style={{ fontSize: "1.0625rem", fontWeight: 600 }}>{item.title}</div>
                <div style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--ink-muted-light)" }}>
                  {item.sub}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── 4. BUILD-VS-ALGOPAY & SDK STAGE (#f0f1fa) ───────────────────── */}
      <section
        data-theme="light"
        data-header-polarity="light"
        style={{
          background: "var(--bg-light)",
          color: "var(--ink-dark)",
          paddingBlock: "clamp(64px, 9vw, 128px)",
        }}
      >
        <div className="studio-container">
          <div className="studio-grid" style={{ marginBottom: 36, alignItems: "end" }}>
            <div className="col-span-7">
              <div className="eyebrow" style={{ marginBottom: 14 }}>
                Developer Experience
              </div>
              <h2 className="display-sub">Ship oracle settlement in eleven lines.</h2>
            </div>
            <div className="col-span-5">
              <p className="body-lead">
                Compare building idempotent queues, Falcon-1024 signing, and box MBR accounting from
                scratch against dropping in the v2.0 SDK.
              </p>
            </div>
          </div>

          <BuildToggle />
        </div>
      </section>

      {/* ── 5. FEATURED USE-CASE GRID (#f0f1fa) ─────────────────────────── */}
      <section
        data-theme="light"
        data-header-polarity="light"
        style={{
          background: "var(--bg-light)",
          color: "var(--ink-dark)",
          paddingBlock: "clamp(64px, 9vw, 136px)",
        }}
      >
        <div className="studio-container">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-end",
              gap: 20,
              flexWrap: "wrap",
              marginBottom: "clamp(36px, 5vw, 64px)",
            }}
          >
            <div>
              <div className="eyebrow" style={{ marginBottom: 12 }}>
                Featured Workflows
              </div>
              <h2 className="display-sub">Built for real payment rails.</h2>
            </div>
            <a href="#/demo" className="studio-pill studio-pill--ghost-light">
              Explore all in demo →
            </a>
          </div>

          <div className="usecase-grid">
            {USE_CASES.map((item) => (
              <a
                key={item.id}
                href={item.href}
                className="usecase-item"
                onClick={() => handleUseCaseClick(item.demoAction)}
              >
                <UseCaseArt variant={item.art} />
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.72rem",
                    letterSpacing: "0.06em",
                    color: "var(--ink-muted-light)",
                  }}
                >
                  {item.meta}
                </div>
                <div className="usecase-title-row">
                  <span className="usecase-arrow" aria-hidden="true">
                    →
                  </span>
                  <h3
                    className="roll-title"
                    style={{
                      fontSize: "clamp(1.5rem, 2.3vw, 2.25rem)",
                      fontWeight: 500,
                      letterSpacing: "-0.02em",
                    }}
                  >
                    <span className="roll-title__inner">
                      <span>{item.title}</span>
                      <span aria-hidden="true" style={{ color: "var(--blue)" }}>
                        {item.title}
                      </span>
                    </span>
                  </h3>
                </div>
                <p style={{ fontSize: "0.9375rem", color: "var(--ink-muted-light)", maxWidth: "44ch" }}>
                  {item.body}
                </p>
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* ── 6. TRUST MODEL COMPARISON (#f0f1fa) ─────────────────────────── */}
      <section
        data-theme="light"
        data-header-polarity="light"
        style={{
          background: "var(--bg-light)",
          color: "var(--ink-dark)",
          paddingBlock: "clamp(64px, 9vw, 128px)",
        }}
      >
        <div className="studio-container">
          <div style={{ marginBottom: 40, maxWidth: 680 }}>
            <div className="eyebrow" style={{ marginBottom: 12 }}>
              Trust Model
            </div>
            <h2 className="display-sub">
              The contract never trusts your server. It trusts the proof.
            </h2>
          </div>

          <div className="studio-grid">
            <div className="col-span-6">
              <div className="studio-card" style={{ padding: "clamp(24px, 3vw, 36px)", height: "100%" }}>
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.72rem",
                    letterSpacing: "0.08em",
                    color: "var(--err-ink)",
                    marginBottom: 20,
                  }}
                >
                  TRADITIONAL DATABASE TRUST
                </div>
                {[
                  "Buyer finishes checkout",
                  "Backend toggles paid = true in database",
                  "Frontend trusts unverified API response",
                  "Single compromised server can forge unlocks",
                ].map((line, i) => (
                  <div
                    key={line}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      paddingBlock: 13,
                      borderBottom: i < 3 ? "1px solid var(--border-light)" : "none",
                      color: "var(--ink-muted-light)",
                      fontSize: "0.9375rem",
                    }}
                  >
                    <span style={{ fontFamily: "var(--mono)", fontSize: "0.75rem" }}>0{i + 1}</span>
                    <span>{line}</span>
                  </div>
                ))}
                <div
                  style={{
                    marginTop: 22,
                    padding: "12px 16px",
                    borderRadius: 12,
                    background: "var(--bg-light-muted)",
                    fontFamily: "var(--mono)",
                    fontSize: "0.75rem",
                    color: "var(--err-ink)",
                  }}
                >
                  Guarantee: operational database policy only
                </div>
              </div>
            </div>

            <div className="col-span-6">
              <div
                className="studio-card--obsidian"
                data-theme="dark"
                style={{ padding: "clamp(24px, 3vw, 36px)", height: "100%" }}
              >
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.72rem",
                    letterSpacing: "0.08em",
                    color: "var(--lime)",
                    marginBottom: 20,
                  }}
                >
                  ALGOPAY ORACLE v2.0 · APC-2 PROOF
                </div>
                {[
                  "Gateway webhook verified by raw-body HMAC",
                  "OracleSigner signs length-prefixed APC-2 digest",
                  "AlgoPayOracleV2 checks Falcon-1024 / Hybrid on-chain",
                  "ARC-28 PaymentVerifiedV2 event & replay lock written",
                ].map((line, i) => (
                  <div
                    key={line}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      paddingBlock: 13,
                      borderBottom: i < 3 ? "1px solid var(--border-dark)" : "none",
                      color: "#ffffff",
                      fontSize: "0.9375rem",
                    }}
                  >
                    <span
                      style={{
                        fontFamily: "var(--mono)",
                        fontSize: "0.75rem",
                        color: "var(--cyan-ribbon)",
                      }}
                    >
                      0{i + 1}
                    </span>
                    <span>{line}</span>
                  </div>
                ))}
                <div
                  style={{
                    marginTop: 22,
                    padding: "12px 16px",
                    borderRadius: 12,
                    background: "var(--bg-dark-elevated)",
                    border: "1px solid var(--ok-border)",
                    fontFamily: "var(--mono)",
                    fontSize: "0.75rem",
                    color: "var(--lime)",
                  }}
                >
                  Guarantee: verifiable post-quantum cryptography
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── 7. POST-QUANTUM & QUORUM IMMERSIVE FLIP (#000000) ───────────── */}
      <section
        data-theme="dark"
        data-header-polarity="dark"
        style={{
          position: "relative",
          background: "#000000",
          color: "#ffffff",
          paddingBlock: "clamp(88px, 12vw, 168px)",
          overflow: "hidden",
        }}
      >
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            opacity: 0.42,
          }}
        >
          <StudioCanvas variant="lattice" intensity={0.8} />
        </div>

        <div className="studio-container" style={{ position: "relative", zIndex: 1 }}>
          <div className="eyebrow" style={{ color: "var(--cyan-ribbon)", marginBottom: 18 }}>
            Cryptographic Agility
          </div>
          <h2 className="display-section" style={{ maxWidth: "15ch", marginBottom: "clamp(40px, 6vw, 72px)" }}>
            Post-quantum security. Built in from day one.
          </h2>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))",
              gap: 16,
            }}
          >
            {PQ_METRICS.map((m) => (
              <div
                key={m.title}
                style={{
                  background: "rgba(11, 11, 18, 0.88)",
                  border: m.highlight
                    ? "1px solid var(--ok-border)"
                    : "1px solid var(--border-dark)",
                  borderRadius: "var(--radius-card)",
                  padding: 24,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.7rem",
                    letterSpacing: "0.08em",
                    color: m.highlight ? "var(--lime)" : "var(--ink-muted-dark)",
                  }}
                >
                  {m.tag}
                </div>
                <div style={{ fontSize: "1.25rem", fontWeight: 500 }}>{m.title}</div>
                <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                  <span
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "clamp(1.75rem, 2.5vw, 2.25rem)",
                      fontWeight: 500,
                      color: m.highlight ? "var(--lime)" : "#ffffff",
                    }}
                  >
                    {m.metric}
                  </span>
                  <span style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--ink-muted-dark)" }}>
                    {m.unit}
                  </span>
                </div>
                <p style={{ fontSize: "0.875rem", color: "var(--ink-muted-dark)", lineHeight: 1.55 }}>
                  {m.detail}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── 8. FINAL CTA (#000000) ──────────────────────────────────────── */}
      <section
        data-theme="dark"
        data-header-polarity="dark"
        style={{
          background: "#000000",
          color: "#ffffff",
          borderTop: "1px solid var(--border-dark)",
          paddingBlock: "clamp(72px, 10vw, 140px)",
        }}
      >
        <div className="studio-container">
          <h2 className="display-section" style={{ maxWidth: "14ch", marginBottom: 32 }}>
            Verify your first payment on-chain.
          </h2>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 48 }}>
            <a href="#/demo" className="studio-pill studio-pill--white">
              <span>Open Live Demo</span>
              <span className="pill-dot" aria-hidden="true" />
            </a>
            <a href="#/dashboard" className="studio-pill studio-pill--ghost-dark">
              Developer Dashboard
            </a>
          </div>

          <CrosshairRail label="Live Network Telemetry" style={{ marginBottom: 24 }} />

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
              gap: 16,
              paddingTop: 8,
            }}
          >
            {[
              ["TOTAL VERIFIED", stats?.total_verified ?? "—"],
              ["ACTIVE ORACLES", stats?.active_oracle_count ?? stats?.oracle_count ?? "—"],
              ["NETWORK", networkLabel],
              ["APP ID", stats?.app_id ? `#${stats.app_id}` : "—"],
            ].map(([label, value]) => (
              <div key={label} style={{ paddingBlock: 12 }}>
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.7rem",
                    letterSpacing: "0.08em",
                    color: "var(--ink-muted-dark)",
                    marginBottom: 6,
                  }}
                >
                  {label}
                </div>
                <div style={{ fontFamily: "var(--mono)", fontSize: "1.375rem", fontWeight: 500 }}>
                  {value}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── 9. 12-COLUMN FOOTER (#ffffff) ───────────────────────────────── */}
      <footer
        data-theme="light"
        data-header-polarity="light"
        style={{
          background: "#ffffff",
          color: "#000000",
          paddingBlock: "clamp(56px, 8vw, 96px)",
        }}
      >
        <div className="studio-container">
          <div className="studio-grid" style={{ alignItems: "start" }}>
            <div className="col-span-4" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ fontWeight: 700, fontSize: "1.125rem", letterSpacing: "0.06em" }}>
                ALGOPAY ORACLE
              </div>
              <p style={{ color: "var(--ink-muted-light)", fontSize: "0.9375rem", maxWidth: "34ch" }}>
                Programmable fiat payment verification for Algorand. MIT licensed, post-quantum
                ready, zero server admin keys.
              </p>
            </div>

            <div className="col-span-3" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="eyebrow">Navigate</div>
              {[
                ["Home", "#/"],
                ["Live Demo", "#/demo"],
                ["Dashboard", "#/dashboard"],
                ["GitHub ↗", REPO_URL, true],
              ].map(([label, href, ext]) => (
                <a
                  key={label}
                  href={href}
                  target={ext ? "_blank" : undefined}
                  rel={ext ? "noreferrer" : undefined}
                  className="link-underline"
                  style={{ width: "fit-content", fontSize: "0.9375rem", fontWeight: 500 }}
                >
                  {label}
                </a>
              ))}
            </div>

            <div className="col-span-4" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="eyebrow">Quick Install</div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input
                  readOnly
                  value={INSTALL_CMD}
                  aria-label="SDK install command"
                  className="studio-input"
                  style={{ background: "var(--bg-light)", borderColor: "rgba(0,0,0,0.18)" }}
                />
                <button
                  type="button"
                  onClick={handleFooterCopy}
                  className="studio-pill studio-pill--black"
                  style={{ minHeight: 44 }}
                >
                  <span aria-live="polite">{footerCopied ? "Copied" : "Copy"}</span>
                </button>
              </div>
            </div>

            <div className="col-span-1" style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                aria-label="Back to top"
                onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
                style={{
                  width: 48,
                  height: 48,
                  borderRadius: "50%",
                  background: "#000000",
                  color: "#ffffff",
                  border: "none",
                  cursor: "pointer",
                  fontSize: "1.125rem",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                ↑
              </button>
            </div>
          </div>
        </div>
      </footer>

      {/* ── NEXT-PAGE RAIL (#000000) ────────────────────────────────────── */}
      <section
        data-theme="dark"
        data-header-polarity="dark"
        style={{
          background: "#000000",
          color: "#ffffff",
          paddingBlock: "clamp(48px, 6vw, 80px)",
        }}
      >
        <div className="studio-container">
          <a
            href="#/demo"
            style={{
              textDecoration: "none",
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "space-between",
              gap: 20,
              flexWrap: "wrap",
              marginBottom: 24,
            }}
          >
            <div>
              <div
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.75rem",
                  letterSpacing: "0.1em",
                  color: "var(--ink-muted-dark)",
                  textTransform: "uppercase",
                  marginBottom: 8,
                }}
              >
                Keep Exploring
              </div>
              <div className="display-section">Live Demo</div>
            </div>
            <div
              style={{
                fontFamily: "var(--mono)",
                fontSize: "0.875rem",
                letterSpacing: "0.08em",
                textTransform: "uppercase",
                display: "flex",
                alignItems: "center",
                gap: 12,
                color: "var(--cyan-ribbon)",
              }}
            >
              <span>Next Page</span>
              <span aria-hidden="true">———→</span>
            </div>
          </a>
          <CrosshairRail />
        </div>
      </section>
    </main>
  );
}
