import { describe, expect, it } from "vitest";
import {
  buildNotionChangelogMarkdown,
  buildNotionTriSyncPlan,
  DEFAULT_NOTION_TRI_SYNC_DATA_SOURCE,
  normalizeTrackedMovieStatus,
  triSyncRowKey,
} from "../src/acquisition-v2/notion-tri-sync.js";
import {
  episodeCodeFromFileName,
  isNoiseEpisodeNumber,
  parseMultiEpisodeSpan,
} from "../src/episode-code.js";

describe("notion-tri-sync — live Mediary Scout x Quark x Notion reconciliation", () => {
  it("flags unreleased completed=0 movies, duplicates, missing episodes, rename/sub targets, and Quark orphans", () => {
    expect(
      normalizeTrackedMovieStatus({ type: "movie", status: "completed", obtainedCount: 0 }),
    ).toBe("reserved");
    expect(
      normalizeTrackedMovieStatus({ type: "movie", status: "completed", obtainedCount: 1 }),
    ).toBe("completed");

    const plan = buildNotionTriSyncPlan({
      mediaryItems: [
        {
          title: "仙逆",
          tmdbId: 223911,
          type: "anime",
          year: 2023,
          seasonNumber: 1,
          status: "active",
          totalEpisodes: 200,
          obtainedCount: 137,
          missingAired: ["S01E120", "S01E121"],
        },
        {
          title: "凡人修仙传",
          tmdbId: 243224,
          type: "tv",
          year: 2025,
          seasonNumber: 1,
          status: "completed",
          totalEpisodes: 30,
          obtainedCount: 30,
          missingAired: [],
        },
        {
          title: "武动乾坤",
          tmdbId: 87007,
          type: "anime",
          year: 2019,
          seasonNumber: 7,
          status: "active",
          totalEpisodes: 24,
          obtainedCount: 5,
          missingAired: [],
        },
        {
          title: "沙丘2",
          tmdbId: 693134,
          type: "movie",
          year: 2024,
          seasonNumber: 1,
          status: "completed",
          totalEpisodes: 1,
          obtainedCount: 1,
          missingAired: [],
        },
        {
          title: "复仇者联盟5",
          tmdbId: 1003596,
          type: "movie",
          year: 2026,
          seasonNumber: 1,
          status: "completed",
          totalEpisodes: 1,
          obtainedCount: 0,
          missingAired: [],
        },
      ],
      quarkObservations: [
        {
          tmdbId: 243224,
          seasonNumber: 1,
          path: "/Mediary Scout/TV/凡人修仙传 (2025) {tmdb-243224}/Season 01",
          isDuplicateOfTmdbId: 106449,
        },
        {
          tmdbId: 87007,
          seasonNumber: 7,
          path: "/Mediary Scout/Anime/武动乾坤 (2019) {tmdb-87007}/Season 07",
          needsRenameOrSubtitleFix: true,
        },
        {
          tmdbId: 693134,
          seasonNumber: 1,
          path: "/Mediary Scout/Movies/沙丘2 (2024) {tmdb-693134}",
        },
        {
          tmdbId: 102008,
          seasonNumber: 1,
          path: "/Mediary Scout/Anime/大主宰 (2019) {tmdb-102008}/Season 01",
          isEmpty: true,
        },
      ],
    });

    expect(plan.dataSourceUrl).toBe(DEFAULT_NOTION_TRI_SYNC_DATA_SOURCE);
    expect(plan.counts.create).toBe(6);
    expect(plan.counts.byDiagnosis).toEqual({
      正常: 1,
      有缺集待补: 1,
      "重复/冗余": 2,
      "待改名/挂字幕": 1,
      未映误标完结: 1,
    });
  });

  it("produces idempotent unchanged/update actions and formats Notion changelogs", () => {
    const first = buildNotionTriSyncPlan({
      mediaryItems: [
        {
          title: "遮天",
          tmdbId: 224839,
          type: "anime",
          year: 2023,
          seasonNumber: 1,
          status: "active",
          totalEpisodes: 208,
          obtainedCount: 186,
          missingAired: ["S01E142"],
        },
      ],
      quarkObservations: [
        {
          tmdbId: 224839,
          seasonNumber: 1,
          path: "/Mediary Scout/Anime/遮天 (2023) {tmdb-224839}/Season 01",
        },
      ],
    });
    const createdRow = first.actions[0]!;
    const second = buildNotionTriSyncPlan({
      mediaryItems: [
        {
          title: "遮天",
          tmdbId: 224839,
          type: "anime",
          year: 2023,
          seasonNumber: 1,
          status: "active",
          totalEpisodes: 208,
          obtainedCount: 186,
          missingAired: ["S01E142"],
        },
      ],
      quarkObservations: [
        {
          tmdbId: 224839,
          seasonNumber: 1,
          path: "/Mediary Scout/Anime/遮天 (2023) {tmdb-224839}/Season 01",
        },
      ],
      existingNotionRows: [{ pageId: "page-1", properties: createdRow.properties }],
    });

    expect(triSyncRowKey(224839, 1)).toBe("224839:S01");
    expect(second.counts.create).toBe(0);
    expect(second.counts.update).toBe(0);
    expect(second.counts.unchanged).toBe(1);

    const md = buildNotionChangelogMarkdown({
      version: "v4",
      date: "2026-12-13",
      entries: [
        {
          issue: "未映电影误标完结",
          rootCause: "completed 且 obtainedCount=0",
          fix: "归类 reserved",
          verification: "单测通过",
        },
      ],
    });
    expect(md).toContain("# 巡影优化更新记录 · v4（2026-12-13）");
  });

  it("enforces v4 episode parsing guards from the 2026-12-07 sixth-round audit", () => {
    expect(isNoiseEpisodeNumber(1080)).toBe(true);
    expect(isNoiseEpisodeNumber(2160)).toBe(true);
    expect(isNoiseEpisodeNumber(2026)).toBe(true);
    expect(episodeCodeFromFileName("1080.mp4")).toBeNull();
    expect(episodeCodeFromFileName("奥本海默-2023.mkv")).toBeNull();
    expect(episodeCodeFromFileName("遮天.05v2.1080p.mkv")).toBe("S01E05");
    expect(episodeCodeFromFileName("遮天.EP.06.mkv")).toBe("S01E06");
    expect(episodeCodeFromFileName("武动乾坤 第05集.mp4", 7)).toBe("S07E05");
    expect(parseMultiEpisodeSpan("遮天.S01E05E06.2160p.mkv")).toEqual(["S01E05", "S01E06"]);
    expect(parseMultiEpisodeSpan("遮天.S01E01-S01E03.mkv")).toEqual([
      "S01E01",
      "S01E02",
      "S01E03",
    ]);
  });
});
