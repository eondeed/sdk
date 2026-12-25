import { addressOf, SIG_ML_DSA_44, SIG_SIZE, SIG_SLH_DSA_128S, type Account, type PublicKeys, type SigAlgId } from "./account.ts";
import { fromHex, HASH_SIZE, hash48, toHex } from "./bytes.ts";
import { encode, MAX_UINT64, Reader, type Cbor } from "./cbor.ts";
import { EonDeedError, invalid } from "./errors.ts";
import { sum, uint64 } from "./hash.ts";
import type { Hex, TxType } from "./types.ts";

const TYPE_ID: Record<TxType, number> = { REGISTER: 1, PAY: 2, ISSUE: 3, TRANSFER: 4, REDEEM: 5 };

/** 存证天数的上限，100 年。 */
export const MAX_RETENTION_DAYS = 36_500;

/** 一笔交易做什么。 */
export type Payload =
  | { type: "REGISTER"; keys: PublicKeys }
  | { type: "PAY"; to: Hex; amount: bigint }
  | { type: "ISSUE"; holder: Hex; commitment: Hex; retentionDays: number }
  | { type: "TRANSFER"; assetId: Hex; to: Hex; expectedVersion: bigint }
  | { type: "REDEEM"; assetId: Hex; expectedVersion: bigint };

export interface TxBody {
  chainId: string;
  sender: Hex;
  nonce: bigint;
  fee: bigint;
  payload: Payload;
}

/** 签好的交易。raw 是全部内容，存下它就能随时原样重发。 */
export interface SignedTx extends TxBody {
  txid: Hex;
  /** 覆盖签名的哈希，区块交易根的叶子。 */
  wid: Hex;
  algs: SigAlgId[];
  raw: Hex;
  /** 签发、转让和核销针对的仓单。 */
  assetId?: Hex;
}

export interface FeeInputs {
  baseFee: bigint;
  registerFee: bigint;
  /** 在最低手续费之上多付的数额，用来提高打包优先级。 */
  tip?: bigint;
  /** 手续费超过这个数就不签。 */
  maxFee?: bigint;
}

/** 仓单的资产 ID 由链 ID、发行人和签发时的 Nonce 决定，签名之前就能算出。 */
export function assetIdOf(chainId: string, issuer: Hex, nonce: bigint): Hex {
  return toHex(sum("rwa/v1/asset", new TextEncoder().encode(chainId), fromHex(issuer, HASH_SIZE, "issuer"), uint64(nonce)));
}

function payloadCbor(p: Payload): Cbor {
  const id = (s: string, what: string) => fromHex(s, HASH_SIZE, what);
  switch (p.type) {
    case "REGISTER":
      return [p.keys.mldsa44, p.keys.slhdsa, p.keys.mlkem768];
    case "PAY":
      if (p.amount <= 0n) throw invalid("amount must be positive");
      return [id(p.to, "to"), p.amount];
    case "ISSUE":
      if (!Number.isInteger(p.retentionDays) || p.retentionDays < 1 || p.retentionDays > MAX_RETENTION_DAYS) throw invalid(`retentionDays must be between 1 and ${MAX_RETENTION_DAYS}`);
      return [id(p.holder, "holder"), id(p.commitment, "commitment"), p.retentionDays];
    case "TRANSFER":
      return [id(p.assetId, "assetId"), id(p.to, "to"), p.expectedVersion];
    case "REDEEM":
      return [id(p.assetId, "assetId"), p.expectedVersion];
  }
}

function readPayload(type: number, raw: Uint8Array): Payload {
  const r = new Reader(raw);
  const id = () => toHex(r.bytes(HASH_SIZE));
  const read = (): Payload => {
    switch (type) {
      case TYPE_ID.REGISTER:
        r.array(3);
        return { type: "REGISTER", keys: { mldsa44: r.bytes(), slhdsa: r.bytes(), mlkem768: r.bytes() } };
      case TYPE_ID.PAY:
        r.array(2);
        return { type: "PAY", to: id(), amount: r.uint(MAX_UINT64) };
      case TYPE_ID.ISSUE:
        r.array(3);
        return { type: "ISSUE", holder: id(), commitment: id(), retentionDays: Number(r.uint(0xffffffffn)) };
      case TYPE_ID.TRANSFER:
        r.array(3);
        return { type: "TRANSFER", assetId: id(), to: id(), expectedVersion: r.uint(MAX_UINT64) };
      case TYPE_ID.REDEEM:
        r.array(2);
        return { type: "REDEEM", assetId: id(), expectedVersion: r.uint(MAX_UINT64) };
      default:
        throw new Error(`unknown transaction type ${type}`);
    }
  };
  const p = read();
  r.end();
  return p;
}

const bodyCbor = (b: TxBody, payload: Uint8Array): Cbor => [1, b.chainId, TYPE_ID[b.payload.type], fromHex(b.sender, HASH_SIZE, "sender"), b.nonce, b.fee, payload];

/** 严格解码一笔交易。只检查结构，不验签，也不检查是不是这条链上的。 */
export function decodeTx(raw: Hex | Uint8Array): SignedTx {
  const bytes = typeof raw === "string" ? fromHex(raw, undefined, "raw transaction") : raw;
  try {
    return readTx(bytes);
  } catch (e) {
    throw new EonDeedError("invalid_argument", `not a valid transaction: ${(e as Error).message}`, { cause: e });
  }
}

function readTx(bytes: Uint8Array): SignedTx {
  const r = new Reader(bytes);
  r.array(2);
  r.array(7);
  if (r.uint(0xffn) !== 1n) throw new Error("unsupported transaction version");
  const chainId = r.text();
  checkChainId(chainId);
  const type = Number(r.uint(0xffn));
  const sender = toHex(r.bytes(HASH_SIZE));
  const nonce = r.uint(MAX_UINT64);
  const fee = r.uint(MAX_UINT64);
  const payloadBytes = r.bytes();
  const payload = readPayload(type, payloadBytes);
  const algs: SigAlgId[] = [];
  const count = r.array();
  if (count === 0) throw new Error("transaction has no signature");
  for (let i = 0; i < count; i++) {
    r.array(2);
    const alg = Number(r.uint(0xffn)) as SigAlgId;
    if (!(alg in SIG_SIZE)) throw new Error(`signature algorithm ${alg} is not allowed`);
    if (i > 0 && algs[i - 1]! >= alg) throw new Error("signatures are not in order");
    r.bytes(SIG_SIZE[alg]);
    algs.push(alg);
  }
  r.end();
  const body: TxBody = { chainId, sender, nonce, fee, payload };
  const tx: SignedTx = {
    ...body,
    txid: toHex(sum("rwa/v1/tx", encode(bodyCbor(body, payloadBytes)))),
    wid: toHex(sum("rwa/v1/wtx", bytes)),
    algs,
    raw: toHex(bytes),
  };
  if (payload.type === "ISSUE") tx.assetId = assetIdOf(chainId, sender, nonce);
  else if ("assetId" in payload) tx.assetId = payload.assetId;
  return tx;
}

function checkChainId(id: string): void {
  const n = new TextEncoder().encode(id).length;
  if (n < 1 || n > 32) throw new Error("chain ID must be 1 to 32 bytes");
}

function checkUint64(n: bigint, what: string): void {
  if (typeof n !== "bigint" || n < 0n || n > MAX_UINT64) throw invalid(`${what} must be a bigint between 0 and 2^64-1`);
}

/**
 * 算出手续费并签名。手续费等于固定部分加整笔交易的字节数，而它自己也是交易的
 * 一个字段，数值会影响长度：先假设一个数，算出应付的数额，代回去，直到两者一致。
 *
 * dual 表示除 ML-DSA-44 外还要 SLH-DSA 签名。登记总是要；仓单交易看仓单的等级。
 */
export function signTx(account: Account, tx: { chainId: string; nonce: bigint; payload: Payload }, fees: FeeInputs, dual = false): SignedTx {
  try {
    checkChainId(tx.chainId);
  } catch (e) {
    throw invalid((e as Error).message);
  }
  checkUint64(tx.nonce, "nonce");
  if ("expectedVersion" in tx.payload) checkUint64(tx.payload.expectedVersion, "expectedVersion");
  if (tx.payload.type === "PAY") checkUint64(tx.payload.amount, "amount");
  if (tx.payload.type === "TRANSFER" && hash48(tx.payload.to, "to") === account.address) throw invalid("cannot transfer a receipt to its current holder");
  if (tx.payload.type === "REGISTER" && addressOf(tx.payload.keys) !== account.address) throw invalid("REGISTER must carry the account's own public keys");

  const register = tx.payload.type === "REGISTER";
  const algs: SigAlgId[] = dual || register ? [SIG_ML_DSA_44, SIG_SLH_DSA_128S] : [SIG_ML_DSA_44];
  const payload = encode(payloadCbor(tx.payload));
  const body: TxBody = { ...tx, sender: account.address, fee: 0n };
  const size = () => encode([bodyCbor(body, payload), algs.map((a) => [a, new Uint8Array(SIG_SIZE[a])])]).length;
  const fixed = fees.baseFee + (fees.tip ?? 0n) + (register ? fees.registerFee : 0n);
  checkUint64(fixed, "fee");
  for (let need = fixed + BigInt(size()); need !== body.fee; need = fixed + BigInt(size())) {
    checkUint64(need, "fee");
    body.fee = need;
  }
  if (fees.maxFee !== undefined && body.fee > fees.maxFee) throw new EonDeedError("fee_too_high", `the fee would be ${body.fee}, above the limit of ${fees.maxFee}`);
  const signed = encode(bodyCbor(body, payload));
  return readTx(encode([bodyCbor(body, payload), algs.map((a) => [a, account.sign(a, signed)])]));
}
