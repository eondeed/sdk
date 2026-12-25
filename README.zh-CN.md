# @eondeed/sdk

**复旦大学 · 分布式系统（SOFT620028）**

**学号** 25263050046 · **姓名** 陶莉

[English](https://github.com/eondeed/sdk/blob/main/README.md) · [快速开始](https://docs.eondeed.com/zh/quickstart/) · [SDK 指南](https://docs.eondeed.com/zh/sdk/) · [区块浏览器](https://explorer.eondeed.com/)

[![npm install](https://img.shields.io/badge/npm-install-CB3837?logo=npm)](https://github.com/eondeed/sdk/releases/tag/v0.1.1)
[![GitHub release](https://img.shields.io/github/v/release/eondeed/sdk?label=release)](https://github.com/eondeed/sdk/releases/latest)
[![CI](https://github.com/eondeed/sdk/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/eondeed/sdk/actions/workflows/ci.yml)
[![Node.js ≥22](https://img.shields.io/badge/Node.js-%E2%89%A522-3C873A)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-types%20included-3178C6)](https://github.com/eondeed/sdk/blob/main/src/index.ts)
[![MIT](https://img.shields.io/badge/license-MIT-3868AB)](https://github.com/eondeed/sdk/blob/main/LICENSE)
[![SDK docs](https://img.shields.io/badge/docs-SDK-132337)](https://docs.eondeed.com/zh/sdk/)

用这个 TypeScript SDK 查询[恒契链](https://www.eondeed.com/)上的区块、交易、账户和仓单。你可以登记账户、转账，或签发、转让和核销仓单。SDK 在本地签名，并为指定的接收人加密仓单资料和附件。

> 恒契链目前是测试网，测试币没有实际价值。请用虚构资料和专用测试账户。本项目尚未对 SDK 和所用的[后量子密码库](https://github.com/paulmillr/noble-post-quantum)进行独立审计。

## 安装

使用 Node.js 22 或更高版本，按 ES 模块方式运行示例。SDK 正在等待发布到 npm 仓库。当前请在新目录中用 npm 安装 [GitHub 发布包](https://github.com/eondeed/sdk/releases/tag/v0.1.1)。

```sh
npm install https://github.com/eondeed/sdk/releases/download/v0.1.1/eondeed-sdk-0.1.1.tgz
```

## 查询最新区块高度

保存为 `query.mjs`，执行 `node query.mjs`。这一步无需账户或测试币。

```js
import { createHttpApi } from "@eondeed/sdk";

const api = createHttpApi("https://api.eondeed.com");
const { chain_id, height, indexed, totals } = await api.summary();
console.log({ chain_id, height, indexed, transactions: totals.txs });
```

输出中的链 ID 应为 `eondeed-testnet-1`。节点的最新区块高度是 `height`。浏览器已处理到 `indexed` 高度，交易统计可能稍有延迟。

## 转账并完成仓单流转

将下方代码保存为 `demo.mjs`。脚本先生成两份加密的账户密钥文件，再签名并发送六笔测试交易。请在私人目录内运行，保留所有文件，方便断线后继续。

1. 用本地密码管理工具把强口令写入环境变量 `DEMO_PASSWORD`。备份口令和加密密钥文件，避免将它们提交到代码仓库。
2. 执行一次 `node demo.mjs init`。复制 **issuer** 后的地址，到[领取页](https://www.eondeed.com/faucet)领取测试币并等待到账。签发人会向买方支付 1.5 RWC，供买方登记和支付手续费。
3. 执行 `node demo.mjs run`。每笔交易确认后都会打印区块高度和交易 ID，可在[区块浏览器](https://explorer.eondeed.com/)中搜索。最后一行显示 `redeemed true`，表示仓单已核销，持有人是买方。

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

密钥文件与恒契链钱包兼容。调用 `account.exportSecrets()` 会导出未加密的私钥，任何拿到私钥的人都能控制账户。

### 示例保存了什么

- 以 `sign` 开头的方法只负责签名。示例中的 `submit` 会先保存已签名的交易，再发送。SDK 用整数表示金额，1 RWC 等于 1,000,000 个最小单位。`parseAmount("1.5rwc")` 返回 `1500000n`，用 `formatAmount` 可换算回 RWC。
- `issue.json` 还保存了加密的资料包。链上只登记资料的承诺值。请保留原包，以便证明签发时使用了哪些资料。`openPackage` 会核对链上承诺值。
- 签发人和初始持有人都能打开资料包。`grantPackage` 生成买方也能打开的新副本，实际使用时要单独交付。转让仓单只改变持有人，不会自动授予资料访问权。已授予的访问权无法撤回。
- 资料里的数字必须是整数，小数写成字符串。最多允许 20 个附件，每个不超过 20 MiB，总计不超过 50 MiB。
- 交易使用 ML-DSA-44 签名。测试网上的存证期达到 3,650 天时，SDK 自动加上 SLH-DSA-SHA2-128s 签名。其他网络的阈值请查看 `chain.info()` 返回的 `params.dual_sig_min_days`。

### 断线后继续提交

在同一目录重新执行 `node demo.mjs run`。脚本会读取已保存的原文，调用 `chain.send(record.raw)` 重发。节点对同一笔交易最多执行一次。重新签名可能导致重复付款。要从头演示，请使用另一空目录，保留这一轮的文件。

如果发送时抛出 `TxError`，检查 `canReplace`。只有它为 `true` 时，才能确定原交易不会再生效，可以另签一笔。

| 错误码 | 含义 | `canReplace` |
|---|---|---|
| `rejected` | 节点拒绝了交易。 | `true` |
| `dropped` | 节点已将交易移出交易池。 | 查看错误对象 |
| `unconfirmed` | 等待确认超时。 | `false` |
| `unknown` | 无法确认节点是否收到了交易。 | `false` |

## 在网页中使用

请通过 HTTPS 或 localhost 提供页面，以便使用 WebCrypto。公共 API 和 RPC 限制跨域请求。第三方网页通过自己的服务端代理访问，签名留在浏览器中完成。登记账户和长期仓单签名可能耗时半秒以上，建议放在 Web Worker 中执行，避免阻塞页面。

## 其他错误

SDK 的错误继承自 `EonDeedError`，用 `code` 区分类型。节点错误 `NodeError` 还带有 `rpcCode`，查询错误 `ApiError` 带有 HTTP 状态码 `status`。

| 错误码 | 含义 |
|---|---|
| `invalid_argument` | 参数有误，请在签名和发送前核对。 |
| `not_registered`、`already_registered` | 账户尚未登记公钥，或已经登记过。 |
| `fee_too_high` | 手续费超过 `connect` 中的 `maxFee`，默认上限为 1 RWC。 |
| `wrong_chain` | 节点或资料包属于另一条链。 |
| `network`、`offline` | 节点或查询接口没有给出可用答复。 |
| `bad_answer` | 返回内容不一致，例如公钥和地址不匹配。 |
| `wrong_password` | 口令错误，或密钥文件被改动过。 |
| `not_recipient`、`cannot_open` | 账户没有权限，或资料包验证失败。 |
| `document_mismatch` | 资料包与链上承诺不一致。 |
| `unsupported` | WebCrypto 不可用，或资料包格式比 SDK 支持的版本新。 |

## 开发

在 [eondeed/sdk](https://github.com/eondeed/sdk) 仓库使用 pnpm 10.28.0。`test/vectors.json` 由链的 Go 实现生成，测试逐字节比对编码结果，并核对两端拒绝的无效输入是否一致。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm pack
```

`pnpm pack` 会构建 JavaScript 和类型声明，生成本地压缩包。CI 使用 Node.js 22 和 24 测试。推送与版本号一致的标签会创建 GitHub Release。发布到 npm 需另行执行。

## 许可证

[MIT](https://github.com/eondeed/sdk/blob/main/LICENSE)
