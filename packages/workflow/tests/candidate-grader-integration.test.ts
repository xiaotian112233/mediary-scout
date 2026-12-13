import { describe, it, expect } from "vitest";
import {
  gradeCandidate,
  gradeCandidates,
  normalizeForTitleMatch,
  type GradingContext,
} from "../src/acquisition-v2/candidate-grader.js";

const movieCtx: GradingContext = {
  title: "奇异博士2",
  aliases: ["奇异博士2：疯狂多元宇宙", "斯特兰奇博士2", "奇-Y-博-S-2"],
  seasons: [],
  year: 2022,
  isChineseNative: false,
};

describe("candidate-grader 保守接入验证", () => {
  it("和谐名 奇-Y-博-S-2 不再判 D(能匹配上真名)", () => {
    const g = gradeCandidate({ id: "1", title: "28 奇-Y-博-S-2（漫威-2022）.mkv" }, movieCtx);
    expect(g.grade).not.toBe("D");
  });

  it("第一部(2016)不会当成第二部(2022):年份不符降级,不判 A", () => {
    const g = gradeCandidate({ id: "2", title: "奇异博士（2016）.mp4" }, movieCtx);
    expect(g.grade).not.toBe("A");
  });

  it("2022 正片标题判 A", () => {
    const g = gradeCandidate({ id: "3", title: "奇异博士2：疯狂多元宇宙 (2022) 4K HDR 中字" }, movieCtx);
    expect(g.grade).toBe("A");
  });

  it("gradeCandidates 只排序不删除:D 级仍在 ranked 里且排末尾", () => {
    const result = gradeCandidates(
      [
        { id: "junk", title: "完全无关的资源 变形金刚" },
        { id: "good", title: "奇异博士2：疯狂多元宇宙 (2022) 4K 中字" },
        { id: "mid", title: "奇异博士2" },
      ],
      movieCtx,
    );
    expect(result.ranked).toHaveLength(3);
    expect(result.ranked[0]!.grade).toBe("A");
    const junk = result.ranked.find((g) => g.id === "junk");
    expect(junk).toBeDefined();
    expect(junk!.grade).toBe("D");
    expect(result.ranked[result.ranked.length - 1]!.id).toBe("junk");
  });

  it("1920x1080 不被误判为年份", () => {
    expect(normalizeForTitleMatch("Movie.1920x1080.2022")).toContain("1920x1080");
  });
});
