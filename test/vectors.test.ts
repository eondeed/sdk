// 和 Go 的实现逐字节核对。vectors.json 由主仓库的 internal/sdkvectors 生成。
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { Account, canonicalizeDocument, commitmentOf, decodeTx, decryptKeyfile, encryptKeyfile, formatAmount, grantPackage, openPackage, parseAmount, readDocument, sealPackage, signTx, type Payload } from "../src/index.ts";
import { fromHex, toHex } from "../src/bytes.ts";
import { sum } from "../src/hash.ts";

const read = (path: string | URL) => JSON.parse(readFileSync(path, "utf8"));
const v = read(new URL("./vectors.json", import.meta.url));
// 另外给一个大文件时，用随机生成的数据再核对一遍。
const fuzz = process.env.SDK_FUZZ ? read(process.env.SDK_FUZZ) : { accounts: [], txs: [], documents: [] };

type Vec = Record<string, any>;
const load = (a: Vec) => Account.fromSecrets({ mldsaSeed: fromHex(a.mldsa_seed), slhdsaPrivate: fromHex(a.slhdsa_private), mlkemSeed: fromHex(a.mlkem_seed) });
const accounts: Account[] = v.accounts.map(load);

function payload(op: Vec, account: Account): Payload {
  switch (op.type) {
    case "REGISTER":
      return { type: "REGISTER", keys: account.publicKeys };
    case "PAY":
      return { type: "PAY", to: op.to, amount: BigInt(op.amount) };
    case "ISSUE":
      return { type: "ISSUE", holder: op.holder, commitment: op.commitment, retentionDays: op.retention_days };
    case "TRANSFER":
      return { type: "TRANSFER", assetId: op.asset_id, to: op.to, expectedVersion: BigInt(op.expected_version) };
    default:
      return { type: "REDEEM", assetId: op.asset_id, expectedVersion: BigInt(op.expected_version) };
  }
}

function checkTx(t: Vec, account: Account) {
  const body = payload(t.op, account);
  const tx = signTx(account, { chainId: t.chain_id, nonce: BigInt(t.nonce), payload: body }, { baseFee: BigInt(t.base_fee), registerFee: BigInt(t.register_fee), tip: BigInt(t.tip) }, t.dual);
  // wid 覆盖整笔交易，包括签名：它相同就说明每个字节都相同。
  expect({ fee: String(tx.fee), size: tx.raw.length / 2, txid: tx.txid, wid: tx.wid }).toEqual({ fee: t.fee, size: t.size, txid: t.txid, wid: t.wid });
  if (t.raw) expect(tx.raw).toBe(t.raw);
  if (t.asset_id) expect(tx.assetId).toBe(t.asset_id);
  const again = decodeTx(tx.raw);
  expect(again).toEqual(tx);
  expect(again.payload).toEqual(body);
}

const canonical = (text: string) => {
  try {
    return toHex(canonicalizeDocument(text));
  } catch {
    return undefined;
  }
};

test("账户：公钥和地址", () => {
  v.accounts.forEach((a: Vec, i: number) => {
    const k = accounts[i]!.publicKeys;
    expect({ mldsa44: toHex(k.mldsa44), slhdsa_sha2_128s: toHex(k.slhdsa), mlkem768: toHex(k.mlkem768) }).toEqual(a.public_keys);
    expect(accounts[i]!.address).toBe(a.address);
  });
});

test("带用途标识的哈希", () => {
  for (const h of v.hashes) expect(toHex(sum(h.tag, ...h.parts.map((p: string) => fromHex(p))))).toBe(h.hash);
});

describe("签名的交易与 Go 逐字节相同", () => {
  test.each(v.txs as Vec[])("$name", (t) => checkTx(t, accounts[t.account]!));
});

describe("拒绝不合规则的交易", () => {
  test.each(v.bad_txs as Vec[])("$name", (t) => expect(() => decodeTx(t.raw)).toThrow("not a valid transaction"));
});

describe("资料的规范编码", () => {
  test.each(v.documents as Vec[])("$name", (d) => {
    expect(canonical(d.json)).toBe(d.canonical);
    // 还原出来的对象再编码，得到同样的字节。
    if (d.canonical) expect(toHex(canonicalizeDocument(readDocument(fromHex(d.canonical))))).toBe(d.canonical);
  });

  test("直接给对象", () => {
    const text = '{"b":[1,"x",null,true],"a":{"n":18446744073709551615}}';
    expect(canonicalizeDocument({ a: { n: 18446744073709551615n }, b: [1, "x", null, true] })).toEqual(canonicalizeDocument(text));
    for (const bad of [{ a: 1.5 }, { a: 2 ** 53 }, { a: undefined }, { a: new Date() }, { a: 2n ** 64n }, [1], null, { "\ud800": 1, "\ud801": 2 }]) expect(() => canonicalizeDocument(bad as never)).toThrow();
  });
});

test("资料承诺", () => {
  for (const c of v.commitments) expect(commitmentOf(c.asset_id, fromHex(c.salt), fromHex(c.doc))).toBe(c.commitment);
});

test("金额的写法", () => {
  const units = (s: string) => {
    try {
      return String(parseAmount(s));
    } catch {
      return undefined;
    }
  };
  for (const a of v.amounts) expect([a.text, units(a.text)]).toEqual([a.text, a.units]);
  for (const a of v.formats) expect(`${formatAmount(a.units).replaceAll(",", "")} RWC`).toBe(a.text);
});

describe("附件", () => {
  const files = (x: Vec) => x.files.map((f: Vec) => ({ name: f.name, data: fromHex(f.data) }));
  const doc = '{"z":1,"品名":"电解铜"}';

  test("哪些能用，写进资料后是什么，都和 Go 相同", () => {
    const got = v.attachments.map((x: Vec) => {
      try {
        return toHex(canonicalizeDocument(doc, files(x)));
      } catch {
        return undefined;
      }
    });
    v.attachments.forEach((x: Vec, i: number) => expect([x.files.map((f: Vec) => f.name), got[i]]).toEqual([x.files.map((f: Vec) => f.name), x.canonical]));
    expect(got.filter(Boolean).length).toBeGreaterThan(20);
    expect(got.filter((x: unknown) => !x).length).toBeGreaterThan(35);
  });

  test("大小有上限，资料里不能自己写清单", () => {
    const big = (n: number) => ({ name: `${n}`, data: new Uint8Array(n) });
    expect(() => canonicalizeDocument(doc, [big((20 << 20) + 1)])).toThrow("20 MiB");
    expect(() => canonicalizeDocument(doc, [big(20 << 20), big((20 << 20) - 1), big((20 << 20) - 2)])).toThrow("50 MiB");
    expect(() => canonicalizeDocument('{"attachments":[]}', [big(1)])).toThrow("reserved");
    expect(() => canonicalizeDocument(doc, [{ name: "a", data: "text" as never }])).toThrow("Uint8Array");
    // 没有附件时，attachments 只是一个普通的键。
    expect(readDocument(canonicalizeDocument('{"attachments":1}'))).toEqual({ attachments: 1 });
  });

  const [alice, bob, carol] = accounts as [Account, Account, Account];
  const p = v.package_with_files;
  const want = files(v.attachments[0]);

  test("打开 Go 生成的资料包", async () => {
    for (const a of [alice, bob]) expect((await openPackage(p, a)).files).toEqual(want);
    expect((await openPackage(v.package, alice)).files).toEqual([]);
  });

  test("自己加密、授权、再打开", async () => {
    const data = new Uint8Array(100_000).map((_, i) => i * 7);
    const given = [...want, { name: "大一点的.bin", data }];
    const c = canonicalizeDocument(doc, given);
    const made = await sealPackage("rwa-lab-1", p.asset_id, new Uint8Array(32).fill(9), c, [alice.publicKeys], given);
    expect([made.version, Object.keys(made).at(-1)]).toEqual([2, "files"]);
    expect(JSON.stringify(made)).not.toContain("质检报告");
    const shared = await grantPackage(JSON.parse(JSON.stringify(made)), alice, carol.publicKeys);
    expect(Object.keys(shared).at(-1)).toBe("files");
    expect((await openPackage(shared, carol)).files).toEqual(given);
    for (const wrong of [given.slice(1), [...given].reverse(), given.map((f) => ({ ...f, data: f.data.slice(1) })), []]) {
      if (wrong.length > 0) await expect(sealPackage("rwa-lab-1", p.asset_id, new Uint8Array(32), c, [alice.publicKeys], wrong)).rejects.toThrow("not the ones listed");
    }
  });

  test("附件改动、少了或换了次序都打不开", async () => {
    const [a, b, c] = p.files;
    const flipped = (a[0] === "A" ? "B" : "A") + a.slice(1);
    for (const list of [[flipped, b, c], [b, a, c], [a, a, c], [a, b], [a, b, c, c], ["!", b, c]]) await expect(openPackage({ ...p, files: list }, alice)).rejects.toMatchObject({ code: "cannot_open" });
    for (const bad of [{ ...p, files: [] }, { ...p, files: undefined }, { ...p, files: [1, 2, 3] }, { ...v.package, files: [a] }]) await expect(openPackage(bad, alice)).rejects.toThrow("incomplete");
    for (const bad of [{ ...p, version: 1, files: undefined }, { ...v.package, version: 2, files: [a] }]) await expect(openPackage(bad, alice)).rejects.toMatchObject({ code: "cannot_open" });
  });
});

describe("资料包", () => {
  const [alice, bob, carol] = accounts as [Account, Account, Account];
  const doc = canonicalizeDocument(v.package_document);

  test("打开 Go 生成的资料包", async () => {
    for (const a of [alice, bob]) expect((await openPackage(v.package, a)).canonical).toEqual(doc);
    await expect(openPackage(v.package, carol)).rejects.toMatchObject({ code: "not_recipient" });
  });

  test("自己加密、授权、再打开", async () => {
    const p = await sealPackage("rwa-lab-1", v.package.asset_id, new Uint8Array(32).fill(9), doc, [alice.publicKeys]);
    const shared = await grantPackage(p, alice, bob.publicKeys);
    expect(p.recipients).toHaveLength(1);
    expect((await openPackage(shared, bob)).document).toEqual(readDocument(doc));
    await expect(grantPackage(shared, alice, bob.publicKeys)).rejects.toThrow("can already open");
    await expect(grantPackage(p, bob, carol.publicKeys)).rejects.toMatchObject({ code: "not_recipient" });
  });

  test("改动任何一处都打不开", async () => {
    const flip = (h: string) => (h[0] === "0" ? "1" : "0") + h.slice(1);
    const p = v.package;
    const [first, second] = p.recipients;
    const broken = [
      { ...p, chain_id: "rwa-lab-2" },
      { ...p, asset_id: flip(p.asset_id) },
      { ...p, commitment: flip(p.commitment) },
      { ...p, nonce: flip(p.nonce) },
      { ...p, ciphertext: flip(p.ciphertext) },
      { ...p, recipients: [{ ...first, wrapped_key: flip(first.wrapped_key) }] },
      { ...p, recipients: [{ ...first, kem_ciphertext: flip(first.kem_ciphertext) }] },
      { ...p, recipients: [{ ...second, address: first.address }] },
    ];
    for (const b of broken) await expect(openPackage(b, alice)).rejects.toMatchObject({ code: "cannot_open" });
    await expect(openPackage({ ...p, recipients: [first, first] }, alice)).rejects.toThrow("twice");
    await expect(openPackage({ ...p, version: 3 }, alice)).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("密钥文件", () => {
  test("打开钱包生成的密钥文件", async () => {
    expect((await decryptKeyfile(JSON.stringify(v.keyfile), v.keyfile_password)).exportSecrets()).toEqual(accounts[0]!.exportSecrets());
    await expect(decryptKeyfile(v.keyfile, "wrong")).rejects.toMatchObject({ code: "wrong_password" });
    await expect(decryptKeyfile({ ...v.keyfile, address: accounts[1]!.address }, v.keyfile_password)).rejects.toMatchObject({ code: "wrong_password" });
  }, 60_000);

  test("自己写自己读，文件里没有明文私钥", async () => {
    const a = Account.generate();
    const file = await encryptKeyfile(a, "server-1", "口令");
    expect((await decryptKeyfile(JSON.stringify(file), "口令")).address).toBe(a.address);
    for (const s of Object.values(a.exportSecrets())) expect(JSON.stringify(file)).not.toContain(toHex(s.subarray(0, 32)));
  }, 60_000);
});

test.runIf(process.env.SDK_FUZZ)("随机数据", () => {
  expect(fuzz.txs.length * fuzz.documents.length).toBeGreaterThan(0);
  const list: Account[] = fuzz.accounts.map(load);
  for (const t of fuzz.txs) checkTx(t, list[t.account]!);
  const wrong = fuzz.documents.filter((d: Vec) => canonical(d.json) !== d.canonical);
  expect(wrong.slice(0, 5)).toEqual([]);
}, 300_000);
