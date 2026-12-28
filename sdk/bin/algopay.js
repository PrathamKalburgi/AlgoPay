#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(__dirname, "..");
const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

const cmd = process.argv[2];

async function runQuickstart() {
  const appId = Number(process.env.ALGO_APP_ID);
  if (!Number.isSafeInteger(appId) || appId <= 0) {
    console.error("ALGO_APP_ID must be set to a deployed AlgoPayOracleV2 App ID (anchor mode was removed in v2).");
    process.exit(1);
  }
  const feePayerMnemonic = process.env.FEE_PAYER_MNEMONIC || process.env.ORACLE_MNEMONIC;
  if (!feePayerMnemonic) {
    console.error("FEE_PAYER_MNEMONIC (or ORACLE_MNEMONIC for local dev) is required.");
    process.exit(1);
  }

  const algosdk = (await import("algosdk")).default;
  const { AlgoPayClient, FalconOracleSigner } = await import("../dist/index.js");

  const feeAccount = algosdk.mnemonicToSecretKey(feePayerMnemonic);
  const signer = FalconOracleSigner.fromSeed();
  const network = process.env.ALGO_NETWORK || "testnet";

  const client = new AlgoPayClient({
    signer,
    feePayer: {
      addr: feeAccount.addr.toString(),
      transactionSigner: algosdk.makeBasicAccountTransactionSigner(feeAccount),
    },
    network,
    appId,
  });

  console.log(`AlgoPay Oracle SDK v${pkg.version} — quickstart (${network}, appId=${appId})`);
  console.log(`Generated Falcon-1024 oracle key_id (register on-chain before committing):`);
  console.log(`  ${Buffer.from(signer.keyId).toString("base64")}`);
  const stats = await client.getStats();
  console.log(`Current total_verified on-chain: ${stats}`);
}

async function runVerifyBundle(args) {
  const filePath = args[0];
  if (!filePath || filePath.startsWith("--")) {
    console.error(
      "Usage: algopay verify-bundle <file> --expected-pubkey <hex|b64> [--on-chain --expected-app-id <id>] [--network <net>] [--allow-compensating] [--allow-untrusted-self-key]",
    );
    process.exit(1);
  }

  let onChain = false;
  let allowCompensating = false;
  let allowUntrustedSelfKey = false;
  let expectedPubkeyArg;
  let expectedAppIdArg;
  let networkArg;

  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--on-chain") {
      onChain = true;
    } else if (flag === "--allow-compensating") {
      allowCompensating = true;
    } else if (flag === "--allow-untrusted-self-key") {
      allowUntrustedSelfKey = true;
    } else if (flag === "--expected-pubkey") {
      if (!args[i + 1]) {
        console.error("INVALID: --expected-pubkey requires a value");
        process.exit(1);
      }
      expectedPubkeyArg = args[++i];
    } else if (flag === "--expected-app-id") {
      if (!args[i + 1]) {
        console.error("INVALID: --expected-app-id requires a value");
        process.exit(1);
      }
      expectedAppIdArg = Number(args[++i]);
    } else if (flag === "--network") {
      if (!args[i + 1]) {
        console.error("INVALID: --network requires a value");
        process.exit(1);
      }
      networkArg = args[++i];
    } else {
      console.error(`INVALID: unknown flag "${flag}"`);
      process.exit(1);
    }
  }

  let bundle;
  try {
    bundle = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    console.error(
      `INVALID: failed to read bundle JSON (${err instanceof Error ? err.message : String(err)})`,
    );
    process.exit(1);
  }

  const {
    ProofVerifier,
    base64ToBytes,
    createFailoverClients,
    hexToBytes,
    verifyEvidenceBundle,
  } = await import("../dist/index.js");

  let expectedOraclePublicKey;
  if (expectedPubkeyArg) {
    try {
      expectedOraclePublicKey =
        /^[0-9a-f]+$/i.test(expectedPubkeyArg) && expectedPubkeyArg.length % 2 === 0
          ? hexToBytes(expectedPubkeyArg)
          : base64ToBytes(expectedPubkeyArg);
    } catch (err) {
      console.error(
        `INVALID: bad --expected-pubkey (${err instanceof Error ? err.message : String(err)})`,
      );
      process.exit(1);
    }
  }

  const result = verifyEvidenceBundle(bundle, {
    expectedOraclePublicKey,
    expectedAppId: expectedAppIdArg,
    allowUntrustedSelfKey,
    allowCompensating,
  });

  let onChainValid = null;
  let onChainReason;
  if (onChain) {
    if (!bundle?.tx_id) {
      onChainValid = false;
      onChainReason = "bundle.tx_id is missing for --on-chain verification";
    } else {
      const appId = expectedAppIdArg ?? (allowUntrustedSelfKey ? bundle.app_id : undefined);
      if (!Number.isSafeInteger(appId) || appId <= 0) {
        onChainValid = false;
        onChainReason =
          "--expected-app-id <id> is required for --on-chain verification (fail-closed)";
      } else {
        const network = networkArg ?? (allowUntrustedSelfKey ? bundle.network : undefined) ?? "testnet";
        const { indexer } = createFailoverClients(network);
        const verifier = new ProofVerifier({ indexer, network });
        const oc = await verifier.verifyOnChain(bundle.tx_id, {
          expectedAppId: appId,
          allowCompensating,
        });
        if (!oc.valid) {
          onChainValid = false;
          onChainReason = oc.reason;
        } else if (oc.event && oc.event.canonical_id !== bundle.canonical_id) {
          onChainValid = false;
          onChainReason = `on-chain canonical_id "${oc.event.canonical_id}" does not match bundle "${bundle.canonical_id}"`;
        } else if (
          oc.event &&
          bundle.apc2 &&
          typeof bundle.apc2.metadata_hash === "string" &&
          Buffer.from(oc.event.metadata_hash).toString("base64") !== bundle.apc2.metadata_hash
        ) {
          onChainValid = false;
          onChainReason = "on-chain metadata_hash does not match bundle.apc2.metadata_hash";
        } else {
          onChainValid = true;
        }
      }
    }
  }

  const overallValid = result.valid && (onChainValid === null || onChainValid);
  console.log(overallValid ? "VALID" : "INVALID");
  console.log(`  case_id:          ${bundle?.case_id ?? "(missing)"}`);
  console.log(`  canonical_id:     ${bundle?.canonical_id ?? "(missing)"}`);
  console.log(`  chain_valid:      ${result.chain_valid}`);
  console.log(`  projection_valid: ${result.projection_valid}`);
  console.log(`  snapshots_valid:  ${result.snapshots_valid}`);
  console.log(`  apc2_valid:       ${result.apc2_valid === null ? "n/a" : result.apc2_valid}`);
  if (onChainValid !== null) {
    console.log(`  on_chain_valid:   ${onChainValid}`);
  }
  if (result.head_digest_hex) {
    console.log(`  head_digest_hex:  ${result.head_digest_hex}`);
  }
  if (result.warnings?.length) {
    for (const w of result.warnings) console.log(`  warning: ${w}`);
  }
  if (!overallValid) {
    console.error(`  reason: ${result.reason ?? onChainReason ?? "verification failed"}`);
    process.exit(1);
  }
}

switch (cmd) {
  case "quickstart":
    await runQuickstart();
    break;

  case "verify-bundle":
    await runVerifyBundle(process.argv.slice(3));
    break;

  case "test": {
    console.log("\nRunning AlgoPay Oracle SDK vitest suite...\n");
    const result = spawnSync("npx", ["vitest", "run"], {
      stdio: "inherit",
      cwd: packageRoot,
      shell: true,
    });
    process.exit(result.status ?? 0);
  }

  case "help":
  default:
    if (cmd && cmd !== "help") {
      console.error(`\nUnknown command: algopay ${cmd}`);
    }
    console.log(`
AlgoPay Oracle SDK v${pkg.version}

Post-quantum programmable payment attestations (APC-2) for Algorand.

Commands:

  algopay quickstart
      Connect to a deployed AlgoPayOracleV2 contract (requires ALGO_APP_ID)

  algopay verify-bundle <file> --expected-pubkey <hex|b64> [--on-chain --expected-app-id <id>] [--network <net>] [--allow-compensating] [--allow-untrusted-self-key]
      Verify an off-chain EvidenceBundle JSON (fails closed without --expected-pubkey; pass --allow-untrusted-self-key only for local debugging)

  algopay test
      Run the SDK vitest unit test suite

  algopay help
      Show this help menu

Quick Start (PowerShell):
  $env:ALGO_APP_ID="482910482"
  $env:FEE_PAYER_MNEMONIC="your 25 words"
  npx algopay quickstart
`);
    if (cmd && cmd !== "help") process.exit(1);
}
