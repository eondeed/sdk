// 节点的 JSON-RPC 接口（协议规格第 15 节）。提交交易只能走这里。

import { addressOf, type PublicKeys } from "./account.ts";
import { fromHex, hash48 } from "./bytes.ts";
import { EonDeedError } from "./errors.ts";
import { parseJson, type Json, type JsonObject } from "./json.ts";
import type { AccountKeysHex, Amount, AssetStatus, ChainParams, Hex, IssuePayload, NodeStatus, PayPayload, RedeemPayload, Tier, TransferPayload, TxType } from "./types.ts";

export const RPC_TX_REJECTED = -32000;
export const RPC_NOT_FOUND = -32001;
export const RPC_RATE_LIMITED = -32002;

/** 节点明确答复的错误。没有得到答复时抛的是 code 为 network 的 EonDeedError。 */
export class NodeError extends EonDeedError {
  readonly rpcCode: number;
  /**
   * 查询的交易曾在交易池里，后来被移出。final 为 true 表示它的 Nonce 已被别的交易用掉，
   * 在哪个节点上都不会再上链；为 false 时别的节点可能还留着它。
   */
  readonly dropped?: { reason: string; kind: string; final: boolean };

  constructor(rpcCode: number, message: string, data?: JsonObject) {
    super("node", message);
    this.name = "NodeError";
    this.rpcCode = rpcCode;
    if (typeof data?.dropped === "string") this.dropped = { reason: data.dropped, kind: String(data.kind ?? ""), final: data.final === true };
  }
}

export interface NodeAccount {
  address: Hex;
  /** 读取这份状态时的链头高度。 */
  height: number;
  nonce: number;
  /** 下一笔新交易该用的 Nonce，已计入交易池里排队的。 */
  pending_nonce: number;
  balance: Amount;
  registered: boolean;
}

export interface NodeAsset {
  id: Hex;
  height: number;
  issuer: Hex;
  holder: Hex;
  commitment: Hex;
  retention_days: number;
  policy_version: number;
  tier: Tier;
  required_sigs: string[];
  status: AssetStatus;
  version: number;
}

export type NodeTx = {
  txid: Hex;
  wid: Hex;
  status: "pending" | "confirmed";
  type: TxType;
  sender: Hex;
  nonce: number;
  fee: Amount;
  size: number;
  sig_algs: string[];
  payload: AccountKeysHex | PayPayload | IssuePayload | TransferPayload | RedeemPayload;
  /** 以下几项只在已确认时有值。 */
  height?: number;
  index: number;
  block_id?: Hex;
  block_tx_count?: number;
  inclusion_proof?: Hex[];
  raw?: Hex;
};

export interface NodeOptions {
  /** 一次请求最多等多久，默认 15 秒。 */
  timeoutMs?: number;
  /** 换用别的 fetch，例如要走代理或加请求头。 */
  fetch?: typeof fetch;
}

/** 金额在节点的 JSON 里是整数，可以超过 2^53，统一换成十进制字符串。 */
const amount = (v: Json | undefined): Amount => {
  if (typeof v !== "bigint" && !Number.isSafeInteger(v)) throw new EonDeedError("bad_answer", "the node sent an invalid amount");
  return String(v);
};

export class NodeClient {
  readonly url: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  #id = 0;

  constructor(url: string, opts: NodeOptions = {}) {
    this.url = url;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
  }

  /** 调用任意一个方法。下面没有包装的方法用它。 */
  async call(method: string, params?: JsonObject): Promise<Json> {
    const request = this.#fetch;
    let status = 0;
    let text: string;
    try {
      const resp = await request(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method, params }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      status = resp.status;
      text = await resp.text();
    } catch (e) {
      throw new EonDeedError("network", `no answer from ${this.url}`, { cause: e });
    }
    let answer: Json;
    try {
      answer = parseJson(text);
    } catch (e) {
      throw new EonDeedError("network", `unreadable answer from ${this.url} (HTTP ${status})`, { cause: e });
    }
    const { result, error } = (answer ?? {}) as { result?: Json; error?: { code: number; message: string; data?: JsonObject } };
    if (error) throw new NodeError(error.code, error.message, error.data);
    if (result === undefined) throw new EonDeedError("network", `answer from ${this.url} has no result (HTTP ${status})`);
    return result;
  }

  async #get<T>(method: string, params?: JsonObject): Promise<T> {
    return (await this.call(method, params)) as T;
  }

  status(): Promise<NodeStatus> {
    return this.#get("chain_status");
  }

  /** 链 ID、创世哈希、手续费等参数和验证者。旧版节点的结果里没有 genesis_hash，改从 status 取。 */
  async params(): Promise<ChainParams> {
    const p = await this.#get<ChainParams>("chain_params");
    return p.genesis_hash ? p : { ...p, genesis_hash: (await this.status()).genesis_hash };
  }

  async account(address: Hex): Promise<NodeAccount> {
    const a = await this.#get<NodeAccount & { balance: Json }>("account_get", { address: hash48(address, "address") });
    return { ...a, balance: amount(a.balance) };
  }

  /** 账户登记的公钥。取到后核对它们的哈希等于这个地址，节点给不了假的。 */
  async accountKeys(address: Hex): Promise<PublicKeys> {
    const want = hash48(address, "address");
    const k = await this.#get<AccountKeysHex>("account_keys", { address: want });
    const keys = { mldsa44: fromHex(k.mldsa44), slhdsa: fromHex(k.slhdsa_sha2_128s), mlkem768: fromHex(k.mlkem768) };
    if (addressOf(keys) !== want) throw new EonDeedError("bad_answer", `the node sent public keys that do not belong to ${want}`);
    return keys;
  }

  asset(id: Hex, height?: number): Promise<NodeAsset> {
    return this.#get("asset_get", { id: hash48(id, "asset ID"), ...(height !== undefined && { height }) });
  }

  /** 账户名下的仓单，按资产 ID 升序，一次最多 500 张。取下一页时把最后一张的 ID 传给 after。 */
  assets(holder: Hex, { limit, after }: { limit?: number; after?: Hex } = {}): Promise<NodeAsset[]> {
    return this.#get("asset_list", { holder: hash48(holder, "holder"), ...(limit !== undefined && { limit }), ...(after !== undefined && { after: hash48(after, "after") }) });
  }

  async tx(txid: Hex, raw = false): Promise<NodeTx> {
    const t = await this.#get<NodeTx>("tx_get", { txid: hash48(txid, "transaction ID"), ...(raw && { raw }) });
    const p = t.payload as { amount?: Json };
    return { ...t, fee: amount(t.fee), ...(t.type === "PAY" && { payload: { ...p, amount: amount(p.amount) } as PayPayload }) };
  }

  /** 提交一笔交易。同一笔可以重复提交，不会执行两次。一般用 Chain.send，它会处理没有答复的情况。 */
  submit(raw: Hex): Promise<{ txid: Hex; status?: "pending" | "confirmed" }> {
    return this.#get("tx_submit", { tx: raw });
  }
}
