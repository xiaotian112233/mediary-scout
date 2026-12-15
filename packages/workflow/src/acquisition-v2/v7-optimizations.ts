import { normalizeForTitleMatch } from "./candidate-grader.js";

export const DEAD_LINK_ERROR_CODES = new Set([41010, 41011, 41012, 41031]);

export interface BareTitlePromotable {
  id: string;
  title: string;
  grade: "A" | "B" | "C" | "D";
  score: number;
}

/** Promote exact bare-title shares (anti-censorship naming) after >= 3 dead links. */
export function promoteBareTitleCandidates<T extends BareTitlePromotable>(
  ranked: readonly T[],
  titleTerms: readonly string[],
  consecutiveDeadLinks: number,
  threshold = 3,
): T[] {
  if (consecutiveDeadLinks < threshold || ranked.length <= 1) {
    return [...ranked];
  }
  const normalizedTargets = new Set(
    titleTerms.map((t) => normalizeForTitleMatch(t)).filter(Boolean),
  );
  if (normalizedTargets.size === 0) {
    return [...ranked];
  }
  const promoted: T[] = [];
  const others: T[] = [];
  for (const item of ranked) {
    if (normalizedTargets.has(normalizeForTitleMatch(item.title))) {
      promoted.push(item);
    } else {
      others.push(item);
    }
  }
  return [...promoted, ...others];
}

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|wmv|flv|webm|m2ts|ts|iso)$/i;
const TORRENT_EXT_RE = /\.torrent$/i;

export type SharePayloadKind = "video" | "torrent_pending_offline" | "empty_or_other";

export function classifySharePayload(filenames: readonly string[]): {
  kind: SharePayloadKind;
  label: string;
} {
  const cleaned = filenames.map((f) => f.trim()).filter(Boolean);
  if (cleaned.some((f) => VIDEO_EXT_RE.test(f))) {
    return { kind: "video", label: "含视频文件" };
  }
  if (cleaned.length > 0 && cleaned.every((f) => TORRENT_EXT_RE.test(f))) {
    return { kind: "torrent_pending_offline", label: "种子包待离线" };
  }
  return { kind: "empty_or_other", label: "无可用视频" };
}

export interface DiskReconcileResult {
  matchedOnDisk: string[];
  remainingMissing: string[];
  shouldMarkCompleted: boolean;
}

/** Extract episode code (e.g. S01E130) from filename and reconcile against missingAired. */
export function reconcileDiskEpisodesWithMissing(
  diskFilenames: readonly string[],
  missingAired: readonly string[],
  seasonNumber = 1,
): DiskReconcileResult {
  const foundCodes = new Set<string>();
  const sPad = String(seasonNumber).padStart(2, "0");
  for (const raw of diskFilenames) {
    if (!VIDEO_EXT_RE.test(raw)) continue;
    const seMatch = raw.match(/S(\d{1,2})E(\d{1,4})/i);
    if (seMatch) {
      const s = String(Number(seMatch[1])).padStart(2, "0");
      const e = String(Number(seMatch[2])).padStart(2, "0");
      foundCodes.add(`S${s}E${e}`);
      continue;
    }
    const epMatch = raw.match(/(?:^|[^0-9A-Za-z])(?:EP?|第)\s*(\d{1,4})\s*(?:集|话)?/i);
    if (epMatch) {
      const e = String(Number(epMatch[1])).padStart(2, "0");
      foundCodes.add(`S${sPad}E${e}`);
    }
  }
  const matchedOnDisk: string[] = [];
  const remainingMissing: string[] = [];
  for (const code of missingAired) {
    const norm = code.toUpperCase();
    if (foundCodes.has(norm)) {
      matchedOnDisk.push(norm);
    } else {
      remainingMissing.push(norm);
    }
  }
  return {
    matchedOnDisk,
    remainingMissing,
    shouldMarkCompleted: missingAired.length > 0 && remainingMissing.length === 0,
  };
}

export interface BudgetedMessage {
  role: string;
  content: string;
}

/** Trim long-series conversation turns with a sliding window below model limits. */
export function trimMessagesToTokenBudget<T extends BudgetedMessage>(
  messages: readonly T[],
  maxTokens = 900_000,
  estimateTokens: (text: string) => number = (text) => Math.ceil(text.length / 2),
): T[] {
  if (messages.length <= 2) {
    return [...messages];
  }
  const head = messages[0]!;
  let used = estimateTokens(head.content);
  const keptTail: T[] = [];
  for (let i = messages.length - 1; i >= 1; i -= 1) {
    const msg = messages[i]!;
    const cost = estimateTokens(msg.content);
    if (keptTail.length > 0 && used + cost > maxTokens) {
      break;
    }
    used += cost;
    keptTail.push(msg);
  }
  keptTail.reverse();
  return [head, ...keptTail];
}
