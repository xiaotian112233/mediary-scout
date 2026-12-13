export interface CircuitBreakerOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

interface SourceBreakerState {
  consecutiveFailures: number;
  openedAtMs: number | null;
}

/**
 * Plugin-level circuit breaker inspired by PanHub: isolates slow or failing
 * upstream search channels so one broken source never stalls an entire sweep.
 */
export class SearchSourceCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly states = new Map<string, SourceBreakerState>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(1_000, options.cooldownMs ?? 15 * 60 * 1_000);
  }

  canQuery(source: string, nowMs: number): boolean {
    const state = this.states.get(source);
    if (!state || state.openedAtMs === null) return true;
    return nowMs - state.openedAtMs >= this.cooldownMs;
  }

  recordSuccess(source: string): void {
    this.states.set(source, { consecutiveFailures: 0, openedAtMs: null });
  }

  recordFailure(source: string, nowMs: number): void {
    const prev = this.states.get(source) ?? { consecutiveFailures: 0, openedAtMs: null };
    const nextFailures = prev.consecutiveFailures + 1;
    const openedAtMs =
      nextFailures >= this.failureThreshold ? nowMs : prev.openedAtMs;
    this.states.set(source, {
      consecutiveFailures: nextFailures,
      openedAtMs,
    });
  }
}

export interface WeekdayPatrolInput {
  /** 0 (Sunday) through 6 (Saturday). */
  weekday: number;
  /** Release weekdays for this title; empty/omitted means unknown schedule. */
  releaseWeekdays?: readonly number[];
  missingAiredCount: number;
  hasPendingUserRequest?: boolean;
}

/**
 * Weekday patrol gating inspired by cloud-auto-save: skips already-caught-up
 * titles on non-release days while always running missing-episode backfills or
 * explicit user requests.
 */
export function shouldRunTitlePatrolOnDay(input: WeekdayPatrolInput): boolean {
  if (input.hasPendingUserRequest) return true;
  if (input.missingAiredCount > 0) return true;
  if (!input.releaseWeekdays || input.releaseWeekdays.length === 0) return true;
  return input.releaseWeekdays.includes(input.weekday);
}

export interface FingerprintedMediaFile {
  tmdbId: number;
  episodeCode: string;
  path: string;
  sizeBytes: number;
  headerDigest?: string;
}

export interface CrossTitleDuplicateMatch {
  episodeCode: string;
  primaryPath: string;
  primaryTmdbId: number;
  duplicatePath: string;
  duplicateTmdbId: number;
  sizeDeltaBytes: number;
  matchKind: "exact_digest" | "near_size";
}

/**
 * Detects cross-TMDB duplicate encodes (e.g. 凡人修仙传 2020 anime vs 2025 TV
 * entry where episodes are byte-identical or differ only by container header overhead).
 */
export function detectCrossTitleFingerprintDuplicates(
  files: readonly FingerprintedMediaFile[],
  options: { toleranceBytes?: number } = {},
): CrossTitleDuplicateMatch[] {
  const toleranceBytes = Math.max(0, options.toleranceBytes ?? 512 * 1024);
  const byEpisode = new Map<string, FingerprintedMediaFile[]>();
  for (const file of files) {
    if (file.sizeBytes <= 0) continue;
    const list = byEpisode.get(file.episodeCode) ?? [];
    list.push(file);
    byEpisode.set(file.episodeCode, list);
  }

  const matches: CrossTitleDuplicateMatch[] = [];
  for (const [episodeCode, list] of byEpisode.entries()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.tmdbId === b.tmdbId) continue;
        const sizeDeltaBytes = Math.abs(a.sizeBytes - b.sizeBytes);
        const exactDigest =
          a.headerDigest !== undefined &&
          b.headerDigest !== undefined &&
          a.headerDigest === b.headerDigest;
        if (exactDigest || sizeDeltaBytes <= toleranceBytes) {
          matches.push({
            episodeCode,
            primaryPath: a.path,
            primaryTmdbId: a.tmdbId,
            duplicatePath: b.path,
            duplicateTmdbId: b.tmdbId,
            sizeDeltaBytes,
            matchKind: exactDigest ? "exact_digest" : "near_size",
          });
        }
      }
    }
  }
  return matches;
}

export interface LinkedDeletionItem {
  tmdbId: number;
  title: string;
  quarkPath: string;
  notionPageId?: string;
}

export interface LinkedDeletionPlan {
  requiresConfirmation: true;
  targets: Array<{
    tmdbId: number;
    title: string;
    quarkPath: string;
    notionPageId?: string;
  }>;
}

/**
 * Controlled sync-delete planner inspired by SmartStrm: collects orphan or
 * archived entries across Mediary Scout, Notion, and Quark behind an explicit
 * confirmation gate before deleting any cloud folder.
 */
export function planLinkedDeletion(
  candidates: readonly LinkedDeletionItem[],
): LinkedDeletionPlan {
  const seen = new Set<string>();
  const targets: LinkedDeletionPlan["targets"] = [];
  for (const item of candidates) {
    const key = `${item.tmdbId}:${item.quarkPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      tmdbId: item.tmdbId,
      title: item.title,
      quarkPath: item.quarkPath,
      ...(item.notionPageId ? { notionPageId: item.notionPageId } : {}),
    });
  }
  return {
    requiresConfirmation: true,
    targets,
  };
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Owner-only & private-network guard aligned with the upstream CVE-2026-125359 fix
 * on PanSou base URL probing.
 */
export function validateProbeBaseUrl(input: {
  rawUrl: string;
  isOwner: boolean;
}): { ok: true; normalizedUrl: string } | { ok: false; reason: string } {
  if (!input.isOwner) {
    return { ok: false, reason: "仅管理员账号允许修改或探测搜索源地址" };
  }
  let parsed: URL;
  try {
    parsed = new URL(input.rawUrl.trim());
  } catch {
    return { ok: false, reason: "搜索源 URL 格式无效" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "仅支持 http:// 或 https:// 搜索源协议" };
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    return { ok: false, reason: "禁止探测回环或内网地址" };
  }
  return { ok: true, normalizedUrl: parsed.origin + parsed.pathname.replace(/\/+$/, "") };
}
