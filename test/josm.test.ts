import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module served to the browser
import { applyFixes, buildJosmFile } from "../public/josm.js";

type El = Record<string, unknown> & { id: number };

function mockApi(db: { node?: El[]; way?: El[]; relation?: El[] }) {
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    const m = /\/(nodes|ways|relations)\.json\?\w+=([\d,]+)/.exec(url)!;
    const type = m[1].slice(0, -1) as "node" | "way" | "relation";
    const ids = m[2].split(",").map(Number);
    const els = ids.map((id) => (db[type] ?? []).find((e) => e.id === id));
    if (els.some((e) => !e)) return new Response("not found", { status: 404 });
    return Response.json({ elements: els.map((e) => ({ type, ...structuredClone(e) })) });
  };
  return { fetchImpl, calls };
}

const meta = { version: 3, changeset: 9, timestamp: "2026-01-01T00:00:00Z", user: "a&b", uid: 1 };

describe("applyFixes", () => {
  it("replaces a single value", () => expect(applyFixes("http://a.com", new Map([[0, "https://a.com"]]))).toBe("https://a.com"));
  it("replaces one part of a multi-value", () =>
    expect(applyFixes("http://a.com;b.org", new Map([[1, "https://b.org"]]))).toBe("http://a.com;https://b.org"));
  it("returns null when unchanged", () => expect(applyFixes("https://a.com", new Map([[0, "https://a.com"]]))).toBeNull());
});

describe("buildJosmFile", () => {
  it("modifies nodes and completes ways with their nodes", async () => {
    const { fetchImpl } = mockApi({
      node: [
        { id: 1, lat: 1, lon: 2, ...meta, tags: { name: "Café <1>", website: "http://a.com" } },
        { id: 10, lat: 0, lon: 0, ...meta },
        { id: 11, lat: 0, lon: 1, ...meta },
      ],
      way: [{ id: 5, nodes: [10, 11, 10], ...meta, tags: { building: "yes", website: "b.org" } }],
    });
    const { xml, summary } = await buildJosmFile(
      [
        { osm_type: "node", osm_id: 1, key: "website", value: "http://a.com", part: 0, suggested_value: "https://a.com" },
        { osm_type: "way", osm_id: 5, key: "website", value: "b.org", part: 0, suggested_value: "https://b.org" },
      ],
      () => {},
      { fetchImpl },
    );
    expect(summary).toMatch(/2 modified objects \(2 tag changes\)/);
    expect(xml).toContain('<node id="1" version="3" visible="true" changeset="9" timestamp="2026-01-01T00:00:00Z" user="a&amp;b" uid="1" action="modify" lat="1" lon="2">');
    expect(xml).toContain('<tag k="website" v="https://a.com"/>');
    expect(xml).toContain('<tag k="name" v="Café &lt;1&gt;"/>');
    expect(xml).toContain('<node id="10" version="3"');
    expect(xml).not.toMatch(/<node id="10"[^>]*action/);
    expect(xml).toMatch(/<way id="5"[^>]*action="modify">\n    <nd ref="10"\/>\n    <nd ref="11"\/>\n    <nd ref="10"\/>/);
    expect(xml).toContain('<tag k="website" v="https://b.org"/>');
  });

  it("skips tags that changed since the report and finds deleted objects by bisecting", async () => {
    const { fetchImpl, calls } = mockApi({
      node: [{ id: 1, lat: 1, lon: 2, ...meta, tags: { website: "https://already-fixed.com" } }],
    });
    const { xml, summary } = await buildJosmFile(
      [
        { osm_type: "node", osm_id: 1, key: "website", value: "http://a.com", part: 0, suggested_value: "https://a.com" },
        { osm_type: "node", osm_id: 2, key: "website", value: "http://b.com", part: 0, suggested_value: "https://b.com" },
      ],
      () => {},
      { fetchImpl },
    );
    expect(xml).toBeNull();
    expect(summary).toMatch(/1 skipped \(tag changed/);
    expect(summary).toMatch(/1 objects deleted/);
    expect(calls).toHaveLength(3); // [1,2] -> 404, then [1] and [2]
  });

  it("adds missing tags only when still absent", async () => {
    const { fetchImpl } = mockApi({
      node: [
        { id: 1, lat: 1, lon: 2, ...meta, tags: { name: "A" } },
        { id: 2, lat: 1, lon: 2, ...meta, tags: { name: "B", phone: "+32 2 000 00 00" } },
      ],
    });
    const { xml, summary } = await buildJosmFile([], () => {}, {
      fetchImpl,
      adds: [
        { osm_type: "node", osm_id: 1, tag: "phone", value: "+32 2 123 45 67" },
        { osm_type: "node", osm_id: 1, tag: "opening_hours", value: "Mo-Fr 09:00-17:00" },
        { osm_type: "node", osm_id: 2, tag: "phone", value: "+32 2 123 45 67" },
      ],
    });
    expect(summary).toMatch(/1 modified objects \(2 tag changes\)\. 1 skipped/);
    expect(xml).toContain('<tag k="phone" v="+32 2 123 45 67"/>');
    expect(xml).toContain('<tag k="opening_hours" v="Mo-Fr 09:00-17:00"/>');
    expect(xml).not.toContain('id="2"');
  });

  it("refuses very large batches", async () => {
    const rows = Array.from({ length: 5001 }, (_, i) => ({ osm_type: "node", osm_id: i + 1, key: "website", value: "x", part: 0, suggested_value: "y" }));
    const { xml, summary } = await buildJosmFile(rows, () => {}, { fetchImpl: async () => { throw new Error("no"); } });
    expect(xml).toBeNull();
    expect(summary).toMatch(/narrow the filters/);
  });
});
