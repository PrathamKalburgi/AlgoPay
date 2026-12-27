import { useState, useRef, useEffect } from "react";
import { useNetwork, useWallet } from "@txnlab/use-wallet-react";
import { microAlgo } from "@algorandfoundation/algokit-utils";
import { ABIMethod } from "algosdk";
import {
  ALGOPAY_ORACLE_V2_APP_SPEC,
  AlgoPayOracleV2Client,
} from "@algopayoracle/oracle-sdk";
import {
  createAlgorandClient,
  decodeBytesInput,
  EXCESS_MBR_SAFETY_BUFFER_DISPLAY,
  EXCESS_MBR_SAFETY_BUFFER_MICROALGO,
  ORACLE_MBR_TABLE,
  POLICY_MBR_ALGO_DISPLAY,
} from "../lib/algorand";
import { formatMicroAlgo, formatNetworkLabel, schemeBadge } from "../lib/format";

function FieldLabel({ htmlFor, children }) {
  return (
    <label
      htmlFor={htmlFor}
      style={{
        display: "block",
        color: "var(--ink-muted-light)",
        fontFamily: "var(--mono)",
        fontSize: "0.68rem",
        fontWeight: 500,
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        marginBottom: 6,
      }}
    >
      {children}
    </label>
  );
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function getExplorerBase(network) {
  const n = String(network || "testnet").toLowerCase();
  if (n === "mainnet") return "https://lora.algokit.io/mainnet";
  if (n === "localnet") return null;
  return "https://lora.algokit.io/testnet";
}

const CREATE_METHOD = ABIMethod.fromSignature("create()void");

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
  const { activeNetwork } = useNetwork();

  const [overrideAppId, setOverrideAppId] = useState("");
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState(null); // { type: "ok" | "err", text }
  const [deployedInfo, setDeployedInfo] = useState(null); // { appId, appAddress, txId, network }
  const [mbrFundAlgo, setMbrFundAlgo] = useState("1.5");
  const [copiedField, setCopiedField] = useState(null);
  const copyTimerRef = useRef(null);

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

  // lock_immutable accessible <dialog> double-confirm state
  const [lockAck, setLockAck] = useState(false);
  const lockDialogRef = useRef(null);

  // withdraw_excess_mbr state
  const [withdrawReceiver, setWithdrawReceiver] = useState("");
  const [withdrawAlgo, setWithdrawAlgo] = useState("");
  const [appBalanceMicro, setAppBalanceMicro] = useState(null);
  const [appMinBalanceMicro, setAppMinBalanceMicro] = useState(null);

  useEffect(() => {
    const dlg = lockDialogRef.current;
    if (!dlg) return;
    const onClose = () => setLockAck(false);
    dlg.addEventListener("close", onClose);
    return () => dlg.removeEventListener("close", onClose);
  }, []);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const targetNetwork = activeNetwork || stats?.network || "testnet";
  const explorerBase = getExplorerBase(targetNetwork);
  const effectiveAppId = overrideAppId.trim() || (stats?.app_id ? String(stats.app_id) : "");
  const activeScheme = schemeBadge(stats?.scheme_id);
  const selectedMbr = ORACLE_MBR_TABLE[Number(schemeId)] || ORACLE_MBR_TABLE[2];

  const handleCopy = (label, value) => {
    if (!value || !navigator.clipboard) return;
    navigator.clipboard.writeText(String(value)).then(() => {
      setCopiedField(label);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedField(null), 1600);
    }).catch(() => {});
  };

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
    const algorand = createAlgorandClient(targetNetwork);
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
      lockDialogRef.current?.close();
      setLockAck(false);
      return `txId=${result.txIds?.[0] || "confirmed"} (irreversibly locked)`;
    });

  const handleDeployContract = () =>
    runGovernanceCall("deploy_algopay_oracle_v2", async () => {
      if (!activeAddress || !transactionSigner) {
        throw new Error("Connect an Algorand wallet first.");
      }
      const approvalB64 = ALGOPAY_ORACLE_V2_APP_SPEC.byteCode?.approval;
      const clearB64 = ALGOPAY_ORACLE_V2_APP_SPEC.byteCode?.clear;
      if (!approvalB64 || !clearB64) {
        throw new Error("Compiled bytecode missing from SDK APP_SPEC.");
      }
      const approvalProgram = decodeBase64Bytes(approvalB64);
      const clearStateProgram = decodeBase64Bytes(clearB64);
      const schema = ALGOPAY_ORACLE_V2_APP_SPEC.state.schema;
      const extraProgramPages = Math.max(
        0,
        Math.ceil((approvalProgram.byteLength + clearStateProgram.byteLength) / 2048) - 1,
      );

      const algorand = createAlgorandClient(targetNetwork);
      algorand.setSigner(activeAddress, transactionSigner);

      const result = await algorand.send.appCreateMethodCall({
        sender: activeAddress,
        method: CREATE_METHOD,
        args: [],
        approvalProgram,
        clearStateProgram,
        schema: {
          globalInts: schema.global.ints,
          globalByteSlices: schema.global.bytes,
          localInts: schema.local.ints,
          localByteSlices: schema.local.bytes,
        },
        extraProgramPages,
      });

      const appIdStr = String(result.appId);
      const appAddrStr = result.appAddress.toString();
      const txIdStr = result.txIds?.[0] || "confirmed";
      setOverrideAppId(appIdStr);
      setDeployedInfo({ appId: appIdStr, appAddress: appAddrStr, txId: txIdStr, network: targetNetwork });
      return `appId=${appIdStr} · txId=${txIdStr}`;
    });

  const handleFundMbrFloat = () =>
    runGovernanceCall("fund_mbr_float", async () => {
      const amountMicro = parseAlgoToMicroAlgo(mbrFundAlgo);
      const { algorand, appClient } = getSignedClient();
      const result = await algorand.send.payment({
        sender: activeAddress,
        receiver: appClient.appAddress,
        amount: microAlgo(amountMicro),
      });
      return `funded ${formatMicroAlgo(amountMicro)} to ${appClient.appAddress.toString().slice(0, 10)}… · txId=${result.txIds?.[0] || "confirmed"}`;
    });

  const handleCheckAppBalance = () =>
    runGovernanceCall("check_mbr_headroom", async () => {
      if (!effectiveAppId || !/^\d+$/.test(effectiveAppId)) {
        throw new Error("Valid numeric App ID is required.");
      }
      const algorand = createAlgorandClient(targetNetwork);
      const appClient = algorand.client.getTypedAppClientById(AlgoPayOracleV2Client, {
        appId: BigInt(effectiveAppId),
      });
      const info = await algorand.client.algod.accountInformation(appClient.appAddress.toString()).do();
      const bal = BigInt(info.amount);
      const minBal = BigInt(info.minBalance);
      setAppBalanceMicro(bal);
      setAppMinBalanceMicro(minBal);
      const maxWithdrawable =
        bal > minBal + EXCESS_MBR_SAFETY_BUFFER_MICROALGO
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

  const parsedSchemeMask = Number(polSchemeMask);
  const policyMaskHasBlsBit =
    polSchemeMask.trim() !== "" &&
    Number.isInteger(parsedSchemeMask) &&
    parsedSchemeMask >= 0 &&
    (parsedSchemeMask & 0x04) !== 0;

  const canConnectSign = Boolean(isReady && activeAddress && transactionSigner && !working);
  const canSign = Boolean(canConnectSign && effectiveAppId);

  const schemaGlobal = ALGOPAY_ORACLE_V2_APP_SPEC.state?.schema?.global ?? { ints: 8, bytes: 2 };
  const approvalBytesLen = ALGOPAY_ORACLE_V2_APP_SPEC.byteCode?.approval
    ? decodeBase64Bytes(ALGOPAY_ORACLE_V2_APP_SPEC.byteCode.approval).byteLength
    : 0;
  const clearBytesLen = ALGOPAY_ORACLE_V2_APP_SPEC.byteCode?.clear
    ? decodeBase64Bytes(ALGOPAY_ORACLE_V2_APP_SPEC.byteCode.clear).byteLength
    : 0;
  const extraPages = Math.max(0, Math.ceil((approvalBytesLen + clearBytesLen) / 2048) - 1);
  const creatorMbrMicro =
    100_000 * (1 + extraPages) + 28_500 * schemaGlobal.ints + 50_000 * schemaGlobal.bytes;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 920 }}>
      {/* Read-only Oracle Status Summary */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 16 }}>
          Oracle Status (Read-Only)
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
            gap: 12,
          }}
        >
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
            <div
              key={k}
              style={{
                padding: "12px 14px",
                background: "var(--bg-light)",
                border: "1px solid var(--border-light)",
                borderRadius: 14,
              }}
            >
              <div
                style={{
                  color: "var(--ink-muted-light)",
                  fontFamily: "var(--mono)",
                  fontSize: "0.68rem",
                  letterSpacing: "0.06em",
                  marginBottom: 4,
                }}
              >
                {k}
              </div>
              <div
                style={{
                  color:
                    k === "paused" && stats?.paused
                      ? "var(--warn-ink)"
                      : k === "immutable" && stats?.immutable
                        ? "var(--ok-ink)"
                        : "#000000",
                  fontFamily: "var(--mono)",
                  fontSize: "0.8rem",
                  fontWeight: 500,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {String(v)}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Wallet Connection */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 8 }}>
          Direct Wallet Governance (Zero Server Admin Keys)
        </div>
        <p style={{ color: "var(--ink-muted-light)", fontSize: "0.875rem", lineHeight: 1.6, marginBottom: 18 }}>
          All contract governance transactions are signed directly in your Algorand wallet via{" "}
          <code style={{ color: "var(--blue)", fontFamily: "var(--mono)", fontSize: "0.8125rem" }}>
            @txnlab/use-wallet-react
          </code>
          . No admin private keys or API secrets are stored on the backend or frontend.
        </p>

        {!isReady ? (
          <div style={{ fontFamily: "var(--mono)", fontSize: "0.8125rem", color: "var(--ink-muted-light)" }}>
            Initializing wallet providers…
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
              {activeAddress ? (
                <>
                  <span
                    className="status-badge"
                    style={{
                      padding: "8px 14px",
                      background: "var(--ok-bg)",
                      borderColor: "var(--ok-border)",
                      color: "var(--ok-ink)",
                      fontSize: "0.78rem",
                    }}
                  >
                    ● {activeWallet?.metadata?.name || "Wallet"}: {activeAddress.slice(0, 8)}…{activeAddress.slice(-6)}
                  </span>
                  <button
                    type="button"
                    onClick={() => activeWallet?.disconnect()}
                    disabled={working}
                    className="studio-pill studio-pill--danger"
                  >
                    Disconnect
                  </button>
                </>
              ) : (
                wallets.map((wallet) => (
                  <button
                    key={wallet.id}
                    type="button"
                    disabled={working}
                    onClick={() =>
                      wallet
                        .connect()
                        .catch((e) => setFeedback({ type: "err", text: e?.message || "Wallet connect failed" }))
                    }
                    className="studio-pill studio-pill--black"
                  >
                    Connect {wallet.metadata?.name || wallet.id}
                  </button>
                ))
              )}
            </div>

            <div style={{ maxWidth: 280 }}>
              <FieldLabel htmlFor="gov-app-id">Contract App ID</FieldLabel>
              <input
                id="gov-app-id"
                value={overrideAppId}
                onChange={(e) => setOverrideAppId(e.target.value)}
                placeholder={stats?.app_id ? String(stats.app_id) : "Enter AlgoPayOracleV2 App ID"}
                className="studio-input"
              />
            </div>
          </div>
        )}

        {feedback && (
          <div
            role={feedback.type === "err" ? "alert" : "status"}
            style={{
              marginTop: 16,
              padding: "12px 16px",
              borderRadius: 14,
              fontFamily: "var(--mono)",
              fontSize: "0.78rem",
              background: feedback.type === "ok" ? "var(--ok-bg)" : "var(--err-bg)",
              border: `1px solid ${feedback.type === "ok" ? "var(--ok-border)" : "var(--err-border)"}`,
              color: feedback.type === "ok" ? "var(--ok-ink)" : "var(--err-ink)",
              wordBreak: "break-word",
            }}
          >
            {feedback.type === "ok" ? "✓ " : "✗ "}
            {feedback.text}
          </div>
        )}
      </section>

      {/* Deploy AlgoPayOracleV2 & Fund MBR Float */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 12,
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <div className="eyebrow">Deploy Fresh Contract (AlgoPayOracleV2)</div>
          <span
            className="status-badge"
            style={{
              background: "var(--info-bg)",
              color: "var(--info-ink)",
              borderColor: "var(--info-border)",
            }}
          >
            Network: {formatNetworkLabel(targetNetwork)}
          </span>
        </div>

        <p style={{ color: "var(--ink-muted-light)", fontSize: "0.875rem", lineHeight: 1.6, marginBottom: 16 }}>
          Deploys the compiled Phase 4 AVM v12 bytecode directly from your connected wallet (zero
          server keys, zero node compile step). The connected address becomes the initial{" "}
          <code style={{ fontFamily: "var(--mono)", color: "var(--blue)", fontSize: "0.8125rem" }}>
            admin_address
          </code>
          . Leave at least <strong>2 ALGO</strong> in your {formatNetworkLabel(targetNetwork)} wallet
          to cover creator MBR plus box storage float.
        </p>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
            gap: 10,
            marginBottom: 16,
          }}
        >
          {[
            ["Global Schema", `{ ints: ${schemaGlobal.ints}, bytes: ${schemaGlobal.bytes} }`],
            ["Program Size", `${approvalBytesLen.toLocaleString()} B / ${clearBytesLen} B`],
            ["Extra Pages", String(extraPages)],
            ["Creator MBR", formatMicroAlgo(BigInt(creatorMbrMicro))],
          ].map(([k, v]) => (
            <div
              key={k}
              style={{
                padding: "10px 14px",
                background: "var(--bg-light)",
                border: "1px solid var(--border-light)",
                borderRadius: 14,
              }}
            >
              <div style={{ fontFamily: "var(--mono)", fontSize: "0.66rem", color: "var(--ink-muted-light)", letterSpacing: "0.06em" }}>
                {k.toUpperCase()}
              </div>
              <div style={{ fontFamily: "var(--mono)", fontSize: "0.82rem", color: "#000000", fontWeight: 500, marginTop: 3 }}>
                {v}
              </div>
            </div>
          ))}
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 16 }}>
          <button
            type="button"
            onClick={handleDeployContract}
            disabled={!canConnectSign}
            className="studio-pill studio-pill--cobalt"
            style={{ minHeight: 44 }}
          >
            {working ? "Awaiting Wallet…" : `Deploy AlgoPayOracleV2 to ${formatNetworkLabel(targetNetwork)}`}
          </button>
          {!activeAddress && (
            <span style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--ink-muted-light)" }}>
              Connect Pera, Defly, or Lute above first.
            </span>
          )}
        </div>

        {deployedInfo && (
          <div
            style={{
              padding: 16,
              borderRadius: 16,
              background: "var(--ok-bg)",
              border: "1px solid var(--ok-border)",
              marginBottom: 16,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ fontFamily: "var(--mono)", fontSize: "0.74rem", fontWeight: 600, color: "var(--ok-ink)" }}>
              ✓ DEPLOYED ON {formatNetworkLabel(deployedInfo.network).toUpperCase()} — App ID auto-filled above
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontFamily: "var(--mono)", fontSize: "0.78rem", color: "#000000" }}>
              <span>ALGO_APP_ID=<strong>{deployedInfo.appId}</strong></span>
              <button
                type="button"
                onClick={() => handleCopy("appId", deployedInfo.appId)}
                className="studio-pill studio-pill--ghost-light"
                style={{ padding: "4px 10px", fontSize: "0.7rem" }}
              >
                {copiedField === "appId" ? "Copied" : "Copy ID"}
              </button>
              {explorerBase && (
                <a
                  href={`${explorerBase}/application/${deployedInfo.appId}`}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "var(--blue)", textDecoration: "underline", fontSize: "0.74rem" }}
                >
                  View on Lora ↗
                </a>
              )}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontFamily: "var(--mono)", fontSize: "0.74rem", color: "var(--ink-muted-light)", wordBreak: "break-all" }}>
              <span>App Address: {deployedInfo.appAddress}</span>
              <button
                type="button"
                onClick={() => handleCopy("appAddr", deployedInfo.appAddress)}
                className="studio-pill studio-pill--ghost-light"
                style={{ padding: "4px 10px", fontSize: "0.7rem" }}
              >
                {copiedField === "appAddr" ? "Copied" : "Copy Addr"}
              </button>
            </div>
          </div>
        )}

        <div
          style={{
            paddingTop: 14,
            borderTop: "1px solid var(--border-light)",
            display: "flex",
            gap: 10,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <input
            aria-label="MBR float amount in ALGO"
            value={mbrFundAlgo}
            onChange={(e) => setMbrFundAlgo(e.target.value)}
            placeholder="ALGO float (e.g. 1.5)"
            className="studio-input"
            style={{ width: 170 }}
          />
          <button
            type="button"
            onClick={handleFundMbrFloat}
            disabled={!canSign || !mbrFundAlgo.trim()}
            className="studio-pill studio-pill--black"
            style={{ minHeight: 44 }}
          >
            Fund Contract MBR Float
          </button>
          <span style={{ fontFamily: "var(--mono)", fontSize: "0.72rem", color: "var(--ink-muted-light)" }}>
            1.5 ALGO covers 1 Falcon key (0.743) + 2 policies (0.068) + ~30 replay locks + 0.1 buffer.
          </span>
        </div>
      </section>

      {/* Oracle Registry Controls */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 16 }}>
          Oracle Registry (Add / Revoke / Delete)
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
            gap: 12,
            marginBottom: 14,
          }}
        >
          <div>
            <FieldLabel htmlFor="gov-scheme">Signature Scheme</FieldLabel>
            <select
              id="gov-scheme"
              value={schemeId}
              onChange={(e) => setSchemeId(Number(e.target.value))}
              className="studio-input"
            >
              <option value={1}>1 — Ed25519 Legacy (32 B · 0.0385 ALGO MBR)</option>
              <option value={2}>2 — Falcon-1024 PQ (1793 B · 0.743 ALGO MBR)</option>
              <option value={3}>3 — BLS12-381 Quorum G2 (Deferred · excluded from active masks · 96 B)</option>
              <option value={4}>4 — Hybrid Ed25519+Falcon (1825 B · 0.756 ALGO MBR)</option>
            </select>
          </div>
          <div
            style={{
              padding: "12px 16px",
              background: "var(--bg-light)",
              border: "1px solid var(--border-light)",
              borderRadius: "var(--radius-input)",
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
            }}
          >
            <div style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--ink-muted-light)", letterSpacing: "0.08em" }}>
              EXACT BOX MBR PREVIEW
            </div>
            <div style={{ fontFamily: "var(--mono)", fontSize: "0.875rem", color: "var(--blue)", fontWeight: 500, marginTop: 4 }}>
              {selectedMbr.algoDisplay} ({selectedMbr.microAlgo.toLocaleString()} µALGO)
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
          <input
            aria-label="Oracle public key"
            value={pubkeyInput}
            onChange={(e) => setPubkeyInput(e.target.value)}
            placeholder={`Public key (hex or base64, exact ${selectedMbr.pubkeyBytes} bytes)`}
            className="studio-input"
            style={{ flex: 1, minWidth: 240 }}
          />
          <button
            type="button"
            onClick={handleAddOracle}
            disabled={!canSign || !pubkeyInput.trim()}
            className="studio-pill studio-pill--cobalt"
            style={{ minHeight: 44 }}
          >
            add_oracle
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
          <input
            aria-label="Oracle key ID to revoke"
            value={revokeKeyId}
            onChange={(e) => setRevokeKeyId(e.target.value)}
            placeholder="oracle_key_id to revoke (32 B hex or base64)"
            className="studio-input"
            style={{ flex: 1, minWidth: 240 }}
          />
          <button
            type="button"
            onClick={handleRevokeOracle}
            disabled={!canSign || !revokeKeyId.trim()}
            className="studio-pill studio-pill--ghost-light"
            style={{ minHeight: 44 }}
          >
            revoke_oracle
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <input
            aria-label="Revoked oracle key ID to delete"
            value={deleteKeyId}
            onChange={(e) => setDeleteKeyId(e.target.value)}
            placeholder="revoked oracle_key_id to delete (after 300s audit window or paused)"
            className="studio-input"
            style={{ flex: 1, minWidth: 240 }}
          />
          <button
            type="button"
            onClick={handleDeleteRevokedOracle}
            disabled={!canSign || !deleteKeyId.trim()}
            className="studio-pill studio-pill--danger"
            style={{ minHeight: 44 }}
          >
            delete_revoked_oracle
          </button>
        </div>
      </section>

      {/* Policy Configuration */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 16,
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <div className="eyebrow">Payment Policy (set_policy)</div>
          <span
            className="status-badge"
            style={{
              background: "var(--info-bg)",
              color: "var(--info-ink)",
              borderColor: "var(--info-border)",
            }}
          >
            Policy box MBR: {POLICY_MBR_ALGO_DISPLAY}
          </span>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
            gap: 12,
            marginBottom: 16,
          }}
        >
          <div>
            <FieldLabel htmlFor="pol-cur">Currency (ISO-4217)</FieldLabel>
            <input id="pol-cur" value={polCurrency} onChange={(e) => setPolCurrency(e.target.value)} className="studio-input" />
          </div>
          <div>
            <FieldLabel htmlFor="pol-act">Action (* = wildcard)</FieldLabel>
            <input id="pol-act" value={polAction} onChange={(e) => setPolAction(e.target.value)} className="studio-input" />
          </div>
          <div>
            <FieldLabel htmlFor="pol-min">Min Minor</FieldLabel>
            <input id="pol-min" value={polMinAmount} onChange={(e) => setPolMinAmount(e.target.value)} className="studio-input" />
          </div>
          <div>
            <FieldLabel htmlFor="pol-max">Max Minor</FieldLabel>
            <input id="pol-max" value={polMaxAmount} onChange={(e) => setPolMaxAmount(e.target.value)} className="studio-input" />
          </div>
          <div>
            <FieldLabel htmlFor="pol-ttl">Max TTL (Secs)</FieldLabel>
            <input id="pol-ttl" value={polMaxTtl} onChange={(e) => setPolMaxTtl(e.target.value)} className="studio-input" />
          </div>
          <div>
            <FieldLabel htmlFor="pol-ret">Retention (Secs)</FieldLabel>
            <input id="pol-ret" value={polRetention} onChange={(e) => setPolRetention(e.target.value)} className="studio-input" />
          </div>
          <div>
            <FieldLabel htmlFor="pol-mask">Scheme Mask (Uint8)</FieldLabel>
            <input id="pol-mask" value={polSchemeMask} onChange={(e) => setPolSchemeMask(e.target.value)} className="studio-input" />
            <div style={{ fontFamily: "var(--mono)", fontSize: "0.68rem", color: "var(--ink-muted-light)", marginTop: 6, lineHeight: 1.45 }}>
              Default 10 (0x02 | 0x08: Falcon-1024 + Hybrid). BLS12-381 bit (0x04) is deferred and excluded from active policy masks.
            </div>
          </div>
          <div>
            <FieldLabel htmlFor="pol-hyb">Hybrid Threshold</FieldLabel>
            <input id="pol-hyb" value={polHybridThreshold} onChange={(e) => setPolHybridThreshold(e.target.value)} className="studio-input" />
          </div>
        </div>

        {policyMaskHasBlsBit && (
          <div
            role="alert"
            style={{
              marginBottom: 14,
              padding: "10px 14px",
              borderRadius: 12,
              background: "var(--warn-bg)",
              border: "1px solid var(--warn-border)",
              color: "var(--warn-ink)",
              fontFamily: "var(--mono)",
              fontSize: "0.75rem",
              lineHeight: 1.5,
            }}
          >
            ⚠ Mask {parsedSchemeMask} sets deferred BLS12-381 bit (0x04). BLS is excluded from active v2.0 policy masks — recommended mask is 10 (0x02 Falcon-1024 | 0x08 Hybrid).
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontFamily: "var(--mono)",
              fontSize: "0.8125rem",
              color: "#000000",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={polEnabled}
              onChange={(e) => setPolEnabled(e.target.checked)}
              style={{ width: 16, height: 16, accentColor: "var(--blue)" }}
            />
            Policy enabled
          </label>
          <button
            type="button"
            onClick={handleSetPolicy}
            disabled={!canSign}
            className="studio-pill studio-pill--cobalt"
          >
            set_policy
          </button>
        </div>
      </section>

      {/* Circuit Breaker, Admin Transfer & Immutable Lock */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div className="eyebrow" style={{ marginBottom: 16 }}>
          Circuit Breaker, Admin Handoff &amp; Immutability
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 18 }}>
          <button
            type="button"
            onClick={() => handleSetPaused(true)}
            disabled={!canSign}
            className="studio-pill studio-pill--ghost-light"
          >
            Pause Contract (set_paused: true)
          </button>
          <button
            type="button"
            onClick={() => handleSetPaused(false)}
            disabled={!canSign}
            className="studio-pill studio-pill--black"
          >
            Resume Contract (set_paused: false)
          </button>
          <button
            type="button"
            onClick={handleAcceptAdmin}
            disabled={!canSign}
            className="studio-pill studio-pill--cobalt"
          >
            accept_admin
          </button>
        </div>

        <div style={{ display: "flex", gap: 10, marginBottom: 22, flexWrap: "wrap" }}>
          <input
            aria-label="New admin address"
            value={newAdminAddr}
            onChange={(e) => setNewAdminAddr(e.target.value)}
            placeholder="New pending admin Algorand address…"
            className="studio-input"
            style={{ flex: 1, minWidth: 240 }}
          />
          <button
            type="button"
            onClick={handleProposeAdmin}
            disabled={!canSign || !newAdminAddr.trim()}
            className="studio-pill studio-pill--black"
            style={{ minHeight: 44 }}
          >
            propose_admin
          </button>
        </div>

        {/* Double-confirm lock_immutable using native accessible <dialog> */}
        <div
          style={{
            padding: 20,
            borderRadius: 16,
            background: "var(--err-bg)",
            border: "1px solid var(--err-border)",
          }}
        >
          <div style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--err-ink)", fontWeight: 600, marginBottom: 6 }}>
            IRREVERSIBLE ACTION: lock_immutable
          </div>
          <p style={{ fontSize: "0.875rem", color: "var(--ink-muted-light)", lineHeight: 1.55, marginBottom: 14 }}>
            Permanently disables contract upgrades and deletion. This action cannot be undone once
            confirmed on-chain.
          </p>
          <button
            type="button"
            onClick={() => {
              setLockAck(false);
              lockDialogRef.current?.showModal();
            }}
            disabled={!canSign || Boolean(stats?.immutable)}
            className="studio-pill studio-pill--danger"
          >
            {stats?.immutable ? "Contract Already Immutable" : "Initiate lock_immutable…"}
          </button>
        </div>

        <dialog
          ref={lockDialogRef}
          className="studio-dialog"
          aria-labelledby="lock-dialog-title"
          aria-describedby="lock-dialog-desc"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="eyebrow" style={{ color: "var(--err-ink)" }}>
              Double Confirmation Required
            </div>
            <h2 id="lock-dialog-title" style={{ fontSize: "1.35rem", fontWeight: 600 }}>
              Permanently lock contract #{effectiveAppId || "—"}?
            </h2>
            <p id="lock-dialog-desc" style={{ color: "var(--ink-muted-light)", fontSize: "0.9rem", lineHeight: 1.6 }}>
              Calling <code>lock_immutable</code> permanently disables upgrades and deletion on
              Algorand. There is no recovery path.
            </p>
            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 10,
                fontFamily: "var(--mono)",
                fontSize: "0.78rem",
                color: "var(--err-ink)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={lockAck}
                onChange={(e) => setLockAck(e.target.checked)}
                style={{ width: 16, height: 16, marginTop: 2, accentColor: "#b91c1c" }}
              />
              <span>I understand lock_immutable is permanent and irreversible.</span>
            </label>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => {
                  lockDialogRef.current?.close();
                  setLockAck(false);
                }}
                className="studio-pill studio-pill--ghost-light"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleLockImmutable}
                disabled={!canSign || !lockAck}
                className="studio-pill studio-pill--danger-solid"
              >
                Confirm lock_immutable
              </button>
            </div>
          </div>
        </dialog>
      </section>

      {/* Withdraw Excess MBR */}
      <section className="studio-card" style={{ padding: 24 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 10,
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <div className="eyebrow">Treasury: withdraw_excess_mbr</div>
          <span
            className="status-badge"
            style={{
              background: "var(--warn-bg)",
              color: "var(--warn-ink)",
              borderColor: "var(--warn-border)",
            }}
          >
            Safety buffer retained: {EXCESS_MBR_SAFETY_BUFFER_DISPLAY}
          </span>
        </div>

        <p style={{ fontSize: "0.875rem", color: "var(--ink-muted-light)", lineHeight: 1.55, marginBottom: 14 }}>
          Contract retains{" "}
          <code style={{ fontFamily: "var(--mono)", color: "var(--blue)" }}>
            min_balance + {EXCESS_MBR_SAFETY_BUFFER_DISPLAY}
          </code>{" "}
          at all times.
        </p>

        <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 16, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={handleCheckAppBalance}
            disabled={working || !effectiveAppId}
            className="studio-pill studio-pill--ghost-light"
          >
            Preview Withdrawable Balance
          </button>
          {maxWithdrawableMicro !== null && (
            <span style={{ fontFamily: "var(--mono)", fontSize: "0.75rem", color: "var(--blue)" }}>
              Balance: {formatMicroAlgo(appBalanceMicro)} · Min: {formatMicroAlgo(appMinBalanceMicro)} · Buffer:{" "}
              {EXCESS_MBR_SAFETY_BUFFER_DISPLAY} · Max withdrawable: {formatMicroAlgo(maxWithdrawableMicro)}
            </span>
          )}
        </div>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <input
            aria-label="MBR withdrawal receiver address"
            value={withdrawReceiver}
            onChange={(e) => setWithdrawReceiver(e.target.value)}
            placeholder="Receiver Algorand address"
            className="studio-input"
            style={{ flex: 2, minWidth: 240 }}
          />
          <input
            aria-label="MBR withdrawal amount in ALGO"
            value={withdrawAlgo}
            onChange={(e) => setWithdrawAlgo(e.target.value)}
            placeholder="Amount (ALGO)"
            className="studio-input"
            style={{ flex: 1, minWidth: 140 }}
          />
          <button
            type="button"
            onClick={handleWithdrawExcessMbr}
            disabled={!canSign || !withdrawReceiver.trim() || !withdrawAlgo.trim()}
            className="studio-pill studio-pill--cobalt"
            style={{ minHeight: 44 }}
          >
            withdraw_excess_mbr
          </button>
        </div>
      </section>
    </div>
  );
}
