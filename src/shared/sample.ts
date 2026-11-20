import { registrableDomain } from "./url";

/** FNV-1a 32-bit: stable, fast, good enough to spread URLs uniformly. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * For each registrable domain with more than `max` URLs, keep the `max` URLs with the lowest
 * hash and return the rest as sampled out. Hash-based (not random) so re-running an extract
 * picks the same URLs, and adding a few new URLs barely changes the sample.
 */
export function sampleByDomain(urls: Iterable<string>, max: number): { keep: string[]; sampledOut: Set<string>; domains: Map<string, number> } {
  const byDomain = new Map<string, string[]>();
  for (const u of urls) {
    const d = registrableDomain(u) ?? u;
    let list = byDomain.get(d);
    if (!list) byDomain.set(d, (list = []));
    list.push(u);
  }
  const keep: string[] = [];
  const sampledOut = new Set<string>();
  const domains = new Map<string, number>(); // sampled domain -> total URL count
  for (const [d, list] of byDomain) {
    if (max <= 0 || list.length <= max) {
      keep.push(...list);
      continue;
    }
    domains.set(d, list.length);
    const ranked = list.map((u) => [fnv1a(u), u] as const).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
    ranked.forEach(([, u], i) => (i < max ? keep.push(u) : sampledOut.add(u)));
  }
  return { keep, sampledOut, domains };
}
