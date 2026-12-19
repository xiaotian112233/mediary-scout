import { describe, expect, it, vi } from "vitest";
import { findCrossTitleDuplicates } from "../src/acquisition-v2/sandbox.js";
import { buildTriSyncDeletionPreview } from "../src/acquisition-v2/notion-tri-sync.js";
import { classifySharePayload, trimMessagesToTokenBudget } from "../src/acquisition-v2/v7-optimizations.js";
import { validateProbeBaseUrl } from "../src/acquisition-v2/v6-optimizations.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import type { ResourceProvider } from "../src/ports.js";

describe("v6/v7 production wiring", () => {
  it("normalizes Chinese/Arabic season numerals in fallback keywords and logs funnel", async () => {
    const queried: string[] = [];
    const fakeProvider: ResourceProvider = {
      search: vi.fn(async ({ keyword }: { keyword: string }) => {
        queried.push(keyword);
        return {
          id: `snap_${queried.length}`,
          provider: "fake",
          keyword,
          createdAt: "2026-12-19T00:00:00Z",
          candidates:
            keyword === "武动乾坤 S07"
              ? [
                  {
                    id: "cand_1",
                    snapshotId: `snap_${queried.length}`,
                    index: 0,
                    title: "武动乾坤 S07E06 4K",
                    type: "quark" as const,
                    source: "fake",
                    providerPayload: { url: "https://pan.quark.cn/s/abcdef123456" },
                  },
                ]
              : [],
        };
      }),
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const adapter = new RealResourceProviderV2({
        provider: fakeProvider,
        registry: new CandidateRegistry(),
        workflowRunId: "run_test",
        gradingContext: {
          title: "武动乾坤",
          aliases: ["Martial Universe"],
          seasons: [7],
          releaseYear: 2019,
          mediaKind: "anime",
        },
      });
      const res = await adapter.search("武动乾坤 第七季");
      expect(queried).toContain("武动乾坤 第7季");
      expect(queried).toContain("武动乾坤 S07");
      expect(res.candidates).toHaveLength(1);
      expect(logSpy.mock.calls.some((args) => String(args[0]).includes("[search-funnel]"))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("detects cross-TMDB duplicates in read-only mode via sandbox wrapper", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const matches = findCrossTitleDuplicates([
        { tmdbId: 106449, episodeCode: "S01E01", path: "/Anime/A/S01E01.mkv", sizeBytes: 1_000_000_000 },
        { tmdbId: 243224, episodeCode: "S01E01", path: "/TV/B/S01E01.mkv", sizeBytes: 1_000_010_000 },
      ]);
      expect(matches).toHaveLength(1);
      expect(matches[0]?.matchKind).toBe("near_size");
      expect(logSpy.mock.calls.some((args) => String(args[0]).includes("[cross-title-dedupe]"))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("builds confirmation-gated linked deletion preview via notion-tri-sync", () => {
    const plan = buildTriSyncDeletionPreview([
      { tmdbId: 243224, title: "凡人修仙传", quarkPath: "/Mediary Scout/TV/凡人修仙传" },
      { tmdbId: 243224, title: "凡人修仙传", quarkPath: "/Mediary Scout/TV/凡人修仙传" },
    ]);
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.targets).toHaveLength(1);
  });

  it("classifies torrent-only share payloads clearly", () => {
    expect(classifySharePayload(["ep06.torrent"])).toEqual({
      kind: "torrent_pending_offline",
      label: "种子包待离线",
    });
  });

  it("trims long prompt chunks while keeping system head and newest tail", () => {
    const trimmed = trimMessagesToTokenBudget(
      [
        { role: "system", content: "SYS" },
        { role: "user", content: "a".repeat(200) },
        { role: "user", content: "b".repeat(200) },
        { role: "user", content: "NEWEST" },
      ],
      30,
      (text) => text.length,
    );
    expect(trimmed[0]?.content).toBe("SYS");
    expect(trimmed.at(-1)?.content).toBe("NEWEST");
    expect(trimmed.length).toBeLessThan(4);
  });

  it("validates probe base URLs against SSRF and non-owner callers", () => {
    expect(validateProbeBaseUrl({ rawUrl: "http://127.0.0.1:8080", isOwner: true }).ok).toBe(false);
    expect(validateProbeBaseUrl({ rawUrl: "https://pansou.example.com", isOwner: false }).ok).toBe(false);
    expect(validateProbeBaseUrl({ rawUrl: "https://pansou.example.com/", isOwner: true })).toEqual({
      ok: true,
      normalizedUrl: "https://pansou.example.com",
    });
  });
});
