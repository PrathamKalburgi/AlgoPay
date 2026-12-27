/**
 * Formatting helpers for APC-2 minor-unit amounts and signature scheme badges.
 */

const SCHEME_LABELS = {
  1: "Ed25519 Legacy",
  2: "Falcon-1024 PQ",
  3: "BLS12-381 Quorum",
  4: "Hybrid Ed25519+Falcon",
  5: "ML-DSA-65 (Reserved)",
  6: "Falcon-512 (Reserved)",
};

const SCHEME_COLORS = {
  1: "var(--scheme-ed25519)",
  2: "var(--scheme-falcon)",
  3: "var(--scheme-bls)",
  4: "var(--scheme-hybrid)",
  5: "var(--scheme-reserved)",
  6: "var(--scheme-reserved)",
};

const SCHEME_TONES = {
  1: "neutral",
  2: "ok",
  3: "info",
  4: "hybrid",
  5: "warn",
  6: "warn",
};

/**
 * Determine ISO-4217 minor-unit fraction digits using Intl.NumberFormat.
 * Examples: INR/USD -> 2, JPY -> 0, KWD -> 3.
 */
export function getCurrencyFractionDigits(currency = "INR") {
  const code =
    typeof currency === "string" && currency.trim()
      ? currency.trim().toUpperCase()
      : "INR";
  try {
    const resolved = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: code,
    }).resolvedOptions();
    return typeof resolved.maximumFractionDigits === "number"
      ? resolved.maximumFractionDigits
      : 2;
  } catch {
    return 2;
  }
}

/**
 * Format an integer minor-unit amount (e.g. 10050 paise INR -> ₹100.50, 500 JPY -> ¥500, 1234 KWD -> 1.234).
 */
export function formatMinorAmount(amountMinor, currency = "INR") {
  if (amountMinor == null || amountMinor === "") return "—";
  const raw = typeof amountMinor === "bigint" ? Number(amountMinor) : Number(amountMinor);
  const code =
    typeof currency === "string" && currency.trim()
      ? currency.trim().toUpperCase()
      : "INR";
  if (!Number.isFinite(raw)) return `${amountMinor} ${code}`.trim();

  const fractionDigits = getCurrencyFractionDigits(code);
  const major = raw / 10 ** fractionDigits;

  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: code,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(major);
  } catch {
    return `${major.toFixed(fractionDigits)} ${code}`;
  }
}

/**
 * Map numeric APC-2 scheme_id to display label and theme-aware accent token.
 */
export function schemeBadge(schemeId) {
  const id = Number(schemeId);
  const label = SCHEME_LABELS[id] || (id ? `Scheme #${id}` : "Unknown");
  const color = SCHEME_COLORS[id] || "var(--scheme-ed25519)";
  const tone = SCHEME_TONES[id] || "neutral";
  return { id, label, color, tone };
}

/**
 * Return human-readable Algorand network label ("LocalNet" | "TestNet" | "MainNet").
 */
export function formatNetworkLabel(network) {
  const n = String(network || "").toLowerCase();
  if (n === "mainnet") return "MainNet";
  if (n === "localnet") return "LocalNet";
  if (n === "testnet") return "TestNet";
  return network || "Unknown";
}

/**
 * Convert raw microALGO bigint/number to human-readable ALGO string.
 */
export function formatMicroAlgo(microAlgo) {
  const val = Number(microAlgo ?? 0);
  if (!Number.isFinite(val)) return "—";
  return `${(val / 1_000_000).toLocaleString(undefined, {
    minimumFractionDigits: 4,
    maximumFractionDigits: 6,
  })} ALGO`;
}
