import { useState } from "react";
import { useWallet } from "@txnlab/use-wallet-react";
import { AlgoPayOracleV2Client } from "@algopayoracle/oracle-sdk";
import {
  createAlgorandClient,
  decodeBytesInput,
  EXCESS_MBR_SAFETY_BUFFER_DISPLAY,
  EXCESS_MBR_SAFETY_BUFFER_MICROALGO,
  ORACLE_MBR_TABLE,
  POLICY_MBR_ALGO_DISPLAY,
} from "../lib/algorand";
import { formatMicroAlgo, formatNetworkLabel, schemeBadge } from "../lib/format";

const Card = ({ children, style }) => (
  <div style={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: "var(--rl)", ...style }}>
    {children}
  </div>
);

const Label = ({ htmlFor, children }) => (
  <label
    htmlFor={htmlFor}
    style={{ display: "block", color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 6 }}
  >
    {children}
  </label>
);

const inputStyle = {
  width: "100%",
  padding: "9px 12px",
  background: "var(--elevated)",
  border: "1px solid var(--border)",
  borderRadius: "var(--r)",
  color: "var(--text)",
  fontFamily: "var(--mono)",
  fontSize: 12,
  outline: "none",
};

const btnPrimary = (disabled) => ({
  padding: "9px 18px",
  background: "var(--accent)",
  color: "#040810",
  border: "none",
  borderRadius: "var(--r)",
  fontFamily: "var(--sans)",
  fontWeight: 700,
  fontSize: 13,
  cursor: disabled ? "not-allowed" : "pointer",
  opacity: disabled ? 0.55 : 1,
  whiteSpace: "nowrap",
});

const btnOutline = (color, disabled) => ({
  padding: "9px 16px",
  background: "transparent",
  color,
  border: `1px solid ${color}55`,
  borderRadius: "var(--r)",
  fontFamily: "var(--mono)",
  fontSize: 12,
  cursor: disabled ? "not-allowed" : "pointer",
  opacity: disabled ? 0.55 : 1,
  whiteSpace: "nowrap",
});

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Exact decimal ALGO string -> microALGO BigInt without IEEE-754 float rounding.
 */
function parseAlgoToMicroAlgo(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed)) {
    throw new Error("Enter a positive ALGO amount with at most 6 decimal places.");
  }
  const [wholeStr, fracStr = ""] = trimmed.split(".");
  const micro = BigInt(wholeStr) * 1_000_000n + BigInt(fracStr.padEnd(6, "0"));
  if (micro <= 0n) {
    throw new Error("Enter a positive ALGO amount to withdraw.");
  }
  return micro;
}

export default function WalletGovernancePanel({ stats }) {
  const { isReady, wallets, activeWallet, activeAddress, transactionSigner } = useWallet();

  const [overrideAppId, setOverrideAppId] = useState("");
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState(null); // { type: "ok" | "err", text }

  // add_oracle state
  const [schemeId, setSchemeId] = useState(2);
  const [pubkeyInput, setPubkeyInput] = useState("");

  // revoke / delete oracle state
  const [revokeKeyId, setRevokeKeyId] = useState("");
  const [deleteKeyId, setDeleteKeyId] = useState("");

  // set_policy state
  const [polCurrency, setPolCurrency] = useState("INR");
  const [polAction, setPolAction] = useState("*");
  const [polMinAmount, setPolMinAmount] = useState("100");
  const [polMaxAmount, setPolMaxAmount] = useState("100000000");
  const [polMaxTtl, setPolMaxTtl] = useState("600");
  const [polRetention, setPolRetention] = useState("259200");
  const [polSchemeMask, setPolSchemeMask] = useState("10"); // 0x02 | 0x08 (Falcon + Hybrid)
  const [polHybridThreshold, setPolHybridThreshold] = useState("10000000");
  const [polEnabled, setPolEnabled] = useState(true);

  // admin transfer state
  const [newAdminAddr, setNewAdminAddr] = useState("");

  // lock_immutable double-confirm state
  const [lockStep, setLockStep] = useState(0); // 0 idle, 1 awaiting confirmation
  const [lockAck, setLockAck] = useState(false);

  // withdraw_excess_mbr state
  const [withdrawReceiver, setWithdrawReceiver] = useState("");
  const [withdrawAlgo, setWithdrawAlgo] = useState("");
  const [appBalanceMicro, setAppBalanceMicro] = useState(null);
  const [appMinBalanceMicro, setAppMinBalanceMicro] = useState(null);

  const effectiveAppId = overrideAppId.trim() || (stats?.app_id ? String(stats.app_id) : "");
  const activeScheme = schemeBadge(stats?.scheme_id);
  const selectedMbr = ORACLE_MBR_TABLE[Number(schemeId)] || ORACLE_MBR_TABLE[2];

  /**
   * Build signer-bound typed client ONLY inside explicit click handlers (never in useEffect).
   */
  const getSignedClient = () => {
    if (!activeAddress || !transactionSigner) {
      throw new Error("Connect an Algorand wallet first.");
    }
    if (!effectiveAppId || !/^\d+$/.test(effectiveAppId)) {
      throw new Error("Valid numeric App ID is required.");
    }
    const algorand = createAlgorandClient(stats?.network);
    algorand.setSigner(activeAddress, transactionSigner);
    const appClient = algorand.client.getTypedAppClientById(AlgoPayOracleV2Client, {
      appId: BigInt(effectiveAppId),
      defaultSender: activeAddress,
    });
    return { algorand, appClient };
  };

  const runGovernanceCall = async (label, fn) => {
    setWorking(true);
    setFeedback(null);
    try {
      const msg = await fn();
      setFeedback({ type: "ok", text: `${label}: ${msg}` });
    } catch (err) {
      setFeedback({ type: "err", text: err?.message || String(err) });
    } finally {
      setWorking(false);
    }
  };

  const handleAddOracle = () =>
    runGovernanceCall("add_oracle", async () => {
      const pubkey = decodeBytesInput(pubkeyInput, selectedMbr.pubkeyBytes);
      const { appClient } = getSignedClient();
      const result = await appClient.send.addOracle({
        args: { schemeId: Number(schemeId), pubkey },
      });
      const keyHex = result.return ? `0x${bytesToHex(result.return).slice(0, 16)}…` : "registered";
      setPubkeyInput("");
      return `txId=${result.txIds?.[0] || "confirmed"} · keyId=${keyHex}`;
    });

  const handleRevokeOracle = () =>
    runGovernanceCall("revoke_oracle", async () => {
      const oracleKeyId = decodeBytesInput(revokeKeyId, 32);
      const { appClient } = getSignedClient();
      const result = await appClient.send.revokeOracle({ args: { oracleKeyId } });
      setRevokeKeyId("");
      return `txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const handleDeleteRevokedOracle = () =>
    runGovernanceCall("delete_revoked_oracle", async () => {
      const oracleKeyId = decodeBytesInput(deleteKeyId, 32);
      const { appClient } = getSignedClient();
      const result = await appClient.send.deleteRevokedOracle({ args: { oracleKeyId } });
      setDeleteKeyId("");
      return `txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const handleSetPolicy = () =>
    runGovernanceCall("set_policy", async () => {
      const cur = polCurrency.trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(cur)) {
        throw new Error("Currency must be a 3-letter uppercase ISO-4217 code.");
      }
      const action = polAction.trim();
      if (!action) throw new Error("Action is required (use '*' for wildcard).");
      const currencyBytes = new TextEncoder().encode(cur);
      const { appClient } = getSignedClient();
      const result = await appClient.send.setPolicy({
        args: {
          currency: currencyBytes,
          action,
          policy: {
            minAmountMinor: BigInt(polMinAmount),
            maxAmountMinor: BigInt(polMaxAmount),
            maxTtlSecs: BigInt(polMaxTtl),
            minLockRetentionSecs: BigInt(polRetention),
            allowedSchemeMask: Number(polSchemeMask),
            hybridThresholdMinor: BigInt(polHybridThreshold),
            enabled: Boolean(polEnabled),
          },
        },
      });
      return `txId=${result.txIds?.[0] || "confirmed"} (${cur}/${action})`;
    });

  const handleSetPaused = (paused) =>
    runGovernanceCall(paused ? "set_paused(true)" : "set_paused(false)", async () => {
      const { appClient } = getSignedClient();
      const result = await appClient.send.setPaused({ args: { paused } });
      return `txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const handleProposeAdmin = () =>
    runGovernanceCall("propose_admin", async () => {
      const addr = newAdminAddr.trim();
      if (!addr) throw new Error("Enter the new admin Algorand address.");
      const { appClient } = getSignedClient();
      const result = await appClient.send.proposeAdmin({ args: { newAdmin: addr } });
      setNewAdminAddr("");
      return `txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const handleAcceptAdmin = () =>
    runGovernanceCall("accept_admin", async () => {
      const { appClient } = getSignedClient();
      const result = await appClient.send.acceptAdmin({ args: {} });
      return `txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const handleLockImmutable = () =>
    runGovernanceCall("lock_immutable", async () => {
      const { appClient } = getSignedClient();
      const result = await appClient.send.lockImmutable({ args: {} });
      setLockStep(0);
      setLockAck(false);
      return `txId=${result.txIds?.[0] || "confirmed"} (irreversibly locked)`;
    });

  const handleCheckAppBalance = () =>
    runGovernanceCall("check_mbr_headroom", async () => {
      if (!effectiveAppId || !/^\d+$/.test(effectiveAppId)) {
        throw new Error("Valid numeric App ID is required.");
      }
      const algorand = createAlgorandClient(stats?.network);
      const appClient = algorand.client.getTypedAppClientById(AlgoPayOracleV2Client, {
        appId: BigInt(effectiveAppId),
      });
      const info = await algorand.client.algod.accountInformation(appClient.appAddress.toString()).do();
      const bal = BigInt(info.amount);
      const minBal = BigInt(info.minBalance);
      setAppBalanceMicro(bal);
      setAppMinBalanceMicro(minBal);
      const maxWithdrawable = bal > minBal + EXCESS_MBR_SAFETY_BUFFER_MICROALGO
        ? bal - minBal - EXCESS_MBR_SAFETY_BUFFER_MICROALGO
        : 0n;
      return `withdrawable up to ${formatMicroAlgo(maxWithdrawable)} (keeps ${EXCESS_MBR_SAFETY_BUFFER_DISPLAY} buffer)`;
    });

  const handleWithdrawExcessMbr = () =>
    runGovernanceCall("withdraw_excess_mbr", async () => {
      const receiver = withdrawReceiver.trim();
      if (!receiver) throw new Error("Receiver address is required.");
      const amountMicro = parseAlgoToMicroAlgo(withdrawAlgo);
      if (appBalanceMicro !== null && appMinBalanceMicro !== null) {
        if (appBalanceMicro < appMinBalanceMicro + EXCESS_MBR_SAFETY_BUFFER_MICROALGO + amountMicro) {
          throw new Error(`Withdrawal violates ${EXCESS_MBR_SAFETY_BUFFER_DISPLAY} safety buffer.`);
        }
      }
      const { appClient } = getSignedClient();
      const result = await appClient.send.withdrawExcessMbr({
        args: { receiver, amount: amountMicro },
      });
      setWithdrawAlgo("");
      return `txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const maxWithdrawableMicro =
    appBalanceMicro !== null && appMinBalanceMicro !== null
      ? appBalanceMicro > appMinBalanceMicro + EXCESS_MBR_SAFETY_BUFFER_MICROALGO
        ? appBalanceMicro - appMinBalanceMicro - EXCESS_MBR_SAFETY_BUFFER_MICROALGO
        : 0n
      : null;

  const canSign = Boolean(isReady && activeAddress && transactionSigner && effectiveAppId && !working);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 820 }}>
      {/* Read-only Oracle Status Summary */}
      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 16 }}>
          ORACLE STATUS (READ-ONLY)
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12 }}>
          {[
            ["oracle_key_id", stats?.oracle_key_id ? `${String(stats.oracle_key_id).slice(0, 20)}…` : "—"],
            ["scheme_id", stats?.scheme_id ? `${stats.scheme_id} · ${activeScheme.label}` : "—"],
            ["network", stats?.network ? formatNetworkLabel(stats.network) : "—"],
            ["genesis_hash", stats?.genesis_hash ? `${String(stats.genesis_hash).slice(0, 18)}…` : "—"],
            ["app_id", stats?.app_id ? `#${stats.app_id}` : "—"],
            ["active_oracle_count", stats?.active_oracle_count ?? "—"],
            ["paused", stats?.paused === undefined ? "—" : stats.paused ? "PAUSED" : "ACTIVE"],
            ["immutable", stats?.immutable === undefined ? "—" : stats.immutable ? "LOCKED" : "MUTABLE"],
          ].map(([k, v]) => (
            <div key={k} style={{ padding: "12px 14px", background: "var(--elevated)", border: "1px solid var(--border2)", borderRadius: "var(--r)" }}>
              <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "0.8px", marginBottom: 5 }}>{k}</div>
              <div style={{ color: k === "paused" && stats?.paused ? "var(--amber)" : k === "immutable" && stats?.immutable ? "var(--accent)" : "var(--text)", fontFamily: "var(--mono)", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {String(v)}
              </div>
            </div>
          ))}
        </div>
      </Card>

      {/* Wallet Connection */}
      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 8 }}>
          DIRECT WALLET GOVERNANCE (ZERO SERVER ADMIN KEYS)
        </div>
        <div style={{ color: "var(--text2)", fontSize: 12, lineHeight: 1.6, marginBottom: 16 }}>
          All contract governance transactions are signed directly in your Algorand wallet via{" "}
          <code style={{ color: "var(--accent)", fontFamily: "var(--mono)", fontSize: 11 }}>@txnlab/use-wallet-react</code>.
          No admin private keys or API secrets are stored on the backend or frontend.
        </div>

        {!isReady ? (
          <div style={{ fontFamily: "var(--mono)", fontSize: 12, color: "var(--text2)" }}>
            Initializing wallet providers…
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              {activeAddress ? (
                <>
                  <span style={{ padding: "7px 12px", background: "var(--accent-dim)", border: "1px solid var(--border)", borderRadius: "var(--r)", fontFamily: "var(--mono)", fontSize: 12, color: "var(--accent)" }}>
                    {activeWallet?.metadata?.name || "Wallet"}: {activeAddress.slice(0, 8)}…{activeAddress.slice(-6)}
                  </span>
                  <button onClick={() => activeWallet?.disconnect()} style={btnOutline("var(--red)", working)}>
                    Disconnect
                  </button>
                </>
              ) : (
                wallets.map((wallet) => (
                  <button
                    key={wallet.id}
                    onClick={() => wallet.connect().catch((e) => setFeedback({ type: "err", text: e?.message || "Wallet connect failed" }))}
                    style={btnOutline("var(--accent)", working)}
                  >
                    Connect {wallet.metadata?.name || wallet.id}
                  </button>
                ))
              )}
            </div>

            <div style={{ maxWidth: 260 }}>
              <Label htmlFor="gov-app-id">CONTRACT APP ID</Label>
              <input
                id="gov-app-id"
                value={overrideAppId}
                onChange={(e) => setOverrideAppId(e.target.value)}
                placeholder={stats?.app_id ? String(stats.app_id) : "Enter AlgoPayOracleV2 App ID"}
                style={inputStyle}
              />
            </div>
          </div>
        )}

        {feedback && (
          <div
            style={{
              marginTop: 14,
              padding: "10px 14px",
              borderRadius: "var(--r)",
              fontFamily: "var(--mono)",
              fontSize: 12,
              background: feedback.type === "ok" ? "var(--accent-dim)" : "rgba(248,113,113,.07)",
              border: `1px solid ${feedback.type === "ok" ? "var(--border)" : "rgba(248,113,113,.25)"}`,
              color: feedback.type === "ok" ? "var(--accent)" : "var(--red)",
              wordBreak: "break-word",
            }}
          >
            {feedback.text}
          </div>
        )}
      </Card>

      {/* Oracle Registry Controls */}
      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 14 }}>
          ORACLE REGISTRY (ADD / REVOKE / DELETE)
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 12 }}>
          <div>
            <Label htmlFor="gov-scheme">SIGNATURE SCHEME</Label>
            <select
              id="gov-scheme"
              value={schemeId}
              onChange={(e) => setSchemeId(Number(e.target.value))}
              style={inputStyle}
            >
              <option value={1}>1 — Ed25519 Legacy (32 B · 0.0385 ALGO MBR)</option>
              <option value={2}>2 — Falcon-1024 PQ (1793 B · 0.743 ALGO MBR)</option>
              <option value={3}>3 — BLS12-381 Quorum G2 (96 B · 0.0641 ALGO MBR)</option>
              <option value={4}>4 — Hybrid Ed25519+Falcon (1825 B · 0.756 ALGO MBR)</option>
            </select>
          </div>
          <div style={{ padding: "10px 14px", background: "var(--elevated)", border: "1px solid var(--border2)", borderRadius: "var(--r)", display: "flex", flexDirection: "column", justifyContent: "center" }}>
            <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--text2)", letterSpacing: "0.8px" }}>EXACT BOX MBR PREVIEW</div>
            <div style={{ fontFamily: "var(--mono)", fontSize: 13, color: "var(--accent)", fontWeight: 600, marginTop: 3 }}>
              {selectedMbr.algoDisplay} ({selectedMbr.microAlgo.toLocaleString()} µALGO)
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
          <input
            aria-label="Oracle public key"
            value={pubkeyInput}
            onChange={(e) => setPubkeyInput(e.target.value)}
            placeholder={`Public key (hex or base64, exact ${selectedMbr.pubkeyBytes} bytes)`}
            style={inputStyle}
          />
          <button onClick={handleAddOracle} disabled={!canSign || !pubkeyInput.trim()} style={btnPrimary(!canSign || !pubkeyInput.trim())}>
            add_oracle
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
          <input
            aria-label="Oracle key ID to revoke"
            value={revokeKeyId}
            onChange={(e) => setRevokeKeyId(e.target.value)}
            placeholder="oracle_key_id to revoke (32 B hex or base64)"
            style={inputStyle}
          />
          <button onClick={handleRevokeOracle} disabled={!canSign || !revokeKeyId.trim()} style={btnOutline("var(--amber)", !canSign || !revokeKeyId.trim())}>
            revoke_oracle
          </button>
        </div>

        <div style={{ display: "flex", gap: 10 }}>
          <input
            aria-label="Revoked oracle key ID to delete"
            value={deleteKeyId}
            onChange={(e) => setDeleteKeyId(e.target.value)}
            placeholder="revoked oracle_key_id to delete (after 300s audit window or paused)"
            style={inputStyle}
          />
          <button onClick={handleDeleteRevokedOracle} disabled={!canSign || !deleteKeyId.trim()} style={btnOutline("var(--red)", !canSign || !deleteKeyId.trim())}>
            delete_revoked_oracle
          </button>
        </div>
      </Card>

      {/* Policy Configuration */}
      <Card style={{ padding: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
          <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px" }}>
            PAYMENT POLICY (set_policy)
          </div>
          <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--accent)" }}>
            Policy box MBR: {POLICY_MBR_ALGO_DISPLAY}
          </span>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, marginBottom: 12 }}>
          <div><Label htmlFor="pol-cur">CURRENCY (ISO-4217)</Label><input id="pol-cur" value={polCurrency} onChange={(e) => setPolCurrency(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-act">ACTION (* = wildcard)</Label><input id="pol-act" value={polAction} onChange={(e) => setPolAction(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-min">MIN MINOR</Label><input id="pol-min" value={polMinAmount} onChange={(e) => setPolMinAmount(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-max">MAX MINOR</Label><input id="pol-max" value={polMaxAmount} onChange={(e) => setPolMaxAmount(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-ttl">MAX TTL (SECS)</Label><input id="pol-ttl" value={polMaxTtl} onChange={(e) => setPolMaxTtl(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-ret">RETENTION (SECS)</Label><input id="pol-ret" value={polRetention} onChange={(e) => setPolRetention(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-mask">SCHEME MASK (UINT8)</Label><input id="pol-mask" value={polSchemeMask} onChange={(e) => setPolSchemeMask(e.target.value)} style={inputStyle} /></div>
          <div><Label htmlFor="pol-hyb">HYBRID THRESHOLD</Label><input id="pol-hyb" value={polHybridThreshold} onChange={(e) => setPolHybridThreshold(e.target.value)} style={inputStyle} /></div>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "var(--mono)", fontSize: 12, color: "var(--text2)", cursor: "pointer" }}>
            <input type="checkbox" checked={polEnabled} onChange={(e) => setPolEnabled(e.target.checked)} />
            Policy enabled
          </label>
          <button onClick={handleSetPolicy} disabled={!canSign} style={btnPrimary(!canSign)}>
            set_policy
          </button>
        </div>
      </Card>

      {/* Circuit Breaker, Admin Transfer & Immutable Lock */}
      <Card style={{ padding: 24 }}>
        <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px", marginBottom: 14 }}>
          CIRCUIT BREAKER, ADMIN HANDOFF & IMMUTABILITY
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 18 }}>
          <button onClick={() => handleSetPaused(true)} disabled={!canSign} style={btnOutline("var(--amber)", !canSign)}>
            Pause Contract (set_paused: true)
          </button>
          <button onClick={() => handleSetPaused(false)} disabled={!canSign} style={btnOutline("var(--accent)", !canSign)}>
            Resume Contract (set_paused: false)
          </button>
          <button onClick={handleAcceptAdmin} disabled={!canSign} style={btnOutline("var(--blue)", !canSign)}>
            accept_admin
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 20 }}>
          <input
            aria-label="New admin address"
            value={newAdminAddr}
            onChange={(e) => setNewAdminAddr(e.target.value)}
            placeholder="New pending admin Algorand address…"
            style={inputStyle}
          />
          <button onClick={handleProposeAdmin} disabled={!canSign || !newAdminAddr.trim()} style={btnPrimary(!canSign || !newAdminAddr.trim())}>
            propose_admin
          </button>
        </div>

        {/* Double-confirm lock_immutable */}
        <div style={{ padding: 16, borderRadius: "var(--r)", background: "rgba(248,113,113,.05)", border: "1px solid rgba(248,113,113,.25)" }}>
          <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--red)", fontWeight: 600, marginBottom: 6 }}>
            IRREVERSIBLE ACTION: lock_immutable
          </div>
          <div style={{ fontSize: 12, color: "var(--text2)", lineHeight: 1.55, marginBottom: 12 }}>
            Permanently disables contract upgrades and deletion. This action cannot be undone once confirmed on-chain.
          </div>

          {lockStep === 0 ? (
            <button onClick={() => setLockStep(1)} disabled={!canSign || Boolean(stats?.immutable)} style={btnOutline("var(--red)", !canSign || Boolean(stats?.immutable))}>
              {stats?.immutable ? "Contract Already Immutable" : "Initiate lock_immutable…"}
            </button>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "var(--mono)", fontSize: 11, color: "var(--red)", cursor: "pointer" }}>
                <input type="checkbox" checked={lockAck} onChange={(e) => setLockAck(e.target.checked)} />
                I understand lock_immutable is permanent and irreversible.
              </label>
              <div style={{ display: "flex", gap: 10 }}>
                <button onClick={handleLockImmutable} disabled={!canSign || !lockAck} style={{ ...btnPrimary(!canSign || !lockAck), background: "var(--red)", color: "#040810" }}>
                  Confirm lock_immutable
                </button>
                <button onClick={() => { setLockStep(0); setLockAck(false); }} style={btnOutline("var(--text2)", false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* Withdraw Excess MBR */}
      <Card style={{ padding: 24 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, flexWrap: "wrap", gap: 8 }}>
          <div style={{ color: "var(--text2)", fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "1px" }}>
            TREASURY: withdraw_excess_mbr
          </div>
          <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--amber)" }}>
            Safety buffer retained: {EXCESS_MBR_SAFETY_BUFFER_DISPLAY}
          </span>
        </div>

        <div style={{ fontSize: 12, color: "var(--text2)", lineHeight: 1.55, marginBottom: 14 }}>
          Contract retains <code style={{ fontFamily: "var(--mono)", color: "var(--accent)" }}>min_balance + {EXCESS_MBR_SAFETY_BUFFER_DISPLAY}</code> at all times.
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14, flexWrap: "wrap" }}>
          <button onClick={handleCheckAppBalance} disabled={working || !effectiveAppId} style={btnOutline("var(--blue)", working || !effectiveAppId)}>
            Preview Withdrawable Balance
          </button>
          {maxWithdrawableMicro !== null && (
            <span style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--accent)" }}>
              Balance: {formatMicroAlgo(appBalanceMicro)} · Min: {formatMicroAlgo(appMinBalanceMicro)} · Buffer: {EXCESS_MBR_SAFETY_BUFFER_DISPLAY} · Max withdrawable: {formatMicroAlgo(maxWithdrawableMicro)}
            </span>
          )}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 160px auto", gap: 10 }}>
          <input
            aria-label="MBR withdrawal receiver address"
            value={withdrawReceiver}
            onChange={(e) => setWithdrawReceiver(e.target.value)}
            placeholder="Receiver Algorand address"
            style={inputStyle}
          />
          <input
            aria-label="MBR withdrawal amount in ALGO"
            value={withdrawAlgo}
            onChange={(e) => setWithdrawAlgo(e.target.value)}
            placeholder="Amount (ALGO)"
            style={inputStyle}
          />
          <button onClick={handleWithdrawExcessMbr} disabled={!canSign || !withdrawReceiver.trim() || !withdrawAlgo.trim()} style={btnPrimary(!canSign || !withdrawReceiver.trim() || !withdrawAlgo.trim())}>
            withdraw_excess_mbr
          </button>
        </div>
      </Card>
    </div>
  );
}
