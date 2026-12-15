import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  promoteBareTitleCandidates,
  classifySharePayload,
  reconcileDiskEpisodesWithMissing,
  trimMessagesToTokenBudget,
} from "../dist/acquisition-v2/v7-optimizations.js";

describe("v7-optimizations", () => {
  it("promotes exact bare-title shares after 3 consecutive dead links", () => {
    const ranked = [
      { id: "c1", title: "仙逆 4K 更新至171集", grade: "A" as const, score: 95 },
      { id: "c2", title: "仙逆", grade: "C" as const, score: 40 },
    ];
    assert.deepEqual(
      promoteBareTitleCandidates(ranked, ["仙逆"], 2).map((x) => x.id),
      ["c1", "c2"],
    );
    assert.deepEqual(
      promoteBareTitleCandidates(ranked, ["仙逆"], 3).map((x) => x.id),
      ["c2", "c1"],
    );
  });

  it("classifies torrent-only shares separately from empty results", () => {
    assert.equal(classifySharePayload(["xianni.torrent"]).kind, "torrent_pending_offline");
    assert.equal(classifySharePayload(["xianni.torrent"]).label, "种子包待离线");
    assert.equal(classifySharePayload(["仙逆.S01E130.mkv"]).kind, "video");
  });

  it("reconciles already-landed S01E130 file against missingAired", () => {
    const res = reconcileDiskEpisodesWithMissing(
      ["仙逆.S01E130.mkv"],
      ["S01E129", "S01E130", "S01E131"],
      1,
    );
    assert.deepEqual(res.matchedOnDisk, ["S01E130"]);
    assert.deepEqual(res.remainingMissing, ["S01E129", "S01E131"]);
    assert.equal(res.shouldMarkCompleted, false);
  });

  it("keeps head prompt and newest tail within token budget", () => {
    const msgs = [
      { role: "system", content: "HEAD" },
      { role: "user", content: "A".repeat(1000) },
      { role: "assistant", content: "B".repeat(1000) },
      { role: "user", content: "LAST" },
    ];
    const trimmed = trimMessagesToTokenBudget(msgs, 600, (t) => t.length);
    assert.equal(trimmed[0]?.content, "HEAD");
    assert.equal(trimmed[trimmed.length - 1]?.content, "LAST");
    assert.equal(trimmed.length, 2);
  });
});
