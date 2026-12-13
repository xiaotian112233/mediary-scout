/**
 * User-centric smart acquisition advisor for 巡影:
 * 1. Multi-angle search query planner (`buildSmartSearchQueries`): bare title, season
 *    forms, traditional/simplified folding, aliases/harmonious names, and segmented
 *    episode-range queries for large early gaps (avoiding newest-pack-only blind spots).
 * 2. Season completeness & library health auditor (`auditSeasonCompleteness`): compacted
 *    missing episode ranges (e.g. `E01-E04, E12`), duplicate waste bytes, suspect tiny
 *    sample/corrupt clips, and low-quality upgrade candidates.
 * 3. Anti-ping-pong 洗版 upgrade gate (`shouldUpgradeRelease`): upgrades on meaningful
 *    quality leaps (1080p → 4K, SDR → DV/HDR, CAM/TS → WEB-DL/BluRay) or PROPER/REPACK
 *    revisions while blocking downgrades and micro-jitter churn.
 * 4. Multi-drive optimal source ranker (`rankCandidateSources`): canonicalizes duplicate
 *    share URLs across providers (merging passcode/datetime/size metadata from duplicates)
 *    and ranks by quality/bitrate, preferred connected drives, passcode readiness,
 *    Chinese subtitle/audio signals, and freshness.
 */

import { foldToSimplified, foldToTraditional } from "../t2s-table.js";
import { formatMediaSize, parseMediaQuality } from "./media-quality.js";
import { brandOfUrl, resourceLinkKey } from "./resource-link.js";
import { inferSeasonFileEpisodeCode } from "./season-names.js";

export interface SmartSearchQueryInput {
  title: string;
  season?: number;
  aliases?: readonly string[];
  originalTitle?: string;
  isChineseAnime?: boolean;
  missingEpisodes?: readonly number[];
  segmentSize?: number;
  maxQueries?: number;
}

export function buildSmartSearchQueries(input: SmartSearchQueryInput): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const maxQueries = Math.max(1, input.maxQueries ?? 12);

  const push = (raw: string | undefined): void => {
    if (out.length >= maxQueries) return;
    const cleaned = (raw ?? "").trim().replace(/\s+/g, " ");
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };

  const base = foldToSimplified(input.title.trim());
  const season = input.season && input.season >= 1 ? Math.floor(input.season) : null;

  // 1. Bare simplified title gives the highest hit rate on Chinese share aggregators.
  push(base);

  // 2. Season-targeted forms when tracking a specific season.
  if (season !== null) {
    push(`${base} 第${season}季`);
    push(`${base} S${String(season).padStart(2, "0")}`);
  }

  // 3. Automatic Traditional Chinese variant for HK/TW release groups.
  const trad = foldToTraditional(base);
  if (trad !== base) {
    push(trad);
  }

  // 4. Segmented episode ranges when there are large early gaps (e.g. missing 1..30)
  //    so newest-pack-only uploads don't hide early episodes.
  if (input.missingEpisodes && input.missingEpisodes.length >= 10) {
    const sorted = [...new Set(input.missingEpisodes.filter((n) => Number.isInteger(n) && n > 0))].sort(
      (a, b) => a - b,
    );
    const step = Math.max(10, input.segmentSize ?? 30);
    if (sorted.length > 0) {
      const startBucket = Math.floor((sorted[0]! - 1) / step) * step + 1;
      const endBucket = Math.min(startBucket + step - 1, sorted[sorted.length - 1]!);
      if (endBucket > startBucket) {
        push(`${base} ${startBucket}-${endBucket}`);
      }
      const nextStart = startBucket + step;
      if (nextStart <= sorted[sorted.length - 1]!) {
        const nextEnd = Math.min(nextStart + step - 1, sorted[sorted.length - 1]!);
        if (nextEnd >= nextStart) {
          push(`${base} ${nextStart}-${nextEnd}`);
        }
      }
    }
  }

  // 5. Original / English / Romaji / harmonious aliases.
  if (input.originalTitle) {
    push(input.originalTitle);
  }
  for (const alias of input.aliases ?? []) {
    push(alias);
  }

  // 6. Scoped genre suffix strictly for Chinese animation (never pollutes dramas/movies).
  if (input.isChineseAnime) {
    push(`${base} 国漫`);
  }

  return out;
}

export interface SeasonAuditFile {
  id: string;
  path: string;
  sizeBytes: number;
  isVideo: boolean;
}

export interface SeasonAuditInput {
  season: number;
  expectedEpisodes: readonly number[];
  files: readonly SeasonAuditFile[];
  minValidVideoBytes?: number;
  targetMinScore?: number;
}

export interface SeasonAuditReport {
  season: number;
  presentEpisodes: number[];
  missingEpisodes: number[];
  missingRanges: string[];
  duplicateCodes: string[];
  duplicateWasteBytes: number;
  suspectSmallFiles: Array<{ id: string; name: string; sizeBytes: number }>;
  upgradeCandidates: Array<{ code: string; name: string; score: number }>;
  completenessRatio: number;
  summary: string;
}

function compactEpisodeRanges(episodes: readonly number[]): string[] {
  if (episodes.length === 0) return [];
  const sorted = [...new Set(episodes)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0]!;
  let prev = sorted[0]!;
  const fmt = (ep: number): string => `E${String(ep).padStart(2, "0")}`;
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    ranges.push(start === prev ? fmt(start) : `${fmt(start)}-${fmt(prev)}`);
    start = cur;
    prev = cur;
  }
  ranges.push(start === prev ? fmt(start) : `${fmt(start)}-${fmt(prev)}`);
  return ranges;
}

export function auditSeasonCompleteness(input: SeasonAuditInput): SeasonAuditReport {
  const minValidVideoBytes = input.minValidVideoBytes ?? 25 * 1024 * 1024;
  // Default upgrade bar: 1080p WEB-DL (3160). Anything below (720p/480p/CAM/TS) is flagged.
  const targetMinScore = input.targetMinScore ?? 3160;
  const byEpisode = new Map<number, Array<{ name: string; sizeBytes: number; score: number }>>();
  const suspectSmallFiles: Array<{ id: string; name: string; sizeBytes: number }> = [];

  for (const file of input.files) {
    if (!file.isVideo) continue;
    const name = file.path.split("/").pop() ?? file.path;
    if (file.sizeBytes >= 0 && file.sizeBytes < minValidVideoBytes) {
      suspectSmallFiles.push({ id: file.id, name, sizeBytes: file.sizeBytes });
    }
    const code = inferSeasonFileEpisodeCode(name, input.season, null);
    if (!code) continue;
    const m = /^S(\d+)E(\d+)$/i.exec(code);
    if (!m || Number(m[1]) !== input.season) continue;
    const ep = Number(m[2]);
    const score = parseMediaQuality(name, file.sizeBytes).score;
    const list = byEpisode.get(ep) ?? [];
    list.push({ name, sizeBytes: file.sizeBytes, score });
    byEpisode.set(ep, list);
  }

  const expected = [...new Set(input.expectedEpisodes.filter((n) => Number.isInteger(n) && n > 0))].sort(
    (a, b) => a - b,
  );
  const presentEpisodes: number[] = [];
  const missingEpisodes: number[] = [];
  for (const ep of expected) {
    if (byEpisode.has(ep)) presentEpisodes.push(ep);
    else missingEpisodes.push(ep);
  }

  const duplicateCodes: string[] = [];
  let duplicateWasteBytes = 0;
  const upgradeCandidates: Array<{ code: string; name: string; score: number }> = [];

  const allEpNumbers = [...byEpisode.keys()].sort((a, b) => a - b);
  for (const ep of allEpNumbers) {
    const items = [...byEpisode.get(ep)!].sort((a, b) => b.score - a.score || b.sizeBytes - a.sizeBytes);
    const code = `S${String(input.season).padStart(2, "0")}E${String(ep).padStart(2, "0")}`;
    if (items.length > 1) {
      duplicateCodes.push(code);
      for (const extra of items.slice(1)) {
        duplicateWasteBytes += Math.max(0, extra.sizeBytes);
      }
    }
    const best = items[0]!;
    if (best.score < targetMinScore) {
      upgradeCandidates.push({ code, name: best.name, score: best.score });
    }
  }

  const missingRanges = compactEpisodeRanges(missingEpisodes);
  const completenessRatio = expected.length === 0 ? 1 : presentEpisodes.length / expected.length;

  const parts: string[] = [
    `S${String(input.season).padStart(2, "0")} 已齐 ${presentEpisodes.length}/${expected.length} 集`,
  ];
  if (missingRanges.length > 0) parts.push(`缺集: ${missingRanges.join(", ")}`);
  if (duplicateCodes.length > 0) {
    parts.push(`重复 ${duplicateCodes.length} 集(冗余 ${formatMediaSize(duplicateWasteBytes)})`);
  }
  if (suspectSmallFiles.length > 0) {
    parts.push(`疑似预告/损坏小文件 ${suspectSmallFiles.length} 个`);
  }
  if (upgradeCandidates.length > 0) {
    parts.push(`可洗版升级 ${upgradeCandidates.length} 集`);
  }

  return {
    season: input.season,
    presentEpisodes,
    missingEpisodes,
    missingRanges,
    duplicateCodes,
    duplicateWasteBytes,
    suspectSmallFiles,
    upgradeCandidates,
    completenessRatio,
    summary: parts.join("；"),
  };
}

export interface UpgradeDecisionInput {
  currentName: string;
  currentSizeBytes?: number;
  candidateName: string;
  candidateSizeBytes?: number;
  minScoreDelta?: number;
}

export interface UpgradeDecision {
  upgrade: boolean;
  reason: string;
  currentScore: number;
  candidateScore: number;
}

export function shouldUpgradeRelease(input: UpgradeDecisionInput): UpgradeDecision {
  const current = parseMediaQuality(input.currentName, input.currentSizeBytes);
  const candidate = parseMediaQuality(input.candidateName, input.candidateSizeBytes);
  const minDelta = input.minScoreDelta ?? 120;

  if (candidate.isCamOrPreRelease && !current.isCamOrPreRelease) {
    return {
      upgrade: false,
      reason: "拒绝从正式版降级为枪版/抢先版",
      currentScore: current.score,
      candidateScore: candidate.score,
    };
  }
  if (candidate.isDiscImage && !current.isDiscImage) {
    return {
      upgrade: false,
      reason: "拒绝替换为不支持网盘直播的 ISO/BDMV 原盘镜像",
      currentScore: current.score,
      candidateScore: candidate.score,
    };
  }
  // Same resolution & source tier with PROPER/REPACK revision fix.
  if (
    candidate.isRevision &&
    !current.isRevision &&
    candidate.resolutionRank === current.resolutionRank &&
    candidate.source === current.source
  ) {
    return {
      upgrade: true,
      reason: "同规格 PROPER/REPACK 修正版洗版",
      currentScore: current.score,
      candidateScore: candidate.score,
    };
  }
  const delta = candidate.score - current.score;
  if (delta >= minDelta) {
    return {
      upgrade: true,
      reason: `画质/码率显著提升 (+${delta})`,
      currentScore: current.score,
      candidateScore: candidate.score,
    };
  }
  return {
    upgrade: false,
    reason: delta <= 0 ? "候选画质不高于现有版本" : `提升幅度不足 (${delta} < ${minDelta})，避免反复洗版`,
    currentScore: current.score,
    candidateScore: candidate.score,
  };
}

export interface RankableSourceCandidate {
  id: string;
  title: string;
  url: string;
  password?: string;
  sizeBytes?: number;
  datetime?: string;
  source?: string;
}

export interface SourcePreferenceOptions {
  preferredDrives?: readonly string[];
  preferChineseSub?: boolean;
  requirePasscodeWhenProtected?: boolean;
}

export interface RankedSourceCandidate extends RankableSourceCandidate {
  canonicalKey: string;
  drive: string;
  totalScore: number;
  qualityTags: string[];
  mergedFromCount: number;
}

function normalizeDriveKey(value: string): string {
  const lower = value.toLowerCase();
  if (lower === "115") return "pan115";
  if (lower === "123") return "pan123";
  return lower;
}

function hasInlinePasscode(url: string): boolean {
  return /[?&#](?:pwd|password|accessCode|code)=[^&#]+/i.test(url);
}

export function rankCandidateSources(
  candidates: readonly RankableSourceCandidate[],
  options: SourcePreferenceOptions = {},
): RankedSourceCandidate[] {
  const merged = new Map<string, RankableSourceCandidate & { mergedFromCount: number }>();
  for (const item of candidates) {
    const rawKey = resourceLinkKey(item.url);
    const canonicalKey = rawKey ? rawKey.toLowerCase() : `url:${item.url.trim()}`;
    const existing = merged.get(canonicalKey);
    if (!existing) {
      merged.set(canonicalKey, { ...item, mergedFromCount: 1 });
      continue;
    }
    const mergedPassword = existing.password || item.password;
    const mergedSize = Math.max(existing.sizeBytes ?? 0, item.sizeBytes ?? 0) || undefined;
    const mergedDatetime = existing.datetime || item.datetime;
    merged.set(canonicalKey, {
      ...existing,
      title: existing.title.length >= item.title.length ? existing.title : item.title,
      // exactOptionalPropertyTypes: omit the key entirely rather than assign undefined.
      ...(mergedPassword ? { password: mergedPassword } : {}),
      ...(mergedSize !== undefined ? { sizeBytes: mergedSize } : {}),
      ...(mergedDatetime ? { datetime: mergedDatetime } : {}),
      mergedFromCount: existing.mergedFromCount + 1,
    });
  }

  const preferredSet = new Set((options.preferredDrives ?? []).map(normalizeDriveKey));
  const preferCn = options.preferChineseSub ?? true;

  const ranked: RankedSourceCandidate[] = [];
  for (const [canonicalKey, item] of merged) {
    const quality = parseMediaQuality(item.title, item.sizeBytes);
    const rawBrand = brandOfUrl(item.url) ?? "unknown";
    const drive = normalizeDriveKey(rawBrand);

    let bonus = 0;
    if (preferredSet.size > 0 && preferredSet.has(drive)) {
      bonus += 250;
    }
    if (preferCn && quality.hasChineseSubOrAudio) {
      bonus += 140;
    }
    // Slight preference for direct share links with passcode already resolved.
    if (item.password || hasInlinePasscode(item.url)) {
      bonus += 35;
    }
    if (item.datetime && /^\d{4}-\d{2}-\d{2}/.test(item.datetime)) {
      const ageDays = (Date.now() - Date.parse(item.datetime)) / (24 * 60 * 60 * 1000);
      if (Number.isFinite(ageDays) && ageDays >= 0 && ageDays <= 30) {
        bonus += 30;
      }
    }

    ranked.push({
      ...item,
      canonicalKey,
      drive,
      totalScore: quality.score + bonus,
      qualityTags: quality.tags,
      mergedFromCount: item.mergedFromCount,
    });
  }

  ranked.sort((a, b) => b.totalScore - a.totalScore || (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
  return ranked;
}
