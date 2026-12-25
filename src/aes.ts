import { EonDeedError } from "./errors.ts";

const copy = (b: Uint8Array) => new Uint8Array(b);

/** AES-256-GCM，用运行环境自带的 WebCrypto。网页里只有 https 和 localhost 才有它。 */
export async function aesGcm(op: "encrypt" | "decrypt", key: Uint8Array, nonce: Uint8Array, data: Uint8Array, aad: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new EonDeedError("unsupported", "WebCrypto is not available; web pages must be served over https");
  const k = await subtle.importKey("raw", copy(key), "AES-GCM", false, [op]);
  return new Uint8Array(await subtle[op]({ name: "AES-GCM", iv: copy(nonce), additionalData: copy(aad) }, k, copy(data)));
}
