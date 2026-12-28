# `@algopayoracle/oracle-sdk` (v2.3.0)

Open-source TypeScript SDK for verifying external payments (**Razorpay**, **Stripe**, **x402**) and signing/verifying **APC-2** authorizations and **StatusReceipt** chains for Algorand (`AlgoPayOracleV2`).

> **Note:** On npm, the latest published release may still be `1.0.6`. Install **`v2.3.0`** from GitHub Releases until the next npm publish:
>
> ```bash
> npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.3/algopayoracle-oracle-sdk-2.3.0.tgz
> ```

## Subpath Exports

| Import | Purpose |
| :--- | :--- |
| `@algopayoracle/oracle-sdk` | `AlgoPayClient`, signers (`FalconOracleSigner`, `HybridOracleSigner`, `LocalMnemonicSigner`), `ProofVerifier`, `signPaymentCredential`, `hashAuthorizationContextHex`, `signStatusReceipt`, `verifyEvidenceBundle` |
| `@algopayoracle/oracle-sdk/adapters` | `RazorpayAdapter`, `StripeAdapter`, `GenericHmacAdapter`, `StatusLookupAdapter`, `OrderCreator` |
| `@algopayoracle/oracle-sdk/adapters/x402` | `X402FacilitatorClient`, `isSettlementPendingResponse`, `parseX402SettlementResult` |
| `@algopayoracle/oracle-sdk/stores` | `InMemoryOrderStore`, `RedisOrderStore`, `PostgresOrderStore`, `createOrderStore` |
| `@algopayoracle/oracle-sdk/verify` | Browser/edge verification helpers (no Node built-ins, no `algosdk`) |

## Quick Example (Offline, No Keys Required)

```js
import crypto from "node:crypto";
import {
  FalconOracleSigner,
  ProofVerifier,
  signPaymentCredential,
  getKnownGenesisHashBytes,
} from "@algopayoracle/oracle-sdk";
import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";

const secret = "demo_webhook_secret";
const body = JSON.stringify({
  event: "payment.captured",
  payload: { payment: { entity: { id: "pay_demo1", amount: 5000, currency: "INR", status: "captured" } } },
});
const headers = {
  "x-razorpay-signature": crypto.createHmac("sha256", secret).update(body).digest("hex"),
};

const razorpay = new RazorpayAdapter({ keySecret: secret });
const parsed = razorpay.parseWebhook(body, headers);
if (!parsed.ok) throw new Error(parsed.reason);

const oracle = FalconOracleSigner.fromSeed();
const credential = await signPaymentCredential(oracle, parsed.event, {
  genesisHash: getKnownGenesisHashBytes("testnet"),
  appId: 782200127,
  network: "testnet",
  ttlSecs: 300,
});

const verifier = new ProofVerifier({ network: "testnet" });
console.log(verifier.verifyOffchain(credential, { expectedOraclePublicKey: oracle.publicKey }));
```

## Submitting to Your Own Oracle Contract

You must register your oracle signing key with **your own** `AlgoPayOracleV2` deployment (admin wallet actions happen via Pera/Defly/Lute in the Dashboard UI — not via `addOracle`/`removeOracle` SDK methods).

```js
import algosdk from "algosdk";
import { AlgoPayClient, FalconOracleSigner } from "@algopayoracle/oracle-sdk";

const feeAccount = algosdk.mnemonicToSecretKey(process.env.FEE_PAYER_MNEMONIC);
const client = new AlgoPayClient({
  signer: FalconOracleSigner.fromSeed(Buffer.from(process.env.ORACLE_FALCON_SEED_HEX, "hex")),
  feePayer: {
    addr: feeAccount.addr.toString(),
    transactionSigner: algosdk.makeBasicAccountTransactionSigner(feeAccount),
  },
  network: "testnet",
  appId: Number(process.env.ALGO_APP_ID),
});

const { txId } = await client.verifyAndCommit(parsed.event);
```

## CLI Commands

- `npx algopay quickstart` — Connects to `ALGO_APP_ID` using `FEE_PAYER_MNEMONIC`, generates a sample Falcon-1024 key ID, and prints the contract's `total_verified` counter.
- `npx algopay verify-bundle <file> --expected-pubkey <hex|b64> [--on-chain --expected-app-id <id>]` — Fails closed unless `--expected-pubkey` is provided (pass `--allow-untrusted-self-key` strictly for local debugging).
- `npx algopay test` — Runs the SDK Vitest suite.

## License

MIT
