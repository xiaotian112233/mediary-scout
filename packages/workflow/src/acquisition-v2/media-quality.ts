/**
 * High-bitrate & HDR media release parser and composite scorer.
 *
 * Synthesizes release-token conventions from:
 * - TRaSH-Guides Custom Format scoring (TrueHD Atmos, DTS:X, DD+ Atmos, DTS-HD MA,
 *   FLAC, Dolby Vision, HDR10+, HDR, REMUX, BluRay, WEB-DL, PROPER/REPACK)
 * - video-filename-parser (keeping Dolby Vision distinct from generic HDR10)
 * - 巡影 real-world cloud-drive rules (penalizing CAM/TS/TC 抢先版 and raw ISO/BDMV
 *   disc folders that cannot instant-play; protecting canonicalized filenames whose
 *   quality token was stripped at rename time when real byte size is large).
 */

export type ResolutionTier = "2160p" | "1080p" | "720p" | "480p" | "unknown";
export type DynamicRangeTier = "dv_hdr" | "dv" | "hdr10_plus" | "hdr" | "sdr";
export type SourceTier = "remux" | "bluray" | "web_dl" | "webrip" | "hdtv" | "dvd" | "cam" | "unknown";

export interface MediaQualityProfile {
  resolution: ResolutionTier;
  /** Coarse 0..4 rank compatible with episode-dedupe's qualityRank(). */
  resolutionRank: number;
  dynamicRange: DynamicRangeTier;
  source: SourceTier;
  videoCodec: "av1" | "hevc" | "avc" | "unknown";
  highFrameRate: boolean;
  highBitrateTag: boolean;
  audioTier: "atmos_lossless" | "lossless" | "atmos_ddp" | "surround" | "standard";
  hasChineseSubOrAudio: boolean;
  isRevision: boolean;
  isCamOrPreRelease: boolean;
  isDiscImage: boolean;
  isPureDv: boolean;
  isExtraOrTrailer: boolean;
  sizeBytes: number;
  /** Composite score (higher is better). Used for sorting, dedupe, and 洗版 decisions. */
  score: number;
  tags: string[];
}

const RE_2160 = /(?:^|[^a-z0-9])(2160p|4k|uhd)(?:[^a-z0-9]|$)/i;
const RE_1080 = /(?:^|[^a-z0-9])(1080[pi])(?:[^a-z0-9]|$)/i;
const RE_720 = /(?:^|[^a-z0-9])(720p)(?:[^a-z0-9]|$)/i;
const RE_480 = /(?:^|[^a-z0-9])(480p|360p)(?:[^a-z0-9]|$)/i;

const RE_DV = /(?:^|[^a-z0-9])(dv|dovi|dolby[\s._-]*vision)(?:[^a-z0-9]|$)|杜比视界|杜比/i;
const RE_HDR10_PLUS = /(?:^|[^a-z0-9])(hdr10\+|hdr10plus)(?:[^a-z0-9]|$)/i;
const RE_HDR = /(?:^|[^a-z0-9])(hdr10|hdr|hlg)(?:[^a-z0-9]|$)/i;

// NOTE: do NOT include bare `ts`/`tc` tokens here. `.ts`/`.m2ts` are legitimate
// video containers, and matching them would score a normal episode as a CAM
// release (-2500) and get it deleted as a "low-quality duplicate".
const RE_EXTRA_OR_TRAILER =
  /(?:^|[^a-z0-9])(trailer|teaser|promo|pv|cm|ncop|nced|behind[\s._-]*the[\s._-]*scenes|making[\s._-]*of)(?:[^a-z0-9]|$)|预告片?|先导片?|花絮|幕后|特辑|宣传片|彩蛋/i;
const RE_CAM =
  /(?:^|[^a-z0-9])(cam|camrip|hdcam|hdts|telesync|hdtc|telecine|scr|dvdscr|r5)(?:[^a-z0-9]|$)|枪版|抢先版|尝鲜版|偷拍/i;
const RE_DISC_IMAGE = /\.(iso|img|mds|nrg)$|(?:^|[^a-z0-9])(bdmv|bd25|bd50|bd66|bd100|uhd[\s._-]*iso|原盘iso)(?:[^a-z0-9]|$)/i;
const RE_REMUX = /(?:^|[^a-z0-9])remux(?:[^a-z0-9]|$)|蓝光原盘/i;
const RE_BLURAY = /(?:^|[^a-z0-9])(blu[\s._-]*ray|bdrip|brrip)(?:[^a-z0-9]|$)|蓝光/i;
const RE_WEBDL = /(?:^|[^a-z0-9])(web[\s._-]*dl|webdl)(?:[^a-z0-9]|$)/i;
const RE_WEBRIP = /(?:^|[^a-z0-9])web[\s._-]*rip(?:[^a-z0-9]|$)/i;
const RE_HDTV = /(?:^|[^a-z0-9])hdtv(?:[^a-z0-9]|$)/i;
const RE_DVD = /(?:^|[^a-z0-9])(dvdrip|dvd)(?:[^a-z0-9]|$)/i;

const RE_AV1 = /(?:^|[^a-z0-9])av1(?:[^a-z0-9]|$)/i;
const RE_HEVC = /(?:^|[^a-z0-9])(hevc|[hx]\.?265)(?:[^a-z0-9]|$)/i;
const RE_AVC = /(?:^|[^a-z0-9])(avc|[hx]\.?264)(?:[^a-z0-9]|$)/i;

const RE_HFR = /(?:^|[^a-z0-9])(60fps|120fps|50fps)(?:[^a-z0-9]|$)|高帧率|60帧|120帧/i;
const RE_HIGH_BITRATE = /(?:^|[^a-z0-9])(hq|edr|imax)(?:[^a-z0-9]|$)|高码率|高码|臻彩|杜比全景/i;

const RE_ATMOS_LOSSLESS = /truehd[\s._-]*atmos|dts[\s._:-]*x/i;
const RE_LOSSLESS_AUDIO = /(?:^|[^a-z0-9])(truehd|dts[\s._-]*hd[\s._-]*(?:ma|hra)?|flac|lpcm|pcm)(?:[^a-z0-9]|$)/i;
const RE_ATMOS_DDP = /(?:ddp|dd\+|eac3|e-ac-3)[\s._0-9]*atmos|(?:^|[^a-z0-9])atmos(?:[^a-z0-9]|$)|全景声/i;
const RE_SURROUND = /(?:^|[^a-z0-9])(ddp|dd\+|eac3|ac3|dts|5\.1|7\.1)(?:[^a-z0-9]|$)/i;

const RE_CN_SUB = /中字|中英|简繁|双语|简体|繁体|国语|粤语|内封|内嵌|特效字幕|chs|cht|chi/i;
const RE_REVISION = /(?:^|[^a-z0-9])(proper|repack|rerip|v2|v3)(?:[^a-z0-9]|$)/i;

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

export function isDiscImageOrCam(name: string): { isCam: boolean; isDiscImage: boolean } {
  return {
    isCam: RE_CAM.test(name),
    isDiscImage: RE_DISC_IMAGE.test(name),
  };
}

export function parseMediaQuality(name: string, sizeBytes = 0): MediaQualityProfile {
  const safeSize = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
  const tags: string[] = [];

  let resolution: ResolutionTier = "unknown";
  let resolutionRank = 0;
  if (RE_2160.test(name)) {
    resolution = "2160p";
    resolutionRank = 4;
    tags.push("4K");
  } else if (RE_1080.test(name)) {
    resolution = "1080p";
    resolutionRank = 3;
    tags.push("1080p");
  } else if (RE_720.test(name)) {
    resolution = "720p";
    resolutionRank = 2;
    tags.push("720p");
  } else if (RE_480.test(name)) {
    resolution = "480p";
    resolutionRank = 1;
    tags.push("480p");
  }

  const hasDv = RE_DV.test(name);
  const hasHdr10Plus = RE_HDR10_PLUS.test(name);
  const hasHdr = RE_HDR.test(name);
  let dynamicRange: DynamicRangeTier = "sdr";
  if (hasDv && (hasHdr || hasHdr10Plus)) {
    dynamicRange = "dv_hdr";
    tags.push("DV/HDR");
  } else if (hasDv) {
    dynamicRange = "dv";
    tags.push("DV");
  } else if (hasHdr10Plus) {
    dynamicRange = "hdr10_plus";
    tags.push("HDR10+");
  } else if (hasHdr) {
    dynamicRange = "hdr";
    tags.push("HDR");
  }

  const isCamOrPreRelease = RE_CAM.test(name);
  const isDiscImage = RE_DISC_IMAGE.test(name);
  const isPureDv = dynamicRange === "dv";
  const isExtraOrTrailer = RE_EXTRA_OR_TRAILER.test(name);

  let source: SourceTier = "unknown";
  if (isCamOrPreRelease) {
    source = "cam";
    tags.push("枪版/抢先");
  } else if (RE_REMUX.test(name)) {
    source = "remux";
    tags.push("REMUX");
  } else if (RE_BLURAY.test(name)) {
    source = "bluray";
    tags.push("BluRay");
  } else if (RE_WEBDL.test(name)) {
    source = "web_dl";
    tags.push("WEB-DL");
  } else if (RE_WEBRIP.test(name)) {
    source = "webrip";
    tags.push("WEBRip");
  } else if (RE_HDTV.test(name)) {
    source = "hdtv";
    tags.push("HDTV");
  } else if (RE_DVD.test(name)) {
    source = "dvd";
    tags.push("DVD");
  }
  if (isDiscImage) {
    tags.push("ISO/BDMV");
  }

  let videoCodec: MediaQualityProfile["videoCodec"] = "unknown";
  if (RE_AV1.test(name)) {
    videoCodec = "av1";
    tags.push("AV1");
  } else if (RE_HEVC.test(name)) {
    videoCodec = "hevc";
    tags.push("HEVC");
  } else if (RE_AVC.test(name)) {
    videoCodec = "avc";
    tags.push("AVC");
  }

  const highFrameRate = RE_HFR.test(name);
  if (highFrameRate) tags.push("高帧率");
  const highBitrateTag = RE_HIGH_BITRATE.test(name);
  if (highBitrateTag) tags.push("高码");

  let audioTier: MediaQualityProfile["audioTier"] = "standard";
  if (RE_ATMOS_LOSSLESS.test(name)) {
    audioTier = "atmos_lossless";
    tags.push("TrueHD Atmos/DTS:X");
  } else if (RE_LOSSLESS_AUDIO.test(name)) {
    audioTier = "lossless";
    tags.push("无损音轨");
  } else if (RE_ATMOS_DDP.test(name)) {
    audioTier = "atmos_ddp";
    tags.push("Atmos");
  } else if (RE_SURROUND.test(name)) {
    audioTier = "surround";
  }

  const hasChineseSubOrAudio = RE_CN_SUB.test(name);
  if (hasChineseSubOrAudio) tags.push("中字/国语");

  const isRevision = RE_REVISION.test(name);
  if (isRevision) tags.push("PROPER/REPACK");

  // Resolution base score. When a canonicalized filename (e.g. Show.S01E05.mkv) has
  // no explicit resolution tag, infer a conservative floor from real byte size so a
  // multi-GB canonical episode is never overwritten by a tiny 720p release.
  let effectiveRank = resolutionRank;
  if (effectiveRank === 0 && !isCamOrPreRelease && safeSize >= 1.5 * GIB) {
    effectiveRank = safeSize >= 3.5 * GIB ? 4 : 3;
  }
  let score = effectiveRank * 1000;

  // Dynamic range: DV+HDR/HDR10+ is safe everywhere; pure DV (no HDR fallback)
  // risks green/purple tint on non-DV players, so demote it below SDR/HDR10.
  if (dynamicRange === "dv_hdr") score += 220;
  else if (dynamicRange === "dv") {
    score -= 180;
    tags.push("纯DV(缺HDR兼容)");
  } else if (dynamicRange === "hdr10_plus") score += 180;
  else if (dynamicRange === "hdr") score += 150;

  // Source quality
  switch (source) {
    case "remux":
      score += 260;
      break;
    case "bluray":
      score += 210;
      break;
    case "web_dl":
      score += 160;
      break;
    case "webrip":
      score += 100;
      break;
    case "hdtv":
      score += 60;
      break;
    case "dvd":
      score += 10;
      break;
    case "cam":
      score -= 2500;
      break;
    default:
      break;
  }

  if (isDiscImage) score -= 1200;
  if (isExtraOrTrailer) {
    score -= 1800;
    tags.push("预告/花絮");
  } else if (safeSize > 0 && safeSize < 30 * MIB) {
    score -= 400;
    tags.push("异常小体积");
  }
  if (highBitrateTag) score += 120;
  if (highFrameRate) score += 70;
  if (videoCodec === "av1" || videoCodec === "hevc") score += 50;

  switch (audioTier) {
    case "atmos_lossless":
      score += 120;
      break;
    case "lossless":
      score += 90;
      break;
    case "atmos_ddp":
      score += 70;
      break;
    case "surround":
      score += 25;
      break;
    default:
      break;
  }

  if (isRevision) score += 45;

  // Bounded bitrate/size contribution (0..90 pts) so larger high-bitrate files beat
  // heavily compressed encodes within the same resolution & source tier.
  if (safeSize > 0) {
    score += Math.min(90, Math.round((safeSize / GIB) * 18));
  }

  return {
    resolution,
    resolutionRank,
    dynamicRange,
    source,
    videoCodec,
    highFrameRate,
    highBitrateTag,
    audioTier,
    hasChineseSubOrAudio,
    isRevision,
    isCamOrPreRelease,
    isDiscImage,
    isPureDv,
    isExtraOrTrailer,
    sizeBytes: safeSize,
    score,
    tags,
  };
}

/** Descending best-first comparator for two release names and byte sizes. */
export function compareMediaQuality(
  a: { name: string; sizeBytes?: number },
  b: { name: string; sizeBytes?: number },
): number {
  const pa = parseMediaQuality(a.name, a.sizeBytes);
  const pb = parseMediaQuality(b.name, b.sizeBytes);
  if (pb.score !== pa.score) return pb.score - pa.score;
  return pb.sizeBytes - pa.sizeBytes;
}

export function formatMediaSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GB`;
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatQualityLabel(name: string, sizeBytes = 0): string {
  const profile = parseMediaQuality(name, sizeBytes);
  const parts = [...profile.tags];
  if (profile.sizeBytes > 0) parts.push(formatMediaSize(profile.sizeBytes));
  return parts.length > 0 ? parts.join(" · ") : "标准";
}
