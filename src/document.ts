// 仓单的链下资料：规范化、写上链的承诺、只有获授权账户能打开的资料包（协议规格第 16 节）。

import { hkdf } from "@noble/hashes/hkdf.js";
import { sha384 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { addressOf, type Account, type PublicKeys } from "./account.ts";
import { aesGcm } from "./aes.ts";
import { LIST_KEY, listFiles, matches, readList, type Attachment, type ListedFile } from "./attachments.ts";
import { fromBase64, fromHex, HASH_SIZE, hash48, toBase64, toHex } from "./bytes.ts";
import { encode, MAX_UINT64, Reader, type Cbor } from "./cbor.ts";
import { EonDeedError, invalid } from "./errors.ts";
import { sum } from "./hash.ts";
import { parseJson, type Json, type JsonObject } from "./json.ts";
import type { Hex } from "./types.ts";

export const SALT_SIZE = 32;
const MAX_DOCUMENT_BYTES = 64 << 10;
const MAX_DEPTH = 12;

function normalize(v: unknown, path: string, depth: number): Cbor | Map<string, Cbor> {
  const fail = (what: string) => invalid(`document${path && ` at "${path}"`}: ${what}`);
  if (depth > MAX_DEPTH) throw fail(`nested deeper than ${MAX_DEPTH} levels`);
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "string") return v.toWellFormed();
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw fail(`${v} is not an exact integer, use a bigint or a string`);
    return v;
  }
  if (typeof v === "bigint") {
    if (v > MAX_UINT64 || v < -(2n ** 63n)) throw fail("integer does not fit in 64 bits");
    return v;
  }
  if (Array.isArray(v)) return Array.from(v, (x, i) => normalize(x, `${path}[${i}]`, depth + 1));
  const proto = typeof v === "object" ? Object.getPrototypeOf(v) : undefined;
  if (proto !== Object.prototype && proto !== null) throw fail("only objects, arrays, strings, integers, booleans and null are allowed");
  const out = new Map<string, Cbor>();
  for (const [k, x] of Object.entries(v as object)) {
    const key = k.toWellFormed();
    if (out.has(key)) throw fail(`duplicate key "${key}"`);
    out.set(key, normalize(x, path ? `${path}.${key}` : key, depth + 1));
  }
  return out;
}

/**
 * 把一份资料转成规范编码，承诺是对这份字节算的。可以给 JSON 文本，也可以给对象。
 * 键的顺序和空白不影响结果，任何一个值的改动都会改变结果。数字必须是整数。
 * 有附件的话，附件清单写进最外层的 attachments。
 */
export function canonicalizeDocument(document: string | JsonObject, files: readonly Attachment[] = []): Uint8Array<ArrayBuffer> {
  let v: unknown = document;
  if (typeof document === "string") {
    try {
      v = parseJson(document, { strict: true, maxDepth: MAX_DEPTH });
    } catch (e) {
      throw new EonDeedError("invalid_argument", `document: ${(e as Error).message}`, { cause: e });
    }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw invalid("document must be a JSON object");
  const doc = normalize(v, "", 0) as Map<string, Cbor>;
  if (files.length > 0) {
    if (doc.has(LIST_KEY)) throw invalid(`document: the key "${LIST_KEY}" is reserved for the list of attachments`);
    doc.set(LIST_KEY, normalize(listFiles(files), LIST_KEY, 1));
  }
  const out = encode(doc);
  if (out.length > MAX_DOCUMENT_BYTES) throw invalid(`document is ${out.length} bytes, the limit is ${MAX_DOCUMENT_BYTES}`);
  return out;
}

/** 把规范编码还原成对象。超过 2^53 的整数是 bigint。 */
export function readDocument(canonical: Uint8Array): JsonObject {
  const r = new Reader(canonical);
  const v = r.value(MAX_DEPTH);
  r.end();
  const back = (x: Cbor): Json => {
    if (typeof x === "bigint") return x >= Number.MIN_SAFE_INTEGER && x <= Number.MAX_SAFE_INTEGER ? Number(x) : x;
    if (x instanceof Map) return Object.fromEntries([...x].map(([k, y]) => [k, back(y)]));
    if (Array.isArray(x)) return x.map(back);
    if (x instanceof Uint8Array) throw new Error("document contains a byte string");
    return x as Json;
  };
  if (!(v instanceof Map)) throw new Error("document is not an object");
  return back(v) as JsonObject;
}

/**
 * 写上链的承诺。资产 ID 把它绑在一张仓单上；盐让人无法从承诺猜出内容，
 * 每张仓单要用独立的 32 字节随机盐。
 */
export function commitmentOf(assetId: Hex, salt: Uint8Array, canonical: Uint8Array): Hex {
  if (salt.length !== SALT_SIZE) throw invalid(`salt must be ${SALT_SIZE} bytes`);
  return toHex(sum("rwa/v1/doc", fromHex(assetId, HASH_SIZE, "assetId"), salt, canonical));
}

/** 加密资料包，和钱包导出的文件是同一种格式。有附件的是版本 2，没有的是版本 1。 */
export interface ReceiptPackage {
  version: number;
  chain_id: string;
  asset_id: Hex;
  commitment: Hex;
  nonce: Hex;
  ciphertext: Hex;
  recipients: { address: Hex; kem_ciphertext: Hex; wrapped_key: Hex }[];
  /** 逐个加密的附件（base64），次序和资料里的清单相同。必须排在最后，钱包列仓单时只读到它前面。 */
  files?: string[];
}

const aad = (p: ReceiptPackage) =>
  sum("rwa/v1/pkg", Uint8Array.of(p.version), new TextEncoder().encode(p.chain_id), fromHex(p.asset_id, HASH_SIZE, "asset_id"), fromHex(p.commitment, HASH_SIZE, "commitment"));

/** 从 ML-KEM 的共享秘密派生加密数据密钥用的密钥和 nonce。 */
function wrapKey(p: ReceiptPackage, shared: Uint8Array, kemCiphertext: Uint8Array, address: Hex) {
  const context = sum("rwa/v1/pkg-wrap", aad(p), fromHex(address, HASH_SIZE, "recipient"), kemCiphertext);
  const okm = hkdf(sha384, shared, undefined, context, 44);
  return { key: okm.slice(0, 32), nonce: okm.slice(32), context };
}

async function addRecipient(p: ReceiptPackage, dataKey: Uint8Array, keys: PublicKeys): Promise<void> {
  const address = addressOf(keys);
  if (p.recipients.some((r) => r.address === address)) throw invalid(`${address} can already open this package`);
  const { sharedSecret, cipherText } = ml_kem768.encapsulate(keys.mlkem768);
  const w = wrapKey(p, sharedSecret, cipherText, address);
  p.recipients.push({ address, kem_ciphertext: toHex(cipherText), wrapped_key: toHex(await aesGcm("encrypt", w.key, w.nonce, dataKey, w.context)) });
}

/** 加密或解密第 i 个附件。每个附件有自己的密钥和 nonce，都从附件密钥派生。 */
function cryptFile(op: "encrypt" | "decrypt", p: ReceiptPackage, fileKey: Uint8Array, i: number, listed: ListedFile, data: Uint8Array) {
  const index = new Uint8Array(4);
  new DataView(index.buffer).setUint32(0, i);
  const context = sum("rwa/v1/pkg-file", aad(p), index, fromHex(listed.sha3_384));
  const okm = hkdf(sha384, fileKey, undefined, context, 44);
  return aesGcm(op, okm.slice(0, 32), okm.slice(32), data, context);
}

/**
 * 把盐、规范化资料和附件加密，授权给 recipients 里的每个账户。
 * 有附件时，canonical 必须是 canonicalizeDocument 用同一批附件得出的。
 */
export async function sealPackage(chainId: string, assetId: Hex, salt: Uint8Array, canonical: Uint8Array, recipients: PublicKeys[], files: readonly Attachment[] = []): Promise<ReceiptPackage> {
  if (recipients.length === 0) throw invalid("a package needs at least one recipient");
  const listed = files.length > 0 ? readList(readDocument(canonical)[LIST_KEY]) : [];
  if (listed.length !== files.length || !listed.every((f, i) => f.name === files[i]!.name && matches(f, files[i]!.data))) throw invalid("the attachments are not the ones listed in the document");
  const dataKey = randomBytes(32);
  const nonce = randomBytes(12);
  const p: ReceiptPackage = { version: files.length > 0 ? 2 : 1, chain_id: chainId, asset_id: hash48(assetId, "assetId"), commitment: commitmentOf(assetId, salt, canonical), nonce: toHex(nonce), ciphertext: "", recipients: [] };
  const fileKey = files.length > 0 ? [randomBytes(32)] : [];
  p.ciphertext = toHex(await aesGcm("encrypt", dataKey, nonce, encode([salt, canonical, ...fileKey]), aad(p)));
  for (const keys of recipients) await addRecipient(p, dataKey, keys);
  if (fileKey[0]) {
    p.files = [];
    for (const [i, f] of files.entries()) p.files.push(toBase64(await cryptFile("encrypt", p, fileKey[0], i, listed[i]!, f.data)));
  }
  return p;
}

/** 检查结构，返回一份十六进制都统一成小写的副本。 */
function checkPackage(p: ReceiptPackage): ReceiptPackage {
  if (p.version !== 1 && p.version !== 2) throw new EonDeedError("unsupported", `unsupported package version ${p.version}`);
  const files = p.files ?? [];
  if (!Array.isArray(files) || (p.version === 2) !== files.length > 0 || !files.every((f) => typeof f === "string")) throw invalid("the attachments in the package are incomplete");
  if (!Array.isArray(p.recipients) || p.recipients.length === 0) throw invalid("package has no recipients");
  const hex = (s: string, what: string, size?: number) => toHex(fromHex(s, size, what));
  const out: ReceiptPackage = {
    version: p.version,
    chain_id: String(p.chain_id),
    asset_id: hash48(p.asset_id, "asset_id"),
    commitment: hash48(p.commitment, "commitment"),
    nonce: hex(p.nonce, "nonce", 12),
    ciphertext: hex(p.ciphertext, "ciphertext"),
    recipients: p.recipients.map((r) => ({ address: hash48(r.address, "recipient"), kem_ciphertext: hex(r.kem_ciphertext, "kem_ciphertext", 1088), wrapped_key: hex(r.wrapped_key, "wrapped_key", 48) })),
    ...(files.length > 0 && { files: [...files] }),
  };
  if (new Set(out.recipients.map((r) => r.address)).size !== out.recipients.length) throw invalid("package lists a recipient twice");
  return out;
}

const cannotOpen = (e: unknown) => new EonDeedError("cannot_open", "cannot open the package: wrong key, or the package was modified", { cause: e });

async function unwrap(p: ReceiptPackage, account: Account): Promise<Uint8Array> {
  const mine = p.recipients.find((r) => r.address === account.address);
  if (!mine) throw new EonDeedError("not_recipient", "this account is not allowed to open the package");
  const ct = fromHex(mine.kem_ciphertext);
  const w = wrapKey(p, account.decapsulate(ct), ct, account.address);
  return aesGcm("decrypt", w.key, w.nonce, fromHex(mine.wrapped_key), w.context).catch((e) => {
    throw cannotOpen(e);
  });
}

export interface PackageContent {
  document: JsonObject;
  salt: Uint8Array;
  /** 规范编码，承诺是对它算的。 */
  canonical: Uint8Array;
  /** 附件，长度和 SHA3-384 都已经和资料里登记的核对过。没有附件时是空的。 */
  files: Attachment[];
}

interface Opened extends Omit<PackageContent, "files"> {
  listed: ListedFile[];
  fileKey: Uint8Array;
}

async function openWith(p: ReceiptPackage, dataKey: Uint8Array): Promise<Opened> {
  const plain = await aesGcm("decrypt", dataKey, fromHex(p.nonce), fromHex(p.ciphertext), aad(p)).catch((e) => {
    throw cannotOpen(e);
  });
  try {
    const r = new Reader(plain);
    r.array(p.version === 2 ? 3 : 2);
    const salt = r.bytes(SALT_SIZE);
    const canonical = r.bytes();
    const fileKey = p.version === 2 ? r.bytes(32) : new Uint8Array();
    r.end();
    if (commitmentOf(p.asset_id, salt, canonical) !== p.commitment) throw new Error("content does not match its commitment");
    const document = readDocument(canonical);
    const listed = p.version === 2 ? readList(document[LIST_KEY]) : [];
    if (listed.length !== (p.files?.length ?? 0)) throw new Error("the number of attachments differs from the document");
    return { document, salt, canonical, listed, fileKey };
  } catch (e) {
    throw new EonDeedError("cannot_open", `package content is invalid: ${(e as Error).message}`, { cause: e });
  }
}

/**
 * 打开资料包，附件一并解开。成功只说明它没有被改动、内容和它自己声明的承诺相符；
 * 是不是上链的那一份，还要和链上仓单的 commitment 对照。Chain.openPackage 两步一起做。
 */
export async function openPackage(pkg: ReceiptPackage, account: Account): Promise<PackageContent> {
  const p = checkPackage(pkg);
  const { listed, fileKey, ...content } = await openWith(p, await unwrap(p, account));
  const files: Attachment[] = [];
  for (const [i, f] of listed.entries()) {
    const data = await Promise.resolve(p.files![i]!)
      .then((text) => cryptFile("decrypt", p, fileKey, i, f, fromBase64(text)))
      .catch(() => undefined);
    if (!data || !matches(f, data)) throw new EonDeedError("cannot_open", `attachment ${JSON.stringify(f.name)} does not match the document`);
    files.push({ name: f.name, data });
  }
  return { ...content, files };
}

/**
 * 让另一个账户也能打开资料包，返回新的一份，原来的不动。
 * 授权无法撤回：对方打开之后就已经拿到了资料。
 */
export async function grantPackage(pkg: ReceiptPackage, account: Account, to: PublicKeys): Promise<ReceiptPackage> {
  const p = checkPackage(pkg);
  const dataKey = await unwrap(p, account);
  await openWith(p, dataKey);
  await addRecipient(p, dataKey, to);
  return p;
}
