/**
 * Post-landing filename normalization for scraping (VidHub/Infuse/Emby).
 *
 * Design contract (verified 2026-12-12):
 * - Mediary Scout decides "obtained" purely from DB marks (markObtained -> episode_states),
 *   NEVER from filenames. So renaming here CANNOT cause duplicate downloads or missed episodes.
 * - Filenames are used only by inferSeasonFileEpisodeCode / episodeCodeFromFileName to map an
 *   already-obtained episode to its drive file id (Virtual Emby attribution). A canonical name
 *   is strictly MORE parseable than a raw advert-laden name, so this is an improvement there.
 * - Safety: only rename a video when we can infer a valid SxxEyy for THIS season. Anything we
 *   cannot confidently map is left untouched. Never guess.
 */
import { canonicalEpisodeFileName, episodeCodeFromFileName } from "../episode-code.js";
import type { SimTreeFile, StorageV2 } from "./storage-115-simulator.js";

const BASE_NAME = (p: string): string => p.split("/").pop() ?? p;

/** In-season episode inference. Inlined from runner-v2.ts::inferSeasonFileEpisodeCode
 *  to avoid a circular import (runner-v2 -> run-tv-v2 -> ... -> sandbox -> this module).
 *  Logic kept byte-equivalent; only used to attribute a confidently-known episode.
 *  Exported 2026-12-12 for the episode dedupe planner (same-code grouping). */
export function inferSeasonFileEpisodeCode(fileName: string | undefined, seasonNumber: number, explicitCode: string | null): string | null {
  const seasonPrefix = `S${String(seasonNumber).padStart(2, "0")}`;
  const inThisSeason = (code: string): string | null => {
    const parts = /^S(\d+)E(\d+)$/.exec(code);
    if (!parts || Number(parts[1]) === seasonNumber) return code;
    return fileName === undefined || /[Ss]\d{1,2}[Ee]\d/.test(fileName) ? null : `${seasonPrefix}E${parts[2]}`;
  };
  if (explicitCode) return inThisSeason(explicitCode);
  if (!fileName) return null;
  const named = episodeCodeFromFileName(fileName);
  if (named) return inThisSeason(named);
  const stem = fileName.replace(/\.[A-Za-z0-9]+$/, "").trim();
  const bareDigits = /^0*(\d{1,4})$/.exec(stem);
  if (bareDigits?.[1]) {
    const epNum = Number(bareDigits[1]);
    if (epNum > 0) return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
  }
  const epTag = /(?:^|[^A-Za-z0-9])(?:EP?|E)\s*0*(\d{1,4})(?:$|[^A-Za-z0-9])/i.exec(stem);
  if (epTag?.[1]) {
    const epNum = Number(epTag[1]);
    if (epNum > 0) return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
  }
  const numbers = stem
    .replace(/\d{3,4}[pi]\b/gi, " ")
    .replace(/\b\d{1,2}k\b/gi, " ")
    .replace(/[hx]\.?26[45]/gi, " ")
    .replace(/\d+(?:\.\d+)?\s*(?:fps|帧|bit)/gi, " ")
    .replace(/\d+\s*audios?/gi, " ")
    .replace(/(?:ddp?|e?ac3|aac|dts(?:-?hd)?(?:\s*ma)?|truehd|atmos|flac|opus)[\s.]*\d\.\d/gi, " ")
    .replace(/(?:19|20)\d{2}/g, " ")
    .replace(/s\d{1,2}(?!\d)/gi, " ")
    .match(/\d+/g);
  if (numbers?.length === 1 && numbers[0]!.length <= 4) {
    const epNum = Number(numbers[0]);
    if (epNum > 0) return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
  }
  return null;
}


export interface NormalizeResult {
  renamed: Array<{ id: string; from: string; to: string; code: string }>;
  skipped: Array<{ id: string; name: string; reason: string }>;
}

/**
 * Rename freshly-landed video files in a season directory to 剧名.SxxEyy.ext.
 * @param storage  storage facade (has renameFile)
 * @param directoryId  the season directory the files already sit in
 * @param files  files in that season dir (from listTreeOf, after the move)
 * @param season  the season number
 * @param title  canonical series title (titleTerms[0])
 */
export async function normalizeSeasonNames(
  storage: StorageV2,
  directoryId: string,
  files: readonly SimTreeFile[],
  season: number,
  title: string,
): Promise<NormalizeResult> {
  const result: NormalizeResult = { renamed: [], skipped: [] };
  if (!title) return result;
  for (const f of files) {
    if (!f.isVideo) continue;
    const name = BASE_NAME(f.path);
    const code = inferSeasonFileEpisodeCode(name, season, null);
    if (!code) {
      result.skipped.push({ id: f.id, name, reason: "no-episode-code" });
      continue;
    }
    const newName = canonicalEpisodeFileName({ title, episodeCode: code, sourceName: name });
    if (newName === name) continue;
    try {
      await storage.renameFile({ directoryId, fileId: f.id, newName });
      result.renamed.push({ id: f.id, from: name, to: newName, code });
    } catch {
      // A failed rename must never fail the whole move / mark flow. Leave original.
      result.skipped.push({ id: f.id, name, reason: "rename-failed" });
    }
  }
  return result;
}
