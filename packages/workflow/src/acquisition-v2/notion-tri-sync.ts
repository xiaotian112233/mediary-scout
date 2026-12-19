import { planLinkedDeletion, type LinkedDeletionItem, type LinkedDeletionPlan } from "./v6-optimizations.js";
import { reconcileDiskEpisodesWithMissing } from "./v7-optimizations.js";
export type MediaryMediaType = "anime" | "tv" | "movie";

export type NotionMediaLabel = "动漫" | "剧集" | "电影";

export type NotionStatusLabel = "追更中" | "已完结" | "异常待核";

export type NotionDiagnosisLabel =
  | "正常"
  | "有缺集待补"
  | "重复/冗余"
  | "待改名/挂字幕"
  | "未映误标完结";

export interface MediaryLibraryRecord {
  title: string;
  tmdbId: number;
  type: MediaryMediaType;
  year: number;
  seasonNumber: number;
  status: "active" | "completed" | string;
  totalEpisodes: number;
  obtainedCount: number;
  missingAired: string[];
  connectedStorageId?: string;
}

export interface QuarkFolderObservation {
  tmdbId: number;
  seasonNumber: number;
  path: string;
  isEmpty?: boolean;
  isDuplicateOfTmdbId?: number;
  needsRenameOrSubtitleFix?: boolean;
  note?: string;
  diskFilenames?: string[];
}

export interface NotionTriSyncRowProperties {
  作品: string;
  "TMDB ID": number;
  类型: NotionMediaLabel;
  年份: number;
  季号: number;
  巡影状态: NotionStatusLabel;
  已获集数: number;
  总集数: number;
  缺集数: number;
  夸克目录: string;
  三方诊断: NotionDiagnosisLabel;
  处理建议: string;
}

export interface ExistingNotionBoardRow {
  pageId: string;
  properties: Partial<NotionTriSyncRowProperties>;
}

export interface NotionTriSyncAction {
  key: string;
  action: "create" | "update" | "unchanged";
  pageId?: string;
  properties: NotionTriSyncRowProperties;
}

export interface NotionTriSyncPlan {
  dataSourceUrl: string;
  actions: NotionTriSyncAction[];
  counts: {
    create: number;
    update: number;
    unchanged: number;
    byDiagnosis: Record<NotionDiagnosisLabel, number>;
  };
}

export interface NotionChangelogEntry {
  issue: string;
  rootCause: string;
  fix: string;
  verification: string;
}

export const DEFAULT_NOTION_TRI_SYNC_DATA_SOURCE =
  "collection://435e47a0-ebd3-81ac-9a1f-000b591a6ac6";

const MEDIA_LABELS: Record<MediaryMediaType, NotionMediaLabel> = {
  anime: "动漫",
  tv: "剧集",
  movie: "电影",
};

function padSeason(seasonNumber: number): string {
  return String(Math.max(1, Math.trunc(seasonNumber))).padStart(2, "0");
}

export function triSyncRowKey(tmdbId: number, seasonNumber: number): string {
  return `${tmdbId}:S${padSeason(seasonNumber)}`;
}

/**
 * Guards against unreleased/future movies reported as `status: "completed"`
 * with zero obtained files (e.g., 复仇者联盟5 / 沙丘3).
 */
export function normalizeTrackedMovieStatus(record: {
  type: MediaryMediaType;
  status: string;
  obtainedCount: number;
}): "reserved" | "completed" | "active" {
  if (record.type === "movie" && record.status === "completed" && record.obtainedCount === 0) {
    return "reserved";
  }
  return record.status === "completed" ? "completed" : "active";
}

function rowTitle(title: string, type: MediaryMediaType, seasonNumber: number): string {
  return type === "movie" ? title : `${title} S${padSeason(seasonNumber)}`;
}

function sameProperties(
  a: Partial<NotionTriSyncRowProperties>,
  b: NotionTriSyncRowProperties,
): boolean {
  return (
    a["作品"] === b["作品"] &&
    a["TMDB ID"] === b["TMDB ID"] &&
    a["类型"] === b["类型"] &&
    a["年份"] === b["年份"] &&
    a["季号"] === b["季号"] &&
    a["巡影状态"] === b["巡影状态"] &&
    a["已获集数"] === b["已获集数"] &&
    a["总集数"] === b["总集数"] &&
    a["缺集数"] === b["缺集数"] &&
    a["夸克目录"] === b["夸克目录"] &&
    a["三方诊断"] === b["三方诊断"] &&
    a["处理建议"] === b["处理建议"]
  );
}

/**
 * Reconciles live Mediary Scout library records, Quark Netdisk folder observations,
 * and existing Notion board rows into an idempotent create/update/unchanged plan.
 */
export function buildNotionTriSyncPlan(input: {
  mediaryItems: readonly MediaryLibraryRecord[];
  quarkObservations: readonly QuarkFolderObservation[];
  existingNotionRows?: readonly ExistingNotionBoardRow[];
  dataSourceUrl?: string;
}): NotionTriSyncPlan {
  const dataSourceUrl = input.dataSourceUrl ?? DEFAULT_NOTION_TRI_SYNC_DATA_SOURCE;
  const quarkByKey = new Map<string, QuarkFolderObservation>();
  for (const obs of input.quarkObservations) {
    quarkByKey.set(triSyncRowKey(obs.tmdbId, obs.seasonNumber), obs);
  }

  const existingByKey = new Map<string, ExistingNotionBoardRow>();
  for (const row of input.existingNotionRows ?? []) {
    const tmdb = row.properties["TMDB ID"];
    const season = row.properties["季号"];
    if (typeof tmdb === "number" && typeof season === "number") {
      existingByKey.set(triSyncRowKey(tmdb, season), row);
    }
  }

  const desired = new Map<string, NotionTriSyncRowProperties>();

  for (const item of input.mediaryItems) {
    const key = triSyncRowKey(item.tmdbId, item.seasonNumber);
    const quark = quarkByKey.get(key);
    const reconciled =
      quark?.diskFilenames && quark.diskFilenames.length > 0
        ? reconcileDiskEpisodesWithMissing(
            quark.diskFilenames,
            item.missingAired,
            item.seasonNumber,
          )
        : null;
    const effectiveMissingAired = reconciled ? reconciled.remainingMissing : item.missingAired;
    const effectiveObtainedCount = reconciled
      ? item.obtainedCount + reconciled.matchedOnDisk.length
      : item.obtainedCount;
    const effectiveItem = reconciled
      ? {
          ...item,
          obtainedCount: effectiveObtainedCount,
          missingAired: effectiveMissingAired,
          status: reconciled.shouldMarkCompleted ? "completed" : item.status,
        }
      : item;
    const missingCount = effectiveMissingAired.length;
    const normalizedStatus = normalizeTrackedMovieStatus(effectiveItem);

    let diagnosis: NotionDiagnosisLabel = "正常";
    let statusLabel: NotionStatusLabel =
      normalizedStatus === "completed" ? "已完结" : "追更中";
    let advice = quark?.note ?? "状态正常";

    if (normalizedStatus === "reserved") {
      diagnosis = "未映误标完结";
      statusLabel = "异常待核";
      advice =
        quark?.note ??
        "巡影返回 status=completed 但 obtainedCount=0（未获资源），应转为预约/待映状态避免误判已入库";
    } else if (quark?.isDuplicateOfTmdbId !== undefined || quark?.isEmpty) {
      diagnosis = "重复/冗余";
      statusLabel = "异常待核";
      advice = quark?.note ?? "夸克盘存在重复或空目录，确认后可清理释放空间";
    } else if (missingCount > 0) {
      diagnosis = "有缺集待补";
      advice =
        quark?.note ??
        `缺已播 ${missingCount} 集（${effectiveMissingAired.slice(0, 6).join("、")}${missingCount > 6 ? "…" : ""}）`;
    } else if (quark?.needsRenameOrSubtitleFix) {
      diagnosis = "待改名/挂字幕";
      advice = quark?.note ?? "视频文件或分离外挂字幕需按规范同名化";
    }

    desired.set(key, {
      作品: rowTitle(item.title, item.type, item.seasonNumber),
      "TMDB ID": item.tmdbId,
      类型: MEDIA_LABELS[item.type],
      年份: item.year,
      季号: item.seasonNumber,
      巡影状态: statusLabel,
      已获集数: effectiveObtainedCount,
      总集数: item.totalEpisodes,
      缺集数: missingCount,
      夸克目录: quark?.path ?? "未建目录",
      三方诊断: diagnosis,
      处理建议: advice,
    });
  }

  for (const obs of input.quarkObservations) {
    const key = triSyncRowKey(obs.tmdbId, obs.seasonNumber);
    if (desired.has(key)) continue;
    desired.set(key, {
      作品: `夸克孤立目录 {tmdb-${obs.tmdbId}} S${padSeason(obs.seasonNumber)}`,
      "TMDB ID": obs.tmdbId,
      类型: "动漫",
      年份: 0,
      季号: obs.seasonNumber,
      巡影状态: "异常待核",
      已获集数: 0,
      总集数: 0,
      缺集数: 0,
      夸克目录: obs.path,
      三方诊断: "重复/冗余",
      处理建议: obs.note ?? "巡影库无对应 TMDB 记录，确认后可清理夸克孤立目录",
    });
  }

  const actions: NotionTriSyncAction[] = [];
  const byDiagnosis: Record<NotionDiagnosisLabel, number> = {
    正常: 0,
    有缺集待补: 0,
    "重复/冗余": 0,
    "待改名/挂字幕": 0,
    未映误标完结: 0,
  };
  let create = 0;
  let update = 0;
  let unchanged = 0;

  for (const [key, properties] of desired.entries()) {
    byDiagnosis[properties["三方诊断"]] += 1;
    const existing = existingByKey.get(key);
    if (!existing) {
      create += 1;
      actions.push({ key, action: "create", properties });
    } else if (sameProperties(existing.properties, properties)) {
      unchanged += 1;
      actions.push({ key, action: "unchanged", pageId: existing.pageId, properties });
    } else {
      update += 1;
      actions.push({ key, action: "update", pageId: existing.pageId, properties });
    }
  }

  return {
    dataSourceUrl,
    actions,
    counts: {
      create,
      update,
      unchanged,
      byDiagnosis,
    },
  };
}

export function buildNotionChangelogMarkdown(input: {
  version: string;
  date: string;
  entries: readonly NotionChangelogEntry[];
}): string {
  const lines: string[] = [`# 巡影优化更新记录 · ${input.version}（${input.date}）`, ""];
  for (const [idx, entry] of input.entries.entries()) {
    lines.push(`## ${idx + 1}. ${entry.issue}`);
    lines.push(`- 根因：${entry.rootCause}`);
    lines.push(`- 修复：${entry.fix}`);
    lines.push(`- 验证：${entry.verification}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** Confirmation-gated deletion preview across Mediary Scout, Notion, and Quark (v6 wire). */
export function buildTriSyncDeletionPreview(
  candidates: readonly LinkedDeletionItem[],
): LinkedDeletionPlan {
  return planLinkedDeletion(candidates);
}
