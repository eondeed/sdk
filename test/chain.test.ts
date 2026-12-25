// 用一个假节点模拟断线、拒绝、限流等情况，检查发送时不会重复付款，也不会把说不准的说成确定的。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Account, addressOf, connect, NodeClient, TxError, type ConnectOptions, type SignedTx } from "../src/index.ts";
import { fromHex, toHex } from "../src/bytes.ts";

const v = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));
const [alice, bob, carol] = v.accounts.map((a: any) => Account.fromSecrets({ mldsaSeed: fromHex(a.mldsa_seed), slhdsaPrivate: fromHex(a.slhdsa_private), mlkemSeed: fromHex(a.mlkem_seed) })) as [Account, Account, Account];

const GENESIS = "ab".repeat(48);
const REJECTED = -32000;
const NOT_FOUND = -32001;
type Answer = { result: unknown } | { error: { code: number; message: string; data?: unknown } };
const reject = (message: string): Answer => ({ error: { code: REJECTED, message } });

/** 假节点。submit 里依次写明每次提交怎么答复，用完之后都正常收下。 */
class FakeNode {
  submit: ((raw: string) => Answer)[] = [];
  submitted: string[] = [];
  tx: () => Answer = () => ({ error: { code: NOT_FOUND, message: "未找到" } });
  account: Record<string, unknown> = { nonce: 4, pending_nonce: 4, balance: 5_000_000, registered: true };
  params: Record<string, unknown> = { base_fee: 1000, register_fee: 10000, dual_sig_min_days: 3650 };
  keys: Account = bob;
  asset: Record<string, unknown> = {};
  unregistered = "";

  fetch = (async (_url: string, init: RequestInit) => {
    const { method, params } = JSON.parse(init.body as string);
    const answer = this.#answer(method, params);
    // 节点的余额是整数，可以超过 2^53，这里按原样写出数字。
    return new Response(JSON.stringify(answer, (_k, x) => (typeof x === "bigint" ? `#${x}#` : x)).replace(/"#(\d+)#"/g, "$1"));
  }) as typeof fetch;

  #answer(method: string, params: any): Answer {
    const k = this.keys.publicKeys;
    switch (method) {
      case "chain_params":
        return { result: { chain_id: "rwa-lab-1", genesis_hash: GENESIS, params: this.params, validators: [] } };
      case "account_get":
        return { result: { address: params.address, height: 9, ...this.account, ...(params.address === this.unregistered && { registered: false }) } };
      case "account_keys":
        return { result: { mldsa44: toHex(k.mldsa44), slhdsa_sha2_128s: toHex(k.slhdsa), mlkem768: toHex(k.mlkem768) } };
      case "asset_get":
        return { result: { id: params.id, ...this.asset } };
      case "tx_get":
        return this.tx();
      case "tx_submit":
        this.submitted.push(params.tx);
        return (this.submit.shift() ?? (() => ({ result: { txid: "00" } })))(params.tx);
      default:
        throw new Error(method);
    }
  }
}

const lost = (): Answer => {
  throw new TypeError("fetch failed");
};
const confirmed = (t: SignedTx, height = 12) => (): Answer => ({ result: { txid: t.txid, status: "confirmed", type: "PAY", fee: 1, height, payload: { to: bob.address, amount: 1 } } });
const pending = (t: SignedTx) => (): Answer => ({ result: { txid: t.txid, status: "pending", type: "PAY", fee: 1, payload: { to: bob.address, amount: 1 } } });

let node: FakeNode;
const open = (opts?: ConnectOptions) => connect("http://node.test", { ...opts, fetch: node.fetch });
const pay = (chain = open()) => chain.signPay(alice, { to: bob.address, amount: 1n });

/** 让模拟的时钟一直往前走，直到 p 有结果。 */
async function run<T>(p: Promise<T>): Promise<T | TxError> {
  const done = p.catch((e: TxError) => e);
  await vi.runAllTimersAsync();
  return done;
}

beforeEach(() => {
  node = new FakeNode();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("发送", () => {
  test("正常上链", async () => {
    const chain = open();
    const t = await pay(chain);
    let polls = 0;
    node.tx = () => (++polls < 3 ? pending(t)() : confirmed(t)());
    expect(await run(chain.send(t))).toEqual({ txid: t.txid, status: "confirmed", height: 12 });
    expect(node.submitted).toEqual([t.raw]);
  });

  test("不等上链", async () => {
    const chain = open();
    const t = await pay(chain);
    expect(await run(chain.send(t, { wait: false }))).toEqual({ txid: t.txid, status: "pending" });
    node.submit = [() => ({ result: { txid: t.txid, status: "confirmed" } })];
    expect(await run(chain.send(t, { wait: false }))).toEqual({ txid: t.txid, status: "confirmed" });
  });

  test("答复丢了：原样重发，不另签", async () => {
    const chain = open();
    const t = await pay(chain);
    node.submit = [lost, lost];
    node.tx = confirmed(t);
    expect(await run(chain.send(t))).toMatchObject({ status: "confirmed" });
    expect(node.submitted).toEqual([t.raw, t.raw, t.raw]);
  });

  test("一直没有答复：不知道结果，不能另签；之后能接着发", async () => {
    const chain = open();
    const t = await pay(chain);
    node.submit = [lost, lost, lost, lost];
    const e = (await run(chain.send(t))) as TxError;
    expect(e).toMatchObject({ code: "unknown", canReplace: false });
    node.tx = confirmed(t);
    expect(await run(chain.send(e.tx.raw))).toMatchObject({ status: "confirmed" });
    expect(new Set(node.submitted)).toEqual(new Set([t.raw]));
  });

  test("第一次就被拒绝：可以另签", async () => {
    const chain = open();
    const t = await pay(chain);
    node.submit = [() => reject("余额不足")];
    expect(await run(chain.send(t))).toMatchObject({ code: "rejected", message: "余额不足", canReplace: true });
  });

  test("答复丢了、重发又被拒绝：上一次可能已经送到，不能另签", async () => {
    const chain = open();
    const t = await pay(chain);
    node.submit = [lost, () => reject("交易池已满")];
    expect(await run(chain.send(t))).toMatchObject({ code: "unknown", canReplace: false });
  });

  test("答复丢了、重发被拒绝，但它其实已经上链", async () => {
    const chain = open();
    const t = await pay(chain);
    node.submit = [lost, () => reject("Nonce 已使用")];
    node.tx = confirmed(t, 20);
    expect(await run(chain.send(t))).toMatchObject({ status: "confirmed", height: 20 });
  });

  test("从存下的 raw 重发被拒绝：Nonce 没用掉就说不准", async () => {
    const t = await pay();
    node.submit = [() => reject("余额不足")];
    expect(await run(open().send(t.raw))).toMatchObject({ code: "unknown", canReplace: false });
  });

  test("从存下的 raw 重发被拒绝：Nonce 被别的交易用掉，确定不会生效", async () => {
    const t = await pay();
    node.submit = [() => reject("Nonce 已使用")];
    node.account.nonce = 5;
    expect(await run(open().send(t.raw))).toMatchObject({ code: "rejected", canReplace: true });
  });

  test("用掉 Nonce 的正是它自己", async () => {
    const t = await pay();
    node.submit = [() => reject("Nonce 已使用")];
    node.account.nonce = 5;
    let looks = 0;
    node.tx = () => (++looks === 1 ? { error: { code: NOT_FOUND, message: "未找到" } } : confirmed(t)());
    expect(await run(open().send(t.raw))).toMatchObject({ status: "confirmed" });
  });

  test("同一笔发第二次不再算第一次", async () => {
    const chain = open();
    const t = await pay(chain);
    await run(chain.send(t, { wait: false }));
    node.submit = [() => reject("交易池已满")];
    expect(await run(chain.send(t))).toMatchObject({ code: "unknown", canReplace: false });
  });

  test("结果不明之后又签出一模一样的一笔：还是原来那一笔", async () => {
    const chain = open();
    const t = await pay(chain);
    node.submit = [lost, lost, lost, lost];
    await run(chain.send(t));
    const again = await pay(chain);
    expect(again).not.toBe(t);
    expect(again.raw).toBe(t.raw);
    node.submit = [() => reject("余额不足")];
    expect(await run(chain.send(again))).toMatchObject({ code: "unknown", canReplace: false });
    // 查清楚之后就不再有疑问。
    node.tx = confirmed(t);
    expect(await run(chain.send(t))).toMatchObject({ status: "confirmed" });
  });

  test("限流是在处理之前挡回来的，不算送到过", async () => {
    const chain = open();
    const t = await pay(chain);
    const limited = (): Answer => ({ error: { code: -32002, message: "请求过于频繁" } });
    node.submit = [limited, limited, () => reject("余额不足")];
    expect(await run(chain.send(t))).toMatchObject({ code: "rejected", canReplace: true });
  });

  test("网关返回网页、节点报内部错误：都说不准", async () => {
    for (const bad of [() => ({ error: { code: -32603, message: "内部错误" } }), lost]) {
      const chain = open();
      const t = await pay(chain);
      node.submit = [bad, bad, bad, bad];
      expect(await run(chain.send(t))).toMatchObject({ code: "unknown", canReplace: false });
    }
    const html = connect("http://node.test", { fetch: (async () => new Response("<html>502</html>", { status: 502 })) as typeof fetch });
    expect(await run(html.send((await pay()).raw))).toMatchObject({ code: "unknown" });
  });

  test("收下后又被移出交易池", async () => {
    for (const final of [true, false]) {
      const chain = open();
      const t = await pay(chain);
      node.tx = () => ({ error: { code: NOT_FOUND, message: "已移出", data: { dropped: "Nonce 已被别的交易用掉", kind: final ? "replaced" : "evicted", final } } });
      expect(await run(chain.send(t))).toMatchObject({ code: "dropped", message: "Nonce 已被别的交易用掉", canReplace: final });
    }
  });

  test("等不到上链", async () => {
    const chain = open();
    const t = await pay(chain);
    node.tx = pending(t);
    expect(await run(chain.send(t, { timeoutMs: 5000 }))).toMatchObject({ code: "unconfirmed", canReplace: false });
  });
});

describe("签名之前的检查", () => {
  test("不是指定的那条链", async () => {
    await expect(pay(open({ chainId: "other" }))).rejects.toMatchObject({ code: "wrong_chain" });
    await expect(pay(open({ genesisHash: "cd".repeat(48) }))).rejects.toMatchObject({ code: "wrong_chain" });
    const t = await pay(open({ chainId: "rwa-lab-1", genesisHash: GENESIS.toUpperCase() }));
    await expect(open({ genesisHash: "cd".repeat(48) }).send(t)).rejects.toMatchObject({ code: "wrong_chain" });
    expect(node.submitted).toEqual([]);
  });

  test("节点乱报手续费", async () => {
    node.params.base_fee = 2_000_000;
    await expect(pay()).rejects.toMatchObject({ code: "fee_too_high" });
    // 手续费 = 固定部分 + 整笔交易的字节数。
    const t = await pay(open({ maxFee: 3_000_000n }));
    expect(t.fee).toBe(2_000_000n + BigInt(t.raw.length / 2));
  });

  test("节点给了别人的公钥", async () => {
    node.keys = carol;
    await expect(open().signIssue(alice, { holder: bob.address, retentionDays: 30, document: {} })).rejects.toMatchObject({ code: "bad_answer" });
  });

  test("没登记、重复登记、参数不对", async () => {
    await expect(open().signRegister(alice)).rejects.toMatchObject({ code: "already_registered" });
    const bad = { code: "invalid_argument" };
    await expect(open().signPay(alice, { to: "00", amount: 1n })).rejects.toMatchObject(bad);
    await expect(open().signPay(alice, { to: bob.address, amount: 0n })).rejects.toMatchObject(bad);
    await expect(open().signPay(alice, { to: bob.address, amount: 2n ** 64n })).rejects.toMatchObject(bad);
    await expect(open().signPay(alice, { to: bob.address, amount: 1.5 as never })).rejects.toMatchObject(bad);
    await expect(open().signIssue(alice, { holder: alice.address, retentionDays: 0, document: {} })).rejects.toMatchObject(bad);
    await expect(open().signIssue(alice, { holder: alice.address, retentionDays: 1, document: '{"a":1.5}' })).rejects.toMatchObject(bad);
    node.account.registered = false;
    await expect(pay()).rejects.toMatchObject({ code: "not_registered" });
  });

  test("仓单不在自己名下、已核销、转给自己", async () => {
    const id = "11".repeat(48);
    node.asset = { holder: bob.address, status: "active", tier: "single", version: 0 };
    await expect(open().signRedeem(alice, { assetId: id })).rejects.toThrow("held by another account");
    node.asset = { holder: alice.address, status: "redeemed", tier: "single", version: 1 };
    await expect(open().signTransfer(alice, { assetId: id, to: bob.address })).rejects.toThrow("already redeemed");
    node.asset = { holder: alice.address, status: "active", tier: "single", version: 3 };
    await expect(open().signTransfer(alice, { assetId: id, to: alice.address })).rejects.toThrow("current holder");
    expect(await open().signTransfer(alice, { assetId: id, to: bob.address })).toMatchObject({ algs: [1], assetId: id, payload: { expectedVersion: 3n } });
    node.unregistered = bob.address;
    await expect(open().signTransfer(alice, { assetId: id, to: bob.address })).rejects.toMatchObject({ code: "not_registered", message: expect.stringContaining("receiver") });
  });

  test("双签按链的参数和仓单的等级决定", async () => {
    const days = async (retentionDays: number) => (await open().signIssue(alice, { holder: bob.address, retentionDays, document: { a: 1 } })).tx.algs;
    expect(await days(3649)).toEqual([1]);
    expect(await days(3650)).toEqual([1, 2]);
    node.params.dual_sig_min_days = 0;
    expect(await days(36500)).toEqual([1]);
    node.asset = { holder: alice.address, status: "active", tier: "dual", version: 0 };
    expect((await open().signRedeem(alice, { assetId: "11".repeat(48) })).algs).toEqual([1, 2]);
  });
});

test("大整数不丢精度", async () => {
  node.account.balance = 9_007_199_254_740_993n;
  expect((await new NodeClient("http://node.test", { fetch: node.fetch }).account(alice.address)).balance).toBe("9007199254740993");
  expect(addressOf(alice.publicKeys)).toBe(alice.address);
});
