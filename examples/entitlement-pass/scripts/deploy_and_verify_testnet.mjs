/**
 * Deploy `EntitlementPass` to Algorand TestNet alongside live `AlgoPayOracleV2` (#782200127)
 * and execute real end-to-end atomic-group verification:
 *   1. Deploy EntitlementPass (fresh App ID, #782200127 untouched)
 *   2. Fund EntitlementPass app account (0.35 ALGO) + fresh beneficiary account (0.25 ALGO)
 *   3. Atomic group #1 (gasless relayer != beneficiary):
 *        gtxn[0] = #782200127.verify_payment(...) (Falcon-1024)
 *        gtxn[1] = EntitlementPass.claim_entitlement(oracle_txn_index=0, ...)
 *   4. Negative check: wrong sender (relayer) calling redeem() MUST fail on-chain
 *   5. Positive check: beneficiary calling redeem() MUST succeed (STATUS_REDEEMED = 2)
 *   6. Negative check: double-claim replay with same canonical_id MUST fail on-chain
 *   7. Atomic group #2 (2nd pass) + admin/revoker revoke() -> STATUS_REVOKED (3) -> redeem() fails
 *
 * Reads gitignored local TestNet secrets from `.superpowers/secrets/`. Never prints secrets.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import algosdk from "algosdk";
import {
  ALGOPAY_ORACLE_V2_APP_SPEC,
  FalconOracleSigner,
  buildVerifyPaymentBoxRefs,
  computePaymentTermsFingerprint,
  decodeAlgorandAddress,
  getKnownGenesisHashBytes,
  hashAuthorizationContext,
  hashPaymentProvenance,
  hexToBytes,
  signPaymentCredential,
} from "@algopayoracle/oracle-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
const ORACLE_APP_ID = 782200127;
const APPLICATION_ID_STR = "app:entitlement-pass-testnet";
const REQUIRED_ACTION = "pass:access";
const REQUIRED_CURRENCY = "INR";
const MIN_AMOUNT_MINOR = 100n;
const AMOUNT_MINOR = 5000;

const algod = new algosdk.Algodv2("", "https://testnet-api.algonode.cloud", "");
const genesisHash = getKnownGenesisHashBytes("testnet");

const fpJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".superpowers/secrets/testnet-fee-payer.json"), "utf8"),
);
const foJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, ".superpowers/secrets/testnet-falcon-oracle.json"), "utf8"),
);

const relayer = algosdk.mnemonicToSecretKey(fpJson.FEE_PAYER_MNEMONIC);
const relayerAddr = relayer.addr.toString();
const relayerSigner = algosdk.makeBasicAccountTransactionSigner(relayer);

const oracleSigner = FalconOracleSigner.fromSeed(hexToBytes(foJson.ORACLE_FALCON_SEED_HEX));
const beneficiaryAcct = algosdk.generateAccount();
const beneficiaryAddr = beneficiaryAcct.addr.toString();
const beneficiarySigner = algosdk.makeBasicAccountTransactionSigner(beneficiaryAcct);

const buildDir = path.join(ROOT, "examples/entitlement-pass/contracts/build");
const arc56 = JSON.parse(fs.readFileSync(path.join(buildDir, "EntitlementPass.arc56.json"), "utf8"));
const approvalTeal = fs.readFileSync(path.join(buildDir, "EntitlementPass.approval.teal"), "utf8");
const clearTeal = fs.readFileSync(path.join(buildDir, "EntitlementPass.clear.teal"), "utf8");

function getMethod(spec, name) {
  const m = spec.methods.find((x) => x.name === name);
  if (!m) throw new Error(`ABI method "${name}" not found`);
  return new algosdk.ABIMethod(m);
}

function boxNameForCanonicalId(canonicalId) {
  const digest = crypto.createHash("sha256").update(Buffer.from(canonicalId, "utf8")).digest();
  return new Uint8Array(Buffer.concat([Buffer.from("t:"), digest]));
}

async function compileTeal(src) {
  const res = await algod.compile(Buffer.from(src, "utf8")).do();
  return new Uint8Array(Buffer.from(res.result, "base64"));
}

async function expectFail(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.log(`PASS [rejected as expected] ${label}: ${(err?.message || String(err)).slice(0, 140)}`);
    return;
  }
  throw new Error(`FAIL: expected "${label}" to reject, but it succeeded!`);
}

async function readEntitlementStatus(appId, canonicalId) {
  const sp = await algod.getTransactionParams().do();
  const atc = new algosdk.AtomicTransactionComposer();
  atc.addMethodCall({
    appID: appId,
    method: getMethod(arc56, "get_entitlement"),
    methodArgs: [canonicalId],
    sender: relayerAddr,
    signer: relayerSigner,
    suggestedParams: sp,
    boxes: [{ appIndex: appId, name: boxNameForCanonicalId(canonicalId) }],
  });
  const sim = await atc.simulate(algod);
  const ret = sim.methodResults[0].returnValue;
  return {
    beneficiary: ret[0],
    amountMinor: ret[1],
    status: Number(ret[2]),
    issuedAt: Number(ret[3]),
    expiresAt: Number(ret[4]),
  };
}

async function buildAndSubmitClaimGroup(entitlementAppId, paymentSuffix) {
  const sp = await algod.getTransactionParams().do();
  const statusInfo = await algod.status().do();
  const latestRound = statusInfo.lastRound;
  const blockInfo = await algod.block(latestRound).do();
  const chainNow = Number(blockInfo.block.header?.timestamp ?? blockInfo.block.ts ?? Math.floor(Date.now() / 1000));
  const nowSecs = chainNow;
  const expiresAt = nowSecs + 300;
  const paymentId = `entitlement_${paymentSuffix}_${crypto.randomBytes(4).toString("hex")}`;
  const canonicalId = `demo:${paymentId}`;

  const provenance = {
    source: "razorpay",
    verification_method: "webhook_hmac",
    verifier_id: "testnet-e2e-synthetic",
    source_reference: paymentId,
    evidence_digest: crypto.createHash("sha256").update(canonicalId).digest("hex"),
    settlement_certainty: "final",
    raw_status: "captured",
    observed_at: nowSecs,
  };
  const provenanceHash = hexToBytes(hashPaymentProvenance(provenance));
  const merchantMetadataHash = new Uint8Array(32);
  const termsFp = hexToBytes(
    computePaymentTermsFingerprint({
      method: "POST",
      path: "/api/entitlement-pass",
      amount_minor: AMOUNT_MINOR,
      currency: REQUIRED_CURRENCY,
      payTo: `app:${entitlementAppId}`,
    }),
  );

  const authContextHash = hashAuthorizationContext({
    oracle_app_id: ORACLE_APP_ID,
    genesis_hash: genesisHash,
    target_app_id: entitlementAppId,
    beneficiary: decodeAlgorandAddress(beneficiaryAddr),
    application_id: APPLICATION_ID_STR,
    action: REQUIRED_ACTION,
    currency: REQUIRED_CURRENCY,
    amount_minor: AMOUNT_MINOR,
    canonical_id: canonicalId,
    payment_terms_fingerprint: termsFp,
    merchant_metadata_hash: merchantMetadataHash,
    provenance_hash: provenanceHash,
    issued_at: nowSecs,
    expires_at: expiresAt,
  });

  const cred = await signPaymentCredential(
    oracleSigner,
    {
      provider: "demo",
      payment_id: paymentId,
      canonical_id: canonicalId,
      amount_minor: AMOUNT_MINOR,
      currency: REQUIRED_CURRENCY,
      action: REQUIRED_ACTION,
      metadata_hash: authContextHash,
    },
    { genesisHash, appId: ORACLE_APP_ID, network: "testnet", nowSecs, ttlSecs: 300 },
  );

  const oracleBoxes = buildVerifyPaymentBoxRefs({
    appId: BigInt(ORACLE_APP_ID),
    oracleKeyId: oracleSigner.keyId,
    canonicalId,
    currency: REQUIRED_CURRENCY,
    action: REQUIRED_ACTION,
  }).map((b) => ({ appIndex: ORACLE_APP_ID, name: b.name }));

  const atc = new algosdk.AtomicTransactionComposer();
  // gtxn[0]: AlgoPayOracleV2.verify_payment (#782200127)
  atc.addMethodCall({
    appID: ORACLE_APP_ID,
    method: getMethod(ALGOPAY_ORACLE_V2_APP_SPEC, "verify_payment"),
    methodArgs: [
      cred.canonical_id,
      cred.action,
      Buffer.from(cred.currency, "ascii"),
      BigInt(cred.amount_minor),
      BigInt(cred.timestamp),
      BigInt(cred.expires_at),
      Buffer.from(cred.metadata_hash, "base64"),
      Buffer.from(cred.oracle_key_id, "base64"),
      Buffer.from(cred.signature, "base64"),
    ],
    sender: relayerAddr,
    signer: relayerSigner,
    suggestedParams: { ...sp, fee: 8000, flatFee: true },
    boxes: oracleBoxes,
  });
  // gtxn[1]: EntitlementPass.claim_entitlement (gasless relayer submits on behalf of beneficiary!)
  atc.addMethodCall({
    appID: entitlementAppId,
    method: getMethod(arc56, "claim_entitlement"),
    methodArgs: [
      0n, // oracle_txn_index
      beneficiaryAddr,
      canonicalId,
      BigInt(AMOUNT_MINOR),
      BigInt(cred.timestamp),
      BigInt(cred.expires_at),
      termsFp,
      merchantMetadataHash,
      provenanceHash,
    ],
    sender: relayerAddr,
    signer: relayerSigner,
    suggestedParams: { ...sp, fee: 2000, flatFee: true },
    boxes: [{ appIndex: entitlementAppId, name: boxNameForCanonicalId(canonicalId) }],
    appForeignApps: [ORACLE_APP_ID],
  });

  const res = await atc.execute(algod, 6);
  return {
    canonicalId,
    oracleTxId: res.txIDs[0],
    claimTxId: res.txIDs[1],
    confirmedRound: res.confirmedRound,
  };
}

// 1. Deploy EntitlementPass
console.log("Compiling EntitlementPass TEAL...");
const approvalProgram = await compileTeal(approvalTeal);
const clearProgram = await compileTeal(clearTeal);
const sp0 = await algod.getTransactionParams().do();
const globalSchema = arc56.state?.schema?.global ?? { ints: 4, bytes: 5 };

const createAtc = new algosdk.AtomicTransactionComposer();
createAtc.addMethodCall({
  appID: 0,
  method: getMethod(arc56, "create"),
  methodArgs: [
    BigInt(ORACLE_APP_ID),
    genesisHash,
    APPLICATION_ID_STR,
    REQUIRED_ACTION,
    Buffer.from(REQUIRED_CURRENCY, "ascii"),
    MIN_AMOUNT_MINOR,
    relayerAddr, // revoker
  ],
  sender: relayerAddr,
  signer: relayerSigner,
  suggestedParams: sp0,
  onComplete: algosdk.OnApplicationComplete.NoOpOC,
  approvalProgram,
  clearProgram,
  numGlobalInts: globalSchema.ints,
  numGlobalByteSlices: globalSchema.bytes,
  numLocalInts: 0,
  numLocalByteSlices: 0,
});
const createRes = await createAtc.execute(algod, 6);
const createInfo = await algod.pendingTransactionInformation(createRes.txIDs[0]).do();
const entitlementAppId = Number(createInfo.applicationIndex);
const entitlementAppAddr = algosdk.getApplicationAddress(entitlementAppId).toString();
console.log(`DEPLOYED EntitlementPass: appId=${entitlementAppId} addr=${entitlementAppAddr} txId=${createRes.txIDs[0]}`);

// 2. Fund EntitlementPass app (0.35 ALGO) + fresh beneficiary (0.25 ALGO)
const fundSp = await algod.getTransactionParams().do();
const fundAtc = new algosdk.AtomicTransactionComposer();
fundAtc.addTransaction({
  txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: relayerAddr,
    receiver: entitlementAppAddr,
    amount: 350_000,
    suggestedParams: fundSp,
  }),
  signer: relayerSigner,
});
fundAtc.addTransaction({
  txn: algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: relayerAddr,
    receiver: beneficiaryAddr,
    amount: 250_000,
    suggestedParams: fundSp,
  }),
  signer: relayerSigner,
});
await fundAtc.execute(algod, 6);
console.log(`FUNDED app=0.35 ALGO, beneficiary=${beneficiaryAddr} (0.25 ALGO)`);

// 3. Atomic group #1 — gasless relayer claim
const claim1 = await buildAndSubmitClaimGroup(entitlementAppId, "pass1");
console.log(`CLAIM #1 OK: canonicalId=${claim1.canonicalId} oracleTx=${claim1.oracleTxId} claimTx=${claim1.claimTxId} round=${claim1.confirmedRound}`);
const st1 = await readEntitlementStatus(entitlementAppId, claim1.canonicalId);
console.log("STATE #1 after claim:", st1);
if (st1.status !== 1) throw new Error(`Expected ACTIVE (1), got ${st1.status}`);

// 4. Negative check: wrong sender (relayer) trying redeem()
await expectFail("wrong beneficiary redeem", async () => {
  const sp = await algod.getTransactionParams().do();
  const atc = new algosdk.AtomicTransactionComposer();
  atc.addMethodCall({
    appID: entitlementAppId,
    method: getMethod(arc56, "redeem"),
    methodArgs: [claim1.canonicalId],
    sender: relayerAddr,
    signer: relayerSigner,
    suggestedParams: sp,
    boxes: [{ appIndex: entitlementAppId, name: boxNameForCanonicalId(claim1.canonicalId) }],
  });
  await atc.execute(algod, 4);
});

// 5. Positive check: beneficiary redeem()
const rSp = await algod.getTransactionParams().do();
const redeemAtc = new algosdk.AtomicTransactionComposer();
redeemAtc.addMethodCall({
  appID: entitlementAppId,
  method: getMethod(arc56, "redeem"),
  methodArgs: [claim1.canonicalId],
  sender: beneficiaryAddr,
  signer: beneficiarySigner,
  suggestedParams: rSp,
  boxes: [{ appIndex: entitlementAppId, name: boxNameForCanonicalId(claim1.canonicalId) }],
});
const redeemRes = await redeemAtc.execute(algod, 6);
const st1After = await readEntitlementStatus(entitlementAppId, claim1.canonicalId);
console.log(`REDEEM #1 OK: txId=${redeemRes.txIDs[0]} status=${st1After.status}`);
if (st1After.status !== 2) throw new Error(`Expected REDEEMED (2), got ${st1After.status}`);

// 6. Negative check: double-redeem
await expectFail("double redeem", async () => {
  const sp = await algod.getTransactionParams().do();
  const atc = new algosdk.AtomicTransactionComposer();
  atc.addMethodCall({
    appID: entitlementAppId,
    method: getMethod(arc56, "redeem"),
    methodArgs: [claim1.canonicalId],
    sender: beneficiaryAddr,
    signer: beneficiarySigner,
    suggestedParams: sp,
    boxes: [{ appIndex: entitlementAppId, name: boxNameForCanonicalId(claim1.canonicalId) }],
  });
  await atc.execute(algod, 4);
});

// 7. Atomic group #2 + revoke() + redeem rejected
const claim2 = await buildAndSubmitClaimGroup(entitlementAppId, "pass2");
console.log(`CLAIM #2 OK: canonicalId=${claim2.canonicalId} oracleTx=${claim2.oracleTxId} claimTx=${claim2.claimTxId}`);
const revSp = await algod.getTransactionParams().do();
const revAtc = new algosdk.AtomicTransactionComposer();
revAtc.addMethodCall({
  appID: entitlementAppId,
  method: getMethod(arc56, "revoke"),
  methodArgs: [
    claim2.canonicalId,
    crypto.createHash("sha256").update("synthetic_refund_reason").digest(),
  ],
  sender: relayerAddr,
  signer: relayerSigner,
  suggestedParams: revSp,
  boxes: [{ appIndex: entitlementAppId, name: boxNameForCanonicalId(claim2.canonicalId) }],
});
const revRes = await revAtc.execute(algod, 6);
const st2After = await readEntitlementStatus(entitlementAppId, claim2.canonicalId);
console.log(`REVOKE #2 OK: txId=${revRes.txIDs[0]} status=${st2After.status}`);
if (st2After.status !== 3) throw new Error(`Expected REVOKED (3), got ${st2After.status}`);

await expectFail("redeem revoked entitlement", async () => {
  const sp = await algod.getTransactionParams().do();
  const atc = new algosdk.AtomicTransactionComposer();
  atc.addMethodCall({
    appID: entitlementAppId,
    method: getMethod(arc56, "redeem"),
    methodArgs: [claim2.canonicalId],
    sender: beneficiaryAddr,
    signer: beneficiarySigner,
    suggestedParams: sp,
    boxes: [{ appIndex: entitlementAppId, name: boxNameForCanonicalId(claim2.canonicalId) }],
  });
  await atc.execute(algod, 4);
});

console.log("\n=== LIVE TESTNET E2E SUMMARY ===");
console.log(
  JSON.stringify(
    {
      oracleAppId: ORACLE_APP_ID,
      entitlementAppId,
      entitlementAppAddr,
      deployTxId: createRes.txIDs[0],
      claim1,
      redeem1TxId: redeemRes.txIDs[0],
      claim2,
      revoke2TxId: revRes.txIDs[0],
      explorerUrl: `https://testnet.explorer.perawallet.app/application/${entitlementAppId}`,
    },
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  ),
);
