# @eondeed/sdk

**Fudan University · Distributed Systems (SOFT620028)**

**Student ID** 25263050046 · **Name** 陶莉

[中文](https://github.com/eondeed/sdk/blob/main/README.zh-CN.md) · [Quick start](https://docs.eondeed.com/en/quickstart/) · [SDK guide](https://docs.eondeed.com/en/sdk/) · [Block explorer](https://explorer.eondeed.com/)

[![npm install](https://img.shields.io/badge/npm-install-CB3837?logo=npm)](https://github.com/eondeed/sdk/releases/tag/v0.1.1)
[![GitHub release](https://img.shields.io/github/v/release/eondeed/sdk?label=release)](https://github.com/eondeed/sdk/releases/latest)
[![CI](https://github.com/eondeed/sdk/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/eondeed/sdk/actions/workflows/ci.yml)
[![Node.js ≥22](https://img.shields.io/badge/Node.js-%E2%89%A522-3C873A)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-3178C6)](https://github.com/eondeed/sdk/blob/main/src/index.ts)
[![MIT](https://img.shields.io/badge/license-MIT-3868AB)](https://github.com/eondeed/sdk/blob/main/LICENSE)
[![SDK docs](https://img.shields.io/badge/docs-SDK-132337)](https://docs.eondeed.com/en/sdk/)

Use this TypeScript SDK to query [EonDeed](https://www.eondeed.com/), a test network for warehouse receipts. Register accounts, send payments and manage receipts from issuance to redemption. The SDK signs transactions locally and encrypts documents and attachments for the recipients you choose.

> Test coins have no monetary value. Use fictional data and separate test accounts. The SDK and its [post-quantum dependency](https://github.com/paulmillr/noble-post-quantum) have not undergone an independent audit for this project.

## Install

Use Node.js 22 or later and ES modules. The [GitHub release](https://github.com/eondeed/sdk/releases/tag/v0.1.1) is available now. While npm registry publication is pending, install the release in a new directory.

```sh
npm install https://github.com/eondeed/sdk/releases/download/v0.1.1/eondeed-sdk-0.1.1.tgz
```

## Read the latest block height

Save this as `query.mjs` and run `node query.mjs`. You don't need an account or any test coins.

```js
import { createHttpApi } from "@eondeed/sdk";

const api = createHttpApi("https://api.eondeed.com");
const { chain_id, height, indexed, totals } = await api.summary();
console.log({ chain_id, height, indexed, transactions: totals.txs });
```

Look for `eondeed-testnet-1`. The node's latest block is `height`. The explorer has processed transactions through `indexed`, which can lag behind.

## Send a payment and transfer a warehouse receipt

Save the next script as `demo.mjs`. It creates two encrypted wallet files, then signs and sends six test transactions. Run it in a private directory and keep the files together to resume after a network interruption.

1. Set `DEMO_PASSWORD` to a strong test password using your local secret manager. Keep a backup of the password and the encrypted files. Never commit them.
2. Run `node demo.mjs init` once. Copy the **issuer** address to the [faucet](https://www.eondeed.com/faucet) and wait for funding. The issuer pays the buyer 1.5 RWC to cover registration and transaction fees.
3. Run `node demo.mjs run`. Each confirmed transaction prints its block height and ID. Search the [explorer](https://explorer.eondeed.com/) for those IDs. The final line, `redeemed true`, confirms the buyer holds the redeemed receipt.

```js
import { readFile, writeFile } from "node:fs/promises";
import { Account, connect, decryptKeyfile, encryptKeyfile, formatAmount, parseAmount } from "@eondeed/sdk";

const password = process.env.DEMO_PASSWORD;
if (!password) throw new Error("Set DEMO_PASSWORD first");
const save = (file, data) => writeFile(file, JSON.stringify(data), { mode: 0o600, flag: "wx" });
const load = async file => JSON.parse(await readFile(file, "utf8"));

if (process.argv[2] === "init") {
  for (const name of ["issuer", "buyer"]) {
    const account = Account.generate();
    await save(name + ".key.json", await encryptKeyfile(account, name, password));
    console.log(name, account.address);
  }
} else if (process.argv[2] === "run") {
  const chain = connect("https://rpc.eondeed.com", { chainId: "eondeed-testnet-1" });
  const { chain_id } = await chain.info();
  const issuer = await decryptKeyfile(await load("issuer.key.json"), password);
  const buyer = await decryptKeyfile(await load("buyer.key.json"), password);
  const { balance } = await chain.node.account(issuer.address);
  console.log(chain_id, "issuer", formatAmount(balance), "RWC");
  if (balance === "0") throw new Error("Fund the issuer first");

  async function submit(name, prepare) {
    const file = name + ".json";
    let record;
    try {
      record = await load(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const { tx, pkg } = await prepare();
      record = { raw: tx.raw, pkg };
      await save(file, record);
    }
    const receipt = await chain.send(record.raw);
    console.log(name, receipt.status, receipt.height, receipt.txid);
    return record.pkg;
  }

  await submit("register-issuer", async () => ({ tx: await chain.signRegister(issuer) }));
  await submit("payment", async () => ({
    tx: await chain.signPay(issuer, { to: buyer.address, amount: parseAmount("1.5rwc") }),
  }));
  await submit("register-buyer", async () => ({ tx: await chain.signRegister(buyer) }));
  const pkg = await submit("issue", () => chain.signIssue(issuer, {
    holder: issuer.address, retentionDays: 3650,
    document: { number: "WR-001", goods: "Copper", weight_kg: 25000 },
    files: [{ name: "inspection.txt", data: new TextEncoder().encode("Demo inspection") }],
  }));
  const assetId = pkg.asset_id;
  const shared = await chain.grantPackage(issuer, pkg, buyer.address);
  const { document } = await chain.openPackage(buyer, shared);
  console.log(assetId, document.number);
  await submit("transfer", async () => ({
    tx: await chain.signTransfer(issuer, { assetId, to: buyer.address }),
  }));
  await submit("redeem", async () => ({ tx: await chain.signRedeem(buyer, { assetId }) }));
  const asset = await chain.node.asset(assetId);
  console.log(asset.status, asset.holder === buyer.address);
} else {
  throw new Error("Use node demo.mjs init or node demo.mjs run");
}
```

The wallet and the SDK share the same key file format. `account.exportSecrets()` exposes the raw private keys. Anyone with those keys controls the account.

### What the example saves

- A `sign…` method only signs. Each call to `submit` saves the signed transaction before sending it. The SDK uses integer units. `parseAmount("1.5rwc")` returns `1500000n` and `formatAmount` converts it back to RWC.
- `issue.json` also holds the encrypted package. Only a commitment to its contents is recorded on-chain. Keep the original package to prove which files were used. `openPackage` checks it against that commitment.
- The issuer and initial holder can read the package. `grantPackage` returns an additional copy the buyer can open. In an application, deliver that copy separately. A transfer changes ownership. It does not grant document access or revoke earlier access.
- Use integer values in the document and strings for decimals. Up to 20 attachments are allowed, with limits of 20 MiB per file and 50 MiB total.
- Transactions use ML-DSA-44. The SDK adds SLH-DSA-SHA2-128s for long-lived receipts. The testnet threshold is 3,650 days, inclusive. For other networks check `params.dual_sig_min_days` from `chain.info()`.

### Recover from an interrupted submission

Run `node demo.mjs run` again in the same directory. The script reads the original bytes and calls `chain.send(record.raw)`. The chain executes each transaction at most once. Signing a fresh payment can pay twice. Keep the files for a single run together and use a different directory for a new demo.

If sending throws a `TxError`, check `canReplace`. Only `true` means the transaction can no longer take effect and a replacement is safe.

| Code | Meaning | `canReplace` |
|---|---|---|
| `rejected` | The node refused the transaction. | `true` |
| `dropped` | The node removed it from the pool. | Check the error |
| `unconfirmed` | Confirmation timed out. | `false` |
| `unknown` | The node may have received it. | `false` |

## Browser use

Use HTTPS or localhost for WebCrypto. The public API and RPC endpoints restrict cross-origin requests. Route requests from third-party sites through your server and keep signing in the browser. Registering an account or signing a long-lived receipt can take more than half a second. A Web Worker keeps the page responsive.

## Other errors

SDK errors extend `EonDeedError`. Check `code` for the category. `NodeError` includes the node's `rpcCode`, while `ApiError` includes the query API's HTTP `status`.

| Code | Meaning |
|---|---|
| `invalid_argument` | Check inputs before signing or sending. |
| `not_registered`, `already_registered` | The account needs to register or has already registered. |
| `fee_too_high` | The fee exceeds `maxFee` in `connect` (default 1 RWC). |
| `wrong_chain` | The node or document package belongs to another chain. |
| `network`, `offline` | No usable response from the node or query API. |
| `bad_answer` | The response is inconsistent, for example an address does not match its keys. |
| `wrong_password` | The password is incorrect or the key file has changed. |
| `not_recipient`, `cannot_open` | Access is missing or package verification failed. |
| `document_mismatch` | The package differs from the on-chain commitment. |
| `unsupported` | WebCrypto is unavailable or the package format is too new. |

## Development

Use pnpm 10.28.0 in a checkout of [eondeed/sdk](https://github.com/eondeed/sdk). The Go implementation generates `test/vectors.json`. Tests compare the encoded bytes and verify that both implementations reject invalid inputs.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm pack
```

`pnpm pack` builds JavaScript and type declarations, then creates a local archive. CI tests Node.js 22 and 24. Pushing a matching version tag also creates a GitHub release. npm publication is a separate step.

## License

[MIT](https://github.com/eondeed/sdk/blob/main/LICENSE)
