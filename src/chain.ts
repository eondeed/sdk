import { randomBytes } from "@noble/hashes/utils.js";
import type { Account } from "./account.ts";
import type { Attachment } from "./attachments.ts";
import { hash48 } from "./bytes.ts";
import { canonicalizeDocument, commitmentOf, grantPackage, openPackage, SALT_SIZE, sealPackage, type PackageContent, type ReceiptPackage } from "./document.ts";
import { EonDeedError, invalid } from "./errors.ts";
import type { JsonObject } from "./json.ts";
import { NodeClient, NodeError, RPC_NOT_FOUND, RPC_RATE_LIMITED, RPC_TX_REJECTED, type NodeAsset, type NodeOptions, type NodeTx } from "./node.ts";
import { assetIdOf, decodeTx, signTx, type Payload, type SignedTx } from "./tx.ts";
import type { ChainParams, Hex } from "./types.ts";

export interface ConnectOptions extends NodeOptions {
  /** 填上之后，节点报的链不是它就报错。 */
  chainId?: string;
  /** 两条链可以取同一个链 ID，签名只覆盖链 ID。创世哈希才能认准一条链。 */
  genesisHash?: Hex;
  /** 手续费超过这个数就不签。费率是节点报的，这是防止它乱报价。默认 1 RWC。 */
  maxFee?: bigint;
}

export interface SignOptions {
  /** 默认用节点给出的下一个 Nonce。前一笔还没发出去就要签下一笔时，自己从这里依次加 1。 */
  nonce?: bigint | number;
  /** 在最低手续费之上多付的数额，用来提高打包优先级。 */
  tip?: bigint;
}

export interface SendOptions {
  /** 是否等到上链，默认等。 */
  wait?: boolean;
  /** 最多等多久，默认 60 秒。 */
  timeoutMs?: number;
}

export interface Receipt {
  txid: Hex;
  status: "pending" | "confirmed";
  /** 所在区块的高度，确认之后才有。 */
  height?: number;
  /** 签发、转让和核销针对的仓单。 */
  assetId?: Hex;
}

/**
 * 发送交易时的错误，code 有这几种：
 *   rejected     节点拒绝了它
 *   dropped      节点收下后又把它移出了交易池
 *   unconfirmed  节点收下了，在限定的时间里没有等到上链
 *   unknown      没有得到答复，不知道节点收到没有
 */
export class TxError extends EonDeedError {
  readonly tx: SignedTx;
  /**
   * true：这笔交易确定不会生效，可以为同一件事另签一笔。
   * false：它可能已经生效，或者之后还会生效，直接另签一笔可能重复付款。
   * 用 send(error.tx) 把它原样再发一次；一定要换一笔的话，签的时候把 nonce 指定成
   * error.tx.nonce：同一个 Nonce 至多有一笔生效。
   */
  readonly canReplace: boolean;

  constructor(code: "rejected" | "dropped" | "unconfirmed" | "unknown", message: string, tx: SignedTx, canReplace: boolean, cause?: unknown) {
    super(code, message, { cause });
    this.name = "TxError";
    this.tx = tx;
    this.canReplace = canReplace;
  }
}

const RETRIES = 3;
const POLL_MS = 1000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** 连到一个节点，例如 connect("https://rpc.eondeed.com")。 */
export function connect(url: string, opts?: ConnectOptions): Chain {
  return new Chain(new NodeClient(url, opts), opts);
}

/**
 * 签名和发送交易。sign 开头的方法只签不发，返回签好的交易；先把它的 raw 存下来，
 * 再用 send 发出。这样不管断线还是程序重启，都能把同一笔原样重发，不会重复付款。
 */
export class Chain {
  readonly node: NodeClient;
  readonly #opts: ConnectOptions;
  /** 签好了还从没发过的交易。只有它们被拒绝时，才能断定别的节点上也没有。 */
  readonly #unsent = new WeakSet<SignedTx>();
  /**
   * 发过、结果还不明的交易 ID。签名是确定性的：为同一件事再签一次，得到的可能是
   * 一模一样的字节，那就还是原来那一笔，不能当成没发过的。
   */
  readonly #doubtful = new Set<Hex>();

  constructor(node: NodeClient, opts: ConnectOptions = {}) {
    this.node = node;
    this.#opts = opts;
  }

  /** 链的参数，同时核对是不是 connect 时指定的那条链。 */
  async info(): Promise<ChainParams> {
    const p = await this.node.params();
    const { chainId, genesisHash } = this.#opts;
    if (chainId !== undefined && p.chain_id !== chainId) throw new EonDeedError("wrong_chain", `expected chain ${chainId}, the node is on ${p.chain_id}`);
    if (genesisHash !== undefined && p.genesis_hash !== hash48(genesisHash, "genesisHash")) throw new EonDeedError("wrong_chain", `the node is on another chain with genesis ${p.genesis_hash}`);
    return p;
  }

  async #begin(account: Account, opts: SignOptions = {}) {
    const [{ chain_id: chainId, params }, state] = await Promise.all([this.info(), this.node.account(account.address)]);
    const nonce = BigInt(opts.nonce ?? state.pending_nonce);
    const sign = (payload: Payload, dual = false): SignedTx => {
      if (payload.type !== "REGISTER" && !state.registered) throw new EonDeedError("not_registered", `account ${account.address} is not registered yet, send signRegister first`);
      const fees = { baseFee: BigInt(params.base_fee), registerFee: BigInt(params.register_fee), tip: opts.tip, maxFee: this.#opts.maxFee ?? 1_000_000n };
      const tx = signTx(account, { chainId, nonce, payload }, fees, dual);
      this.#unsent.add(tx);
      return tx;
    };
    return { chainId, params, state, nonce, sign };
  }

  /** 登记账户的三把公钥。每个账户做一次，之前要先有余额付手续费。 */
  async signRegister(account: Account, opts?: SignOptions): Promise<SignedTx> {
    const { state, sign } = await this.#begin(account, opts);
    if (state.registered) throw new EonDeedError("already_registered", `account ${account.address} is already registered`);
    return sign({ type: "REGISTER", keys: account.publicKeys });
  }

  /** 转账。amount 是最小单位，用 parseAmount("1.5rwc") 换算。收款地址可以还没登记。 */
  async signPay(account: Account, { to, amount }: { to: Hex; amount: bigint }, opts?: SignOptions): Promise<SignedTx> {
    return (await this.#begin(account, opts)).sign({ type: "PAY", to, amount });
  }

  /**
   * 签发仓单，可以附上文件。资料和附件都不上链，链上只有它们的承诺；内容加密在返回的
   * pkg 里，发行人和持有人都能打开。承诺用的盐只在 pkg 里，发出交易之前一定要先把它存好。
   */
  async signIssue(
    account: Account,
    { holder, retentionDays, document, files }: { holder: Hex; retentionDays: number; document: string | JsonObject; files?: readonly Attachment[] },
    opts?: SignOptions,
  ): Promise<{ tx: SignedTx; assetId: Hex; pkg: ReceiptPackage }> {
    const canonical = canonicalizeDocument(document, files);
    const { chainId, params, nonce, sign } = await this.#begin(account, opts);
    const to = hash48(holder, "holder");
    const recipients = to === account.address ? [account.publicKeys] : [account.publicKeys, await this.node.accountKeys(to)];
    const assetId = assetIdOf(chainId, account.address, nonce);
    const salt = randomBytes(SALT_SIZE);
    // 达到链规定的天数就要双签，规则和节点相同。
    const dual = params.dual_sig_min_days > 0 && retentionDays >= params.dual_sig_min_days;
    const tx = sign({ type: "ISSUE", holder: to, commitment: commitmentOf(assetId, salt, canonical), retentionDays }, dual);
    return { tx, assetId, pkg: await sealPackage(chainId, assetId, salt, canonical, recipients, files) };
  }

  async #held(account: Account, assetId: Hex): Promise<NodeAsset> {
    const a = await this.node.asset(assetId);
    if (a.holder !== account.address) throw invalid(`receipt ${a.id} is held by another account`);
    if (a.status !== "active") throw invalid(`receipt ${a.id} is already redeemed`);
    return a;
  }

  /** 把仓单转让给另一个已登记的账户。对方要看资料的话，另外用 grantPackage 授权。 */
  async signTransfer(account: Account, { assetId, to }: { assetId: Hex; to: Hex }, opts?: SignOptions): Promise<SignedTx> {
    const [a, receiver, { sign }] = await Promise.all([this.#held(account, assetId), this.node.account(to), this.#begin(account, opts)]);
    // 不先查的话，节点会收下这笔交易，到打包时才移出。
    if (!receiver.registered) throw new EonDeedError("not_registered", `the receiver ${receiver.address} is not registered yet`);
    return sign({ type: "TRANSFER", assetId: a.id, to: hash48(to, "to"), expectedVersion: BigInt(a.version) }, a.tier === "dual");
  }

  /** 核销仓单。核销之后不能再转让。 */
  async signRedeem(account: Account, { assetId }: { assetId: Hex }, opts?: SignOptions): Promise<SignedTx> {
    const [a, { sign }] = await Promise.all([this.#held(account, assetId), this.#begin(account, opts)]);
    return sign({ type: "REDEEM", assetId: a.id, expectedVersion: BigInt(a.version) }, a.tier === "dual");
  }

  /**
   * 发出交易，默认等到上链。可以传签好的交易，也可以传存下来的 raw。
   * 没有收到答复时会把同一笔原样重发几次；节点对重复提交只算一次。失败时抛 TxError。
   */
  async send(tx: SignedTx | Hex, opts: SendOptions = {}): Promise<Receipt> {
    const t = typeof tx === "string" ? decodeTx(tx) : tx;
    if (this.#opts.chainId !== undefined || this.#opts.genesisHash !== undefined) await this.info();
    try {
      const done = await this.#send(t, opts);
      this.#doubtful.delete(t.txid);
      return done;
    } catch (e) {
      if (e instanceof TxError && e.canReplace) this.#doubtful.delete(t.txid);
      else this.#doubtful.add(t.txid);
      throw e;
    }
  }

  async #send(t: SignedTx, { wait = true, timeoutMs = 60_000 }: SendOptions): Promise<Receipt> {
    // 之前发过、或者从别处读回来的交易，可能已经在别的节点上了。
    let maybeSent = !this.#unsent.delete(t) || this.#doubtful.has(t.txid);
    let known: Pick<NodeTx, "status" | "height"> | undefined;
    for (let i = 0; ; i++) {
      try {
        known = { status: (await this.node.submit(t.raw)).status ?? "pending" };
        break;
      } catch (e) {
        const rpcCode = e instanceof NodeError ? e.rpcCode : 0;
        if (rpcCode === RPC_TX_REJECTED) {
          if (!maybeSent) throw new TxError("rejected", (e as Error).message, t, true, e);
          known = await this.#settle(t, e as NodeError);
          break;
        }
        // 限流是在处理之前就挡回来的。其他情况都说不准节点有没有收下。
        if (rpcCode !== RPC_RATE_LIMITED) maybeSent = true;
        if (i >= RETRIES) {
          if (maybeSent) throw new TxError("unknown", `no clear answer after ${i + 1} attempts: ${(e as Error).message}`, t, false, e);
          throw new TxError("rejected", (e as Error).message, t, true, e);
        }
        await sleep(500 * 2 ** i);
      }
    }
    return wait && known.height === undefined ? this.wait(t, timeoutMs) : receipt(t, known);
  }

  /**
   * 重发时节点不收，不说明上一次没有送到。先查它在不在；不在的话，只有它的 Nonce
   * 已经被别的交易用掉，才能断定它不会再生效。
   */
  async #settle(t: SignedTx, refused: NodeError): Promise<NodeTx> {
    const find = () =>
      this.node.tx(t.txid).catch((e: unknown) => {
        if (e instanceof NodeError && e.rpcCode === RPC_NOT_FOUND) return undefined;
        throw e;
      });
    try {
      const first = await find();
      if (first) return first;
      if (BigInt((await this.node.account(t.sender)).nonce) > t.nonce) {
        // 用掉这个 Nonce 的可能正是它自己：第一次查的时候还没上链。所以再查一次。
        const again = await find();
        if (again) return again;
        throw new TxError("rejected", refused.message, t, true, refused);
      }
    } catch (e) {
      if (e instanceof TxError) throw e;
    }
    throw new TxError("unknown", `the node refused it this time (${refused.message}), but an earlier attempt may still take effect`, t, false, refused);
  }

  /** 等一笔已经发出的交易上链。 */
  async wait(tx: SignedTx, timeoutMs = 60_000): Promise<Receipt> {
    for (const until = Date.now() + timeoutMs; ; await sleep(POLL_MS)) {
      try {
        const found = await this.node.tx(tx.txid);
        if (found.status === "confirmed") return receipt(tx, found);
      } catch (e) {
        const dropped = e instanceof NodeError ? e.dropped : undefined;
        if (dropped) throw new TxError("dropped", dropped.reason, tx, dropped.final, e);
        // 没有答复，或者这个节点暂时还没有它：接着等。
      }
      if (Date.now() >= until) throw new TxError("unconfirmed", `not confirmed within ${timeoutMs} ms`, tx, false);
    }
  }

  /** 打开资料包，并核对它就是链上那张仓单的资料。 */
  async openPackage(account: Account, pkg: ReceiptPackage): Promise<PackageContent & { asset: NodeAsset }> {
    const content = await openPackage(pkg, account);
    const { chain_id } = await this.info();
    if (pkg.chain_id !== chain_id) throw new EonDeedError("wrong_chain", `the package belongs to chain ${pkg.chain_id}`);
    const asset = await this.node.asset(pkg.asset_id);
    if (asset.commitment !== commitmentOf(asset.id, content.salt, content.canonical)) throw new EonDeedError("document_mismatch", "the document is not the one recorded on chain");
    return { ...content, asset };
  }

  /** 让另一个已登记的账户也能打开资料包，返回新的一份。授权无法撤回。 */
  async grantPackage(account: Account, pkg: ReceiptPackage, to: Hex): Promise<ReceiptPackage> {
    return grantPackage(pkg, account, await this.node.accountKeys(to));
  }
}

function receipt(t: SignedTx, { status, height }: Pick<NodeTx, "status" | "height">): Receipt {
  return { txid: t.txid, status, ...(height !== undefined && { height }), ...(t.assetId && { assetId: t.assetId }) };
}
