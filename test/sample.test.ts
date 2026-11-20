import { describe, expect, it } from "vitest";
import { sampleByDomain } from "../src/shared/sample";

const urls = (host: string, n: number) => Array.from({ length: n }, (_, i) => `https://${host}/item/${i}`);

describe("sampleByDomain", () => {
  it("keeps small domains whole and caps big ones", () => {
    const { keep, sampledOut, domains } = sampleByDomain([...urls("small.be", 5), ...urls("a.big.be", 300), ...urls("b.big.be", 300)], 200);
    expect(keep.filter((u) => u.includes("small.be"))).toHaveLength(5);
    expect(keep.filter((u) => u.includes("big.be"))).toHaveLength(200); // subdomains share the registrable domain
    expect(sampledOut.size).toBe(400);
    expect(domains).toEqual(new Map([["big.be", 600]]));
  });
  it("is deterministic and stable when URLs are added", () => {
    const base = urls("big.be", 1000);
    const a = new Set(sampleByDomain(base, 100).keep);
    const b = new Set(sampleByDomain([...base].reverse(), 100).keep);
    expect(a).toEqual(b);
    const c = new Set(sampleByDomain([...base, ...urls("big.be", 1010).slice(1000)], 100).keep);
    const overlap = [...a].filter((u) => c.has(u)).length;
    expect(overlap).toBeGreaterThanOrEqual(98);
  });
  it("disables sampling with max 0", () => expect(sampleByDomain(urls("big.be", 500), 0).sampledOut.size).toBe(0));
});
