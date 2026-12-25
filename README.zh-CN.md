# @eondeed/sdk

[English](README.md)

[EonDeed 恒契链](https://www.eondeed.com)的 TypeScript SDK。EonDeed 是登记仓单的区块链，每笔交易都带后量子签名：ML-DSA-44，长期仓单再加一个 SLH-DSA-SHA2-128s。

- 查询区块、交易、账户和仓单。
- 登记账户、转账，签发、转让和核销仓单。
- 仓单资料和附件不上链，加密后只有你指定的账户能打开。
- 网页和 Node.js 22 以上都能用。

> EonDeed 目前是测试网，测试币没有价值。这个包和它使用的后量子密码库 [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum) 都没有经过独立审计。

## 安装

```bash
npm install https://github.com/eondeed/sdk/releases/download/v0.1.0/eondeed-sdk-0.1.0.tgz
```

## 查询

```ts
import { createHttpApi, formatAmount } from "@eondeed/sdk";

const api = createHttpApi("https://api.eondeed.com");
const { height, totals } = await api.summary();
const { balance } = await api.account(address);
console.log(`第 ${height} 块，共 ${totals.txs} 笔交易，余额 ${formatAmount(balance)} RWC`);
```

金额一律是最小单位，1 RWC 等于 1,000,000 个最小单位。

## 发交易

```ts
import { Account, connect, encryptKeyfile, parseAmount } from "@eondeed/sdk";

const chain = connect("https://rpc.eondeed.com", { chainId: "eondeed-testnet-1" });

const me = Account.generate();
await saveFile(await encryptKeyfile(me, "my-account", password)); // 密钥只有这一份，丢了找不回来

// 在 https://www.eondeed.com/faucet 给 me.address 领测试币，再登记一次。
await chain.send(await chain.signRegister(me));

const tx = await chain.signPay(me, { to, amount: parseAmount("1.5rwc") });
await saveText(tx.raw);
const { height } = await chain.send(tx); // 等到上链
```

`sign` 开头的方法只签名，不发送。发送之前先把 `tx.raw` 存下来：断线或者程序重启之后，用 `chain.send(raw)` 把同一笔原样再发一次，节点最多只执行一次。重新签一笔则可能付两次。

`send` 失败时抛出 `TxError`：

| `code` | 发生了什么 | `canReplace` |
|---|---|---|
| `rejected` | 节点拒绝了它 | `true` |
| `dropped` | 节点收下后又移出了交易池 | 看情况 |
| `unconfirmed` | 节点收下了，还没有上链 | `false` |
| `unknown` | 没有明确的答复，不知道送到没有 | `false` |

`canReplace` 是 `true`，说明这笔交易不会再生效，可以另签一笔。是 `false`，就把原来那笔再发一次。

## 仓单

```ts
const { tx, assetId, pkg } = await chain.signIssue(me, {
  holder, // 已登记的账户
  retentionDays: 3650,
  document: { number: "WR-2026-000187", goods: "电解铜", weight_kg: 25000 },
  files: [{ name: "质检报告.pdf", data: pdf }], // 可以不给
});
await saveText(tx.raw);
await saveFile(pkg); // 没有它就无法证明资料
await chain.send(tx);
```

链上只有承诺。资料和附件在 `pkg` 里，发行人和持有人都能打开：

```ts
const { document, files } = await chain.openPackage(holderAccount, pkg); // 同时和链上核对
const shared = await chain.grantPackage(holderAccount, pkg, auditor); // 让另一个账户也能打开

await chain.send(await chain.signTransfer(holderAccount, { assetId, to }));
await chain.send(await chain.signRedeem(newHolderAccount, { assetId }));
```

- 资料里的数字必须是整数，小数写成字符串。
- 附件最多 20 个，单个不超过 20 MiB，合计不超过 50 MiB。
- 存证 3,650 天以上的仓单要多带一个 SLH-DSA 签名，SDK 会自动加上。
- 用 `grantPackage` 给出的权限收不回来。

## 密钥

密钥文件和 EonDeed 钱包是同一种格式，账户可以在两边互相搬：

```ts
const me = await decryptKeyfile(await readFile("my-account.key.json", "utf8"), password);
```

`account.exportSecrets()` 给出未加密的私钥，拿到它就等于拿到账户。

## 在网页里用

- 页面要用 https 或者 localhost 打开。加密用的是 WebCrypto，别的情况下浏览器不提供。
- 一次 SLH-DSA 签名要算半秒以上。登记账户、为长期仓单签名，最好放进 Web Worker。
- `rpc.eondeed.com` 和 `api.eondeed.com` 目前不接受其他网站的网页直接请求，先从服务器上调用，或者经过自己的代理。

## 错误

所有错误都是 `EonDeedError`，带固定的 `code`。`TxError`、`NodeError`（节点报的错）和 `ApiError`（查询接口报的错）都是它的子类。

| `code` | 含义 |
|---|---|
| `invalid_argument` | 参数不对，什么都没有签，也没有发 |
| `not_registered`、`already_registered` | 账户还没有登记公钥，或者已经登记过 |
| `fee_too_high` | 手续费超过 `maxFee`（默认 1 RWC，在 `connect` 里改） |
| `wrong_chain` | 节点或资料包属于另一条链 |
| `network` | 节点没有给出能用的答复 |
| `bad_answer` | 节点给的内容不可能是对的，例如公钥和地址对不上 |
| `wrong_password` | 口令不对，或者密钥文件被改动过 |
| `not_recipient`、`cannot_open` | 这个账户没有权限，或者资料包被改动过 |
| `document_mismatch` | 资料包完好，但不是上链的那一份 |
| `unsupported` | 没有 WebCrypto，或者资料包的格式比 SDK 新 |

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test
```

`test/vectors.json` 由链的 Go 实现生成。测试会核对 SDK 得出的每个字节都和它相同，该拒绝的也都拒绝。

## 许可证

[MIT](LICENSE)
