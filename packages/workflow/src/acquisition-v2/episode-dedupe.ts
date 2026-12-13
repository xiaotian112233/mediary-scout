/**
 * Deterministic same-episode deduplication.
 *
 * Algorithm ported from PanHarbor (fjtraindriver/panharbor) app/planner.py,
 * verified on GitHub 2026-12-12. Runs AFTER files land in the season directory
 * and BEFORE canonical renaming, so a duplicate version can never collide with
 * 夸克 23008 "同名文件" errors.
 *
 * Safety contract:
 * - ONLY ids in `deletableIds` (files materialized by THIS run, not protected,
 *   not backing a replacement) may be deleted. Pre-existing library files stay.
 * - An episode whose code cannot be inferred is KEPT with a warning — never guessed.
 * - Quality is ranked from filename labels; ties break on real byte size.
 */
import { compareMediaQuality, formatQualityLabel } from "./media-quality.js";
import { inferSeasonFileEpisodeCode } from "./season-names.js";
import type { SimTreeFile, StorageV2 } from "./storage-115-simulator.js";

const BASE_NAME = (path: string): string => path.split("/").pop() ?? path;

/** PanHarbor quality_rank(): higher is better. */
export function qualityRank(name: string): number {
  const n = name.toLowerCase();
  if (n.includes("2160p") || n.includes("4k") || n.includes("uhd")) return 4;
  if (n.includes("1080p") || n.includes("1080i")) return 3;
  if (n.includes("720p")) return 2;
  if (n.includes("480p") || n.includes("360p")) return 1;
  return 0;
}

const QUALITY_LABELS: ReadonlyArray<{ rank: number; re: RegExp }> = [
  { rank: 4, re: /2160p|4k|uhd/i },
  { rank: 3, re: /1080p|1080i/i },
  { rank: 2, re: /720p/i },
  { rank: 1, re: /480p|360p/i },
];

function labels(name: string): number[] {
  return QUALITY_LABELS.filter((entry) => entry.re.test(name)).map((entry) => entry.rank);
}

export interface DedupeFile {
  id: string;
  name: string;
  code: string;
  rank: number;
  sizeBytes: number;
}

export interface DedupeWarning {
  id: string;
  name: string;
  reason: string;
}

export interface DedupePlan {
  kept: DedupeFile[];
  deleted: DedupeFile[];
  warnings: DedupeWarning[];
}

function describe(file: SimTreeFile, code: string): DedupeFile {
  const name = BASE_NAME(file.path);
  return { id: file.id, name, code, rank: qualityRank(name), sizeBytes: file.sizeBytes };
}

/**
 * Pure planner. Group every confidently-coded video by SxxEyy, keep the best
 * (quality rank first, then real size), drop the rest ONLY when deletable.
 * Subtitles ride the winner: a subtitle bearing an explicit low-quality tag
 * of a dropped video is removed when a better-tagged subtitle survives.
 */
export function planEpisodeDedupe(
  files: readonly SimTreeFile[],
  season: number,
  deletableIds: ReadonlySet<string>,
): DedupePlan {
  const warnings: DedupeWarning[] = [];
  const groups = new Map<string, SimTreeFile[]>();
  for (const file of files) {
    if (!file.isVideo) continue;
    const name = BASE_NAME(file.path);
    const code = inferSeasonFileEpisodeCode(name, season, null);
    if (!code) {
      warnings.push({ id: file.id, name, reason: "no-episode-code-kept" });
      continue;
    }
    const bucket = groups.get(code) ?? [];
    bucket.push(file);
    groups.set(code, bucket);
  }

  const kept: DedupeFile[] = [];
  const deleted: DedupeFile[] = [];
  const droppedByCode = new Map<string, DedupeFile[]>();
  for (const [code, bucket] of groups) {
    if (bucket.length === 1) {
      kept.push(describe(bucket[0]!, code));
      continue;
    }
    const ranked = [...bucket].sort((a, b) =>
      compareMediaQuality(
        { name: BASE_NAME(a.path), sizeBytes: a.sizeBytes },
        { name: BASE_NAME(b.path), sizeBytes: b.sizeBytes },
      ),
    );
    const winner = ranked[0]!;
    kept.push(describe(winner, code));
    const dropped: DedupeFile[] = [];
    for (const duplicate of ranked.slice(1)) {
      if (!deletableIds.has(duplicate.id)) {
        warnings.push({
          id: duplicate.id,
          name: BASE_NAME(duplicate.path),
          reason: "duplicate-but-protected-kept",
        });
        continue;
      }
      const item = describe(duplicate, code);
      deleted.push(item);
      dropped.push(item);
    }
    if (dropped.length > 0) droppedByCode.set(code, dropped);
  }

  const subtitleGroups = new Map<string, SimTreeFile[]>();
  for (const file of files) {
    if (!file.isSubtitle) continue;
    const name = BASE_NAME(file.path);
    const code = inferSeasonFileEpisodeCode(name, season, null);
    if (!code) {
      warnings.push({ id: file.id, name, reason: "subtitle-no-episode-code-kept" });
      continue;
    }
    const bucket = subtitleGroups.get(code) ?? [];
    bucket.push(file);
    subtitleGroups.set(code, bucket);
  }
  for (const [code, subtitles] of subtitleGroups) {
    const dropped = droppedByCode.get(code);
    if (!dropped || subtitles.length < 2) continue;
    const lowLabels = new Set(dropped.flatMap((item) => labels(item.name)));
    if (lowLabels.size === 0) continue;
    for (const subtitle of subtitles) {
      const subLabels = labels(BASE_NAME(subtitle.path));
      if (subLabels.length === 0 || !subLabels.every((label) => lowLabels.has(label))) continue;
      const betterSurvives = subtitles.some(
        (other) =>
          other.id !== subtitle.id &&
          !labels(BASE_NAME(other.path)).some((label) => lowLabels.has(label)),
      );
      if (betterSurvives && deletableIds.has(subtitle.id)) {
        deleted.push(describe(subtitle, code));
      }
    }
  }

  const deletedIds = new Set(deleted.map((item) => item.id));
  for (const file of files) {
    if (!file.isSubtitle || deletedIds.has(file.id)) continue;
    const code = inferSeasonFileEpisodeCode(BASE_NAME(file.path), season, null);
    if (code) kept.push(describe(file, code));
  }

  return { kept, deleted, warnings };
}

export interface DedupeOutcome {
  plan: DedupePlan;
  directory: SimTreeFile[];
}

/** Plan + execute + reread. Never throws for an empty plan; delete errors propagate
 *  to the caller so the sandbox can log a best-effort skip without failing the move. */
export async function dedupeSeasonFiles(
  storage: StorageV2,
  directoryId: string,
  files: readonly SimTreeFile[],
  season: number,
  deletableIds: ReadonlySet<string>,
  onLog?: (message: string) => void,
): Promise<DedupeOutcome> {
  const plan = planEpisodeDedupe(files, season, deletableIds);
  if (plan.deleted.length === 0) return { plan, directory: [...files] };

  const deletedIds = plan.deleted.map((item) => item.id);
  await storage.deleteFiles({ directoryId, fileIds: deletedIds });
  onLog?.(
    "deleted " +
      deletedIds.length +
      " lower-quality duplicate(s): " +
      plan.deleted
        .map((item) => `${item.code} [${formatQualityLabel(item.name, item.sizeBytes)}] ${item.name}`)
        .join(" | "),
  );
  return { plan, directory: await storage.listTree({ directoryId }) };
}
