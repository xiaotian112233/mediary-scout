import { describe, expect, it } from "vitest";
import { isMovieUnreleased, isPrematureDiscRelease, movieDaysSinceRelease } from "../src/index.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";

// The air-time gate: a movie is "unreleased" (→ reserve, don't run the agent yet)
// only when it has a release date that is still in the FUTURE relative to now.
// A missing/empty release date is treated as released (never gate on the unknown —
// the patrol's no_coverage retry already handles 已上映无源). Comparison is by the
// calendar date (YYYY-MM-DD), so the day it releases it counts as released.
describe("isMovieUnreleased — the reserve air-time gate", () => {
  const now = "2026-06-15T12:00:00.000Z";

  it("future release date → unreleased (reserve)", () => {
    expect(isMovieUnreleased("2026-12-25", now)).toBe(true);
  });

  it("past release date → released (acquire)", () => {
    expect(isMovieUnreleased("2024-01-01", now)).toBe(false);
  });

  it("today's release date → released (acquire from today)", () => {
    expect(isMovieUnreleased("2026-06-15", now)).toBe(false);
  });

  it("missing / empty / null release date → released (never gate on the unknown)", () => {
    expect(isMovieUnreleased(null, now)).toBe(false);
    expect(isMovieUnreleased(undefined, now)).toBe(false);
    expect(isMovieUnreleased("", now)).toBe(false);
  });

  it("compares by calendar date, ignoring time of day", () => {
    // release at 2026-06-16 is still future even though now is late on the 15th
    expect(isMovieUnreleased("2026-06-16", "2026-06-15T23:59:00.000Z")).toBe(true);
  });
});


describe("isPrematureDiscRelease — physical disc/REMUX impossibility gate", () => {
  it("flags REMUX/BluRay/蓝光原盘 within 30 days of release", () => {
    expect(
      isPrematureDiscRelease({
        name: "复仇者联盟5：毁灭日 2160p remux (2026).mkv",
        releaseDate: "2026-12-16",
        now: "2026-12-16T00:08:15.726Z",
      }),
    ).toBe(true);
    expect(
      isPrematureDiscRelease({
        name: "沙丘3 BluRay 4K",
        releaseDate: "2026-12-15",
        now: "2026-12-20T00:00:00.000Z",
      }),
    ).toBe(true);
  });

  it("allows REMUX/BluRay after 30+ days and ignores unknown releaseDate", () => {
    expect(
      isPrematureDiscRelease({
        name: "复仇者联盟5：毁灭日 2160p remux (2026).mkv",
        releaseDate: "2026-12-16",
        now: "2027-01-20T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isPrematureDiscRelease({
        name: "某电影 2160p remux.mkv",
        releaseDate: null,
        now: "2026-12-16T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(movieDaysSinceRelease("2026-12-16", "2026-12-16T08:00:00Z")).toBe(0);
  });
});

describe("TaskSandbox movie release-window guard & empty-folder pruning", () => {
  it("rejects markObtained for premature REMUX file and prunes empty wrapper subdirs on deleteFiles", async () => {
    const files: Array<{ id: string; path: string; sizeBytes: number; isVideo: boolean; isSubtitle: boolean }> = [
      { id: "f_fake", path: "复仇者联盟5：毁灭日 2160p remux (2026).mkv", sizeBytes: 60_000_000_000, isVideo: true, isSubtitle: false },
      { id: "f_wrap", path: "沙丘系列电影合集/沙丘1.mkv", sizeBytes: 20_000_000_000, isVideo: true, isSubtitle: false },
    ];
    const removedDirs: string[] = [];
    const sandbox = new TaskSandbox({
      provider: { search: async () => ({ id: "s1", keyword: "x", candidates: [], provider: "fake", createdAt: "2026-12-16T00:00:00Z" }) },
      storage: {
        listTree: async () => [...files],
        listSubdirectories: async () =>
          files.some((f) => f.path.startsWith("沙丘系列电影合集/"))
            ? [{ id: "d_wrap", path: "沙丘系列电影合集" }]
            : [{ id: "d_wrap", path: "沙丘系列电影合集" }].filter((d) => !removedDirs.includes(d.id)),
        removeDirectory: async ({ directoryId }: { directoryId: string }) => {
          removedDirs.push(directoryId);
          return { removed: [directoryId] };
        },
        deleteFiles: async ({ fileIds }: { fileIds: string[] }) => {
          for (const id of fileIds) {
            const idx = files.findIndex((f) => f.id === id);
            if (idx >= 0) files.splice(idx, 1);
          }
          return { deleted: fileIds };
        },
      } as never,
      stagingDirectoryId: "dir_movie",
      targetMovieDirectoryId: "dir_movie",
      need: ["MOVIE"],
      movieReleaseDate: "2026-12-16",
      now: () => "2026-12-16T00:08:15.726Z",
    });

    const markRes = await sandbox.markObtained({ codes: ["MOVIE"] });
    expect(markRes.confirmed).toEqual([]);
    expect(markRes.rejected?.[0]?.code).toBe("MOVIE");
    expect(markRes.rejected?.[0]?.reason).toContain("PREMATURE_DISC_FAKE");

    await sandbox.deleteFiles({ directory: "staging", fileIds: ["f_wrap"] });
    expect(removedDirs).toContain("d_wrap");
  });

  it("rejects markObtained when subtitleFallback is used within 14 days of release", async () => {
    const sandbox = new TaskSandbox({
      provider: { search: async () => ({ id: "s1", keyword: "x", candidates: [], provider: "fake", createdAt: "2026-12-16T00:00:00Z" }) },
      storage: {
        listTree: async () => [
          { id: "f1", path: "复仇者联盟5 (2026) 2160p WEB-DL.mkv", sizeBytes: 15_000_000_000, isVideo: true, isSubtitle: false },
        ],
      } as never,
      stagingDirectoryId: "dir_movie",
      targetMovieDirectoryId: "dir_movie",
      need: ["MOVIE"],
      movieReleaseDate: "2026-12-16",
      now: () => "2026-12-20T00:00:00.000Z",
    });

    const res = await sandbox.markObtained({ codes: ["MOVIE"], subtitleFallback: true });
    expect(res.confirmed).toEqual([]);
    expect(res.rejected?.[0]?.reason).toContain("PREMATURE_NO_SUBTITLE_FALLBACK");
  });
});
