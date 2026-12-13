import { describe, expect, it } from "vitest";
import { CompositeResourceProvider } from "../src/index.js";
import type { ResourceProvider, ResourceSnapshot } from "../src/index.js";

function fakeProvider(
  name: string,
  candidates: Array<{ url: string }>,
  throws = false,
): ResourceProvider {
  return {
    async search(input: { keyword: string }): Promise<ResourceSnapshot> {
      if (throws) throw new Error(`${name} down`);
      return {
        id: `${name}_snap`,
        provider: name,
        keyword: input.keyword,
        createdAt: "2026-06-17T00:00:00.000Z",
        candidates: candidates.map((c, index) => ({
          id: `${name}_c${index + 1}`,
          snapshotId: `${name}_snap`,
          index,
          title: `${name} ${index}`,
          type: "quark",
          source: name,
          providerPayload: { url: c.url },
        })),
      };
    },
  };
}

describe("CompositeResourceProvider fallbackNames", () => {
  it("ignores fallback candidates when a primary source has candidates", async () => {
    const composite = new CompositeResourceProvider({
      fallbackNames: ["haisou"],
      providers: [
        { name: "pansou", provider: fakeProvider("pansou", [{ url: "115://a" }]) },
        { name: "haisou", provider: fakeProvider("haisou", [{ url: "115://b" }, { url: "115://c" }]) },
      ],
    });
    const snap = await composite.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]!.source).toBe("pansou");
  });

  it("uses fallback candidates when every primary source is empty", async () => {
    const composite = new CompositeResourceProvider({
      fallbackNames: ["haisou"],
      providers: [
        { name: "pansou", provider: fakeProvider("pansou", []) },
        { name: "haisou", provider: fakeProvider("haisou", [{ url: "115://b" }]) },
      ],
    });
    const snap = await composite.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]!.source).toBe("haisou");
  });

  it("uses fallback candidates when every primary source throws", async () => {
    const composite = new CompositeResourceProvider({
      fallbackNames: ["haisou"],
      providers: [
        { name: "pansou", provider: fakeProvider("pansou", [], true) },
        { name: "haisou", provider: fakeProvider("haisou", [{ url: "115://b" }]) },
      ],
    });
    const snap = await composite.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]!.source).toBe("haisou");
  });

  it("without fallbackNames keeps the original union behavior", async () => {
    const composite = new CompositeResourceProvider({
      providers: [
        { name: "pansou", provider: fakeProvider("pansou", [{ url: "115://a" }]) },
        { name: "haisou", provider: fakeProvider("haisou", [{ url: "115://b" }]) },
      ],
    });
    const snap = await composite.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(2);
  });
});
