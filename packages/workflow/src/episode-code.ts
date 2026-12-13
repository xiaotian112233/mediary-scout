/**
 * The episode-identity contract between storage listings and workflow state:
 * a file is "visible" as an episode exactly when its FILE NAME alone exposes
 * an episode code. Path context (season folders) does not survive moves, so
 * anything the workflow lands in a canonical season directory must carry its
 * code in the name — see the rename step in staging normalization.
 */
const CN_SEASON_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

const RESOLUTION_NUMBERS = new Set([480, 540, 576, 720, 1080, 1440, 2160, 4320]);

function parseSeasonHint(name: string, explicitSeasonHint?: number): number {
  const numeric = /第\s*(\d{1,2})\s*季|Season\s*(\d{1,2})/i.exec(name);
  if (numeric?.[1]) return Math.max(1, Number(numeric[1]));
  if (numeric?.[2]) return Math.max(1, Number(numeric[2]));
  const cn = /第\s*([一二三四五六七八九十]{1,3})\s*季/.exec(name);
  if (cn?.[1]) {
    const token = cn[1];
    if (token in CN_SEASON_DIGITS) return CN_SEASON_DIGITS[token]!;
    if (token.startsWith("十") && token.length === 2 && token[1]! in CN_SEASON_DIGITS) {
      return 10 + CN_SEASON_DIGITS[token[1]!]!;
    }
    if (token.endsWith("十") && token.length === 2 && token[0]! in CN_SEASON_DIGITS) {
      return CN_SEASON_DIGITS[token[0]!]! * 10;
    }
    if (token.length === 3 && token[1] === "十" && token[0]! in CN_SEASON_DIGITS && token[2]! in CN_SEASON_DIGITS) {
      return CN_SEASON_DIGITS[token[0]!]! * 10 + CN_SEASON_DIGITS[token[2]!]!;
    }
  }
  if (typeof explicitSeasonHint === "number" && Number.isFinite(explicitSeasonHint) && explicitSeasonHint >= 1) {
    return Math.trunc(explicitSeasonHint);
  }
  return 1;
}

export function isNoiseEpisodeNumber(value: number): boolean {
  if (!Number.isFinite(value) || value <= 0) return true;
  if (RESOLUTION_NUMBERS.has(value)) return true;
  if (value >= 1900 && value <= 2099) return true;
  return false;
}

function formatEpisodeNumber(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return raw.padStart(2, "0");
  return String(n).padStart(2, "0");
}

function stripAudioAndVersionNoise(name: string): string {
  return name
    .replace(/\.[A-Za-z0-9]{2,5}$/, "")
    .replace(/(?:5\.1|7\.1|2\.0)\s*声道/gi, " ")
    .replace(/\b(?:DDP|EAC3|AC3|AAC)\s*\d(?:\.\d)?\b/gi, " ");
}

export function parseMultiEpisodeSpan(name: string, seasonHint?: number): string[] {
  const cleaned = stripAudioAndVersionNoise(name);
  const rangeMatch = /[Ss](\d{1,2})[Ee](\d{1,4})\s*[-~]\s*(?:[Ss]\d{1,2})?[Ee](\d{1,4})/.exec(cleaned);
  if (rangeMatch?.[1] && rangeMatch[2] && rangeMatch[3]) {
    const season = String(Number(rangeMatch[1])).padStart(2, "0");
    const start = Number(rangeMatch[2]);
    const end = Number(rangeMatch[3]);
    if (end >= start && end - start <= 200) {
      return Array.from({ length: end - start + 1 }, (_, i) => `S${season}E${formatEpisodeNumber(String(start + i))}`);
    }
  }
  const chainedMatch = /[Ss](\d{1,2})((?:[Ee]\d{1,4}){2,})/.exec(cleaned);
  if (chainedMatch?.[1] && chainedMatch[2]) {
    const season = String(Number(chainedMatch[1])).padStart(2, "0");
    const eps = [...chainedMatch[2].matchAll(/[Ee](\d{1,4})/g)].map((m) => m[1]!).filter(Boolean);
    if (eps.length >= 2) {
      return eps.map((ep) => `S${season}E${formatEpisodeNumber(ep)}`);
    }
  }
  const single = episodeCodeFromFileName(name, seasonHint);
  return single ? [single] : [];
}

export function episodeCodeFromFileName(name: string, seasonHint?: number): string | null {
  const cleaned = stripAudioAndVersionNoise(name);

  // Episode allows up to 4 digits for 1000+ episode anime (One Piece/柯南/蜡笔小新);
  // normalize numeric leading zeros ("005" -> "05") so dedupe & obtained sets agree.
  const seasonEpisodeMatch = /[Ss](\d{1,2})[Ee](\d{1,4})(?:[vV]\d+)?/.exec(cleaned);
  if (seasonEpisodeMatch?.[1] && seasonEpisodeMatch[2]) {
    const epNum = Number(seasonEpisodeMatch[2]);
    if (isNoiseEpisodeNumber(epNum)) return null;
    const season = String(Number(seasonEpisodeMatch[1])).padStart(2, "0");
    return `S${season}E${formatEpisodeNumber(seasonEpisodeMatch[2])}`;
  }

  // Name-only heuristic: respect explicit season hint (e.g. 第二季 第3集 / 武动乾坤 第7季 第05集) when present.
  const chineseEpisodeMatch = /第\s*(\d{1,4})\s*集/.exec(cleaned);
  if (chineseEpisodeMatch?.[1]) {
    const epNum = Number(chineseEpisodeMatch[1]);
    if (isNoiseEpisodeNumber(epNum)) return null;
    const season = String(parseSeasonHint(cleaned, seasonHint)).padStart(2, "0");
    return `S${season}E${formatEpisodeNumber(chineseEpisodeMatch[1])}`;
  }

  // Handle EP.06 and revision tokens like 遮天.05v2.1080p without mistaking v2 for E02.
  const epDotMatch = /(?:^|[.\s_\-[\]])(?:EP\.?\s*)(\d{1,4})(?:[vV]\d+)?(?:$|[.\s_\-[\]])/i.exec(cleaned);
  if (epDotMatch?.[1]) {
    const epNum = Number(epDotMatch[1]);
    if (!isNoiseEpisodeNumber(epNum)) {
      const season = String(parseSeasonHint(cleaned, seasonHint)).padStart(2, "0");
      return `S${season}E${formatEpisodeNumber(epDotMatch[1])}`;
    }
  }

  const versionedMatch = /[.\s_\-](\d{2,4})[vV]\d+(?:$|[.\s_\-])/.exec(cleaned);
  if (versionedMatch?.[1]) {
    const epNum = Number(versionedMatch[1]);
    if (!isNoiseEpisodeNumber(epNum)) {
      const season = String(parseSeasonHint(cleaned, seasonHint)).padStart(2, "0");
      return `S${season}E${formatEpisodeNumber(versionedMatch[1])}`;
    }
  }

  return null;
}

export function canonicalEpisodeFileName(input: {
  title: string;
  episodeCode: string;
  sourceName: string;
}): string {
  const safeTitle = input.title.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  const extensionMatch = /\.[A-Za-z0-9]+$/.exec(input.sourceName);
  const extension = extensionMatch?.[0] ?? "";
  return `${safeTitle}.${input.episodeCode}${extension}`;
}

export function detectSubtitleLanguageTag(sourceName: string): string {
  const lower = sourceName.toLowerCase();
  if (/繁中|繁体|繁體|\bcht\b|zh[-_]?tw|zh[-_]?hk|zh[-_]?hant/.test(lower)) {
    return "zh-TW";
  }
  if (/简中|简体|簡體|双语|雙語|中英|简英|繁英|\bchs\b|zh[-_]?cn|zh[-_]?hans|中文/.test(lower)) {
    return "zh-CN";
  }
  if (/\b(eng|english)\b/.test(lower)) {
    return "en";
  }
  return "zh-CN";
}

export function canonicalSubtitleFileName(input: {
  title: string;
  episodeCode?: string;
  sourceName: string;
  videoStem?: string;
}): string {
  const extMatch = /\.(srt|ass|ssa|vtt|sub)$/i.exec(input.sourceName);
  const ext = (extMatch?.[0] ?? ".srt").toLowerCase();
  const lang = detectSubtitleLanguageTag(input.sourceName);
  const baseStem = input.videoStem
    ? input.videoStem.trim()
    : input.episodeCode
      ? `${input.title.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim()}.${input.episodeCode}`
      : input.title.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  return `${baseStem}.${lang}${ext}`;
}
