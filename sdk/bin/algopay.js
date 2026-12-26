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

switch (cmd) {
  case "quickstart":
    await runQuickstart();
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
