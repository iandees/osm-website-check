/**
 * Extract URL-ish tags from an OSM PBF.
 *
 *   npm run extract -- path/to/region.osm.pbf [--out data]
 *
 * Writes:
 *   data/tags.ndjson  one row per (object, tag, ;-separated part) with syntax issues
 *   data/urls.txt     unique normalized URLs to check over HTTP
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { OSMIUM_FILTERS, analyzeValue, isUrlKey } from "../src/shared/url";
import { parseOplLine } from "../src/shared/opl";

const args = process.argv.slice(2);
const input = args.find((a: string) => !a.startsWith("--"));
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? args[outIdx + 1] : "data";
if (!input) {
  console.error("usage: npm run extract -- <input.osm.pbf> [--out data]");
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });

function run(cmd: string, argv: string[]) {
  console.error(`$ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status}`);
}

const filtered = join(outDir, "filtered.osm.pbf");
const located = join(outDir, "located.osm.pbf");
run("osmium", ["tags-filter", input, ...OSMIUM_FILTERS, "-o", filtered, "--overwrite", "--progress"]);
run("osmium", ["add-locations-to-ways", filtered, "-o", located, "--overwrite", "--ignore-missing-nodes", "--progress"]);

const tagsOut = createWriteStream(join(outDir, "tags.ndjson"));
const urls = new Set<string>();
const stats = { objects: 0, tags: 0, parts: 0, issues: {} as Record<string, number> };

const cat = spawn("osmium", ["cat", located, "-f", "opl,add_metadata=false"], { stdio: ["ignore", "pipe", "inherit"] });
const rl = createInterface({ input: cat.stdout, crlfDelay: Infinity });

for await (const line of rl) {
  const obj = parseOplLine(line);
  if (!obj) continue;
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
