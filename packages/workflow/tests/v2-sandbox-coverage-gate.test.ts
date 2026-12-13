import { describe, expect, it } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";

function makeSandbox(need: string[]) {
  const provider = new FakeResourceProviderV2({
    results: {
      show: [{ id: "c1", title: "Show E01" }],
      "show 原名": [{ id: "c2", title: "Show 原名 E02" }],
      "show 全集": [{ id: "c3", title: "Show 全集 E03" }],
      "show 1-70": [{ id: "c4", title: "Show 1-70" }],
    },
  });
  return new TaskSandbox({ provider, need });
}

describe("TaskSandbox — 全集覆盖完工门槛 (declareFinish)", () => {
  it("大缺口 + 很少搜索 → 拒绝 finish, 提示继续补早期集", async () => {
    const s = makeSandbox(["S01E01", "S01E02", "S01E03", "S01E04", "S01E05"]);
    await s.searchResources("show"); // 1 distinct keyword, 0 obtained, gap=5
    await expect(s.declareFinish()).rejects.toThrow(/SANDBOX_COVERAGE_GAP/);
  });

  it("大缺口但已用多个词搜索过 → 放行 finish (诚实 partial)", async () => {
    const s = makeSandbox(["S01E01", "S01E02", "S01E03", "S01E04", "S01E05"]);
    await s.searchResources("show");
    await s.searchResources("show 原名");
    await s.searchResources("show 全集"); // 3 distinct keywords
    const summary = await s.declareFinish();
    expect(summary.coverageMet).toBe(false);
    expect(summary.missing.length).toBe(5);
  });

  it("确实拿不到的集: 拒绝达到上限后放行, 不把 run 困死", async () => {
    const s = makeSandbox(["S01E01", "S01E02", "S01E03", "S01E04", "S01E05"]);
    await expect(s.declareFinish()).rejects.toThrow(/COVERAGE_GAP/); // 1
    await expect(s.declareFinish()).rejects.toThrow(/COVERAGE_GAP/); // 2
    await expect(s.declareFinish()).rejects.toThrow(/COVERAGE_GAP/); // 3
    const summary = await s.declareFinish(); // 4th: guard exhausted → passes
    expect(summary.coverageMet).toBe(false);
  });

  it("小缺口 (1 集) 不触发门槛", async () => {
    const s = makeSandbox(["S01E01"]);
    const summary = await s.declareFinish();
    expect(summary.coverageMet).toBe(false);
    expect(summary.missing).toEqual(["S01E01"]);
  });

  it("movie need (MOVIE) 不触发门槛", async () => {
    const s = makeSandbox(["MOVIE"]);
    const summary = await s.declareFinish();
    expect(summary.coverageMet).toBe(false);
  });
});
