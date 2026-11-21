/**
 * Extract URL-ish tags from an OSM PBF.
 *
 *   npm run extract -- <region.osm.pbf | https://…/region.osm.pbf> [--out data]
 *                      [--boundaries other.osm.pbf] [--no-admin] [--download] [--keep-input] [--max-per-domain 200]
 *
 * A URL is streamed (see stream.ts): up to three passes over the download, keeping only small
 * filtered files, so even the planet needs no disk for the input. --download instead saves
 * the file to <out>/download.osm.pbf (one download, needs disk), deleted unless --keep-input.
 *
 * Writes:
 *   data/tags.ndjson   one row per (object, tag, ;-separated part) with syntax issues
 *   data/urls.txt      unique normalized URLs to check over HTTP (sampled per domain)
 *   data/sampled-out.txt URLs left out because their domain has more than --max-per-domain
 *   data/admin.parquet country / region / city per object (see scripts/admin.ts)
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { OSMIUM_FILTERS, analyzeValue, isUrlKey } from "../src/shared/url";
import { parseOplLine } from "../src/shared/opl";
import { ADMIN_FILTERS, assignAdmin } from "./admin";
import { OSM_COMPARE_KEYS } from "../src/shared/compare";
import { sampleByDomain } from "../src/shared/sample";
import { streamFilter } from "./stream";

const args = process.argv.slice(2);
const input = args.find((a: string, i: number) => !a.startsWith("--") && !["--out", "--boundaries", "--max-per-domain"].includes(args[i - 1]));
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? args[outIdx + 1] : "data";
const bIdx = args.indexOf("--boundaries");
const boundarySource = bIdx >= 0 ? args[bIdx + 1] : undefined;
const skipAdmin = args.includes("--no-admin");
const keepInput = args.includes("--keep-input");
const download = args.includes("--download") || keepInput;
// Domains with thousands of links (heritage registers, store locators) are sampled rather than
// crawled exhaustively; 0 disables sampling.
const mpdIdx = args.indexOf("--max-per-domain");
const maxPerDomain = mpdIdx >= 0 ? Number(args[mpdIdx + 1]) : 200;
if (!input) {
  console.error("usage: npm run extract -- <input.osm.pbf | url> [--out data] [--boundaries other.osm.pbf] [--no-admin] [--download] [--keep-input] [--max-per-domain 200]");
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

function run(cmd: string, argv: string[]) {
  console.error(`$ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status}`);
}

// One pass over the (possibly huge, possibly streamed) input keeps URL-tagged objects AND
// admin boundaries; everything after works on that small file.
const combined = join(outDir, "combined.osm.pbf");
const filtered = join(outDir, "filtered.osm.pbf");
const located = join(outDir, "located.osm.pbf");
const filters = [...OSMIUM_FILTERS, ...(skipAdmin || boundarySource ? [] : ADMIN_FILTERS)];
const isUrl = /^https?:\/\//.test(input);
if (isUrl && !download) {
  // Default for URLs: stream it (up to 3 passes), never storing the full file. See stream.ts.
  await streamFilter(input, filters, combined, outDir);
} else {
  // Local file, or --download: tags-filter reads the file twice, so a URL is saved first.
  let source = input;
  if (isUrl) {
    source = join(outDir, "download.osm.pbf");
    run("curl", ["-fL", "--progress-bar", "-o", source, input]);
  }
  try {
    run("osmium", ["tags-filter", source, ...filters, "-o", combined, "--overwrite", "--progress"]);
  } finally {
    if (isUrl && !keepInput) rmSync(source, { force: true });
  }
}
run("osmium", ["tags-filter", combined, ...OSMIUM_FILTERS, "-o", filtered, "--overwrite"]);
run("osmium", ["add-locations-to-ways", filtered, "-o", located, "--overwrite", "--ignore-missing-nodes"]);

const tagsOut = createWriteStream(join(outDir, "tags.ndjson"));
const urls = new Set<string>();
const stats = { objects: 0, tags: 0, parts: 0, issues: {} as Record<string, number> };

const cat = spawn("osmium", ["cat", located, "-f", "opl,add_metadata=false,locations_on_ways=true"], { stdio: ["ignore", "pipe", "inherit"] });
const rl = createInterface({ input: cat.stdout, crlfDelay: Infinity });

// Way centers, used to place relations (which have no location of their own). OPL lists
// all ways before relations, so the map is complete by the time relations arrive.
const wayCenters = new Map<number, [number, number]>();

for await (const line of rl) {
  const obj = parseOplLine(line);
  if (!obj) continue;
  if (obj.type === "way" && obj.lon !== null && obj.lat !== null) wayCenters.set(obj.id, [obj.lon, obj.lat]);
  if (obj.type === "relation" && obj.members) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const m of obj.members) {
      const c = m.type === "way" ? wayCenters.get(m.ref) : undefined;
      if (!c) continue;
      minX = Math.min(minX, c[0]); maxX = Math.max(maxX, c[0]);
      minY = Math.min(minY, c[1]); maxY = Math.max(maxY, c[1]);
    }
    if (minX !== Infinity) {
      obj.lon = Math.round(((minX + maxX) / 2) * 1e7) / 1e7;
      obj.lat = Math.round(((minY + maxY) / 2) * 1e7) / 1e7;
    }
  }
  const keys = Object.keys(obj.tags).filter(isUrlKey);
  if (!keys.length) continue;
  stats.objects++;
  // Tags compared against the website's structured data (phone, hours, address).
  const compareTags = Object.fromEntries(OSM_COMPARE_KEYS.filter((k) => k in obj.tags).map((k) => [k, obj.tags[k]]));
  const osmTags = Object.keys(compareTags).length ? JSON.stringify(compareTags) : null;
  for (const key of keys) {
    const value = obj.tags[key];
    stats.tags++;
    for (const p of analyzeValue(value)) {
      stats.parts++;
      for (const i of p.issues) stats.issues[i] = (stats.issues[i] ?? 0) + 1;
      if (p.url) urls.add(p.url);
      const row = {
        osm_type: obj.type,
        osm_id: obj.id,
        name: obj.tags.name ?? obj.tags.brand ?? null,
        key,
        value,
        part: p.part,
        part_value: p.partValue,
        url: p.url,
        issues: p.issues.join(",") || null,
        lon: obj.lon,
        lat: obj.lat,
        osm_tags: osmTags,
      };
      if (!tagsOut.write(JSON.stringify(row) + "\n")) await new Promise((r) => tagsOut.once("drain", r));
    }
  }
}
await new Promise<void>((r) => tagsOut.end(r));

const { keep, sampledOut, domains } = sampleByDomain(urls, maxPerDomain);
const writeLines = async (path: string, lines: Iterable<string>) => {
  const w = createWriteStream(path);
  for (const l of lines) if (!w.write(l + "\n")) await new Promise((r) => w.once("drain", r));
  await new Promise<void>((r) => w.end(r));
};
await writeLines(join(outDir, "sampled-out.txt"), sampledOut);
if (domains.size) {
  const top = [...domains].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([d, n]) => `${d} (${n})`);
  console.error(`sampled ${domains.size} domains to ${maxPerDomain} URLs each, leaving out ${sampledOut.size}: ${top.join(", ")}`);
}

const urlsOut = createWriteStream(join(outDir, "urls.txt"));
for (const u of keep) {
  if (!urlsOut.write(u + "\n")) await new Promise((r) => urlsOut.once("drain", r));
}
await new Promise<void>((r) => urlsOut.end(r));

console.error(JSON.stringify({ ...stats, unique_urls: urls.size, to_check: keep.length, sampled_out: sampledOut.size }, null, 2));

if (!skipAdmin) await assignAdmin(boundarySource ?? combined, outDir);
