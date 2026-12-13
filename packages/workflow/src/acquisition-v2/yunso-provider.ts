import { createHash } from "node:crypto";
import type { ResourceCandidate, ResourceSnapshot, ResourceType } from "../domain.js";
import type { ResourceProvider } from "../ports.js";
import { normalizeResourceType } from "../pansou-provider.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  type SourceHealth,
} from "../resource-source-health.js";

/**
 * 小云搜索 (www.yunso.net) 公开 opensearch 资源源。
 *
 * GET https://www.yunso.net/api/opensearch.php?wd=<关键词>&mode=90001
 * （站点根路径 /opensearch.php 会被 Cloudflare 403，必须走 /api/ 前缀。）
 *
 * 响应示例（实测）：
 *   { code: 0, msg: "查询成功", Data: [
 *       { ScrName: "…", Scrurl: "https://pan.quark.cn/s/…",
 *         Scrpass: "", addtime: "1796427236000", Scrurlname: "夸克" }
 *     ], Query_result_Total: 100 }
 *
 * 与 PanSou / Haisou 同形：一次请求拿全量，候选的 providerPayload 字段
 * （url / password / datetime / rawType）与它们一致，下游 real-provider-adapter
 * 无需为这个源写特例。失败一律转成带 sourceHealth 的空快照而不是抛异常 ——
 * 单源故障不能打断并行搜索里的其他源。
 */

const ENDPOINT = "https://www.yunso.net/api/opensearch.php";
const SEARCH_MODE = "90001";
const DEFAULT_TIMEOUT_MS = 20_000;

/** yunso 实测会返回的网盘域名。前半段本仓库有传输执行器，后半段
 *  （pan.baidu / alipan / xunlei）没有 —— 后者保留为 `manual` 候选，
 *  让链接不静默丢失；不在名单里的 Scrurl（论坛帖/文章页/短链…）直接过滤。 */
const NETDISK_HOSTS = [
  "pan.quark.cn",
  "uc.qq.com",
  "drive.uc.cn",
  "115.com",
  "115cdn.com",
  "123pan.com",
  "123pan.cn",
  "123684.com",
  "123865.com",
  "123912.com",
  "cloud.189.cn",
  "pan.baidu.com",
  "alipan.com",
  "aliyundrive.com",
  "pan.xunlei.com",
  "ilancoo.com",
] as const;

export interface YunsoFetchInit {
  method: "GET";
  headers: Record<string, string>;
  timeoutMs?: number;
}

export type YunsoFetchJson = (url: string, init: YunsoFetchInit) => Promise<unknown>;

export interface YunsoResourceProviderOptions {
  endpoint?: string;
  /** 与 PanSou/Haisou 同义：只保留这些类型的候选。 */
  allowedTypes?: readonly ResourceType[];
  fetchJson?: YunsoFetchJson;
  now?: () => string;
}

interface YunsoLinkFact {
  title: string;
  source: string;
  type: ResourceType;
  rawType: string;
  url: string;
  password: string;
  datetime: string;
}

export class YunsoResourceProvider implements ResourceProvider {
  readonly name = "yunso";
  private readonly endpoint: string;
  private readonly allowedTypes: readonly ResourceType[] | undefined;
  private readonly fetchJson: YunsoFetchJson;
  private readonly now: () => string;
  /** 命中「上游明确拒绝」或连续失败后熔断到的 UTC 日期；同日直接短路。 */
  private exhaustedOn: string | null = null;
  private consecutiveFailures = 0;

  constructor(options: YunsoResourceProviderOptions = {}) {
    this.endpoint = (options.endpoint ?? ENDPOINT).replace(/\/+$/, "");
    this.allowedTypes = options.allowedTypes;
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private url(keyword: string): string {
    const u = new URL(this.endpoint);
    u.searchParams.set("wd", keyword);
    u.searchParams.set("mode", SEARCH_MODE);
    return u.toString();
  }

  async search(input: { keyword: string; workflowRunId?: string }): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const snapshotId = scopedId(keyword, input.workflowRunId);

    if (!keyword) {
      return emptySnapshot(snapshotId, keyword, this.now());
    }
    if (this.exhaustedOn === utcDay(this.now())) {
      // 今天已确认这个源不可用：直接返回，不再白打一次请求拖慢整轮采集。
      return emptySnapshot(snapshotId, keyword, this.now(), {
        status: "unreachable",
        source: "yunso",
      });
    }

    let raw: unknown;
    try {
      raw = await this.fetchJson(this.url(keyword), {
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "clawd-media-track/1.0",
        },
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
    } catch (error) {
      this.noteFailure();
      return emptySnapshot(snapshotId, keyword, this.now(), {
        status: classifySourceFailure(error),
        source: "yunso",
      });
    }

    const envelope = asRecord(raw);
    if (envelope["code"] !== 0) {
      // 连续 3 次上游返回非 0 才熔断到 UTC 日切，避免单次瞬时风控/抖动误封全天。
      this.noteFailure();
      return emptySnapshot(snapshotId, keyword, this.now(), {
        status: "unreachable",
        source: "yunso",
      });
    }
    this.consecutiveFailures = 0;

    const facts: YunsoLinkFact[] = [];
    const seenUrls = new Set<string>();
    for (const item of asArray(envelope["Data"])) {
      const row = asRecord(item);
      const url = stringValue(row["Scrurl"]);
      if (!url || seenUrls.has(url)) continue;
      const type = classifyYunsoUrl(url);
      if (!type) continue; // 非网盘链接，过滤掉
      if (this.allowedTypes && !this.allowedTypes.includes(type)) continue;
      seenUrls.add(url);
      const rawType = stringValue(row["Scrurlname"]);
      facts.push({
        title: stringValue(row["ScrName"]),
        source: "yunso",
        type,
        rawType,
        url,
        password: stringValue(row["Scrpass"]),
        datetime: toDatetime(row["addtime"]),
      });
    }

    const candidates: ResourceCandidate[] = facts.map((fact, index) => ({
      id: `${snapshotId}_candidate_${index + 1}`,
      snapshotId,
      index,
      title: fact.title,
      type: fact.type,
      source: fact.source,
      providerPayload: {
        url: fact.url,
        password: fact.password,
        datetime: fact.datetime,
        rawType: fact.rawType,
      },
    }));

    return {
      id: snapshotId,
      provider: "yunso",
      keyword,
      candidates,
      createdAt: this.now(),
      sourceHealth: mergeSourceHealth([{ status: "healthy", source: "yunso" }]),
    };
  }

  /** 连续失败才熔断：单次网络抖动不该让整个源当天作废。 */
  private noteFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 3) {
      this.exhaustedOn = utcDay(this.now());
    }
  }
}

export function createYunsoResourceProvider(
  options: YunsoResourceProviderOptions = {},
): YunsoResourceProvider {
  return new YunsoResourceProvider(options);
}

async function defaultFetchJson(url: string, init: YunsoFetchInit): Promise<unknown> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`yunso search failed with HTTP ${response.status}`);
  }
  return response.json();
}

/** 先用 PanSou/Haisou 共用的 URL 形状分类器（含 magnet）；识别不了的再查
 *  网盘域名白名单，是网盘但本仓库无执行器的品牌保留成 `manual` 候选。 */
function classifyYunsoUrl(url: string): ResourceType | null {
  const type = normalizeResourceType("", url);
  if (type) return type;
  return isNetDiskUrl(url) ? "manual" : null;
}

function isNetDiskUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return NETDISK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/** yunso 给的是毫秒 epoch 字符串（如 "1796427236000"）。转成 ISO 形式，
 *  下游 postedAtFromDatetime 只认 YYYY-MM-DD 开头的字符串。 */
function toDatetime(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  if (typeof value === "string" && !value.trim()) return "";
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return "";
  // Support both 10-digit Unix seconds and 13-digit Unix milliseconds.
  const ms = num < 1e11 ? num * 1000 : num;
  const at = new Date(ms);
  return Number.isNaN(at.getTime()) ? "" : at.toISOString();
}

function scopedId(keyword: string, workflowRunId?: string): string {
  const hash = createHash("sha256").update(`yunso:${keyword}`).digest("hex").slice(0, 16);
  return workflowRunId ? `yunso_${workflowRunId}_${hash}` : `yunso_${hash}`;
}

function utcDay(iso: string): string {
  const at = Date.parse(iso);
  return new Date(Number.isFinite(at) ? at : Date.now()).toISOString().slice(0, 10);
}

function emptySnapshot(
  id: string,
  keyword: string,
  createdAt: string,
  health?: SourceHealth,
): ResourceSnapshot {
  const snapshot: ResourceSnapshot = { id, provider: "yunso", keyword, candidates: [], createdAt };
  if (health) {
    snapshot.sourceHealth = mergeSourceHealth([health]);
  }
  return snapshot;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
