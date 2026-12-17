import { describe, expect, it } from "vitest";
import {
  promoteBareTitleCandidates,
  classifySharePayload,
  reconcileDiskEpisodesWithMissing,
  trimMessagesToTokenBudget,
} from "../src/acquisition-v2/v7-optimizations.js";
import { gradeCandidates, gradeCandidate, parseEpisodeRange } from "../src/acquisition-v2/candidate-grader.js";
import { parseMediaQuality } from "../src/acquisition-v2/media-quality.js";
import { buildNotionTriSyncPlan } from "../src/acquisition-v2/notion-tri-sync.js";

describe("v7-optimizations", () => {
  it("promotes exact bare-title shares after 3 consecutive dead links", () => {
    const ranked = [
      { id: "c1", title: "仙逆 4K 更新至171集", grade: "A" as const, score: 95 },
      { id: "c2", title: "仙逆", grade: "C" as const, score: 40 },
    ];
    expect(promoteBareTitleCandidates(ranked, ["仙逆"], 2).map((x) => x.id)).toEqual(["c1", "c2"]);
    expect(promoteBareTitleCandidates(ranked, ["仙逆"], 3).map((x) => x.id)).toEqual(["c2", "c1"]);
  });

  it("classifies torrent-only shares separately from empty results", () => {
    expect(classifySharePayload(["xianni.torrent"]).kind).toBe("torrent_pending_offline");
    expect(classifySharePayload(["xianni.torrent"]).label).toBe("种子包待离线");
    expect(classifySharePayload(["仙逆.S01E130.mkv"]).kind).toBe("video");
  });

  it("reconciles already-landed S01E130 file against missingAired", () => {
    const res = reconcileDiskEpisodesWithMissing(
      ["仙逆.S01E130.mkv"],
      ["S01E129", "S01E130", "S01E131"],
      1,
    );
    expect(res.matchedOnDisk).toEqual(["S01E130"]);
    expect(res.remainingMissing).toEqual(["S01E129", "S01E131"]);
    expect(res.shouldMarkCompleted).toBe(false);
  });

  it("keeps head prompt and newest tail within token budget", () => {
    const msgs = [
      { role: "system", content: "HEAD" },
      { role: "user", content: "A".repeat(1000) },
      { role: "assistant", content: "B".repeat(1000) },
      { role: "user", content: "LAST" },
    ];
    const trimmed = trimMessagesToTokenBudget(msgs, 600, (t) => t.length);
    expect(trimmed[0]?.content).toBe("HEAD");
    expect(trimmed[trimmed.length - 1]?.content).toBe("LAST");
    expect(trimmed.length).toBe(2);
  });

  it("gradeCandidates promotes bare-title share after 3 dead links", () => {
    const res = gradeCandidates(
      [
        { id: "c1", title: "仙逆 4K 高码 全集" },
        { id: "c2", title: "仙逆" },
      ],
      {
        title: "仙逆",
        aliases: [],
        seasons: [1],
        isChineseNative: true,
        consecutiveDeadLinks: 3,
      },
    );
    expect(res.ranked[0]?.id).toBe("c2");
  });

  it("buildNotionTriSyncPlan reconciles diskFilenames with missingAired", () => {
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
          obtainedCount: 136,
          missingAired: ["S01E129", "S01E130"],
        },
      ],
      quarkObservations: [
        {
          tmdbId: 223911,
          seasonNumber: 1,
          path: "/Mediary Scout/Anime/仙逆 (2023) {tmdb-223911}/Season 01",
          diskFilenames: ["仙逆.S01E130.mkv"],
        },
      ],
    });
    expect(plan.actions.length).toBe(1);
    expect(plan.actions[0]?.properties["已获集数"]).toBe(137);
    expect(plan.actions[0]?.properties["缺集数"]).toBe(1);
  });

  it("parseEpisodeRange extracts Chinese and netdisk range formats", () => {
    expect(parseEpisodeRange("仙逆 S01E01-E24 4K")).toEqual({ start: 1, end: 24 });
    expect(parseEpisodeRange("凡人修仙传 第01-12集 1080p")).toEqual({ start: 1, end: 12 });
    expect(parseEpisodeRange("剑来 更新至26集")).toEqual({ start: 1, end: 26, isOngoing: true });
    expect(parseEpisodeRange("遮天 全52集 4K")).toEqual({ start: 1, end: 52, isComplete: true });
  });

  it("penalizes pure DV without HDR fallback and trailer/extra files", () => {
    const pureDv = parseMediaQuality("Movie.2025.2160p.DV.WEB-DL.mkv");
    const dvHdr = parseMediaQuality("Movie.2025.2160p.DV.HDR.WEB-DL.mkv");
    const trailer = parseMediaQuality("Movie.2025.1080p.预告片.mp4");
    const normal = parseMediaQuality("Movie.2025.1080p.WEB-DL.mkv", 2 * 1024 ** 3);
    expect(pureDv.isPureDv).toBe(true);
    expect(dvHdr.isPureDv).toBe(false);
    expect(dvHdr.score).toBeGreaterThan(pureDv.score);
    expect(trailer.isExtraOrTrailer).toBe(true);
    expect(normal.score).toBeGreaterThan(trailer.score);
  });

  it("supports customAliasMap and blockedKeywords plus TV releaseYear guard", () => {
    const blocked = gradeCandidate(
      { id: "b1", title: "仙逆 2023 4K 全集 抢先枪版" },
      { title: "仙逆", aliases: [], seasons: [1], blockedKeywords: ["抢先枪版"] },
    );
    expect(blocked.grade).toBe("D");

    const aliased = gradeCandidate(
      { id: "a1", title: "真实片名 S01E01 1080p 中字" },
      {
        title: "目标片名",
        aliases: ["和谐代号"],
        seasons: [1],
        customAliasMap: { 和谐代号: "真实片名" },
      },
    );
    expect(aliased.grade).toBe("A");

    // TV releaseYear guard catches wrong-season packs instead of slipping into movie mode
    const wrongSeason = gradeCandidate(
      { id: "s2", title: "仙逆 2023 第2季 4K 全集" },
      { title: "仙逆", aliases: [], seasons: [1], mediaKind: "tv", releaseYear: 2023, isChineseNative: true },
    );
    expect(wrongSeason.grade).toBe("C");
  });
});
