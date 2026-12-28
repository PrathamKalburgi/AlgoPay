const REPO_URL = "https://github.com/PrathamKalburgi/AlgoPay";

export default function Footer() {
  return (
    <footer className="ap-footer">
      <div className="ap-container ap-footer-grid">
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontWeight: 600, color: "var(--ink)" }}>AlgoPay</div>
          <div style={{ maxWidth: "44ch" }}>
            Payment attestation infrastructure for Algorand applications. TestNet contract{" "}
            <a
              href="https://testnet.explorer.perawallet.app/application/782200127"
              target="_blank"
              rel="noreferrer"
              style={{ color: "var(--accent)", fontFamily: "var(--mono)", textDecoration: "none" }}
            >
              #782200127
            </a>
            .
          </div>
        </div>

        <nav className="ap-footer-links" aria-label="Footer">
          <a href="#/docs">Docs</a>
          <a href="#/integrations">Integrations</a>
          <a href="#/api">API Reference</a>
          <a href="#/examples">Examples</a>
          <a href="#/dashboard">Dashboard</a>
          <a href={REPO_URL} target="_blank" rel="noreferrer">
            GitHub
          </a>
        </nav>
      </div>
    </footer>
  );
}
