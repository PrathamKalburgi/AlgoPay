# AlgoPay

**Let your Algorand contract act on a Razorpay, Stripe or x402 payment.**

AlgoPay is an open-source toolkit you run yourself. It checks that a payment notification is genuine, signs an authorization with your key, and records it through an oracle contract that your app contract can check before granting access.

```
Customer pays → your backend verifies the webhook → signs → oracle contract → your app contract grants access
```

> **Status:** developer preview on Algorand TestNet. Not audited for MainNet use.

[Website and docs](https://algopay-oracle.vercel.app/) · [Example contract](examples/entitlement-pass/README.md)

## Try it locally (no accounts or keys)

You need Node 20 or newer.

```bash
git clone https://github.com/PrathamKalburgi/AlgoPay
cd AlgoPay
npm install
npm run build
DEMO_MODE=true node backend/dist/server.js
```

In Windows PowerShell, replace the last line with `$env:DEMO_MODE="true"; node backend/dist/server.js`.

In a second terminal:

```bash
npm run dev --workspace=frontend
```

Open http://localhost:5173/#/demo. The sandbox simulates payments; nothing is charged and nothing is sent to the chain.

## Use the SDK

```bash
npm install https://github.com/PrathamKalburgi/AlgoPay/releases/download/v2.3/algopayoracle-oracle-sdk-2.3.0.tgz
```

Save this as `first.mjs` and run `node first.mjs`. It uses a fake Razorpay webhook, so it needs no network.

```js
import crypto from "node:crypto";
import {
  FalconOracleSigner,
  ProofVerifier,
  signPaymentCredential,
  getKnownGenesisHashBytes,
} from "@algopayoracle/oracle-sdk";
import { RazorpayAdapter } from "@algopayoracle/oracle-sdk/adapters";

// A fake webhook, signed locally
const secret = "demo_webhook_secret";
const body = JSON.stringify({
  event: "payment.captured",
  payload: { payment: { entity: { id: "pay_demo1", amount: 5000, currency: "INR", status: "captured" } } },
});
const headers = { "x-razorpay-signature": crypto.createHmac("sha256", secret).update(body).digest("hex") };

// 1. Check the webhook came from the provider
const razorpay = new RazorpayAdapter({ keySecret: secret });
const parsed = razorpay.parseWebhook(body, headers);
if (!parsed.ok) throw new Error(parsed.reason);

// 2. Sign an authorization with your oracle key
const oracle = FalconOracleSigner.fromSeed(); // random key; load a saved seed in real use
const credential = await signPaymentCredential(oracle, parsed.event, {
  genesisHash: getKnownGenesisHashBytes("testnet"),
  appId: 782200127,
  network: "testnet",
  ttlSecs: 300,
});

// 3. Anyone with your public key can check it
const verifier = new ProofVerifier({ network: "testnet" });
const check = verifier.verifyOffchain(credential, { expectedOraclePublicKey: oracle.publicKey });
console.log(credential.canonical_id, check.valid); // razorpay:pay_demo1 true
```

## Put it on TestNet

You need your own oracle contract, because only a contract's admin can register signing keys. `#782200127` below is our demo instance.

First create your signing key. Save this as `keys.mjs`, run it once, and keep the seed secret.

```js
import crypto from "node:crypto";
import { FalconOracleSigner } from "@algopayoracle/oracle-sdk";

const seed = crypto.randomBytes(32);
const oracle = FalconOracleSigner.fromSeed(seed);
console.log("ORACLE_FALCON_SEED_HEX=" + seed.toString("hex"));
console.log("Public key: " + Buffer.from(oracle.publicKey).toString("base64"));
```

Then deploy:

1. Run the app locally and open **Dashboard → Deploy & Oracle Admin**. Connect a TestNet wallet (Pera, Defly or Lute).
2. Deploy `AlgoPayOracleV2`, then fund it.
3. Set a payment policy for your currency and action.
4. Register the public key printed by `keys.mjs` (`add_oracle`).
5. Point your backend at it with `ALGO_APP_ID`, `FEE_PAYER_MNEMONIC` and `ORACLE_FALCON_SEED_HEX`. See [`backend/.env.example`](backend/.env.example).

Then submit payments from your backend. This continues `first.mjs` above (add the two imports at the top of the file):

```js
import algosdk from "algosdk";
import { AlgoPayClient } from "@algopayoracle/oracle-sdk";

// The wallet that pays transaction fees
const account = algosdk.mnemonicToSecretKey(process.env.FEE_PAYER_MNEMONIC);

const client = new AlgoPayClient({
  signer: FalconOracleSigner.fromSeed(Buffer.from(process.env.ORACLE_FALCON_SEED_HEX, "hex")),
  feePayer: {
    addr: account.addr.toString(),
    transactionSigner: algosdk.makeBasicAccountTransactionSigner(account),
  },
  network: "testnet",
  appId: Number(process.env.ALGO_APP_ID), // your oracle contract
});

const { txId } = await client.verifyAndCommit(parsed.event);
console.log(txId);
```

## Grant access in your own contract

The oracle contract checks the signature, key status, expiry, amount limits and replay. It does **not** know which app or buyer a payment was for.

To bind those, your backend hashes the app ID, buyer, action and price into the authorization (`metadata_hash`), and your contract rebuilds the same hash before granting anything. [`EntitlementPass`](examples/entitlement-pass/README.md) is a complete example: a single-use, revocable pass that only the buyer can redeem (live demo instance: [`#782329563`](https://testnet.explorer.perawallet.app/application/782329563)).

Set prices on your server. Never take the amount from the buyer's request.

## Payment sources

| Source | What the SDK does | Verification status |
| :--- | :--- | :--- |
| Razorpay | Webhook check, order creation, status lookup | Live TestNet end-to-end pending |
| x402 | Facilitator `/verify` and `/settle` | Tested against mock HTTP only |
| Stripe | Webhook check, status lookup | Not verified on TestNet |
| Custom | `GenericHmacAdapter` for any HMAC webhook | Yours to verify |

None is verified in production.

## How it works

| Term | Meaning |
| :--- | :--- |
| APC-2 | The signed payment authorization |
| `AuthorizationContextV1` | The fixed layout used to hash app, buyer, action and amount |
| `StatusReceipt` | A signed, chained log of payment and delivery status, kept off-chain |
| `AlgoPayOracleV2` | The contract that checks authorizations and blocks reuse |

Signatures use Falcon-1024 (post-quantum) by default, with Ed25519 and hybrid options.

An on-chain record proves that your oracle key asserted a payment. It does not prove that money moved.

## More

- [Why there are status receipts and recovery](docs/why-evidence-and-recovery.md)
- [MainNet migration runbook](docs/runbooks/mainnet-pq-admin-migration.md)
- [ML-DSA staging decision](docs/adr/001-2027-mldsa-chunked-staging.md)

## License

[MIT](LICENSE)
