// 区块链浏览器的查询接口（rwascan 的 /api/v1）。只能查，不能发交易。

import { EonDeedError } from "./errors.ts";
import type {
  AccountDetail,
  AssetDetail,
  AssetRow,
  BlockDetail,
  BlockRow,
  ChainParams,
  NodeInfo,
  Page,
  PageParams,
  ProofResult,
  SearchResult,
  StreamHandlers,
  Summary,
  TxDetail,
  TxRow,
  ValidatorList,
} from "./types.ts";

export interface TxQuery extends PageParams {
  type?: string;
  addr?: string;
}

export interface AssetQuery extends PageParams {
  status?: string;
  tier?: string;
  issuer?: string;
  holder?: string;
}

/** 全部查询接口。HTTP 实现和演示用的假实现都满足它。 */
export interface Api {
  summary(): Promise<Summary>;
  blocks(q?: PageParams): Promise<Page<BlockRow>>;
  block(ref: string | number): Promise<BlockDetail>;
  txs(q?: TxQuery): Promise<Page<TxRow>>;
  tx(id: string, raw?: boolean): Promise<TxDetail>;
  account(addr: string): Promise<AccountDetail>;
  accountProof(addr: string, height?: number): Promise<ProofResult>;
  assets(q?: AssetQuery): Promise<Page<AssetRow>>;
  asset(id: string, height?: number): Promise<AssetDetail>;
  assetProof(id: string, height?: number): Promise<ProofResult>;
  validators(): Promise<ValidatorList>;
  nodes(): Promise<{ items: NodeInfo[] }>;
  params(): Promise<ChainParams>;
  search(q: string): Promise<SearchResult>;
  series(limit?: number): Promise<{ items: BlockRow[] }>;
  /** 订阅新区块，返回取消订阅的函数。用到 EventSource，网页里都有，Node 里要自己装一个。 */
  subscribe(h: StreamHandlers): () => void;
}

/** 查询失败。没有连上时 status 是 0，code 是 offline；其余 code 由后端给出。 */
export class ApiError extends EonDeedError {
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(code, message);
    this.name = "ApiError";
    this.status = status;
  }
  get notFound(): boolean {
    return this.status === 404;
  }
}

function query(params: object): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "" && v !== false) q.set(k, v === true ? "1" : String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** 连到浏览器后端，例如 createHttpApi("https://api.eondeed.com")。同源部署时 base 留空。 */
export function createHttpApi(base = ""): Api {
  const root = `${base.replace(/\/$/, "")}/api/v1`;

  async function get<T>(path: string, params: object = {}): Promise<T> {
    let resp: Response;
    try {
      resp = await fetch(root + path + query(params), { headers: { Accept: "application/json" } });
    } catch {
      throw new ApiError(0, "offline", "");
    }
    if (!resp.ok) {
      let code = "http_error";
      let message = "";
      try {
        const body = (await resp.json()) as { error?: { code?: string; message?: string } };
        if (body.error?.code) code = body.error.code;
        if (body.error?.message) message = body.error.message;
      } catch {
        // 响应不是 JSON 时只报状态码。
      }
      throw new ApiError(resp.status, code, message);
    }
    return (await resp.json()) as T;
  }

  return {
    summary: () => get("/summary"),
    blocks: (q) => get("/blocks", q),
    block: (ref) => get(`/blocks/${ref}`),
    txs: (q) => get("/txs", q),
    tx: (id, raw) => get(`/txs/${id}`, { raw }),
    account: (addr) => get(`/accounts/${addr}`),
    accountProof: (addr, height) => get(`/accounts/${addr}/proof`, { height }),
    assets: (q) => get("/assets", q),
    asset: (id, height) => get(`/assets/${id}`, { height }),
    assetProof: (id, height) => get(`/assets/${id}/proof`, { height }),
    validators: () => get("/validators"),
    nodes: () => get("/nodes"),
    params: () => get("/params"),
    search: (q) => get("/search", { q }),
    series: (limit) => get("/stats/series", { limit }),

    subscribe(h) {
      const es = new EventSource(`${root}/stream`);
      // 第一次 hello 只说明连上了；断线重连后再收到的 hello 意味着中间可能漏了
      // 区块，按重置处理，让页面重新取数据。
      let seen = false;
      es.addEventListener("hello", () => {
        h.onStatus?.(true);
        if (seen) h.onReset?.();
        seen = true;
      });
      es.addEventListener("block", (e) => h.onBlock?.(JSON.parse((e as MessageEvent<string>).data)));
      es.addEventListener("reset", () => h.onReset?.());
      es.onerror = () => h.onStatus?.(false);
      return () => es.close();
    },
  };
}
