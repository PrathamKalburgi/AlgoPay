/**
 * Client-side StatusReceipt v1 & EvidenceBundle helpers (Web Crypto SHA-256).
 * Matches `sdk/src/statusReceipt.ts` binary digest layout byte-for-byte with zero dependencies.
 */

export const STATUS_RECEIPT_DOMAIN = "AlgoPay:StatusReceipt:v1:";
export const STATUS_RECEIPT_VERSION = 1;
export const ZERO_HASH_32 = "0".repeat(64);
export const OPTIONAL_ANCHOR_APP_ID = 782200127;

export const COMPENSATING_ACTIONS = Object.freeze([
  "refund",
  "reversal",
  "chargeback",
  "remedy",
]);

export const PAYMENT_STATES = new Set([
  "PREPARED",
  "SUBMITTED",
  "SETTLEMENT_PENDING",
  "UNKNOWN",
  "RECONCILING",
  "SETTLED",
  "FAILED",
  "MANUAL_REVIEW",
  "REFUND_PENDING",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "DISPUTED",
  "REVERSED",
]);

export const FULFILLMENT_STATES = new Set([
  "NOT_STARTED",
  "IN_PROGRESS",
  "DELIVERY_UNCONFIRMED",
  "DELIVERED",
  "FAILED",
  "REMEDY_REQUIRED",
  "REMEDIED",
]);

export const ATTESTATION_STATES = new Set([
  "SKIPPED_OFFCHAIN_ONLY",
  "NOT_REQUESTED",
  "QUEUED",
  "SUBMITTED",
  "CONFIRMED",
  "FAILED",
]);

const ALLOWED_RECEIPT_SCHEMES = new Set([1, 2, 4]); // Scheme 3 (BLS12-381) deferred/excluded
const HEX32_RE = /^[0-9a-f]{64}$/i;
const textEncoder = new TextEncoder();

export function isCompensatingAction(action) {
  if (typeof action !== "string") return false;
  const norm = action.trim().toLowerCase();
  if (!norm) return false;
  return COMPENSATING_ACTIONS.some((prefix) => norm === prefix || norm.startsWith(`${prefix}:`));
}

export function utf8Encode(str) {
  return textEncoder.encode(String(str ?? ""));
}

export function uint16BE(val) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new RangeError(`uint16 out of range: ${val}`);
  }
  return new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
}

export function uint64BE(val) {
  let big = typeof val === "bigint" ? val : BigInt(val);
  if (big < 0n || big > 0xffffffffffffffffn) {
    throw new RangeError(`uint64 out of range: ${val}`);
  }
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(big & 0xffn);
    big >>= 8n;
  }
  return out;
}

export function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex) {
  const clean = String(hex ?? "").trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error(`Invalid hex string: ${String(hex).slice(0, 24)}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < clean.length; i += 2) {
    out[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return out;
}

export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function normalizeBytes32(value, fieldName) {
  if (value instanceof Uint8Array) {
    if (value.byteLength !== 32) {
      throw new Error(`${fieldName} must be 32 bytes (got ${value.byteLength})`);
    }
    return value;
  }
  const raw = String(value ?? "").trim();
  const cleanHex = raw.replace(/^0x/i, "");
  if (HEX32_RE.test(cleanHex)) {
    return hexToBytes(cleanHex);
  }
  if (fieldName === "oracle_key_id" && raw.length > 0) {
    try {
      const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
      if (bin.length === 32) {
        const out = new Uint8Array(32);
        for (let i = 0; i < 32; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
    } catch {
      /* fall through to error */
    }
  }
  throw new Error(
    fieldName === "oracle_key_id"
      ? `${fieldName} must be a 64-char hex string or standard base64 decoding to 32 bytes`
      : `${fieldName} must be a 32-byte lowercase hex string`,
  );
}

function len16Utf8(value) {
  const bytes = utf8Encode(value);
  return concatBytes(uint16BE(bytes.byteLength), bytes);
}

export async function sha256Bytes(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is required for SHA-256 verification.");
  }
  const buf = await subtle.digest("SHA-256", bytes);
  return new Uint8Array(buf);
}

export async function sha256Hex(bytes) {
  return bytesToHex(await sha256Bytes(bytes));
}

function canonicalize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString(10);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonicalize(item)));
  const sorted = {};
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalize(value[key]);
    }
  }
  return sorted;
}

export function canonicalJsonStringify(value) {
  return JSON.stringify(canonicalize(value));
}

export async function canonicalJsonHash(value) {
  return sha256Hex(utf8Encode(canonicalJsonStringify(value)));
}

export async function computePaymentTermsFingerprint(terms) {
  return canonicalJsonHash({
    method: String(terms.method || "POST").trim().toUpperCase(),
    path: String(terms.path || "/").trim(),
    amount_minor: String(terms.amount_minor).trim(),
    currency: String(terms.currency || "INR").trim().toUpperCase(),
    ...(terms.payTo !== undefined ? { payTo: String(terms.payTo).trim() } : {}),
    ...(terms.resource_request_hash !== undefined
      ? { resource_request_hash: String(terms.resource_request_hash).trim() }
      : {}),
  });
}

/**
 * Exact binary SHA-256 digest matching `sdk/src/statusReceipt.ts:buildStatusReceiptDigest`:
 * "AlgoPay:StatusReceipt:v1:" || uint16BE(receipt_version) || len16+utf8(...) || ... || bytes32(oracle_key_id)
 */
export async function buildStatusReceiptDigest(receipt) {
  const schemeId = Number(receipt.scheme_id);
  if (!ALLOWED_RECEIPT_SCHEMES.has(schemeId)) {
    throw new Error(
      `Unsupported status receipt scheme_id ${String(receipt.scheme_id)} (allowed: 1, 2, 4; BLS scheme 3 excluded)`,
    );
  }
  const frame = concatBytes(
    utf8Encode(STATUS_RECEIPT_DOMAIN),
    uint16BE(receipt.receipt_version ?? STATUS_RECEIPT_VERSION),
    len16Utf8(receipt.receipt_id),
    len16Utf8(receipt.case_id),
    len16Utf8(receipt.canonical_id),
    uint64BE(receipt.sequence),
    len16Utf8(receipt.event_type),
    len16Utf8(receipt.payment_state),
    len16Utf8(receipt.fulfillment_state),
    len16Utf8(receipt.attestation_state),
    uint64BE(receipt.observed_at),
    len16Utf8(receipt.source),
    len16Utf8(receipt.source_event_id),
    normalizeBytes32(receipt.payment_terms_fingerprint, "payment_terms_fingerprint"),
    normalizeBytes32(receipt.merchant_metadata_hash, "merchant_metadata_hash"),
    normalizeBytes32(receipt.source_evidence_hash, "source_evidence_hash"),
    normalizeBytes32(receipt.previous_receipt_hash, "previous_receipt_hash"),
    new Uint8Array([schemeId]),
    normalizeBytes32(receipt.oracle_key_id, "oracle_key_id"),
  );
  return sha256Bytes(frame);
}

export async function buildStatusReceiptDigestHex(receipt) {
  return bytesToHex(await buildStatusReceiptDigest(receipt));
}

export function isLocalDemoReceipt(receipt) {
  return Boolean(receipt?.source && String(receipt.source).startsWith("local-sim"));
}

/**
 * Cross-context negative check: prove a StatusReceipt v1 can never verify as APC-2.
 */
export function checkCrossContextApc2Rejection(receipt) {
  const reasons = [];
  if (!receipt || typeof receipt !== "object") {
    return { valid: false, reason: "Input is not an object.", reasons: ["Input is not an object."] };
  }
  if (receipt.apc !== "2") {
    reasons.push(`Missing apc: "2" (got ${receipt.apc === undefined ? "undefined" : JSON.stringify(receipt.apc)})`);
  }
  if (receipt.receipt_version !== undefined) {
    reasons.push(`StatusReceipt marker present (receipt_version=${receipt.receipt_version})`);
  }
  reasons.push(`Domain separation mismatch: "${STATUS_RECEIPT_DOMAIN}" !== "AlgoPay:APC2:"`);
  if (isCompensatingAction(receipt.event_type) || isCompensatingAction(receipt.action)) {
    reasons.push(`Compensating action "${receipt.event_type || receipt.action}" rejected by default`);
  }
  if (
    receipt.payment_state &&
    receipt.payment_state !== "SETTLED"
  ) {
    reasons.push(`Non-terminal PaymentState "${receipt.payment_state}" cannot verify as payment credential`);
  }
  return {
    valid: false,
    reason: reasons.join(" · "),
    reasons,
  };
}

export function checkCompensatingGuard(value) {
  const rejected = isCompensatingAction(value);
  return {
    rejected,
    reason: rejected
      ? `Compensating action "${value}" rejected by default; pass { allowCompensating: true } to inspect explicitly.`
      : "Non-compensating event.",
  };
}

/**
 * Validate structural invariants of a single SettlementStatusReceipt.
 */
export function validateReceiptStructure(receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { valid: false, errors: ["Receipt must be a plain object."] };
  }
  if ("apc" in receipt && receipt.apc !== undefined && receipt.apc !== null) {
    errors.push("StatusReceipt must never embed an APC2Credential or 'apc' field (Invariant A).");
  }
  if (Number(receipt.receipt_version) !== STATUS_RECEIPT_VERSION) {
    errors.push(`Unsupported receipt_version: ${String(receipt.receipt_version)} (expected 1).`);
  }
  for (const field of ["receipt_id", "case_id", "canonical_id", "event_type", "source", "source_event_id"]) {
    if (typeof receipt[field] !== "string" || !receipt[field].trim()) {
      errors.push(`${field} must be a non-empty string.`);
    }
  }
  const seq = Number(receipt.sequence);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    errors.push(`sequence must be an integer >= 1 (got ${String(receipt.sequence)}).`);
  }
  if (!PAYMENT_STATES.has(receipt.payment_state)) {
    errors.push(`Invalid payment_state: ${String(receipt.payment_state)}.`);
  }
  if (!FULFILLMENT_STATES.has(receipt.fulfillment_state)) {
    errors.push(`Invalid fulfillment_state: ${String(receipt.fulfillment_state)}.`);
  }
  if (!ATTESTATION_STATES.has(receipt.attestation_state)) {
    errors.push(`Invalid attestation_state: ${String(receipt.attestation_state)}.`);
  }
  const observed = Number(receipt.observed_at);
  if (!Number.isSafeInteger(observed) || observed < 0) {
    errors.push(`observed_at must be a non-negative Unix integer (got ${String(receipt.observed_at)}).`);
  }
  if (!ALLOWED_RECEIPT_SCHEMES.has(Number(receipt.scheme_id))) {
    errors.push(`scheme_id ${String(receipt.scheme_id)} rejected (allowed: 1, 2, 4; BLS scheme 3 excluded).`);
  }
  for (const hashField of ["payment_terms_fingerprint", "merchant_metadata_hash", "source_evidence_hash", "previous_receipt_hash"]) {
    if (typeof receipt[hashField] !== "string" || !HEX32_RE.test(receipt[hashField].replace(/^0x/i, ""))) {
      errors.push(`${hashField} must be a 64-char hex SHA-256 digest.`);
    }
  }
  try {
    normalizeBytes32(receipt.oracle_key_id, "oracle_key_id");
  } catch (e) {
    errors.push(e.message);
  }
  if (typeof receipt.signature_b64 !== "string" || !receipt.signature_b64.trim()) {
    errors.push("signature_b64 must be a non-empty base64 string.");
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Verify contiguous hash-chained receipt sequence in the browser via Web Crypto SHA-256.
 */
export async function verifyReceiptChainClient(receipts, options = {}) {
  const clockSkewSecs = options.clockSkewSecs ?? 30;
  const errors = [];
  const digests = [];

  if (!Array.isArray(receipts) || receipts.length === 0) {
    return { valid: false, errors: ["status_receipts must be a non-empty array."], digests, brokenAt: 0 };
  }

  const baseCaseId = receipts[0]?.case_id;
  const baseCanonicalId = receipts[0]?.canonical_id;
  const baseTerms = String(receipts[0]?.payment_terms_fingerprint || "").toLowerCase();
  let prevDigestHex = ZERO_HASH_32;
  let prevObserved = -Infinity;
  let brokenAt = null;

  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    const expectedSeq = i + 1;
    const struct = validateReceiptStructure(r);
    if (!struct.valid) {
      errors.push(`Receipt #${expectedSeq}: ${struct.errors.join(" ")}`);
      if (brokenAt === null) brokenAt = expectedSeq;
    }

    if (Number(r.sequence) !== expectedSeq) {
      errors.push(`Receipt #${expectedSeq}: non-contiguous sequence ${String(r.sequence)} (expected ${expectedSeq}).`);
      if (brokenAt === null) brokenAt = expectedSeq;
    }
    if (r.case_id !== baseCaseId) {
      errors.push(`Receipt #${expectedSeq}: case_id mismatch (${r.case_id} !== ${baseCaseId}).`);
      if (brokenAt === null) brokenAt = expectedSeq;
    }
    if (r.canonical_id !== baseCanonicalId) {
      errors.push(`Receipt #${expectedSeq}: canonical_id mismatch (${r.canonical_id} !== ${baseCanonicalId}).`);
      if (brokenAt === null) brokenAt = expectedSeq;
    }
    const curTerms = String(r.payment_terms_fingerprint || "").toLowerCase();
    if (curTerms !== baseTerms) {
      errors.push(`Receipt #${expectedSeq}: payment_terms_fingerprint mismatch.`);
      if (brokenAt === null) brokenAt = expectedSeq;
    }
    const curPrev = String(r.previous_receipt_hash || "").toLowerCase().replace(/^0x/i, "");
    if (curPrev !== prevDigestHex) {
      errors.push(
        `Receipt #${expectedSeq}: previous_receipt_hash broken (expected ${prevDigestHex.slice(0, 12)}…, got ${curPrev.slice(0, 12)}…).`,
      );
      if (brokenAt === null) brokenAt = expectedSeq;
    }
    const observed = Number(r.observed_at);
    if (Number.isFinite(observed) && i > 0 && observed + clockSkewSecs < prevObserved) {
      errors.push(`Receipt #${expectedSeq}: observed_at regressed beyond ${clockSkewSecs}s skew.`);
      if (brokenAt === null) brokenAt = expectedSeq;
    }
    if (Number.isFinite(observed)) prevObserved = Math.max(prevObserved, observed);

    if (options.evidenceSnapshots && typeof options.evidenceSnapshots === "object") {
      const snap =
        options.evidenceSnapshots[r.receipt_id] ??
        options.evidenceSnapshots[r.source_event_id];
      if (snap !== undefined) {
        const snapHash = await canonicalJsonHash(snap);
        const expectedHash = String(r.source_evidence_hash || "").toLowerCase();
        if (snapHash !== expectedHash) {
          errors.push(
            `Receipt #${expectedSeq}: evidence snapshot SHA-256 mismatch (expected ${expectedHash.slice(0, 12)}…, got ${snapHash.slice(0, 12)}…).`,
          );
          if (brokenAt === null) brokenAt = expectedSeq;
        }
      }
    }

    try {
      const digestHex = await buildStatusReceiptDigestHex(r);
      digests.push(digestHex);
      prevDigestHex = digestHex;
    } catch (e) {
      errors.push(`Receipt #${expectedSeq}: digest computation failed (${e.message}).`);
      if (brokenAt === null) brokenAt = expectedSeq;
      digests.push("");
      prevDigestHex = "invalid";
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    digests,
    brokenAt,
    count: receipts.length,
    signatureMode: receipts.every(isLocalDemoReceipt) ? "local_simulation" : "oracle_signed_unverified_pk",
  };
}

/**
 * Full client-side EvidenceBundle verification (chain + projection + snapshots + guards).
 */
export async function verifyEvidenceBundleClient(bundle) {
  const errors = [];
  const warnings = [];
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    return { valid: false, errors: ["Bundle must be a JSON object."], warnings };
  }
  if (Number(bundle.bundle_version) !== 1) {
    errors.push(`Unsupported bundle_version: ${String(bundle.bundle_version)} (expected 1).`);
  }

  const chainResult = await verifyReceiptChainClient(bundle.status_receipts, {
    evidenceSnapshots: bundle.evidence_snapshots,
  });
  if (!chainResult.valid) {
    errors.push(...chainResult.errors);
  }

  const receipts = Array.isArray(bundle.status_receipts) ? bundle.status_receipts : [];
  const last = receipts[receipts.length - 1];
  if (last && bundle.projection) {
    for (const axis of ["payment_state", "fulfillment_state", "attestation_state"]) {
      if (bundle.projection[axis] !== last[axis]) {
        errors.push(
          `Projection mismatch on ${axis}: bundle has "${bundle.projection[axis]}", last receipt has "${last[axis]}".`,
        );
      }
    }
  } else {
    errors.push("Missing bundle.projection or receipts.");
  }

  if (last && bundle.case_id && bundle.case_id !== last.case_id) {
    errors.push(`bundle.case_id "${bundle.case_id}" !== receipt case_id "${last.case_id}".`);
  }
  if (
    last &&
    bundle.payment_terms_fingerprint &&
    String(bundle.payment_terms_fingerprint).toLowerCase() !==
      String(last.payment_terms_fingerprint).toLowerCase()
  ) {
    errors.push("bundle.payment_terms_fingerprint does not match receipt chain.");
  }

  const compensatingReceipts = receipts.filter(
    (r) => isCompensatingAction(r.event_type) || r.payment_state === "REFUNDED" || r.payment_state === "REVERSED",
  );
  if (compensatingReceipts.length > 0) {
    warnings.push(
      `${compensatingReceipts.length} compensating receipt(s) present (${compensatingReceipts.map((r) => r.event_type).join(", ")}). Off-chain only — rejected by default by ProofVerifier.`,
    );
  }

  const apc2CrossCheck = last ? checkCrossContextApc2Rejection(last) : null;
  if (bundle.apc2 && isCompensatingAction(bundle.apc2.action)) {
    warnings.push(`Embedded apc2.action "${bundle.apc2.action}" is compensating and rejected by default.`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    chain: chainResult,
    compensatingCount: compensatingReceipts.length,
    apc2CrossCheck,
    signatureNote:
      chainResult.signatureMode === "local_simulation"
        ? "Simulated locally (Web Crypto SHA-256 chain intact — not a Falcon-1024 oracle signature)."
        : "SHA-256 chain & projection verified in browser. Run `algopay verify-bundle` or SDK with oracle public key to verify Falcon-1024/Ed25519 signature.",
  };
}

/**
 * Append a new receipt locally (Web Crypto SHA-256) matching the exact StatusReceipt v1 schema.
 */
export async function createLocalReceipt({
  prevReceipt = null,
  caseId,
  canonicalId,
  paymentTermsFingerprint,
  merchantMetadataHash,
  eventType,
  paymentState,
  fulfillmentState,
  attestationState,
  sourceEventId,
  evidencePayload,
  oracleKeyIdHex,
}) {
  const sequence = prevReceipt ? Number(prevReceipt.sequence) + 1 : 1;
  const previousReceiptHash = prevReceipt
    ? await buildStatusReceiptDigestHex(prevReceipt)
    : ZERO_HASH_32;
  const observedAt = Math.floor(Date.now() / 1000);
  const sourceEvidenceHash = await canonicalJsonHash(evidencePayload);
  const receiptId = `rcpt_${caseId}_${String(sequence).padStart(2, "0")}`;

  const base = {
    receipt_version: STATUS_RECEIPT_VERSION,
    receipt_id: receiptId,
    case_id: caseId,
    canonical_id: canonicalId,
    sequence,
    event_type: eventType,
    payment_state: paymentState,
    fulfillment_state: fulfillmentState,
    attestation_state: attestationState,
    observed_at: observedAt,
    source: "local-sim-webcrypto",
    source_event_id: sourceEventId,
    payment_terms_fingerprint: paymentTermsFingerprint,
    merchant_metadata_hash: merchantMetadataHash,
    source_evidence_hash: sourceEvidenceHash,
    previous_receipt_hash: previousReceiptHash,
    scheme_id: 2,
    oracle_key_id: oracleKeyIdHex,
  };

  const digest = await buildStatusReceiptDigest(base);
  const simSigBytes = await sha256Bytes(
    concatBytes(utf8Encode("AlgoPay:LocalSimSig:v1:"), digest),
  );

  return {
    receipt: {
      ...base,
      signature_b64: bytesToBase64(simSigBytes),
    },
    digestHex: bytesToHex(digest),
    evidence: evidencePayload,
  };
}

/**
 * Accessible badge colors for the 3 orthogonal axes.
 */
export function axisStateTone(state, dark = false) {
  const s = String(state || "").toUpperCase();
  if (s === "SETTLED" || s === "DELIVERED" || s === "CONFIRMED") {
    return dark
      ? { color: "#c1ff00", bg: "rgba(193, 255, 0, 0.12)", border: "rgba(193, 255, 0, 0.36)" }
      : { color: "var(--ok-ink)", bg: "var(--ok-bg)", border: "var(--ok-border)" };
  }
  if (
    s === "UNKNOWN" ||
    s === "SETTLEMENT_PENDING" ||
    s === "DELIVERY_UNCONFIRMED" ||
    s === "RECONCILING" ||
    s === "QUEUED" ||
    s === "SUBMITTED" ||
    s === "IN_PROGRESS" ||
    s === "REFUND_PENDING" ||
    s === "REMEDY_REQUIRED"
  ) {
    return dark
      ? { color: "#fbbf24", bg: "rgba(251, 191, 36, 0.12)", border: "rgba(251, 191, 36, 0.36)" }
      : { color: "var(--warn-ink)", bg: "var(--warn-bg)", border: "var(--warn-border)" };
  }
  if (s === "MANUAL_REVIEW" || s === "FAILED" || s === "DISPUTED" || s === "REVERSED") {
    return dark
      ? { color: "#ff7b72", bg: "rgba(255, 76, 65, 0.14)", border: "rgba(255, 76, 65, 0.42)" }
      : { color: "var(--err-ink)", bg: "var(--err-bg)", border: "var(--err-border)" };
  }
  if (s === "REFUNDED" || s === "PARTIALLY_REFUNDED" || s === "REMEDIED") {
    return dark
      ? { color: "#c084fc", bg: "rgba(192, 132, 252, 0.14)", border: "rgba(192, 132, 252, 0.42)" }
      : { color: "#6d28d9", bg: "rgba(109, 40, 217, 0.08)", border: "rgba(109, 40, 217, 0.32)" };
  }
  return dark
    ? { color: "#a4a8bc", bg: "rgba(255, 255, 255, 0.06)", border: "rgba(255, 255, 255, 0.2)" }
    : { color: "var(--ink-muted-light)", bg: "var(--bg-light)", border: "var(--border-light-strong)" };
}
