import { foldToSimplified } from "../t2s-table.js";
import { parseMediaQuality } from "./media-quality.js";
import { promoteBareTitleCandidates } from "./v7-optimizations.js";

/**
 * Candidate grading for the fast path (zero-LLM acquisition). The agent used to
 * "pick from 300 candidates" by reading the full PanSou snapshot into context —
 * this module does that ranking in CODE instead, so the fast path can transfer a
 * single obvious match without ever calling the LLM, and only escalates to the
 * selection arbitrator when the rules cannot decide (no A-grade).
 *
 * The grading rules (§6.3) are all mechanical: normalized title match + a
 * season/episode-code regex + a Chinese-sub marker regex + a dead-link/same-work
 * rejection. The marker regexes live here (not only in prompt text) so code and
 * prompt share one source of truth.
 */

/**
 * 下面两个函数从 planning-search-gate.ts 本地化到本文件（原为 import）。原因：
 * 上游 planning-search-gate.ts 暂不改动，本文件必须自包含；于是把
 * normalizeForTitleMatch / keywordReferencesTitle 连同它们依赖的
 * foldToSimplified（来自 ../t2s-table.ts）一并放在这里，签名与行为保持逐字一致。
 */

/** 归一化用于标题子串匹配：转小写、去掉空白与常见分隔符，末步「繁→简」单字折叠。
 *  与 planning-search-gate.ts 的实现一致，保证两边判定口径相同。 */
export function normalizeForTitleMatch(value: string): string {
  return foldToSimplified(value.toLowerCase().replace(/[\s·:：\-_.,，、。]/g, ""));
}

/** 搜索词必须引用标题（标题/原名/别名之一，归一化后的包含关系）。
 *  无可用标题词时 fail open，与 planning-search-gate.ts 保持一致。 */
export function keywordReferencesTitle(keyword: string, titleTerms: readonly string[]): boolean {
  const terms = titleTerms.map(normalizeForTitleMatch).filter((term) => term.length > 0);
  if (terms.length === 0) {
    return true;
  }
  const normalizedKeyword = normalizeForTitleMatch(keyword);
  return terms.some((term) => normalizedKeyword.includes(term));
}

/** A candidate as the provider hands it to the sandbox — id + title only. */
export interface GradableCandidate {
  id: string;
  title: string;
}

export type CandidateGrade = "A" | "B" | "C" | "D";

export interface GradedCandidate {
  id: string;
  title: string;
  grade: CandidateGrade;
  /** Monotone rank key (higher = better); used to break ties within a grade. */
  score: number;
  /** Human-readable reasons for the grade (surfaced to the arbitrator when escalated). */
  reasons: string[];
  /** Whether the release name signals Chinese subtitles (or the work is natively
   *  Chinese-spoken). A key "中字 OK" input to the A-grade decision. */
  hasChineseSub: boolean;
  /** Season numbers the release title names (e.g. `["第一季"]` → [1]). Empty = no
   *  explicit season marker (a full-series pack or season-1 default). */
  seasonNumbers: number[];
  /** The quality token found in the title (e.g. "1080P", "4K"), if any. */
  quality: string | null;
}

export interface GradingContext {
  title: string;
  aliases: string[];
  /** The season numbers this task covers. Empty array = do not gate on season
   *  (e.g. a movie, or a first-acquisition full-series task where any pack works). */
  seasons: number[];
  /** CN-origin works are natively Chinese-spoken — no 中字 to hunt, so the
   *  Chinese-sub signal is not required for an A grade. */
  isChineseNative?: boolean;
  /** Movie release year (TMDB). When set, grading flips to movie mode: identity
   *  is title + year (a year mismatch downgrades the 同名异作/remake trap; a
   *  year-less release stays a plausible B, never auto-killed). `0`/negative =
   *  year unknown → title match alone is a B (cannot verify identity). */
  year?: number;
  /** Optional target media form ("tv" | "anime" | "movie") to prevent 同名漫剧混入
   *  (e.g. 2020 3D anime 凡人修仙传 landing inside 2025 live-action TV 凡人修仙传). */
  mediaKind?: "tv" | "anime" | "movie";
  /** Optional premiere year for TV/anime tasks so same-title reboots/adaptations
   *  (e.g. 大主宰 2019 vs 2023, 凡人修仙传 2020 vs 2025) downgrade on year mismatch. */
  releaseYear?: number;
  /** Consecutive dead-link failures seen so far; >= 3 promotes exact bare-title shares. */
  consecutiveDeadLinks?: number;
  /** Optional missing episode numbers (e.g. [7, 8, 9]) for coverage ranking bonus. */
  missingEpisodes?: number[];
  /** Optional extra masked-alias mappings merged on top of MASKED_ALIAS_MAP. */
  customAliasMap?: Record<string, string>;
  /** Optional blocked keywords that downgrade matching candidates to D. */
  blockedKeywords?: string[];
}

export interface GradingResult {
  /** All candidates, ranked best-first (A > B > C > D, then score desc). */
  ranked: GradedCandidate[];
  /** True when the best-ranked candidate is A — the fast path can pick it by score
   *  without AI escalation. Zero A-grades (top is B/C/D) means "escalate". */
  uniqueTopGrade: boolean;
  /** The single A-grade candidate when uniqueTopGrade, else the best candidate. */
  top: GradedCandidate | null;
}

/** Chinese-sub / release markers. CJK presence means "Chinese-community release"
 *  which (per the languageLine rule) ships Chinese subs by default — do not treat
 *  the absence of the literal "中字" token as proof of raw. */
const CHINESE_SUB_MARKER = /中字|国语|双语|简繁|中英|国粤|内封|CHS|简体|繁体/i;
const CHINESE_CHAR = /[\u4e00-\u9fff]/;

/** Quality tokens the release title may carry (post-recall read, never a search
 *  term — mirrors QUALITY_SUBTITLE_TOKEN in sandbox.ts). */
const QUALITY_MARKER =
  /\b(4k|2160p|1080p|720p|hdr|dv|remux|web-?dl|bluray|bdrip)\b|蓝光|超清|高清/i;

/** Episode / series-coverage markers — a release that names concrete episodes or
 *  declares a full pack is evidence it actually contains the work. */
const EPISODE_CODE_MARKER = /[Ss]\d{1,2}[Ee]\d{1,4}|第\s*\d{1,4}\s*(?:集|期)/;
const COMPLETE_MARKER = /全集|全\s*\d+\s*集|complete|完结|更新至|全季/i;

/** A release that names a DIFFERENT work from the same IP — the classic 同名异作
 *  trap (狂飙 电影版 when tracking the TV series; 凡人修仙传 真人版 when tracking the
 *  国漫). These can never be the tracked target. */
const DIFFERENT_WORK_MARKER =
  /电影版|剧场版|OVA|特别篇|番外|外传|前传|衍生|真人版|\bSP\b|特别版|剪辑版/i;
const ANIME_WORK_MARKER = /动漫|动画版?|番剧|国漫|动态漫|3D版|2D版|年番/i;
const LIVE_ACTION_WORK_MARKER = /真人版|剧集版|电视剧版/i;

/** Season markers — `第N季`, `Sxx`, `Season N`, plus the invisible-season forms
 *  of issue #21 (`3.全集`, bare `N季`, range `1-10季`). */
const SEASON_MARKER_SXX = /[Ss](\d{1,2})/;
const SEASON_MARKER_CN = /第\s*([一二三四五六七八九十\d]+)\s*季/;
const SEASON_MARKER_EN = /\bseason\s*(\d{1,2})\b/i;
/** 隐形季号(issue #21):`奇异新世界3.全集` — 紧贴「全集/合集/完结」的季号。`(?<![\d.])`
 *  让年份与日期残段不中(`2019.全集` 的 19 前有数字、`2026.09.完结` 的 09 前有点);
 *  「全20集」没有数字+点+全集形态,不中。2026-09-12 补「完结」:「花儿与少年4.完结」的
 *  4 此前隐形 —— 完结不在季号正则里,却在 COMPLETE_MARKER 里被当成全集证据,于是第 4
 *  季包在 S8 任务下判 A 盲转 → 假入库。 */
const SEASON_MARKER_DOT = /(?<![\d.])(\d{1,2})\s*[.．]\s*(?:全集|合集|完结)/;
/** 裸 `N季`(不带「第」):排除范围前缀(`1-10季` 的 10 前是连字符)、年份(`2025季`
 *  的 25 前是数字)、总季数声明(`全10季`/`共3季` — 那是"共几季",不指向某一季)。 */
const SEASON_MARKER_PLAIN = /(?<![\d.\-–~全共])(\d{1,2})\s*季/;
/** 季范围 `1-10季`/`5~8季`:只用于"范围不含目标季 → 降级",不作为 A 级季证据 ——
 *  合集包内容构成不可信(2026-08-30 中餐厅:"1-10季"包实际只转到第九季目录)。 */
const SEASON_MARKER_RANGE = /(?<!\d)(\d{1,2})\s*[-–~至]\s*(\d{1,2})\s*季/;

/** A release year embedded in the title — `(2023)`, `2023年`, `Title.2008.1080p`.
 *  `\b` bounds it so a resolution string (`1920x1080`) never reads as year 1920
 *  (the trailing `0x` has no word boundary). Movies live in 19xx/20xx. */
const YEAR_MARKER = /\b(?:19|20)\d{2}\b/;

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

/** Parse a Chinese numeral (1-10 supported; "十" and single digits cover the
 *  realistic season range) into a number. */
function cnToNumber(value: string): number {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (trimmed.length === 1 && CN_DIGITS[trimmed] !== undefined) {
    return CN_DIGITS[trimmed]!;
  }
  if (trimmed === "十") {
    return 10;
  }
  if (trimmed.length === 2 && trimmed[0] === "十" && CN_DIGITS[trimmed[1]!] !== undefined) {
    return 10 + CN_DIGITS[trimmed[1]!]!;
  }
  if (trimmed.length === 2 && trimmed[1] === "十" && CN_DIGITS[trimmed[0]!] !== undefined) {
    return CN_DIGITS[trimmed[0]!]! * 10;
  }
  if (
    trimmed.length === 3 &&
    trimmed[1] === "十" &&
    CN_DIGITS[trimmed[0]!] !== undefined &&
    CN_DIGITS[trimmed[2]!] !== undefined
  ) {
    return CN_DIGITS[trimmed[0]!]! * 10 + CN_DIGITS[trimmed[2]!]!;
  }
  return Number.NaN;
}

/** Season numbers named in a candidate title. */
export function seasonNumbersInTitle(title: string): number[] {
  const found: number[] = [];
  const cn = SEASON_MARKER_CN.exec(title);
  if (cn?.[1]) {
    const n = cnToNumber(cn[1]);
    if (!Number.isNaN(n)) found.push(n);
  }
  const sxx = SEASON_MARKER_SXX.exec(title);
  if (sxx?.[1]) {
    const n = Number(sxx[1]);
    if (n >= 1 && n <= 99) found.push(n);
  }
  const en = SEASON_MARKER_EN.exec(title);
  if (en?.[1]) {
    const n = Number(en[1]);
    if (n >= 1) found.push(n);
  }
  // issue #21:隐形季号两种形态,让「3.全集」「3季」的 3 也被看见,喂给现成的
  // mismatch→C 闸门(S01/S02 任务下假 A 消失;真对季时它本来就是对的)。
  const dot = SEASON_MARKER_DOT.exec(title);
  if (dot?.[1]) {
    const n = Number(dot[1]);
    if (n >= 1 && n <= 99) found.push(n);
  }
  const plain = SEASON_MARKER_PLAIN.exec(title);
  if (plain?.[1]) {
    const n = Number(plain[1]);
    if (n >= 1 && n <= 99) found.push(n);
  }
  return [...new Set(found)];
}

/** 标题里的季范围(`1-10季` → [1,10]),无则 null。范围只参与 mismatch 降级,
 *  不算点名单季的证据(见 SEASON_MARKER_RANGE 注释)。 */
export function seasonRangeInTitle(title: string): [number, number] | null {
  const match = SEASON_MARKER_RANGE.exec(title);
  const lo = match?.[1] ? Number(match[1]) : Number.NaN;
  const hi = match?.[2] ? Number(match[2]) : Number.NaN;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo < 1 || hi < 1) return null;
  return [Math.min(lo, hi), Math.max(lo, hi)];
}

/** The release year embedded in a candidate title (19xx/20xx), or null when the
 *  title carries none. Movie identity anchor — a year-less release is a legit but
 *  unverifiable candidate (never auto-killed), while a mismatched year flags the
 *  同名异作/remake. */
export function yearInTitle(title: string): number | null {
  const matches = title.match(/\b(?:19|20)\d{2}\b/g);
  if (!matches || matches.length === 0) return null;
  // Titles like "1917 (2019)" or "Blade Runner 2049 (2017)" embed a year inside
  // the title before the release year; the trailing year is the release year.
  return Number(matches[matches.length - 1]);
}

/**
 * 和谐名（敏感字被平台/用户改写）还原表。
 *
 * 典型形态：「奇异博士2」被写成「奇-Y-博-S-2」——敏感字「异 / 士」被替换成
 * 「-拼音首字母-」（Y=yi, S=shi），字中间插了横杠/符号。key 用
 * normalizeForTitleMatch 归一化后的形态（去符号、小写、繁→简），value 是还原后的
 * 真实片名。新增和谐名只需在此追加一行：归一化键 → 真实全名。
 */
const MASKED_ALIAS_MAP: Record<string, string> = {
  "奇y博s2": "奇异博士2", // 奇-Y-博-S-2 / 奇y博s2 → 奇异博士2
};

/** 别名扩展：把目标别名里的和谐名按上表还原成真实片名，追加进待匹配词表。
 *  原别名保留（它本身可能已是标准匹配词），同时补上还原名，使「别名是和谐名、
 *  候选标题是真名」和「别名是真名、候选标题是和谐名」两个方向都能命中。 */
export interface EpisodeRange {
  start: number;
  end: number;
  isComplete?: boolean;
  isOngoing?: boolean;
}

/** Parse common Chinese/netdisk episode range markers for coverage ranking. */
export function parseEpisodeRange(title: string): EpisodeRange | null {
  const sxxRange = /[Ss]\d{1,2}[Ee](\d{1,4})\s*[-–~至]\s*(?:[Ss]\d{1,2})?[Ee]?(\d{1,4})/i.exec(title);
  if (sxxRange?.[1] && sxxRange[2]) {
    const a = Number(sxxRange[1]);
    const b = Number(sxxRange[2]);
    if (a >= 1 && b >= a) return { start: a, end: b };
  }
  const epRange = /\b(?:EP|E)(\d{1,4})\s*[-–~]\s*(?:EP|E)?(\d{1,4})\b/i.exec(title);
  if (epRange?.[1] && epRange[2]) {
    const a = Number(epRange[1]);
    const b = Number(epRange[2]);
    if (a >= 1 && b >= a) return { start: a, end: b };
  }
  const cnRange = /第?\s*(\d{1,4})\s*[-–~至到]\s*(\d{1,4})\s*(?:集|话|期)/.exec(title);
  if (cnRange?.[1] && cnRange[2]) {
    const a = Number(cnRange[1]);
    const b = Number(cnRange[2]);
    if (a >= 1 && b >= a && b <= 2000) return { start: a, end: b };
  }
  const ongoing = /(?:更新至|更至|更新到)\s*第?\s*(\d{1,4})\s*(?:集|话|期)?/.exec(title);
  if (ongoing?.[1]) {
    const n = Number(ongoing[1]);
    if (n >= 1 && n <= 2000) return { start: 1, end: n, isOngoing: true };
  }
  const complete = /全\s*(\d{1,4})\s*(?:集|话|期)/.exec(title);
  if (complete?.[1]) {
    const n = Number(complete[1]);
    if (n >= 1 && n <= 2000) return { start: 1, end: n, isComplete: true };
  }
  return null;
}

function readEnvCustomAliases(): Record<string, string> {
  const raw = process.env.MEDIARY_CUSTOM_ALIASES;
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim() && v.trim()) {
        out[normalizeForTitleMatch(k)] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readEnvBlockedKeywords(): string[] {
  const raw = process.env.MEDIARY_BLOCKED_KEYWORDS;
  if (!raw || !raw.trim()) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

function coverageBonus(title: string, missingEpisodes?: readonly number[]): number {
  if (!missingEpisodes || missingEpisodes.length === 0) return 0;
  const range = parseEpisodeRange(title);
  if (!range) return 0;
  let covered = 0;
  for (const ep of missingEpisodes) {
    if (ep >= range.start && ep <= range.end) covered += 1;
  }
  if (covered === 0) return 0;
  const ratio = covered / missingEpisodes.length;
  return Math.min(180, Math.round(ratio * 150) + (covered === missingEpisodes.length ? 30 : 0));
}

function expandAliases(aliases: readonly string[], extraMap?: Record<string, string>): string[] {
  const mergedMap: Record<string, string> = {
    ...MASKED_ALIAS_MAP,
    ...readEnvCustomAliases(),
  };
  if (extraMap) {
    for (const [k, v] of Object.entries(extraMap)) {
      if (k.trim() && v.trim()) mergedMap[normalizeForTitleMatch(k)] = v.trim();
    }
  }
  const expanded: string[] = [];
  for (const alias of aliases) {
    expanded.push(alias);
    const real = mergedMap[normalizeForTitleMatch(alias)];
    if (real !== undefined) expanded.push(real);
  }
  return expanded;
}

/** 是否像和谐名：汉字之间夹了单个英文字母（拼音首字母），例如「奇y博」「奇-y-博」。 */
const MASKED_INFIX = /[\u4e00-\u9fff]-?[a-z]-?[\u4e00-\u9fff]/i;
function looksMasked(value: string): boolean {
  return MASKED_INFIX.test(value);
}

/** 去掉候选标题里的横杠 `-`、点 `.`、空格等分隔符，以及和谐名插入的单个英文字母
 *  首字母。例：「奇-Y-博-S-2」→「奇博2」，「奇y博s2」→「奇博2」。 */
function stripMaskNoise(value: string): string {
  let out = value.toLowerCase().replace(/[-\s.·:：_,，、。]/g, "");
  // 汉字后紧跟的单个英文字母（和谐名首字母）删掉：奇y博s2 → 奇博s2
  out = out.replace(/([\u4e00-\u9fff])[a-z]/g, "$1");
  // 单个英文字母后紧跟汉字/数字时也删掉：博s2 → 博2
  out = out.replace(/[a-z]([\u4e00-\u9fff0-9])/g, "$1");
  return out;
}

/** 子序列判定：needle 的每个字都能在 haystack 中按顺序找到。 */
function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (const ch of haystack) {
    if (ch === needle[i]) i += 1;
    if (i === needle.length) return true;
  }
  return false;
}

/** 和谐名宽松匹配：仅在候选或目标词「像和谐名」时启用（避免误伤普通标题——
 *  否则「奇2」之类会随手命中任何片名）。做法：两边都去掉 `- . 空格` 和单个英文字母
 *  分隔符，再按「短的一方是长的一方的子序列」判定——即把目标别名里的每个字拿去
 *  候选里做包含匹配。于是「奇y博s2」（→奇博2）能匹配真实片名「奇异博士2」。 */
function looseTitleMatches(candidate: string, terms: readonly string[]): boolean {
  const masked = looksMasked(candidate) || terms.some((term) => looksMasked(term));
  if (!masked) return false;
  const foldedCandidate = foldToSimplified(stripMaskNoise(candidate));
  return terms.some((term) => {
    const foldedTerm = foldToSimplified(stripMaskNoise(term));
    if (foldedCandidate.length < 2 || foldedTerm.length < 2) return false;
    const [needle, haystack] =
      foldedCandidate.length <= foldedTerm.length
        ? [foldedCandidate, foldedTerm]
        : [foldedTerm, foldedCandidate];
    if (needle.length < Math.max(2, Math.ceil(haystack.length * 0.5))) return false;
    return isSubsequence(needle, haystack);
  });
}

/** Whether the candidate title names the target work (title or an alias), after
 *  the same normalization keywordReferencesTitle uses.
 *  在标准包含匹配之外，再叠一层和谐名宽松匹配（见上），让被改写的片名仍能命中。 */
function titleMatches(title: string, context: GradingContext): boolean {
  const terms = expandAliases([context.title, ...context.aliases], context.customAliasMap)
    .map(normalizeForTitleMatch)
    .filter((term) => term.length > 0);
  if (terms.length === 0) {
    return true; // fail open — no title terms to match against
  }
  const candidate = normalizeForTitleMatch(title);
  // 标准匹配，或和谐名宽松匹配
  return terms.some((term) => candidate.includes(term)) || looseTitleMatches(title, terms);
}

/** Extract the first quality token from a title (or null). */
function qualityInTitle(title: string): string | null {
  QUALITY_MARKER.lastIndex = 0;
  const match = QUALITY_MARKER.exec(title);
  QUALITY_MARKER.lastIndex = 0;
  return match ? match[0].toUpperCase() : null;
}

/** Whether a release title signals Chinese subtitles (or the work is natively
 *  Chinese). Extracted from the languageLine rule: a Chinese-community release
 *  name ships 中字 by default; only a pure-English scene release is assumed raw. */
export function signalsChineseSubs(title: string, isChineseNative: boolean): boolean {
  if (isChineseNative) {
    return true; // 国产 — natively Chinese-spoken, no 中字 to hunt
  }
  if (CHINESE_SUB_MARKER.test(title)) {
    return true;
  }
  if (CHINESE_CHAR.test(title)) {
    return true; // Chinese release name → ships 中字 by default
  }
  return false;
}

/** Grade one candidate. Pure function — no side effects, no dead-link store
 *  (known-dead candidates are already filtered out upstream by the provider). */
export function gradeCandidate(
  candidate: GradableCandidate,
  context: GradingContext,
): GradedCandidate {
  const reasons: string[] = [];
  const seasons = seasonNumbersInTitle(candidate.title);
  const hasChineseSub = signalsChineseSubs(candidate.title, context.isChineseNative ?? false);
  const hasEpisodeCode = EPISODE_CODE_MARKER.test(candidate.title);
  const hasComplete = COMPLETE_MARKER.test(candidate.title);
  const quality = qualityInTitle(candidate.title);

  // D — hits user/env blocked keyword.
  const blockedList = [...readEnvBlockedKeywords(), ...(context.blockedKeywords ?? [])];
  if (blockedList.length > 0) {
    const normalizedCandidate = normalizeForTitleMatch(candidate.title);
    const hit = blockedList.find((kw) => {
      const nkw = normalizeForTitleMatch(kw);
      return nkw.length > 0 && normalizedCandidate.includes(nkw);
    });
    if (hit) {
      reasons.push(`命中屏蔽词:${hit}`);
      return makeGraded(candidate, "D", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
  }

  // D — does not even name the target work.
  if (!titleMatches(candidate.title, context)) {
    reasons.push("标题不匹配目标");
    return makeGraded(candidate, "D", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
  }

  // Movie mode (a year is supplied): identity is title + release year, no
  // seasons/episodes. The 同名异作/remake trap is caught by a year mismatch; a
  // year-less release is a legit but unverifiable candidate → B, never auto-killed.
  // The 中字 signal is NOT an A-gate here — the movie fast path is video-only (a
  // 中字/软兜底 order escalates to the LLM agent upstream, never reaches this).
  if (context.year !== undefined) {
    const year = yearInTitle(candidate.title);
    if (context.year <= 0) {
      reasons.push("标题命中，但目标年份未知（无法校验年份）");
      return makeGraded(candidate, "B", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
    if (year !== null && year !== context.year) {
      reasons.push(`年份不符:${year}(目标 ${context.year}),疑似同名异作/remake`);
      return makeGraded(candidate, "C", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
    if (year === context.year) {
      reasons.push("标题命中 + 年份一致");
      return makeGraded(candidate, "A", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
    reasons.push("标题命中，但发行名未带年份（身份存疑）");
    return makeGraded(candidate, "B", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
  }

  // C — names the target but is a DIFFERENT work from the same IP (电影版/真人版/动漫版…).
  if (context.mediaKind === "tv") {
    const animeMatch = ANIME_WORK_MARKER.exec(candidate.title)?.[0];
    if (animeMatch) {
      reasons.push(`疑似同名异作（真人剧集目标命中动画标记：${animeMatch}）`);
      return makeGraded(candidate, "C", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
  } else if (context.mediaKind === "anime") {
    const liveMatch = LIVE_ACTION_WORK_MARKER.exec(candidate.title)?.[0];
    if (liveMatch) {
      reasons.push(`疑似同名异作（动画目标命中真人剧标记：${liveMatch}）`);
      return makeGraded(candidate, "C", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
  }
  if (DIFFERENT_WORK_MARKER.test(candidate.title)) {
    const match = DIFFERENT_WORK_MARKER.exec(candidate.title)?.[0];
    reasons.push(`疑似同名异作（${match}）`);
    return makeGraded(candidate, "C", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
  }
  if (context.releaseYear && context.releaseYear > 0) {
    const candidateYear = yearInTitle(candidate.title);
    if (candidateYear !== null && candidateYear !== context.releaseYear) {
      reasons.push(`首播年份不符:${candidateYear}(目标 ${context.releaseYear}),疑似同名漫剧/重制版`);
      return makeGraded(candidate, "C", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
    }
  }

  // C — the title names a season this task does NOT cover (another season's pack).
  // issue #21:点名单季(含隐形形态 `3.全集`/`3季`)走原 mismatch;季范围(`1-10季`)
  // 也参与降级 —— 范围不含目标季必是别季包;含目标季时范围不给 A 级证据(合集包
  // 内容构成不可信),评分维持原档(中餐厅 1-10 季包今天就是 B,修后仍是 B)。
  const seasonRange = seasonRangeInTitle(candidate.title);
  const seasonMismatch =
    context.seasons.length > 0 &&
    (seasons.length > 0
      ? !seasons.some((season) => context.seasons.includes(season))
      : seasonRange !== null &&
        !context.seasons.some(
          (season) => seasonRange[0] <= season && season <= seasonRange[1],
        ));
  if (seasonMismatch) {
    const named =
      seasons.length > 0
        ? `标题指向季号 ${seasons.join("/")}`
        : seasonRange
          ? `标题季范围 ${seasonRange[0]}-${seasonRange[1]}`
          : "标题季信息";
    reasons.push(`${named}，不在本任务季范围 ${context.seasons.join("/")}`);
    return makeGraded(candidate, "C", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
  }

  // The title names the target work, is not a same-IP different work, and its
  // season (if any) is in scope. Grade on how much identity evidence it carries.
  const seasonScoped = context.seasons.length > 0 && seasons.length > 0;
  const concreteCoverage = hasEpisodeCode || hasComplete || seasonScoped;

  // A — clear identity: 中字 OK (or 国产) AND concrete episode/season/complete
  // evidence. This is the "唯一高分" the fast path can transfer blind.
  if (hasChineseSub && concreteCoverage) {
    reasons.push("标题命中 + 中字 OK + 集数/季数/全集证据明确");
    return makeGraded(candidate, "A", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
  }

  // B — names the target but is missing a detail (no 中字 signal, or no concrete
  // coverage evidence). Still plausible; the arbitrator decides if it's the one.
  if (hasChineseSub) {
    reasons.push("标题命中 + 中字 OK，但缺集数/季数/全集标记（细节存疑）");
  } else {
    reasons.push("标题命中，但无中字信号（疑似生肉/纯英文 scene release）");
  }
  return makeGraded(candidate, "B", reasons, hasChineseSub, seasons, quality, context.missingEpisodes);
}

function makeGraded(
  candidate: GradableCandidate,
  grade: CandidateGrade,
  reasons: string[],
  hasChineseSub: boolean,
  seasons: number[],
  quality: string | null,
  missingEpisodes?: readonly number[],
): GradedCandidate {
  return {
    id: candidate.id,
    title: candidate.title,
    grade,
    score: scoreFor(grade, hasChineseSub, quality, seasons, candidate.title, missingEpisodes),
    reasons,
    hasChineseSub,
    seasonNumbers: seasons,
    quality,
  };
}

/** Rank key: grade dominates, then 中字, quality presence, and season evidence
 *  break ties within a grade (an A with 中字 + 1080P + season outranks a bare A). */
function scoreFor(
  grade: CandidateGrade,
  hasChineseSub: boolean,
  quality: string | null,
  seasons: number[],
  title = "",
  missingEpisodes?: readonly number[],
): number {
  const base = grade === "A" ? 4000 : grade === "B" ? 3000 : grade === "C" ? 2000 : 1000;
  const media = title ? parseMediaQuality(title) : null;
  const mediaBonus = media ? Math.max(-400, Math.min(450, Math.round(media.score / 10))) : quality ? 20 : 0;
  const covBonus = title ? coverageBonus(title, missingEpisodes) : 0;
  return base + (hasChineseSub ? 120 : 0) + mediaBonus + covBonus + (seasons.length > 0 ? 30 : 0);
}

const GRADE_ORDER: Record<CandidateGrade, number> = { A: 0, B: 1, C: 2, D: 3 };

/** Grade every candidate and rank them best-first. */
export function gradeCandidates(
  candidates: readonly GradableCandidate[],
  context: GradingContext,
): GradingResult {
  const graded = candidates.map((candidate) => gradeCandidate(candidate, context));
  graded.sort(
    (a, b) => GRADE_ORDER[a.grade] - GRADE_ORDER[b.grade] || b.score - a.score,
  );
  const ranked =
    (context.consecutiveDeadLinks ?? 0) > 0
      ? promoteBareTitleCandidates(
          graded,
          [context.title, ...context.aliases],
          context.consecutiveDeadLinks ?? 0,
        )
      : graded;
  return {
    ranked,
    uniqueTopGrade: ranked.length > 0 && ranked[0]!.grade === "A",
    top: ranked[0] ?? null,
  };
}

/** A compact, LLM-ready summary of the ranked candidates (the arbitrator's input
 *  when the rules cannot decide). Omits the dead-weight D-grade tail.
 *
 *  Each line carries the candidate's real id in its OWN bracket — `[A] [<id>]
 *  <title> — <reasons>` — so the arbitrator can copy `[id]` verbatim into
 *  candidateId. Without it the model only sees titles and fills the title back
 *  as the id (the SANDBOX_CANDIDATE_NOT_IN_SNAPSHOT 狂飙 incident). */
export function summarizeGrading(result: GradingResult, maxLines = 30): string {
  const lines: string[] = [];
  for (const g of result.ranked) {
    if (g.grade === "D" && lines.length > 0) {
      // Stop at the first D once we've listed anything — D grades are pure noise.
      break;
    }
    lines.push(`[${g.grade}] [${g.id}] ${g.title} — ${g.reasons.join("; ") || "—"}`);
    if (lines.length >= maxLines) break;
  }
  return lines.join("\n") || "(无候选)";
}
