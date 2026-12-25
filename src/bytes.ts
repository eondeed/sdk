import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { invalid } from "./errors.ts";
import type { Hex } from "./types.ts";

/** 地址、交易 ID、资产 ID 和承诺都是 48 字节。 */
export const HASH_SIZE = 48;

export const toHex = (b: Uint8Array): Hex => bytesToHex(b);

/** 解析十六进制。给了 size 就检查字节数。what 用在报错里。 */
export function fromHex(text: string, size?: number, what = "value"): Uint8Array<ArrayBuffer> {
  if (typeof text !== "string" || !/^(?:[0-9a-fA-F]{2})*$/.test(text)) throw invalid(`${what} is not a hex string`);
  if (size !== undefined && text.length !== size * 2) throw invalid(`${what} must be ${size} bytes, got ${text.length / 2}`);
  return new Uint8Array(hexToBytes(text));
}

/** 检查 48 字节的十六进制并统一成小写，之后就能直接用 === 比较。 */
export function hash48(text: string, what: string): Hex {
  return toHex(fromHex(text, HASH_SIZE, what));
}

/** 标准 base64。资料包里的附件用它，不用十六进制，文件能小三分之一。 */
export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** 按字节比较先后，返回负数、0 或正数。 */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}
