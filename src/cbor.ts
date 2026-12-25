// 协议用的确定性 CBOR（RFC 8949 第 4.2 节，协议规格第 1 节）。
// 只实现协议用到的几种类型：整数、字节串、文本、数组、映射、布尔值和 null。

import { concatBytes } from "@noble/hashes/utils.js";
import { compareBytes } from "./bytes.ts";

export type Cbor = null | boolean | number | bigint | string | Uint8Array | readonly Cbor[] | ReadonlyMap<string, Cbor>;

export const MAX_UINT64 = 2n ** 64n - 1n;
const MIN_INT64 = -(2n ** 63n);

const utf8 = new TextEncoder();

/** 类型和长度，长度用最短的写法。 */
function head(major: number, n: bigint): Uint8Array {
  const m = major << 5;
  if (n < 24n) return Uint8Array.of(m | Number(n));
  const [info, size] = n < 0x100n ? [24, 1] : n < 0x10000n ? [25, 2] : n < 0x100000000n ? [26, 4] : [27, 8];
  const out = new Uint8Array(1 + size);
  out[0] = m | info;
  for (let i = size; i > 0; i--, n >>= 8n) out[i] = Number(n & 0xffn);
  return out;
}

function collect(v: Cbor, out: Uint8Array[]): void {
  if (v === null) out.push(Uint8Array.of(0xf6));
  else if (typeof v === "boolean") out.push(Uint8Array.of(v ? 0xf5 : 0xf4));
  else if (typeof v === "number" || typeof v === "bigint") {
    const n = BigInt(v); // 小数会在这里抛错
    if (n > MAX_UINT64 || n < MIN_INT64) throw new RangeError(`integer ${n} does not fit in 64 bits`);
    out.push(n >= 0n ? head(0, n) : head(1, -1n - n));
  } else if (typeof v === "string") {
    const b = utf8.encode(v);
    out.push(head(3, BigInt(b.length)), b);
  } else if (v instanceof Uint8Array) out.push(head(2, BigInt(v.length)), v);
  else if (v instanceof Map) {
    const items = [...(v as ReadonlyMap<string, Cbor>)].map(([k, x]) => [encode(k), x] as const).sort((a, b) => compareBytes(a[0], b[0]));
    out.push(head(5, BigInt(items.length)));
    for (const [k, x] of items) {
      out.push(k);
      collect(x, out);
    }
  } else {
    const items = v as readonly Cbor[];
    out.push(head(4, BigInt(items.length)));
    for (const x of items) collect(x, out);
  }
}

export function encode(v: Cbor): Uint8Array<ArrayBuffer> {
  const out: Uint8Array[] = [];
  collect(v, out);
  return new Uint8Array(concatBytes(...out));
}

/**
 * 严格的解码器。每一步都检查用的是最短写法、类型和长度符合预期，
 * 所以能读完的输入一定就是唯一的规范编码。
 */
export class Reader {
  readonly #data: Uint8Array;
  #at = 0;

  constructor(data: Uint8Array) {
    this.#data = data;
  }

  #take(n: number): Uint8Array<ArrayBuffer> {
    if (n > this.#data.length - this.#at) throw new Error("unexpected end of CBOR data");
    return new Uint8Array(this.#data.subarray(this.#at, (this.#at += n)));
  }

  #head(): [major: number, value: bigint] {
    const first = this.#take(1)[0]!;
    const info = first & 31;
    let n = BigInt(info);
    if (info >= 24) {
      if (info > 27) throw new Error("indefinite-length or reserved CBOR item");
      n = 0n;
      for (const b of this.#take(1 << (info - 24))) n = (n << 8n) | BigInt(b);
      const least = [24n, 0x100n, 0x10000n, 0x100000000n][info - 24]!;
      if (n < least) throw new Error("CBOR length is not in its shortest form");
    }
    return [first >> 5, n];
  }

  #expect(major: number, what: string): bigint {
    const [m, n] = this.#head();
    if (m !== major) throw new Error(`expected ${what} in CBOR data`);
    return n;
  }

  /** 无符号整数，不超过 max。 */
  uint(max: bigint): bigint {
    const n = this.#expect(0, "an unsigned integer");
    if (n > max) throw new Error(`integer ${n} is out of range`);
    return n;
  }

  /** 字节串。给了 size 就检查长度。 */
  bytes(size?: number): Uint8Array<ArrayBuffer> {
    const n = Number(this.#expect(2, "a byte string"));
    if (size !== undefined && n !== size) throw new Error(`expected ${size} bytes, got ${n}`);
    return this.#take(n);
  }

  text(): string {
    return this.#text(Number(this.#expect(3, "a text string")));
  }

  #text(n: number): string {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(this.#take(n));
  }

  /** 数组的元素个数。给了 size 就检查个数。 */
  array(size?: number): number {
    const n = Number(this.#expect(4, "an array"));
    if (size !== undefined && n !== size) throw new Error(`expected ${size} elements, got ${n}`);
    return n;
  }

  /** 任意一个值。映射的键必须是文本，按编码后的字节严格递增。 */
  value(maxDepth: number): Cbor {
    if (maxDepth < 0) throw new Error("CBOR data is nested too deeply");
    const start = this.#at;
    const [major, n] = this.#head();
    switch (major) {
      case 0:
        return n;
      case 1:
        if (n >= -MIN_INT64) throw new Error("integer is out of range");
        return -1n - n;
      case 2:
        return this.#take(Number(n));
      case 3:
        return this.#text(Number(n));
      case 4:
        return Array.from({ length: this.#count(n) }, () => this.value(maxDepth - 1));
      case 5: {
        const out = new Map<string, Cbor>();
        let last: Uint8Array | undefined;
        for (let i = this.#count(n); i > 0; i--) {
          const from = this.#at;
          const key = this.text();
          const raw = this.#data.subarray(from, this.#at);
          if (last && compareBytes(last, raw) >= 0) throw new Error("CBOR map keys are not in order");
          last = raw;
          out.set(key, this.value(maxDepth - 1));
        }
        return out;
      }
      default: {
        const simple = this.#data[start];
        if (simple === 0xf4) return false;
        if (simple === 0xf5) return true;
        if (simple === 0xf6) return null;
        throw new Error("unsupported CBOR item");
      }
    }
  }

  /** 每个元素至少占一个字节，个数比剩下的字节还多就不用往下读了。 */
  #count(n: bigint): number {
    if (n > BigInt(this.#data.length - this.#at)) throw new Error("unexpected end of CBOR data");
    return Number(n);
  }

  /** 确认没有剩下的字节。 */
  end(): void {
    if (this.#at !== this.#data.length) throw new Error("trailing bytes after CBOR data");
  }
}
