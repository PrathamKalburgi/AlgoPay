import { useState, useEffect, useRef, useCallback } from "react";
import { formatNetworkLabel } from "../lib/format";

const SDK_INSTALL_CMD = "npm i @algopayoracle/oracle-sdk";
const REPO_URL = "https://github.com/PrathamKalburgi/AlgoPay-Oracle";

function BrandMark() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="2" y="2" width="16" height="16" rx="5" stroke="currentColor" strokeWidth="1.8" />
      <path d="M10 5.6V14.4M5.6 10H14.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export default function Navbar({ page, network, headerTheme = "light" }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const toggleBtnRef = useRef(null);
  const firstLinkRef = useRef(null);
  const panelRef = useRef(null);
  const copyTimerRef = useRef(null);

  const closeMenu = useCallback((restoreFocus = true) => {
    setMenuOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => toggleBtnRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;

    window.requestAnimationFrame(() => firstLinkRef.current?.focus());

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu(true);
      }
    };

    const onPointerDown = (e) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(e.target) &&
        toggleBtnRef.current &&
        !toggleBtnRef.current.contains(e.target)
      ) {
        closeMenu(false);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuOpen, closeMenu]);

  const handleCopySdk = () => {
    navigator.clipboard?.writeText(SDK_INSTALL_CMD).catch(() => {});
    setCopied(true);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  const isDark = headerTheme === "dark";
  const networkText = network ? formatNetworkLabel(network).toUpperCase() : "OFF-CHAIN";

  const navItems = [
    { label: "Home", href: "#/", active: page === "landing" },
    { label: "Live Demo", href: "#/demo", active: page === "demo" },
    { label: "Dashboard", href: "#/dashboard", active: page === "dashboard" },
    { label: "GitHub ↗", href: REPO_URL, external: true },
  ];

  return (
    <>
      <header
        className={`studio-header ${isDark ? "is-dark-header" : "is-light-header"}`}
        role="banner"
      >
        <a
          href="#/"
          className="studio-wordmark studio-header__interactive"
          aria-label="AlgoPay Oracle Home"
        >
          <BrandMark />
          <span>ALGOPAY</span>
        </a>

        <div className="studio-header__cluster studio-header__interactive">
          <div className="studio-network-pill hide-on-mobile" aria-label={`Algorand network: ${networkText}`}>
            <span
              className={isDark ? "pill-dot pill-dot--live" : "pill-dot pill-dot--live-light"}
              aria-hidden="true"
            />
            <span>{networkText}</span>
          </div>

          <a href="#/demo" className="studio-pill studio-pill--dark hide-on-mobile">
            <span>Live Demo</span>
            <span className="pill-dot" aria-hidden="true" />
          </a>

          <button
            ref={toggleBtnRef}
            type="button"
            className="studio-pill studio-pill--white menu-toggle"
            aria-expanded={menuOpen}
            aria-controls="studio-floating-menu"
            aria-haspopup="dialog"
            aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <span>{menuOpen ? "Close" : "Menu"}</span>
            <span className="menu-dots" aria-hidden="true">
              <span />
              <span />
            </span>
          </button>
        </div>
      </header>

      {menuOpen && (
        <>
          <div className="studio-menu-backdrop" aria-hidden="true" />
          <div
            ref={panelRef}
            id="studio-floating-menu"
            className="studio-menu-panel"
            role="dialog"
            aria-modal="false"
            aria-label="Site navigation"
          >
            {/* Card 1: Primary Navigation */}
            <nav className="studio-menu-card" aria-label="Primary">
              <div className="studio-menu-nav">
                {navItems.map((item, idx) => (
                  <a
                    key={item.label}
                    ref={idx === 0 ? firstLinkRef : undefined}
                    href={item.href}
                    target={item.external ? "_blank" : undefined}
                    rel={item.external ? "noreferrer" : undefined}
                    aria-current={item.active ? "page" : undefined}
                    className="studio-menu-link"
                    onClick={() => closeMenu(false)}
                  >
                    <span>{item.label}</span>
                    {!item.external && (
                      <span aria-hidden="true" style={{ fontSize: "0.75rem", opacity: 0.6 }}>
                        →
                      </span>
                    )}
                  </a>
                ))}
              </div>
            </nav>

            {/* Card 2: SDK Click-to-Copy */}
            <div className="studio-menu-card studio-menu-card--sdk">
              <div
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.7rem",
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                  color: "var(--ink-muted-light)",
                  marginBottom: 8,
                }}
              >
                Evidence &amp; Oracle SDK v2.0
              </div>
              <button
                type="button"
                onClick={handleCopySdk}
                className="studio-input"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  textAlign: "left",
                  cursor: "pointer",
                  background: "#ffffff",
                  borderColor: copied ? "var(--ok-ink)" : "rgba(0,0,0,0.22)",
                }}
                aria-label="Copy npm install command for AlgoPay Oracle SDK"
              >
                <span
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.72rem",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    color: "#000000",
                  }}
                >
                  {SDK_INSTALL_CMD}
                </span>
                <span
                  aria-live="polite"
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.7rem",
                    fontWeight: 500,
                    color: copied ? "var(--ok-ink)" : "var(--blue)",
                    flexShrink: 0,
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </span>
              </button>
            </div>

            {/* Card 3: Obsidian APC-2 Spec */}
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="studio-menu-card--spec"
              onClick={() => closeMenu(false)}
            >
              <div>
                <div
                  className="spec-eyebrow"
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.7rem",
                    letterSpacing: "0.08em",
                    textTransform: "uppercase",
                    color: "var(--lime)",
                    marginBottom: 4,
                  }}
                >
                  Post-Quantum &amp; Receipt Spec
                </div>
                <div style={{ fontSize: "1.125rem", fontWeight: 500, letterSpacing: "-0.01em" }}>
                  RECEIPTS · APC-2
                </div>
              </div>
              <span aria-hidden="true" style={{ fontSize: "1.35rem" }}>
                ↗
              </span>
            </a>
          </div>
        </>
      )}
    </>
  );
}
