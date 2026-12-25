import { randomBytes } from "@noble/hashes/utils.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
import { toHex } from "./bytes.ts";
import { invalid } from "./errors.ts";
import { sum } from "./hash.ts";
import type { Hex } from "./types.ts";

/** 交易签名的用途上下文。换一种用途的签名不能当交易签名用。 */
const TX_CONTEXT = new TextEncoder().encode("rwa/v1/tx-sig");

/** 交易里可以出现的两种签名算法，数字是写进交易的标识。 */
export const SIG_ML_DSA_44 = 1;
export const SIG_SLH_DSA_128S = 2;
export type SigAlgId = typeof SIG_ML_DSA_44 | typeof SIG_SLH_DSA_128S;

export const SIG_SIZE: Record<SigAlgId, number> = { [SIG_ML_DSA_44]: 2420, [SIG_SLH_DSA_128S]: 7856 };

/** 一个账户登记的三把公钥。 */
export interface PublicKeys {
  mldsa44: Uint8Array;
  slhdsa: Uint8Array;
  mlkem768: Uint8Array;
}

/** 三份私钥材料。拿到它们就等于拿到账户，只能加密保存。 */
export interface AccountSecrets {
  /** ML-DSA-44 的 32 字节种子。 */
  mldsaSeed: Uint8Array;
  /** SLH-DSA-SHA2-128s 的 64 字节私钥。 */
  slhdsaPrivate: Uint8Array;
  /** ML-KEM-768 的 64 字节种子。 */
  mlkemSeed: Uint8Array;
}

/** 地址就是三把公钥的哈希。 */
export function addressOf(keys: PublicKeys): Hex {
  return toHex(sum("rwa/v1/addr", keys.mldsa44, keys.slhdsa, keys.mlkem768));
}

/**
 * 一个账户，持有三把私钥：ML-DSA-44 签所有交易，SLH-DSA 为登记和长期仓单加签，
 * ML-KEM-768 用来打开发给自己的资料包。私钥只留在本机，不会发给节点。
 */
export class Account {
  readonly address: Hex;
  readonly publicKeys: PublicKeys;
  readonly #secrets: AccountSecrets;
  readonly #mldsa: Uint8Array;
  readonly #kem: Uint8Array;

  private constructor(secrets: AccountSecrets) {
    const size = (b: Uint8Array, n: number, what: string) => {
      if (!(b instanceof Uint8Array) || b.length !== n) throw invalid(`${what} must be ${n} bytes`);
    };
    size(secrets.mldsaSeed, 32, "mldsaSeed");
    size(secrets.slhdsaPrivate, 64, "slhdsaPrivate");
    size(secrets.mlkemSeed, 64, "mlkemSeed");
    this.#secrets = { mldsaSeed: secrets.mldsaSeed.slice(), slhdsaPrivate: secrets.slhdsaPrivate.slice(), mlkemSeed: secrets.mlkemSeed.slice() };
    const d = ml_dsa44.keygen(this.#secrets.mldsaSeed);
    const k = ml_kem768.keygen(this.#secrets.mlkemSeed);
    this.#mldsa = d.secretKey;
    this.#kem = k.secretKey;
    this.publicKeys = { mldsa44: d.publicKey, slhdsa: slh_dsa_sha2_128s.getPublicKey(this.#secrets.slhdsaPrivate), mlkem768: k.publicKey };
    this.address = addressOf(this.publicKeys);
  }

  /** 用系统随机源生成一个新账户。没有保存下来的账户找不回来。 */
  static generate(): Account {
    return new Account({ mldsaSeed: randomBytes(32), slhdsaPrivate: slh_dsa_sha2_128s.keygen().secretKey, mlkemSeed: randomBytes(64) });
  }

  static fromSecrets(secrets: AccountSecrets): Account {
    return new Account(secrets);
  }

  /** 取出私钥材料。要存成文件的话用 encryptKeyfile。 */
  exportSecrets(): AccountSecrets {
    const s = this.#secrets;
    return { mldsaSeed: s.mldsaSeed.slice(), slhdsaPrivate: s.slhdsaPrivate.slice(), mlkemSeed: s.mlkemSeed.slice() };
  }

  /**
   * 对交易正文签名。用确定性模式：同样的内容总是得到同样的字节。
   * SLH-DSA 要算零点几秒到几秒，网页里最好放进 Web Worker。
   */
  sign(alg: SigAlgId, body: Uint8Array): Uint8Array {
    const opts = { context: TX_CONTEXT, extraEntropy: false } as const;
    return alg === SIG_ML_DSA_44 ? ml_dsa44.sign(body, this.#mldsa, opts) : slh_dsa_sha2_128s.sign(body, this.#secrets.slhdsaPrivate, opts);
  }

  /** 从封装密文恢复共享秘密，打开资料包时用。 */
  decapsulate(ciphertext: Uint8Array): Uint8Array {
    return ml_kem768.decapsulate(ciphertext, this.#kem);
  }
}
