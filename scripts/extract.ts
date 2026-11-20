/**
 * Extract URL-ish tags from an OSM PBF.
 *
 *   npm run extract -- <region.osm.pbf | https://…/region.osm.pbf> [--out data]
 *                      [--boundaries other.osm.pbf] [--no-admin] [--keep-input]
 *
 * A URL is downloaded to <out>/download.osm.pbf, filtered once, then deleted (unless
 * --keep-input). osmium can't filter from a pipe without dropping way/relation geometry.
 *
 * Writes:
 *   data/tags.ndjson   one row per (object, tag, ;-separated part) with syntax issues
 *   data/urls.txt      unique normalized URLs to check over HTTP
 *   data/admin.parquet country / region / city per object (see scripts/admin.ts)
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { OSMIUM_FILTERS, analyzeValue, isUrlKey } from "../src/shared/url";
import { parseOplLine } from "../src/shared/opl";
import { ADMIN_FILTERS, assignAdmin } from "./admin";

const args = process.argv.slice(2);
const input = args.find((a: string, i: number) => !a.startsWith("--") && !["--out", "--boundaries"].includes(args[i - 1]));
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? args[outIdx + 1] : "data";
const bIdx = args.indexOf("--boundaries");
const boundarySource = bIdx >= 0 ? args[bIdx + 1] : undefined;
const skipAdmin = args.includes("--no-admin");
const keepInput = args.includes("--keep-input");
if (!input) {
  console.error("usage: npm run extract -- <input.osm.pbf | url> [--out data] [--boundaries other.osm.pbf] [--no-admin] [--keep-input]");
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
// tags-filter reads its input twice (to pull in nodes/ways referenced by matches), so it
// can't consume a pipe; a URL is downloaded to a temp file that's deleted afterwards.
let source = input;
const downloaded = /^https?:\/\//.test(input);
if (downloaded) {
  source = join(outDir, "download.osm.pbf");
  run("curl", ["-fL", "--progress-bar", "-o", source, input]);
}
try {
  run("osmium", ["tags-filter", source, ...filters, "-o", combined, "--overwrite", "--progress"]);
} finally {
  if (downloaded && !keepInput) rmSync(source, { force: true });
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
      };
      if (!tagsOut.write(JSON.stringify(row) + "\n")) await new Promise((r) => tagsOut.once("drain", r));
    }
  }
}
await new Promise<void>((r) => tagsOut.end(r));

const urlsOut = createWriteStream(join(outDir, "urls.txt"));
for (const u of urls) {
  if (!urlsOut.write(u + "\n")) await new Promise((r) => urlsOut.once("drain", r));
}
await new Promise<void>((r) => urlsOut.end(r));

console.error(JSON.stringify({ ...stats, unique_urls: urls.size }, null, 2));

if (!skipAdmin) assignAdmin(boundarySource ?? combined, outDir);
