import { describe, expect, it } from "vitest";
import { planEpisodeDedupe, qualityRank } from "../src/acquisition-v2/episode-dedupe.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";
import type { SimTreeFile } from "../src/acquisition-v2/storage-115-simulator.js";

function file(id: string, name: string, sizeBytes: number, isVideo = true, isSubtitle = false): SimTreeFile {
  return { id, path: name, sizeBytes, isVideo, isSubtitle };
}

describe("episode dedupe planner", () => {
  it("ranks quality by PanHarbor labels", () => {
    expect(qualityRank("show.S01E01.2160p.mkv")).toBe(4);
    expect(qualityRank("show.S01E01.4K.mkv")).toBe(4);
    expect(qualityRank("show.S01E01.1080p.mkv")).toBe(3);
    expect(qualityRank("show.S01E01.720p.mkv")).toBe(2);
    expect(qualityRank("show.S01E01.480p.mkv")).toBe(1);
    expect(qualityRank("show.S01E01.mkv")).toBe(0);
  });

  it("keeps the sharpest version of one episode and deletes only deletable duplicates", () => {
    const files = [
      file("a", "仙逆.S01E44.1080p.mkv", 6_000_000),
      file("b", "仙逆.S01E44.2160p.mkv", 18_000_000),
      file("c", "仙逆.S01E44.720p.mkv", 2_000_000),
    ];
    const plan = planEpisodeDedupe(files, 1, new Set(["a", "c"]));
    expect(plan.kept.map((item) => item.id)).toEqual(["b"]);
    expect(plan.deleted.map((item) => item.id).sort()).toEqual(["a", "c"]);
    expect(plan.warnings).toEqual([]);
  });

  it("breaks same-quality ties on real byte size", () => {
    const files = [
      file("a", "仙逆.S01E07.1080p.WEB.mkv", 5_000_000),
      file("b", "仙逆.S01E07.1080p.BluRay.mkv", 9_000_000),
    ];
    const plan = planEpisodeDedupe(files, 1, new Set(["a", "b"]));
    expect(plan.kept.map((item) => item.id)).toEqual(["b"]);
    expect(plan.deleted.map((item) => item.id)).toEqual(["a"]);
  });

  it("never merges S01E01 with S02E01 and keeps unparseable names", () => {
    const files = [
      file("a", "show.S01E01.1080p.mkv", 6_000_000),
      file("b", "show.S02E01.2160p.mkv", 18_000_000),
      file("c", "random-video.mkv", 100),
    ];
    const plan = planEpisodeDedupe(files, 1, new Set(["a", "b", "c"]));
    expect(plan.kept.map((item) => item.id)).toEqual(["a"]);
    expect(plan.deleted).toEqual([]);
    expect(plan.warnings.map((item) => item.reason)).toEqual([
      "no-episode-code-kept",
      "no-episode-code-kept",
    ]);
  });

  it("leaves a protected pre-existing duplicate alone", () => {
    const files = [
      file("old", "仙逆.S01E44.1080p.mkv", 6_000_000),
      file("new", "仙逆.S01E44.2160p.mkv", 18_000_000),
    ];
    const plan = planEpisodeDedupe(files, 1, new Set(["new"]));
    expect(plan.kept.map((item) => item.id)).toEqual(["new"]);
    expect(plan.deleted).toEqual([]);
    expect(plan.warnings[0]?.reason).toBe("duplicate-but-protected-kept");
  });

  it("drops the low-quality subtitle that rode the deleted video", () => {
    const files = [
      file("v1", "仙逆.S01E44.1080p.mkv", 6_000_000),
      file("v2", "仙逆.S01E44.2160p.mkv", 18_000_000),
      file("s1", "仙逆.S01E44.1080p.srt", 900, false, true),
      file("s2", "仙逆.S01E44.2160p.srt", 1200, false, true),
    ];
    const plan = planEpisodeDedupe(files, 1, new Set(["v1", "v2", "s1", "s2"]));
    expect(plan.deleted.map((item) => item.id).sort()).toEqual(["s1", "v1"]);
    expect(plan.kept.map((item) => item.id).sort()).toEqual(["s2", "v2"]);
  });
});

describe("moveToSeason integrated dedupe then rename", () => {
  it("deletes the lower copy before renaming, so no 23008 same-name collision occurs", async () => {
    const provider = new FakeResourceProviderV2({
      results: { 仙逆: [{ id: "pack", title: "仙逆 S01" }] },
    });
    const storage = new Storage115Simulator({
      packs: {
        pack: {
          files: [
            { path: "仙逆.S01E44.1080p.mkv", sizeBytes: 6_000_000 },
            { path: "仙逆.S01E44.2160p.mkv", sizeBytes: 18_000_000 },
            { path: "仙逆.S01E44.1080p.srt", sizeBytes: 900 },
            { path: "仙逆.S01E44.2160p.srt", sizeBytes: 1200 },
          ],
        },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const season = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season },
      titleTerms: ["仙逆"],
      need: ["S01E44"],
    });
    const search = await sandbox.searchResources("仙逆");
    const transfer = await sandbox.transferCandidate({
      snapshotId: search.snapshot!.id,
      candidateId: "pack",
    });
    expect(transfer.staging).toHaveLength(4);

    const result = await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: transfer.staging.map((item) => item.id) }],
    });
    expect(result.dedupe?.[0]?.deleted).toBe(2);
    const names = result.seasons[1]!.map((item) => item.path.split("/").pop());
    expect([...names].sort()).toEqual(["仙逆.S01E44.2160p.srt", "仙逆.S01E44.mkv"]);
  });
});
