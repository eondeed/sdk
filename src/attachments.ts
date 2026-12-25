// 仓单的附件（协议规格第 16.1、16.3 节）。附件不上链：文件名、长度和 SHA3-384 写进资料的
// attachments 清单，资料的承诺因此也覆盖了附件。内容逐个加密，放在资料包的 files 里。

import { sha3_384 } from "@noble/hashes/sha3.js";
import { toHex } from "./bytes.ts";
import { invalid } from "./errors.ts";
import type { Json, JsonObject } from "./json.ts";
import type { Hex } from "./types.ts";

/** 资料里登记附件的键。 */
export const LIST_KEY = "attachments";

const MAX_FILES = 20;
const MAX_FILE_BYTES = 20 << 20;
const MAX_TOTAL_BYTES = 50 << 20;
const MAX_NAME_BYTES = 200;

/** 随仓单附上的一个文件。 */
export interface Attachment {
  name: string;
  data: Uint8Array;
}

/** 资料里登记的一个附件。sha3_384 不带用途标识，用 openssl dgst -sha3-384 就能自己核对。 */
export type ListedFile = { name: string; size: number; sha3_384: Hex };

/**
 * 名字由签发的人起，打开的人要用它存文件：不能带路径，不能是某个系统上存不了的名字，
 * 也不能有改变文字方向的控制符（它能把 exe 显示成 pdf）。
 */
function usableName(name: string): boolean {
  if (!name || !name.isWellFormed() || new TextEncoder().encode(name).length > MAX_NAME_BYTES) return false;
  if (/[/\\:*?"<>|\p{Cc}\p{Bidi_Control}]/u.test(name) || /^[.\p{White_Space}]|[.\p{White_Space}]$/u.test(name)) return false;
  return !/^(?:(?:con|prn|aux|nul)\p{White_Space}*|(?:com|lpt)[0-9])$/iu.test(name.split(".")[0]!);
}

/** 签发和打开用同一套规则：SDK 写出来的，钱包一定读得回来。 */
function check(files: readonly { name: string; size: number }[]): void {
  if (files.length > MAX_FILES) throw invalid(`a receipt can have at most ${MAX_FILES} attachments`);
  const seen = new Set<string>();
  let total = 0;
  for (const { name, size } of files) {
    const quoted = JSON.stringify(name);
    if (typeof name !== "string" || !usableName(name)) throw invalid(`attachment name ${quoted} cannot be used`);
    // 有的文件系统不分大小写。逐个字符转换，不受上下文影响。
    const key = Array.from(name, (c) => (c === "\u0130" ? "i" : c.toLowerCase())).join("");
    if (seen.has(key)) throw invalid(`two attachments are named ${quoted}`);
    seen.add(key);
    if (!(size > 0 && size <= MAX_FILE_BYTES)) throw invalid(`attachment ${quoted} must have 1 byte to ${MAX_FILE_BYTES >> 20} MiB`);
    total += size;
  }
  if (total > MAX_TOTAL_BYTES) throw invalid(`attachments are larger than ${MAX_TOTAL_BYTES >> 20} MiB in total`);
}

const digest = (data: Uint8Array): Hex => toHex(sha3_384(data));

/** 由附件得出写进资料的清单。 */
export function listFiles(files: readonly Attachment[]): ListedFile[] {
  for (const f of files) if (!(f.data instanceof Uint8Array)) throw invalid("attachment data must be a Uint8Array");
  check(files.map((f) => ({ name: f.name, size: f.data.length })));
  return files.map((f) => ({ name: f.name, size: f.data.length, sha3_384: digest(f.data) }));
}

/** 读出资料里的清单。 */
export function readList(list: Json | undefined): ListedFile[] {
  if (!Array.isArray(list) || list.length === 0) throw invalid("the document has no list of attachments");
  const out = list.map((x): ListedFile => {
    const { name, size, sha3_384: hash, ...rest } = (x ?? {}) as JsonObject;
    if (typeof name !== "string" || typeof size !== "number" || typeof hash !== "string" || !/^[0-9a-f]{96}$/.test(hash) || Object.keys(rest).length > 0) throw invalid("the list of attachments is malformed");
    return { name, size, sha3_384: hash };
  });
  check(out);
  return out;
}

export function matches(listed: ListedFile, data: Uint8Array): boolean {
  return data.length === listed.size && digest(data) === listed.sha3_384;
}
