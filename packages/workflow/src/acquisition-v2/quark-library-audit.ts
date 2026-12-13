import {
  canonicalEpisodeFileName,
  canonicalSubtitleFileName,
  episodeCodeFromFileName,
} from "../episode-code.js";

export interface QuarkAuditFile {
  category: "Anime" | "TV" | "Movies";
  folderName: string;
  season?: number;
  name: string;
  sizeBytes: number;
}

export interface OrphanTmdbFolderFinding {
  category: "Anime" | "TV" | "Movies";
  folderName: string;
  siblingFolders: string[];
  reason: string;
}

export interface CrossTitleDuplicateFinding {
  episodeCode: string;
  firstPath: string;
  secondPath: string;
  firstSizeBytes: number;
  secondSizeBytes: number;
  exactMatch: boolean;
}

export interface CanonicalRenameAction {
  folderPath: string;
  oldName: string;
  newName: string;
  kind: "video" | "subtitle";
}

export interface OversizedEpisodeFinding {
  folderPath: string;
  fileName: string;
  sizeBytes: number;
  medianSizeBytes: number;
  ratio: number;
}

export interface QuarkLibraryAuditReport {
  orphanFolders: OrphanTmdbFolderFinding[];
  crossTitleDuplicates: CrossTitleDuplicateFinding[];
  renamePlans: CanonicalRenameAction[];
  oversizedOutliers: OversizedEpisodeFinding[];
}

const VIDEO_EXT = /\.(mkv|mp4|avi|mov|ts|m2ts|wmv|flv)$/i;
const SUBTITLE_EXT = /\.(srt|ass|ssa|vtt|sub)$/i;

function baseTitleFromFolder(folderName: string): string {
  return folderName
    .replace(/\s*\{tmdb-\d+\}\s*$/i, "")
    .replace(/\s*\((?:19|20)\d{2}\)\s*$/, "")
    .trim();
}

function fullPathFor(item: Pick<QuarkAuditFile, "category" | "folderName" | "season">): string {
  const seasonPart =
    item.season !== undefined ? `/Season ${String(item.season).padStart(2, "0")}` : "";
  return `/Mediary Scout/${item.category}/${item.folderName}${seasonPart}`;
}

export function auditQuarkLibrarySnapshot(input: {
  folders: Array<{ category: "Anime" | "TV" | "Movies"; folderName: string; fileCount: number }>;
  files: QuarkAuditFile[];
}): QuarkLibraryAuditReport {
  const orphanFolders: OrphanTmdbFolderFinding[] = [];
  for (const folder of input.folders) {
    if (folder.fileCount > 0) continue;
    const base = baseTitleFromFolder(folder.folderName);
    const siblings = input.folders
      .filter(
        (other) =>
          other.folderName !== folder.folderName &&
          baseTitleFromFolder(other.folderName) === base &&
          other.fileCount > 0,
      )
      .map((other) => other.folderName);
    orphanFolders.push({
      category: folder.category,
      folderName: folder.folderName,
      siblingFolders: siblings,
      reason:
        siblings.length > 0
          ? `空 TMDB 重复目录（同名有效目录：${siblings.join("、")}）`
          : "空媒体目录",
    });
  }

  // Cross-title duplicate encode detection (exact or <= 0.1% header/mux delta)
  const crossTitleDuplicates: CrossTitleDuplicateFinding[] = [];
  const videos = input.files.filter((f) => VIDEO_EXT.test(f.name) && f.sizeBytes > 10_000_000);
  const byBaseAndEp = new Map<string, QuarkAuditFile[]>();
  for (const video of videos) {
    const ep = episodeCodeFromFileName(video.name) ?? "MOVIE";
    const key = `${baseTitleFromFolder(video.folderName)}::${ep}`;
    const list = byBaseAndEp.get(key) ?? [];
    list.push(video);
    byBaseAndEp.set(key, list);
  }
  for (const [key, list] of byBaseAndEp.entries()) {
    if (list.length < 2) continue;
    const ep = key.split("::")[1]!;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.category === b.category && a.folderName === b.folderName) continue;
        const maxSize = Math.max(a.sizeBytes, b.sizeBytes);
        const delta = Math.abs(a.sizeBytes - b.sizeBytes);
        if (delta / maxSize <= 0.001) {
          crossTitleDuplicates.push({
            episodeCode: ep,
            firstPath: `${fullPathFor(a)}/${a.name}`,
            secondPath: `${fullPathFor(b)}/${b.name}`,
            firstSizeBytes: a.sizeBytes,
            secondSizeBytes: b.sizeBytes,
            exactMatch: delta === 0,
          });
        }
      }
    }
  }

  // Canonical video & external subtitle rename planning
  const renamePlans: CanonicalRenameAction[] = [];
  const canonicalVideoStemByKey = new Map<string, string>();
  for (const file of input.files) {
    if (!VIDEO_EXT.test(file.name)) continue;
    const folderPath = fullPathFor(file);
    const title = baseTitleFromFolder(file.folderName);
    if (file.category === "Movies") {
      const displayStem = file.folderName.replace(/\s*\{tmdb-\d+\}\s*$/i, "").trim();
      const extMatch = /\.[A-Za-z0-9]+$/.exec(file.name);
      const ext = extMatch?.[0] ?? ".mkv";
      canonicalVideoStemByKey.set(folderPath, displayStem);
      if (!file.name.startsWith(displayStem) && /[\u4e00-\u9fff]/.test(file.name)) {
        renamePlans.push({
          folderPath,
          oldName: file.name,
          newName: `${displayStem}${ext}`,
          kind: "video",
        });
      }
      continue;
    }
    const ep = episodeCodeFromFileName(file.name);
    if (!ep) continue;
    const expected = canonicalEpisodeFileName({
      title,
      episodeCode: ep,
      sourceName: file.name,
    });
    const stem = expected.replace(/\.[A-Za-z0-9]+$/, "");
    canonicalVideoStemByKey.set(`${folderPath}::${ep}`, stem);
    if (file.name !== expected) {
      renamePlans.push({
        folderPath,
        oldName: file.name,
        newName: expected,
        kind: "video",
      });
    }
  }

  for (const file of input.files) {
    if (!SUBTITLE_EXT.test(file.name)) continue;
    const folderPath = fullPathFor(file);
    const title = baseTitleFromFolder(file.folderName);
    if (file.category === "Movies") {
      const video = input.files.find(
        (cand) => fullPathFor(cand) === folderPath && VIDEO_EXT.test(cand.name),
      );
      if (!video) continue;
      const plannedVideo = renamePlans.find(
        (plan) => plan.folderPath === folderPath && plan.oldName === video.name,
      );
      const targetVideoName = plannedVideo ? plannedVideo.newName : video.name;
      const videoStem = targetVideoName.replace(/\.[A-Za-z0-9]+$/, "");
      if (!file.name.startsWith(videoStem)) {
        renamePlans.push({
          folderPath,
          oldName: file.name,
          newName: canonicalSubtitleFileName({
            title,
            sourceName: file.name,
            videoStem,
          }),
          kind: "subtitle",
        });
      }
      continue;
    }
    const ep = episodeCodeFromFileName(file.name);
    if (!ep) continue;
    const videoStem = canonicalVideoStemByKey.get(`${folderPath}::${ep}`);
    const expected = canonicalSubtitleFileName({
      title,
      episodeCode: ep,
      sourceName: file.name,
      ...(videoStem ? { videoStem } : {}),
    });
    if (file.name !== expected) {
      renamePlans.push({
        folderPath,
        oldName: file.name,
        newName: expected,
        kind: "subtitle",
      });
    }
  }

  // Season median outlier detection (>= 2.2x median)
  const oversizedOutliers: OversizedEpisodeFinding[] = [];
  const videosByFolder = new Map<string, QuarkAuditFile[]>();
  for (const video of videos) {
    if (video.category === "Movies") continue;
    const folderPath = fullPathFor(video);
    const list = videosByFolder.get(folderPath) ?? [];
    list.push(video);
    videosByFolder.set(folderPath, list);
  }
  for (const [folderPath, list] of videosByFolder.entries()) {
    if (list.length < 5) continue;
    const sorted = list.map((v) => v.sizeBytes).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    if (median <= 0) continue;
    for (const v of list) {
      const ratio = v.sizeBytes / median;
      if (ratio >= 2.2) {
        oversizedOutliers.push({
          folderPath,
          fileName: v.name,
          sizeBytes: v.sizeBytes,
          medianSizeBytes: median,
          ratio: Number(ratio.toFixed(2)),
        });
      }
    }
  }

  return { orphanFolders, crossTitleDuplicates, renamePlans, oversizedOutliers };
}
