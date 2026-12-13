import { describe, expect, it } from "vitest";
import { seasonNumbersInTitle, yearInTitle, gradeCandidates } from "../src/acquisition-v2/candidate-grader.js";
import { deadLinkKey, deadLinkReason } from "../src/acquisition-v2/dead-links.js";
import { dedupeSeasonFiles, planEpisodeDedupe, qualityRank } from "../src/acquisition-v2/episode-dedupe.js";
import { compareMediaQuality, formatMediaSize, parseMediaQuality } from "../src/acquisition-v2/media-quality.js";
import { resourceLinkKey } from "../src/acquisition-v2/resource-link.js";
import {
  auditSeasonCompleteness,
  buildSmartSearchQueries,
  rankCandidateSources,
  shouldUpgradeRelease,
} from "../src/acquisition-v2/smart-advisor.js";
import { CompositeResourceProvider } from "../src/composite-provider.js";
import { canonicalEpisodeFileName, episodeCodeFromFileName } from "../src/episode-code.js";
import { foldToSimplified, foldToTraditional } from "../src/t2s-table.js";

describe("media-quality — high-bitrate & HDR release scoring", () => {
  it("ranks 4K DV REMUX with TrueHD Atmos above 4K WEB-DL, 1080p BluRay, and demotes CAM/ISO", () => {
    const remux = parseMediaQuality("Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR.TrueHD.Atmos.7.1.mkv", 48e9);
    const webdl = parseMediaQuality("Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.HEVC.mkv", 18e9);
    const fhd = parseMediaQuality("Dune.Part.Two.2024.1080p.BluRay.x264.mkv", 12e9);
    const cam = parseMediaQuality("Dune.Part.Two.2024.1080p.HDCAM.抢先版.mp4", 2e9);
    const iso = parseMediaQuality("Dune.Part.Two.2024.2160p.BD100.iso", 80e9);

    expect(remux.score).toBeGreaterThan(webdl.score);
    expect(webdl.score).toBeGreaterThan(fhd.score);
    expect(fhd.score).toBeGreaterThan(cam.score);
    expect(remux.score).toBeGreaterThan(iso.score);
    expect(cam.isCamOrPreRelease).toBe(true);
    expect(iso.isDiscImage).toBe(true);
  });

  it("does NOT mistake the .ts/.m2ts video container for a TS (telesync) CAM release", () => {
    // Regression: a bare `ts` token used to score a normal .ts episode as CAM
    // (-2500) and get it deleted as a low-quality duplicate by episode-dedupe.
    const tsEpisode = parseMediaQuality("Show.S01E05.ts", 3e9);
    const m2tsEpisode = parseMediaQuality("Show.S01E06.m2ts", 3e9);
    const realCam = parseMediaQuality("Dune.2024.1080p.HDCAM.抢先版.mp4", 2e9);
    expect(tsEpisode.isCamOrPreRelease).toBe(false);
    expect(m2tsEpisode.isCamOrPreRelease).toBe(false);
    expect(realCam.isCamOrPreRelease).toBe(true);
    expect(tsEpisode.score).toBeGreaterThan(realCam.score);
  });

  it("keeps Dolby Vision distinct from HDR10 and recognizes PROPER/REPACK revisions", () => {
    const dv = parseMediaQuality("Show.S01E01.2160p.DV.WEB-DL.mkv", 4e9);
    const hdr = parseMediaQuality("Show.S01E01.2160p.HDR10.WEB-DL.mkv", 4e9);
    const repack = parseMediaQuality("Show.S01E01.2160p.HDR10.REPACK.WEB-DL.mkv", 4e9);

    expect(dv.dynamicRange).toBe("dv");
    expect(hdr.dynamicRange).toBe("hdr");
    expect(repack.isRevision).toBe(true);
    expect(repack.score).toBeGreaterThan(hdr.score);
  });
});

describe("episode-code & t2s-table fixes", () => {
  it("normalizes padded episode numbers and respects explicit season hints", () => {
    expect(episodeCodeFromFileName("Show.S01E005.2160p.mkv")).toBe("S01E05");
    expect(episodeCodeFromFileName("Show.S1E5.2160p.mkv")).toBe("S01E05");
    expect(episodeCodeFromFileName("柯南.S01E1050.1080p.mkv")).toBe("S01E1050");
    expect(episodeCodeFromFileName("凡人修仙传 第二季 第3集 4K.mkv")).toBe("S02E03");
    expect(canonicalEpisodeFileName({ title: "A:B/C*?", episodeCode: "S01E02", sourceName: "x.mkv" })).toBe(
      "A B C.S01E02.mkv",
    );
  });

  it("folds traditional <-> simplified cleanly in O(n)", () => {
    expect(foldToSimplified("龍之家族")).toBe("龙之家族");
    expect(foldToTraditional("龙之家族")).toContain("龍");
  });
});

describe("episode-dedupe fixes", () => {
  it("keeps qualityRank 0..4 contract and formats clean human-readable dedupe logs", async () => {
    expect(qualityRank("test.2160p.mkv")).toBe(4);
    expect(qualityRank("test.1080p.mkv")).toBe(3);

    const files = [
      { id: "f1", path: "/s1/Show.S01E01.2160p.WEB-DL.SDR.mkv", isVideo: true, isSubtitle: false, sizeBytes: 2_000_000_000 },
      { id: "f2", path: "/s1/Show.S01E01.2160p.DV.HDR.REMUX.TrueHD.Atmos.mkv", isVideo: true, isSubtitle: false, sizeBytes: 5_000_000_000 },
    ];
    const plan = planEpisodeDedupe(files, 1, new Set(["f1", "f2"]));
    expect(plan.kept.map((x) => x.id)).toEqual(["f2"]);
    expect(plan.deleted.map((x) => x.id)).toEqual(["f1"]);

    const logs: string[] = [];
    const mockStorage = {
      deleteFiles: async () => {},
      listTree: async () => [files[1]!],
    };
    await dedupeSeasonFiles(mockStorage as never, "s1", files, 1, new Set(["f1"]), (m) => logs.push(m));
    expect(logs[0]).toContain("S01E01");
    expect(logs[0]).not.toContain("4p/$");
    expect(logs[0]).toContain(formatMediaSize(2_000_000_000));
  });
});

describe("candidate-grader & dead-links & composite-provider fixes", () => {
  it("parses seasons >= 11 and picks trailing release year on year-named movies", () => {
    expect(seasonNumbersInTitle("行尸走肉 第十一季 4K")).toEqual([11]);
    expect(seasonNumbersInTitle("名侦探柯南 第二十三季")).toEqual([23]);
    expect(yearInTitle("1917 (2019) 2160p UHD BluRay")).toBe(2019);
    expect(yearInTitle("Blade Runner 2049 (2017) 4K HDR")).toBe(2017);

    const graded = gradeCandidates(
      [
        { id: "c1", title: "1917 (2019) 2160p DV REMUX TrueHD Atmos 中字", url: "https://115.com/s/aaa" },
        { id: "c2", title: "1917 (2019) 720p HDCAM 抢先版", url: "https://115.com/s/bbb" },
      ],
      { title: "1917", mediaType: "movie", year: 2019, aliases: [] },
    );
    expect(graded.ranked[0]?.id).toBe("c1");
  });

  it("keeps resourceLinkKey and deadLinkKey consistent across Quark, UC, 123, Tianyi", () => {
    expect(resourceLinkKey("https://pan.quark.cn/s/1a2B3c4D?pwd=x")).toBe(
      deadLinkKey("https://pan.quark.cn/s/1a2B3c4D")?.key,
    );
    expect(deadLinkKey("https://drive.uc.cn/s/9z8Y7x6W")?.kind).toBe("uc");
    expect(deadLinkKey("https://www.123pan.com/s/Ab-cD_12")?.kind).toBe("pan123");
    expect(deadLinkKey("https://cloud.189.cn/t/QvEjYz3m")?.kind).toBe("tianyi");
    expect(
      deadLinkReason({ status: "failed", providerMessage: "分享已失效" }, "uc"),
    ).toBe("分享已失效");
    expect(
      deadLinkReason({ status: "failed", providerMessage: "network timeout" }, "uc"),
    ).toBeNull();
  });

  it("deduplicates canonical share URLs across providers while merging missing password & size", async () => {
    const providerA = {
      search: async () => ({
        id: "snap_a",
        provider: "pansou",
        keyword: "沙丘2",
        createdAt: "2026-12-12T00:00:00.000Z",
        candidates: [
          {
            id: "a1",
            snapshotId: "snap_a",
            index: 0,
            title: "沙丘2 2160p",
            type: "quark" as const,
            source: "pansou",
            providerPayload: { url: "https://pan.quark.cn/s/AbCd1234#/list/share" },
          },
        ],
      }),
    };
    const providerB = {
      search: async () => ({
        id: "snap_b",
        provider: "yunso",
        keyword: "沙丘2",
        createdAt: "2026-12-12T00:00:00.000Z",
        candidates: [
          {
            id: "b1",
            snapshotId: "snap_b",
            index: 0,
            title: "沙丘2 (2024) 2160p DV HDR 中字",
            type: "quark" as const,
            source: "yunso",
            providerPayload: {
              url: "https://pan.quark.cn/s/AbCd1234?pwd=8899",
              password: "8899",
              datetime: "2026-12-10T00:00:00.000Z",
            },
          },
        ],
      }),
    };
    const composite = new CompositeResourceProvider({
      providers: [
        { name: "pansou", provider: providerA },
        { name: "yunso", provider: providerB },
      ],
    });
    const snap = await composite.search({ keyword: "沙丘2" });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]?.providerPayload["password"]).toBe("8899");
    expect(snap.candidates[0]?.providerPayload["datetime"]).toBe("2026-12-10T00:00:00.000Z");
  });
});

describe("smart-advisor — search planning, season audit, 洗版 gate & multi-drive ranking", () => {
  it("builds segmented queries for large early episode gaps and traditional/alias fallbacks", () => {
    const missing = Array.from({ length: 45 }, (_, i) => i + 1);
    const queries = buildSmartSearchQueries({
      title: "凡人修仙传",
      season: 1,
      missingEpisodes: missing,
      isChineseAnime: true,
    });
    expect(queries[0]).toBe("凡人修仙传");
    expect(queries).toContain("凡人修仙传 1-30");
    expect(queries).toContain("凡人修仙传 31-45");
    expect(queries).toContain("凡人修仙传 国漫");
  });

  it("audits season completeness, duplicate waste, sample files, and upgrade targets", () => {
    const report = auditSeasonCompleteness({
      season: 1,
      expectedEpisodes: [1, 2, 3, 4, 5, 6],
      files: [
        { id: "v1", path: "/s1/Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 3e9, isVideo: true },
        { id: "v2", path: "/s1/Show.S01E01.1080p.WEB-DL.mkv", sizeBytes: 1e9, isVideo: true },
        { id: "v3", path: "/s1/Show.S01E04.720p.HDTV.mkv", sizeBytes: 4e8, isVideo: true },
        { id: "v4", path: "/s1/sample.mkv", sizeBytes: 2e6, isVideo: true },
      ],
    });
    expect(report.missingRanges).toEqual(["E02-E03", "E05-E06"]);
    expect(report.duplicateCodes).toEqual(["S01E01"]);
    expect(report.duplicateWasteBytes).toBe(1e9);
    expect(report.suspectSmallFiles).toHaveLength(1);
    expect(report.upgradeCandidates.map((u) => u.code)).toEqual(["S01E04"]);
  });

  it("guards 洗版 upgrades against downgrades and micro-jitter while allowing leaps & PROPER", () => {
    expect(
      shouldUpgradeRelease({
        currentName: "Show.S01E01.1080p.WEB-DL.mkv",
        currentSizeBytes: 1.2e9,
        candidateName: "Show.S01E01.2160p.DV.HDR.WEB-DL.mkv",
        candidateSizeBytes: 3.5e9,
      }).upgrade,
    ).toBe(true);

    expect(
      shouldUpgradeRelease({
        currentName: "Show.S01E01.1080p.WEB-DL.mkv",
        currentSizeBytes: 1.2e9,
        candidateName: "Show.S01E01.1080p.WEB-DL.REPACK.mkv",
        candidateSizeBytes: 1.2e9,
      }).upgrade,
    ).toBe(true);

    expect(
      shouldUpgradeRelease({
        currentName: "Show.S01E01.2160p.DV.REMUX.mkv",
        currentSizeBytes: 5e9,
        candidateName: "Show.S01E01.2160p.HDCAM.mp4",
        candidateSizeBytes: 2e9,
      }).upgrade,
    ).toBe(false);
  });

  it("ranks candidate sources by quality, preferred drive, Chinese subs, and deduplicates links", () => {
    const ranked = rankCandidateSources(
      [
        { id: "1", title: "Movie 1080p WEB-DL", url: "https://pan.quark.cn/s/xyz999" },
        { id: "2", title: "Movie 2160p DV HDR REMUX 中字", url: "https://115.com/s/sw1111?password=abcd", sizeBytes: 42e9 },
        { id: "3", title: "Movie 2160p DV HDR REMUX", url: "https://115cdn.com/s/sw1111" },
      ],
      { preferredDrives: ["115"], preferChineseSub: true },
    );
    expect(ranked).toHaveLength(2);
    expect(ranked[0]?.drive).toBe("pan115");
    expect(ranked[0]?.mergedFromCount).toBe(2);
    expect(compareMediaQuality({ name: "4K REMUX", sizeBytes: 40e9 }, { name: "1080p WEB-DL", sizeBytes: 5e9 })).toBeLessThan(0);
  });
});
