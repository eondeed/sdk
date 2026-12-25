// 钱包的密钥文件（*.key.json）：公钥和地址是明文，私钥材料用口令加密。

import { argon2idAsync } from "@noble/hashes/argon2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import { Account } from "./account.ts";
import { aesGcm } from "./aes.ts";
import { fromHex, HASH_SIZE, hash48, toHex } from "./bytes.ts";
import { encode, Reader } from "./cbor.ts";
import { EonDeedError, invalid } from "./errors.ts";
import type { Hex } from "./types.ts";

interface Kdf {
  name: string;
  time: number;
  memory_kib: number;
  threads: number;
  salt: Hex;
}

export interface Keyfile {
  version: number;
  name: string;
  address: Hex;
  public_keys: { mldsa44: Hex; slhdsa_sha2_128s: Hex; mlkem768: Hex };
  kdf: Kdf;
  cipher: string;
  nonce: Hex;
  ciphertext: Hex;
}

/** 文件里的参数由写文件的人定，太大的不算：一个文件不该占掉全部内存。 */
const MAX_MEMORY_KIB = 1 << 20;
const MAX_TIME = 100;

function derive(password: string, kdf: Kdf): Promise<Uint8Array> {
  const { time, memory_kib, threads } = kdf;
  if (kdf.name !== "argon2id") throw invalid(`unsupported key derivation ${kdf.name}`);
  if (!(time >= 1 && time <= MAX_TIME) || !(memory_kib >= 8 && memory_kib <= MAX_MEMORY_KIB) || !(threads >= 1 && threads <= 255)) throw invalid("key derivation parameters are out of range");
  const salt = fromHex(kdf.salt, undefined, "kdf.salt");
  if (salt.length < 16) throw invalid("kdf.salt is too short");
  return argon2idAsync(new TextEncoder().encode(password), salt, { t: time, m: memory_kib, p: threads, dkLen: 32 });
}

/** 把密文绑定到格式版本和地址，不能挪到别的密钥文件里。 */
const aad = (address: Hex) => concatBytes(new TextEncoder().encode("rwa-keyfile-v1:"), fromHex(address, HASH_SIZE, "address"));

/** 用口令加密账户，得到的文件可以放进钱包的 keys 目录。name 就是文件名里的账户名。 */
export async function encryptKeyfile(account: Account, name: string, password: string): Promise<Keyfile> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(name)) throw invalid("name may only contain letters, digits, _ and -, up to 32 characters");
  if (!password) throw invalid("password must not be empty");
  const kdf: Kdf = { name: "argon2id", time: 3, memory_kib: 64 << 10, threads: 4, salt: toHex(randomBytes(16)) };
  const nonce = randomBytes(12);
  const s = account.exportSecrets();
  const plain = encode([s.mldsaSeed, s.slhdsaPrivate, s.mlkemSeed]);
  const ciphertext = await aesGcm("encrypt", await derive(password, kdf), nonce, plain, aad(account.address));
  const k = account.publicKeys;
  return {
    version: 1,
    name,
    address: account.address,
    public_keys: { mldsa44: toHex(k.mldsa44), slhdsa_sha2_128s: toHex(k.slhdsa), mlkem768: toHex(k.mlkem768) },
    kdf,
    cipher: "aes-256-gcm",
    nonce: toHex(nonce),
    ciphertext: toHex(ciphertext),
  };
}

/** 用口令打开密钥文件。 */
export async function decryptKeyfile(file: Keyfile | string, password: string): Promise<Account> {
  const f = typeof file === "string" ? (JSON.parse(file) as Keyfile) : file;
  if (f.version !== 1 || f.cipher !== "aes-256-gcm") throw invalid("unsupported key file");
  const address = hash48(f.address, "address");
  const key = await derive(password, f.kdf);
  let plain: Uint8Array;
  try {
    plain = await aesGcm("decrypt", key, fromHex(f.nonce, 12, "nonce"), fromHex(f.ciphertext), aad(address));
  } catch (e) {
    if (e instanceof EonDeedError) throw e;
    throw new EonDeedError("wrong_password", "wrong password, or the key file was modified", { cause: e });
  }
  const r = new Reader(plain);
  r.array(3);
  const account = Account.fromSecrets({ mldsaSeed: r.bytes(), slhdsaPrivate: r.bytes(), mlkemSeed: r.bytes() });
  r.end();
  if (account.address !== address) throw invalid("the address in the key file does not match its keys");
  return account;
}
