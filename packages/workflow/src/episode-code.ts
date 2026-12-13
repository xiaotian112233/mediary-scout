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

function parseSeasonHint(name: string): number {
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
  return 1;
}

function formatEpisodeNumber(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return raw.padStart(2, "0");
  return String(n).padStart(2, "0");
}

export function episodeCodeFromFileName(name: string): string | null {
  // Episode allows up to 4 digits for 1000+ episode anime (One Piece/柯南/蜡笔小新);
  // normalize numeric leading zeros ("005" -> "05") so dedupe & obtained sets agree.
  const seasonEpisodeMatch = /[Ss](\d{1,2})[Ee](\d{1,4})/.exec(name);
  if (seasonEpisodeMatch?.[1] && seasonEpisodeMatch[2]) {
    const season = String(Number(seasonEpisodeMatch[1])).padStart(2, "0");
    return `S${season}E${formatEpisodeNumber(seasonEpisodeMatch[2])}`;
  }

  // Name-only heuristic: respect explicit season hint (e.g. 第二季 第3集) when present.
  const chineseEpisodeMatch = /第\s*(\d{1,4})\s*集/.exec(name);
  if (chineseEpisodeMatch?.[1]) {
    const season = String(parseSeasonHint(name)).padStart(2, "0");
    return `S${season}E${formatEpisodeNumber(chineseEpisodeMatch[1])}`;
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
