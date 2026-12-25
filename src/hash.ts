import { sha3_384 } from "@noble/hashes/sha3.js";

const text = new TextEncoder();

/**
 * 带用途标识的 SHA3-384（协议规格第 2 节）：
 * 标识长度（1 字节）‖ 标识 ‖ 对每段数据：长度（8 字节大端）‖ 数据。
 */
export function sum(tag: string, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const t = text.encode(tag);
  const h = sha3_384.create().update(Uint8Array.of(t.length)).update(t);
  for (const p of parts) h.update(uint64(BigInt(p.length))).update(p);
  return new Uint8Array(h.digest());
}

/** 8 字节大端。 */
export function uint64(n: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, n);
  return out;
}
