import { describe, expect, it } from "vitest";
import {
  detectCrossTitleFingerprintDuplicates,
  planLinkedDeletion,
  SearchSourceCircuitBreaker,
  shouldRunTitlePatrolOnDay,
  validateProbeBaseUrl,
} from "../src/acquisition-v2/v6-optimizations.js";

describe("v6-optimizations — circuit breaker, weekday gating, fingerprints, sync-delete & probe guard", () => {
  it("opens search source circuit breaker after repeated failures and probes after cooldown", () => {
    const cb = new SearchSourceCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 });
    expect(cb.canQuery("pansou", 1_000)).toBe(true);
    cb.recordFailure("pansou", 1_000);
    expect(cb.canQuery("pansou", 2_000)).toBe(true);
    cb.recordFailure("pansou", 2_000);
    expect(cb.canQuery("pansou", 10_000)).toBe(false);
    expect(cb.canQuery("pansou", 62_000)).toBe(true);
    cb.recordSuccess("pansou");
    expect(cb.canQuery("pansou", 63_000)).toBe(true);
  });

  it("gates caught-up titles by release weekday while always running missing gaps or requests", () => {
    expect(
      shouldRunTitlePatrolOnDay({ weekday: 2, releaseWeekdays: [6], missingAiredCount: 0 }),
    ).toBe(false);
    expect(
      shouldRunTitlePatrolOnDay({ weekday: 6, releaseWeekdays: [6], missingAiredCount: 0 }),
    ).toBe(true);
    expect(
      shouldRunTitlePatrolOnDay({ weekday: 2, releaseWeekdays: [6], missingAiredCount: 7 }),
    ).toBe(true);
    expect(
      shouldRunTitlePatrolOnDay({
        weekday: 2,
        releaseWeekdays: [6],
        missingAiredCount: 0,
        hasPendingUserRequest: true,
      }),
    ).toBe(true);
  });

  it("detects cross-TMDB exact and container-header near-duplicate episodes", () => {
    const dupes = detectCrossTitleFingerprintDuplicates([
      {
        tmdbId: 106449,
        episodeCode: "S01E01",
        path: "/Mediary Scout/Anime/凡人修仙传 (2020) {tmdb-106449}/Season 01/凡人修仙传.S01E01.mkv",
        sizeBytes: 1_200_000_000,
      },
      {
        tmdbId: 243224,
        episodeCode: "S01E01",
        path: "/Mediary Scout/TV/凡人修仙传 (2025) {tmdb-243224}/Season 01/凡人修仙传.S01E01.mkv",
        sizeBytes: 1_200_380_000,
      },
    ]);
    expect(dupes).toHaveLength(1);
    expect(dupes[0]?.matchKind).toBe("near_size");
    expect(dupes[0]?.sizeDeltaBytes).toBe(380_000);
  });

  it("builds deduplicated confirmation-gated sync-delete plans", () => {
    const plan = planLinkedDeletion([
      {
        tmdbId: 102008,
        title: "大主宰 (2019)",
        quarkPath: "/Mediary Scout/Anime/大主宰 (2019) {tmdb-102008}",
        notionPageId: "p1",
      },
      {
        tmdbId: 102008,
        title: "大主宰 (2019)",
        quarkPath: "/Mediary Scout/Anime/大主宰 (2019) {tmdb-102008}",
      },
    ]);
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0]?.notionPageId).toBe("p1");
  });

  it("enforces owner role and blocks private/loopback probe URLs (CVE-2026-125359)", () => {
    expect(validateProbeBaseUrl({ rawUrl: "https://pansou.example.com/", isOwner: false }).ok).toBe(
      false,
    );
    expect(validateProbeBaseUrl({ rawUrl: "http://127.0.0.1:8080", isOwner: true }).ok).toBe(false);
    expect(validateProbeBaseUrl({ rawUrl: "http://192.168.1.10/api", isOwner: true }).ok).toBe(
      false,
    );
    expect(validateProbeBaseUrl({ rawUrl: "https://pansou.example.com/", isOwner: true })).toEqual({
      ok: true,
      normalizedUrl: "https://pansou.example.com",
    });
  });
});
