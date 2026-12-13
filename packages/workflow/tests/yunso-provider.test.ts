import { describe, it, expect } from "vitest";
import { YunsoResourceProvider } from "../src/acquisition-v2/yunso-provider.js";

describe("YunsoResourceProvider 小云搜索源", () => {
  it("解析真实响应:夸克链接保留,非网盘/磁铁忽略,providerPayload 对齐 pansou", async () => {
    const provider = new YunsoResourceProvider({
      fetchJson: async () => ({
        code: 0,
        msg: "查询成功",
        Data: [
          { ScrName: "奇异博士2 4K", Scrurl: "https://pan.quark.cn/s/abc123", Scrpass: "", Scrurlname: "夸克", addtime: 1700000000000 },
          { ScrName: "无关网页", Scrurl: "https://example.com/foo", Scrpass: "", Scrurlname: "其他", addtime: 1700000000000 },
        ],
        Query_result_Total: 2,
      }),
    });
    const snap = await provider.search({ keyword: "奇异博士2", workflowRunId: "test" });
    expect(snap.candidates.length).toBeGreaterThanOrEqual(1);
    const quark = snap.candidates.find((c) => String(c.providerPayload?.url ?? "").includes("pan.quark.cn"));
    expect(quark).toBeDefined();
    expect(quark!.providerPayload).toMatchObject({ url: "https://pan.quark.cn/s/abc123" });
    expect(snap.candidates.some((c) => String(c.providerPayload?.url ?? "").includes("example.com"))).toBe(false);
  });

  it("上游失败返回空快照不抛异常(不影响其他源)", async () => {
    const provider = new YunsoResourceProvider({
      fetchJson: async () => { throw new Error("network down"); },
    });
    const snap = await provider.search({ keyword: "x", workflowRunId: "test" });
    expect(snap.candidates).toHaveLength(0);
  });
});
