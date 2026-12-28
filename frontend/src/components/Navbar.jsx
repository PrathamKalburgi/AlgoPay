import { useState, useEffect } from "react";
import { formatNetworkLabel } from "../lib/format";

const REPO_URL = "https://github.com/PrathamKalburgi/AlgoPay";

const NAV_ITEMS = [
  { id: "docs", label: "Docs", href: "#/docs" },
  { id: "integrations", label: "Integrations", href: "#/integrations" },
  { id: "api", label: "API Reference", href: "#/api" },
  { id: "examples", label: "Examples", href: "#/examples" },
  { id: "demo", label: "Sandbox", href: "#/demo" },
  { id: "dashboard", label: "Dashboard", href: "#/dashboard" },
];

export default function Navbar({ page, network }) {
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const networkText = network ? formatNetworkLabel(network) : "Connecting";

  return (
    <>
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <header className="ap-header">
        <div className="ap-container ap-header-inner">
          <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
            <a href="#/" className="ap-brand" onClick={() => setMenuOpen(false)}>
              <span className="ap-brand-mark" aria-hidden="true">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path d="M8 2L13.5 13H10.9L8 7.1L5.1 13H2.5L8 2Z" fill="currentColor" />
                  <circle cx="8" cy="11.5" r="1.4" fill="#2dd4bf" />
                </svg>
              </span>
              <span>AlgoPay</span>
            </a>

            <nav className="ap-nav-desktop" aria-label="Primary">
              {NAV_ITEMS.map((item) => (
                <a
                  key={item.id}
                  href={item.href}
                  className="ap-nav-link"
                  aria-current={page === item.id ? "page" : undefined}
                >
                  {item.label}
                </a>
              ))}
            </nav>
          </div>

          <div className="ap-header-right">
            <span
              className="ap-net-pill ap-hide-mobile"
              title="Algorand network reported by API"
              aria-label={`Algorand network: ${networkText}`}
            >
              <span
                className={`ap-net-dot ${network ? "" : "ap-net-dot--idle"}`}
                aria-hidden="true"
              />
              <span>{networkText}</span>
            </span>

            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="ap-btn ap-btn--secondary ap-btn--sm ap-hide-mobile"
            >
              GitHub
            </a>

            <button
              type="button"
              className="ap-mobile-toggle"
              aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
              aria-expanded={menuOpen}
              aria-controls="mobile-nav-drawer"
              onClick={() => setMenuOpen((o) => !o)}
            >
              {menuOpen ? "✕" : "☰"}
            </button>
          </div>
        </div>
      </header>

      {menuOpen && (
        <nav
          id="mobile-nav-drawer"
          className="ap-mobile-drawer"
          aria-label="Mobile navigation"
        >
          {NAV_ITEMS.map((item) => (
            <a
              key={item.id}
              href={item.href}
              className="ap-nav-link"
              aria-current={page === item.id ? "page" : undefined}
              onClick={() => setMenuOpen(false)}
            >
              {item.label}
            </a>
          ))}
          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="ap-nav-link"
            onClick={() => setMenuOpen(false)}
          >
            GitHub ↗
          </a>
        </nav>
      )}
    </>
  );
}
