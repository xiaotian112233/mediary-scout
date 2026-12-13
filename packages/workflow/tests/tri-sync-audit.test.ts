import { describe, expect, it } from "vitest";
import { gradeCandidate } from "../src/acquisition-v2/candidate-grader.js";
import { auditQuarkLibrarySnapshot } from "../src/acquisition-v2/quark-library-audit.js";
import { canonicalSubtitleFileName } from "../src/episode-code.js";

describe("tri-sync audit & live Quark regression guards", () => {
  it("downgrades 2020 anime releases when tracking 2025 live-action TV 凡人修仙传", () => {
    const animeByTag = gradeCandidate(
      { id: "c1", title: "凡人修仙传 动漫版 S01E01-E30 4K 国语" },
      { title: "凡人修仙传", aliases: [], seasons: [1], isChineseNative: true, mediaKind: "tv", releaseYear: 2025 },
    );
    expect(animeByTag.grade).toBe("C");

    const animeByYear = gradeCandidate(
      { id: "c2", title: "凡人修仙传 (2020) S01E01-E30 2160p WEB-DL" },
      { title: "凡人修仙传", aliases: [], seasons: [1], isChineseNative: true, mediaKind: "tv", releaseYear: 2025 },
    );
    expect(animeByYear.grade).toBe("C");

    const liveAction = gradeCandidate(
      { id: "c3", title: "凡人修仙传 (2025) S01E01-E30 4K HDR 国语" },
      { title: "凡人修仙传", aliases: [], seasons: [1], isChineseNative: true, mediaKind: "tv", releaseYear: 2025 },
    );
    expect(liveAction.grade).toBe("A");
  });

  it("downgrades 2019 大主宰 when tracking 2023 大主宰", () => {
    const wrongYear = gradeCandidate(
      { id: "d1", title: "大主宰 (2019) 第一季 全集" },
      { title: "大主宰", aliases: [], seasons: [1], isChineseNative: true, mediaKind: "anime", releaseYear: 2023 },
    );
    expect(wrongYear.grade).toBe("C");
  });

  it("builds Emby/Jellyfin/Infuse matching subtitle filenames for .srt and .vtt", () => {
    expect(
      canonicalSubtitleFileName({
        title: "择日飞升",
        episodeCode: "S01E16",
        sourceName: "择日飞升_第16集_简体中文.srt",
      }),
    ).toBe("择日飞升.S01E16.zh-CN.srt");
    expect(
      canonicalSubtitleFileName({
        title: "武动乾坤",
        episodeCode: "S07E01",
        sourceName: "武动乾坤第七季_第1集_字幕_中文.vtt",
      }),
    ).toBe("武动乾坤.S07E01.zh-CN.vtt");
    expect(
      canonicalSubtitleFileName({
        title: "奇异博士2：疯狂多元宇宙",
        sourceName: "简中.srt",
        videoStem: "奇异博士2：疯狂多元宇宙 (2022)",
      }),
    ).toBe("奇异博士2：疯狂多元宇宙 (2022).zh-CN.srt");
  });

  it("detects orphan TMDB folder, cross-title duplicate encodes, detached subtitles, and oversized episodes", () => {
    const report = auditQuarkLibrarySnapshot({
      folders: [
        { category: "Anime", folderName: "大主宰 (2019) {tmdb-102008}", fileCount: 0 },
        { category: "Anime", folderName: "大主宰 (2023) {tmdb-226045}", fileCount: 31 },
      ],
      files: [
        { category: "Anime", folderName: "凡人修仙传 (2020) {tmdb-106449}", season: 1, name: "凡人修仙传.S01E02.mkv", sizeBytes: 1052335467 },
        { category: "TV", folderName: "凡人修仙传 (2025) {tmdb-243224}", season: 1, name: "凡人修仙传.S01E02.mkv", sizeBytes: 1052335467 },
        { category: "Anime", folderName: "凡人修仙传 (2020) {tmdb-106449}", season: 1, name: "凡人修仙传.S01E01.mkv", sizeBytes: 1472232157 },
        { category: "TV", folderName: "凡人修仙传 (2025) {tmdb-243224}", season: 1, name: "凡人修仙传.S01E01.mkv", sizeBytes: 1472630166 },
        { category: "Anime", folderName: "择日飞升 (2026) {tmdb-326695}", season: 1, name: "S01E16.4K-GM.mp4", sizeBytes: 770311187 },
        { category: "Anime", folderName: "择日飞升 (2026) {tmdb-326695}", season: 1, name: "择日飞升_第16集_简体中文.srt", sizeBytes: 9827 },
        { category: "Movies", folderName: "奇异博士2：疯狂多元宇宙 (2022) {tmdb-453395}", name: "4K HDR 杜比视界 内封多国字幕（DSNP.WEB-DL.DDP5.1.Atmos.H265.HDR.DV-ParkHD）.mkv", sizeBytes: 13068751586 },
        { category: "Movies", folderName: "奇异博士2：疯狂多元宇宙 (2022) {tmdb-453395}", name: "简中.srt", sizeBytes: 77872 },
      ],
    });
    expect(report.orphanFolders).toHaveLength(1);
    expect(report.orphanFolders[0]?.folderName).toBe("大主宰 (2019) {tmdb-102008}");
    expect(report.crossTitleDuplicates).toHaveLength(2);
    expect(report.crossTitleDuplicates.some((d) => d.exactMatch)).toBe(true);
    expect(report.crossTitleDuplicates.some((d) => !d.exactMatch)).toBe(true);
    expect(report.renamePlans).toHaveLength(4);
  });
});
