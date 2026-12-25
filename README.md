# @eondeed/sdk

[中文](README.zh-CN.md)

TypeScript SDK for [EonDeed](https://www.eondeed.com), a blockchain for warehouse receipts. Every transaction carries post-quantum signatures: ML-DSA-44, plus SLH-DSA-SHA2-128s for long-lived receipts.

- Query blocks, transactions, accounts and receipts.
- Register accounts, make payments, and issue, transfer and redeem receipts.
- Keep documents and attachments off-chain, encrypted for the accounts you choose.
- Works in browsers and in Node.js 22 or later.

> EonDeed is a test network and its coins have no value. Neither this package nor [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum), which does the post-quantum math, has been independently audited.

## Install

```bash
npm install https://github.com/eondeed/sdk/releases/download/v0.1.0/eondeed-sdk-0.1.0.tgz
```

## Query

```ts
import { createHttpApi, formatAmount } from "@eondeed/sdk";

const api = createHttpApi("https://api.eondeed.com");
const { height, totals } = await api.summary();
const { balance } = await api.account(address);
console.log(`block ${height}, ${totals.txs} transactions, balance ${formatAmount(balance)} RWC`);
```

Amounts are in the smallest unit: 1 RWC is 1,000,000 units.

## Send a transaction

```ts
import { Account, connect, encryptKeyfile, parseAmount } from "@eondeed/sdk";

const chain = connect("https://rpc.eondeed.com", { chainId: "eondeed-testnet-1" });

const me = Account.generate();
await saveFile(await encryptKeyfile(me, "my-account", password)); // the only copy of your keys

// Get test coins for me.address at https://www.eondeed.com/faucet, then register once.
await chain.send(await chain.signRegister(me));

const tx = await chain.signPay(me, { to, amount: parseAmount("1.5rwc") });
await saveText(tx.raw);
const { height } = await chain.send(tx); // waits until it is in a block
```

The `sign…` methods only sign. Save `tx.raw` before sending. If the connection drops or your program restarts, call `chain.send(raw)` with the same bytes: a node executes them at most once. Signing the payment again could pay twice.

When `send` fails it throws a `TxError`:

| `code` | What happened | `canReplace` |
|---|---|---|
| `rejected` | The node refused it. | `true` |
| `dropped` | The node accepted it, then removed it from its pool. | depends |
| `unconfirmed` | The node accepted it, but it is not in a block yet. | `false` |
| `unknown` | No clear answer. It may or may not have arrived. | `false` |

If `canReplace` is `true`, the transaction can never take effect and you can sign another one. If it is `false`, send the same transaction again.

## Receipts

```ts
const { tx, assetId, pkg } = await chain.signIssue(me, {
  holder, // a registered account
  retentionDays: 3650,
  document: { number: "WR-2026-000187", goods: "Copper cathode", weight_kg: 25000 },
  files: [{ name: "inspection.pdf", data: pdf }], // optional
});
await saveText(tx.raw);
await saveFile(pkg); // the document can't be proven without it
await chain.send(tx);
```

Only a commitment goes on-chain. The document and attachments are in `pkg`, which the issuer and the holder can open:

```ts
const { document, files } = await chain.openPackage(holderAccount, pkg); // also checks it against the chain
const shared = await chain.grantPackage(holderAccount, pkg, auditor); // lets one more account open it

await chain.send(await chain.signTransfer(holderAccount, { assetId, to }));
await chain.send(await chain.signRedeem(newHolderAccount, { assetId }));
```

- Numbers in a document must be integers. Write decimals as strings.
- A receipt can have up to 20 attachments, 20 MiB each and 50 MiB in total.
- Receipts kept for 3,650 days or longer need a second signature (SLH-DSA). The SDK adds it.
- Access given with `grantPackage` can't be taken back.

## Keys

Key files use the same format as EonDeed Wallet, so an account can move between the two:

```ts
const me = await decryptKeyfile(await readFile("my-account.key.json", "utf8"), password);
```

`account.exportSecrets()` returns the raw keys. Anyone who has them controls the account.

## In the browser

- Serve the page over https or from localhost. Encryption uses WebCrypto, which is not available otherwise.
- An SLH-DSA signature takes about half a second or more. Registering an account and signing for long-lived receipts are best done in a Web Worker.
- `rpc.eondeed.com` and `api.eondeed.com` don't accept requests from other websites yet. For now, call them from a server or through your own proxy.

## Errors

Every error is an `EonDeedError` with a fixed `code`. `TxError`, `NodeError` (an error reported by the node) and `ApiError` (an error from the query API) extend it.

| `code` | Meaning |
|---|---|
| `invalid_argument` | An argument is wrong. Nothing was signed or sent. |
| `not_registered`, `already_registered` | The account's public keys are not on-chain yet, or already are. |
| `fee_too_high` | The fee is above `maxFee` (1 RWC unless you change it in `connect`). |
| `wrong_chain` | The node or the package belongs to another chain. |
| `network` | No usable answer from the node. |
| `bad_answer` | The node sent something that can't be right, such as keys that don't match an address. |
| `wrong_password` | Wrong password, or the key file was modified. |
| `not_recipient`, `cannot_open` | The account may not open the package, or the package was modified. |
| `document_mismatch` | The package is intact, but it is not the one recorded on-chain. |
| `unsupported` | WebCrypto is not available, or the package has a newer format. |

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
```

`test/vectors.json` comes from the chain's Go implementation. The tests check that the SDK produces the same bytes and rejects the same inputs.

## License

[MIT](LICENSE)
