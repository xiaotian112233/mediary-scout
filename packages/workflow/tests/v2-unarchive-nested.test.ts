import { describe, expect, it } from "vitest";
import { QuarkStorageExecutor, UC_PROFILE } from "../src/index.js";
import type { ResourceCandidate } from "../src/index.js";

interface FakeFile {
  fid: string;
  file_name: string;
  dir: boolean;
  size: number;
  pdir_fid: string;
}

/**
 * A share whose packs landed INSIDE a preserved subfolder (the 大主宰 shape):
 *   ROOT / STAGE / SEASON / 01-20.zip   (zip, not a video)
 * Cloud-unarchive materializes EP01/EP02 into the zip's own parent folder.
 */
function makeNestedArchiveClient() {
  const files = new Map<string, FakeFile>();
  const calls: string[] = [];
  let failUnarchive = false;

  files.set("ROOT", { fid: "ROOT", file_name: "media-track", dir: true, size: 0, pdir_fid: "0" });
  files.set("STAGE", { fid: "STAGE", file_name: "Show (2020)", dir: true, size: 0, pdir_fid: "ROOT" });
  files.set("SEASON", { fid: "SEASON", file_name: "Season 01", dir: true, size: 0, pdir_fid: "STAGE" });
  files.set("ZIP1", { fid: "ZIP1", file_name: "01-20.zip", dir: false, size: 39_800_000_000, pdir_fid: "SEASON" });

  const extracted: FakeFile[] = [
    { fid: "EP01", file_name: "Show.S01E01.mkv", dir: false, size: 2_000_000_000, pdir_fid: "" },
    { fid: "EP02", file_name: "Show.S01E02.mkv", dir: false, size: 2_000_000_000, pdir_fid: "" },
  ];

  const client = {
    async listItems({ directoryId }: { directoryId: string }) {
      calls.push(`listItems:${directoryId}`);
      return [...files.values()]
        .filter((f) => f.pdir_fid === directoryId)
        .map((f) => ({ fid: f.fid, file_name: f.file_name, dir: f.dir, size: f.size }));
    },
    async getFileInfo(fid: string) {
      const f = files.get(fid);
      if (!f) throw new Error(`no such fid ${fid}`);
      return { fid: f.fid, file_name: f.file_name, pdir_fid: f.pdir_fid, dir: f.dir };
    },
    async getShareToken() {
      return "STOKEN";
    },
    async listShareDetail() {
      // A dummy dir so fidList is non-empty (else transfer aborts before unarchive).
      return [{ fid: "DUMMY", share_fid_token: "d1", file_name: "misc", dir: true, size: 0 }];
    },
    async saveShare() {
      return "TASK1";
    },
    async pollTask() {
      calls.push("pollTask");
      return true;
    },
    async unarchive({ fid, toPdirFid }: { fid: string; toPdirFid: string }) {
      calls.push(`unarchive:${fid}->${toPdirFid}`);
      if (failUnarchive) throw new Error("31001 require SVIP");
      for (const f of extracted) files.set(f.fid, { ...f, pdir_fid: toPdirFid });
      return "UTASK";
    },
    async deleteFiles(fids: string[]) {
      calls.push(`deleteFiles:${fids.join(",")}`);
      for (const id of fids) files.delete(id);
    },
    async moveFiles() {},
    async renameFile() {},
  };
  return {
    client,
    files,
    calls,
    setFail: (v: boolean) => { failUnarchive = v; },
  };
}

function executor(client: unknown, profile?: typeof UC_PROFILE) {
  return new QuarkStorageExecutor({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: client as any,
    ...(profile ? { profile } : {}),
    writeScopeDirectoryIds: ["ROOT"],
    minVideoSizeBytes: 1,
  });
}

function candidate(url = "https://pan.quark.cn/s/abc123"): ResourceCandidate {
  return {
    id: "cand_1",
    snapshotId: "snap_1",
    index: 0,
    title: "Show",
    type: "manual",
    source: "pansou",
    providerPayload: { url },
  };
}

describe("cloud unarchive walks nested folders (大主宰 zip-in-subfolder fix)", () => {
  it("finds a zip inside a subfolder, unpacks it, and reports extracted videos as materialized", async () => {
    const { client, calls } = makeNestedArchiveClient();
    const attempt = await executor(client).transfer({
      workflowRunId: "run_1",
      directoryId: "STAGE",
      candidate: candidate(),
    });

    // The nested zip was discovered and unpacked INTO its own parent SEASON dir.
    expect(calls).toContain("unarchive:ZIP1->SEASON");
    // Extracted videos became materialized (so the agent can moveToSeason + markObtained).
    expect(attempt.materializedFileIds).toEqual(expect.arrayContaining(["EP01", "EP02"]));
    // Source archive removed so it is not counted as junk/duplicate.
    expect(calls).toContain("deleteFiles:ZIP1");
    expect(attempt.status).toBe("succeeded");
  });

  it("swallows unarchive failure (no SVIP / oversize) without breaking the transfer", async () => {
    const { client, calls, setFail } = makeNestedArchiveClient();
    setFail(true);
    const attempt = await executor(client).transfer({
      workflowRunId: "run_2",
      directoryId: "STAGE",
      candidate: candidate(),
    });

    expect(calls).toContain("unarchive:ZIP1->SEASON");
    // No crash: no extracted videos, no source deletion, attempt still returns cleanly.
    expect(attempt.materializedFileIds).toEqual([]);
    expect(calls.some((c) => c.startsWith("deleteFiles:"))).toBe(false);
    expect(attempt.status).toBe("no_target_change");
  });

  it("UC profile never attempts cloud unarchive", async () => {
    const { client, calls } = makeNestedArchiveClient();
    await executor(client, UC_PROFILE).transfer({
      workflowRunId: "run_3",
      directoryId: "STAGE",
      candidate: candidate("https://drive.uc.cn/s/ad26437c945f4"),
    });
    expect(calls.some((c) => c.startsWith("unarchive:"))).toBe(false);
  });
});
