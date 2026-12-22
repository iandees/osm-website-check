/**
 * Download check results from the Worker, join them to the extracted tags of every region,
 * and build the dashboard's parquet file.
 *
 *   WORKER_URL=... API_TOKEN=... npm run export -- [region dirs…] [--out data] [--no-upload] [--skip-download] [--local]
 *
 * Regions are directories made by `npm run extract -- … --out data/<region>`. With no region
 * dirs given, every data/<dir> containing a tags.ndjson is included. Objects that appear in
 * more than one (overlapping) extract are kept once.
 *
 * Writes data/results.ndjson, data/report.parquet and data/report-meta.json, then uploads both report files to R2.
 */
import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createInterface } from "node:readline";
import { compareWithOsm } from "../src/shared/compare";
import { join } from "node:path";

const args: string[] = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? args[outIdx + 1] : "data";
const upload = !args.includes("--no-upload");
const skipDownload = args.includes("--skip-download");
const localR2 = args.includes("--local"); // upload to wrangler dev's local R2 instead of production

const resultsPath = join(outDir, "results.ndjson");
const reportPath = join(outDir, "report.parquet");
const metaPath = join(outDir, "report-meta.json");
const indexPath = join(outDir, "report-index.parquet");
const searchPath = join(outDir, "report-search.parquet");
const rowsPath = join(outDir, "report-rows.bin");
const rowsJsonPath = join(outDir, "report-rows.ndjson");
/** Rows per gzip block in report-rows.bin. */
const BLOCK_SIZE = 1000;

const named = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--out");
const regionDirs: string[] = named.length
  ? named
  : readdirSync(outDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(outDir, d.name, "tags.ndjson")))
      .map((d) => join(outDir, d.name));
const tagFiles = regionDirs.map((d) => join(d, "tags.ndjson")).filter((f) => existsSync(f));
const adminFiles = regionDirs.map((d) => join(d, "admin.parquet")).filter((f) => existsSync(f));
const sampledFiles = regionDirs.map((d) => join(d, "sampled-out.txt")).filter((f) => existsSync(f) && statSync(f).size > 0);
if (!tagFiles.length) {
  console.error(`no region dirs with tags.ndjson under ${outDir} — run \`npm run extract -- <pbf> --out ${outDir}/<region>\` first`);
  process.exit(1);
}
console.error(`regions: ${regionDirs.join(", ")}`);
const sqlList = (files: string[]) => `[${files.map((f) => `'${f.replace(/'/g, "''")}'`).join(", ")}]`;

if (!skipDownload) {
  const { WORKER_URL, API_TOKEN } = process.env;
  if (!WORKER_URL || !API_TOKEN) {
    console.error("set WORKER_URL and API_TOKEN (or pass --skip-download)");
    process.exit(1);
  }
  const out = createWriteStream(resultsPath);
  let after = "";
  let total = 0;
  for (;;) {
    // A page can fail transiently (D1 hiccup, deploy), so retry with backoff before giving up.
    let j: { results: object[]; next: string | null } | undefined;
    for (let attempt = 1; !j; attempt++) {
      try {
        const res = await fetch(`${WORKER_URL}/api/results?limit=5000&after=${encodeURIComponent(after)}`, {
          headers: { authorization: `Bearer ${API_TOKEN}` },
        });
        if (!res.ok) throw new Error(`results fetch failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
        j = (await res.json()) as { results: object[]; next: string | null };
      } catch (e) {
        if (attempt >= 5) throw e;
        console.error(`\n${(e as Error).message}; retrying (${attempt}/5)`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    for (const r of j.results) out.write(JSON.stringify(r) + "\n");
    total += j.results.length;
    process.stderr.write(`\r${total} results downloaded`);
    if (!j.next) break;
    after = j.next;
  }
  await new Promise<void>((r) => out.end(r));
  process.stderr.write("\n");
}
if (!existsSync(resultsPath)) writeFileSync(resultsPath, "");

const dbPath = join(outDir, "export.duckdb");
const sdPath = join(outDir, "structured-rows.ndjson");
const comparePath = join(outDir, "compare.ndjson");
rmSync(dbPath, { force: true });

function duck(sql: string) {
  const r = spawnSync("duckdb", [dbPath, "-c", sql], { stdio: "inherit", env: { ...process.env, AI_AGENT: "" } });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

// ---- Stage 1: join tags, results and places ----
duck(`
-- Overlapping extracts contain the same objects; keep one row per (object, tag, part).
CREATE TABLE t AS SELECT * EXCLUDE (filename) FROM read_json(${sqlList(tagFiles)}, format='newline_delimited', filename=true, columns={
  osm_type: 'VARCHAR', osm_id: 'BIGINT', name: 'VARCHAR', key: 'VARCHAR', value: 'VARCHAR', part: 'INTEGER',
  part_value: 'VARCHAR', url: 'VARCHAR', issues: 'VARCHAR', lon: 'DOUBLE', lat: 'DOUBLE', osm_tags: 'VARCHAR'})
QUALIFY row_number() OVER (PARTITION BY osm_type, osm_id, key, part ORDER BY filename) = 1;

CREATE TABLE r AS SELECT * FROM read_json('${resultsPath}', format='newline_delimited', columns={
  url: 'VARCHAR', checked_at: 'VARCHAR', verdict: 'VARCHAR', detail: 'VARCHAR', http_status: 'INTEGER',
  final_url: 'VARCHAR', final_domain: 'VARCHAR', redirect_count: 'INTEGER', chain: 'VARCHAR', https_ok: 'INTEGER',
  https_final_url: 'VARCHAR', suggested_url: 'VARCHAR', title: 'VARCHAR', nameservers: 'VARCHAR', structured: 'VARCHAR'});

${adminFiles.length
  ? `-- An object near an extract's edge may be placed by several regions; prefer the most complete placement.
CREATE TABLE a AS SELECT * FROM read_parquet(${sqlList(adminFiles)})
QUALIFY row_number() OVER (PARTITION BY osm_type, osm_id
  ORDER BY (country_name IS NOT NULL)::INT + (region IS NOT NULL)::INT + (city IS NOT NULL)::INT DESC) = 1;`
  : `CREATE TABLE a (osm_type VARCHAR, osm_id BIGINT, country_code VARCHAR, country_name VARCHAR, region VARCHAR, city VARCHAR);`}

${sampledFiles.length
  ? `CREATE TABLE s AS SELECT DISTINCT column0 AS url FROM read_csv(${sqlList(sampledFiles)}, header=false, delim='\\t', quote='', escape='', columns={column0: 'VARCHAR'});`
  : `CREATE TABLE s (url VARCHAR);`}

CREATE TABLE j AS
SELECT t.*, a.country_code, a.country_name, a.region, a.city, r.* EXCLUDE (url),
  CASE
    WHEN t.url IS NULL THEN coalesce(split_part(t.issues, ',', 1), 'invalid')
    -- A real result always wins; only URLs never checked are reported as sampled out.
    WHEN r.verdict IS NULL AND t.url IN (SELECT url FROM s) THEN 'not_sampled'
    WHEN r.verdict IS NULL THEN CASE WHEN t.issues LIKE '%missing_scheme%' THEN 'missing_scheme' ELSE 'unchecked' END
    WHEN r.verdict NOT IN ('ok', 'redirect') THEN r.verdict
    WHEN r.https_ok = 1 AND t.url LIKE 'http://%' THEN 'https_available'
    WHEN t.issues LIKE '%missing_scheme%' THEN 'missing_scheme'
    WHEN r.suggested_url IS NOT NULL THEN 'redirect'
    ELSE 'ok'
  END AS problem
FROM t LEFT JOIN r USING (url) LEFT JOIN a USING (osm_type, osm_id);

COPY (SELECT osm_type, osm_id, key, part, lat, lon, osm_tags, country_code, structured FROM j WHERE structured IS NOT NULL)
TO '${sdPath}' (FORMAT json);
`);

// ---- Stage 2: compare website structured data with OSM tags ----
{
  const out = createWriteStream(comparePath);
  const rl = createInterface({ input: createReadStream(sdPath), crlfDelay: Infinity });
  let n = 0;
  for await (const line of rl) {
    if (!line) continue;
    const row = JSON.parse(line);
    const c = compareWithOsm(row.key, row.osm_tags ? JSON.parse(row.osm_tags) : {}, row.lat, row.lon, JSON.parse(row.structured), row.country_code);
    if (!c) continue;
    const rec = {
      osm_type: row.osm_type, osm_id: row.osm_id, key: row.key, part: row.part,
      data_findings: c.findings.join(",") || null,
      data_suggestions: Object.keys(c.suggest).length ? JSON.stringify(c.suggest) : null,
      site_phone: c.site_phone, site_opening_hours: c.site_opening_hours, site_address: c.site_address, site_distance_m: c.site_distance_m,
    };
    if (!out.write(JSON.stringify(rec) + "\n")) await new Promise((r) => out.once("drain", r));
    n++;
  }
  await new Promise<void>((r) => out.end(r));
  console.error(`compared ${n} objects with their website's structured data`);
}

// ---- Stage 3: write the report ----
duck(`
CREATE TABLE c AS SELECT * FROM read_json('${comparePath}', format='newline_delimited', columns={
  osm_type: 'VARCHAR', osm_id: 'BIGINT', key: 'VARCHAR', part: 'INTEGER', data_findings: 'VARCHAR', data_suggestions: 'VARCHAR',
  site_phone: 'VARCHAR', site_opening_hours: 'VARCHAR', site_address: 'VARCHAR', site_distance_m: 'INTEGER'});

-- rid is the dashboard's display order, and the file is sorted by it: a page of the table
-- is a narrow rid range, so the dashboard fetches just those row groups instead of every
-- column of every row. Place columns are tiny, so filtering by place stays cheap unsorted.
COPY (SELECT row_number() OVER (
    ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 WHEN 'fixable' THEN 2 ELSE 3 END,
      problem, final_domain, osm_type, osm_id, key, part)::INTEGER AS rid, *
  FROM (
  SELECT j.* EXCLUDE (suggested_url, chain, structured, osm_tags),
    -- "301 a.com → 403 b.com": each hop's status and host, so reviewers can see why.
    CASE WHEN json_array_length(chain) > 1 THEN array_to_string(list_transform(CAST(chain AS JSON[]),
      lambda h: (h->>'status') || ' ' || regexp_extract(h->>'url', '^[a-z]+://([^/?#]+)', 1)), ' → ') END AS hops,
    c.data_findings, c.data_suggestions, c.site_phone, c.site_opening_hours, c.site_address, c.site_distance_m,
    CASE
      WHEN problem IN ('empty', 'unparseable', 'bad_scheme', 'email', 'invalid_host', 'spam', 'parked', 'dns_dead') THEN 'error'
      WHEN problem IN ('http_error', 'deep_link_dead', 'tls_error', 'connect_error', 'timeout', 'redirect_error', 'offsite_redirect') THEN 'warning'
      WHEN problem IN ('https_available', 'missing_scheme', 'redirect') THEN 'fixable'
      ELSE 'info'
    END AS severity,
    CASE WHEN problem IN ('https_available', 'missing_scheme', 'redirect') THEN
      CASE
        WHEN NOT trim(part_value) LIKE '%/' AND regexp_matches(coalesce(suggested_url, url), '^https?://[^/]+/$')
          THEN rtrim(coalesce(suggested_url, url), '/')
        ELSE coalesce(suggested_url, url)
      END
    END AS suggested_value
  FROM j LEFT JOIN c USING (osm_type, osm_id, key, part)
  ) ORDER BY rid
) TO '${reportPath}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 10000);

-- Header totals for the dashboard; count(DISTINCT url) would read the whole url column.
COPY (SELECT count(*)::INTEGER AS tags, count(DISTINCT url)::INTEGER AS urls,
    count(DISTINCT url) FILTER (WHERE verdict IS NOT NULL)::INTEGER AS checked, max(checked_at) AS last
  FROM '${reportPath}') TO '${metaPath}' (FORMAT json);

-- The dashboard's files. All are in rid order, so row n of each is rid n.
-- Index: every column the dashboard filters or counts on; small enough to download at once.
COPY (SELECT severity, problem, key, country_code, country_name, region, city, data_findings,
    suggested_value IS NOT NULL AS fixable, data_suggestions IS NOT NULL AS has_adds
  FROM '${reportPath}' ORDER BY rid) TO '${indexPath}' (FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 9);
-- Search: the text columns behind the domain and text boxes, downloaded on first use.
COPY (SELECT name, lower(regexp_extract(url, '^[a-z][a-z0-9+.-]*://([^/:?#]+)', 1)) AS host, final_domain
  FROM '${reportPath}' ORDER BY rid) TO '${searchPath}' (FORMAT parquet, COMPRESSION zstd, COMPRESSION_LEVEL 9);
-- Full rows, cut into gzip blocks below.
COPY (SELECT * EXCLUDE (nameservers) FROM '${reportPath}' ORDER BY rid) TO '${rowsJsonPath}' (FORMAT json);

SELECT severity, problem, count(*) AS n FROM '${reportPath}' GROUP BY ALL ORDER BY severity, n DESC;
SELECT unnest(string_split(data_findings, ',')) AS finding, count(*) AS n FROM '${reportPath}' WHERE data_findings IS NOT NULL GROUP BY 1 ORDER BY n DESC;
`);
rmSync(dbPath, { force: true });

// ---- Stage 4: gzip the rows in blocks of BLOCK_SIZE, so the dashboard can fetch one page's
// rows with a single Range request. Block lengths go in the meta file.
{
  const out = createWriteStream(rowsPath);
  const blocks: number[] = [];
  let lines: string[] = [];
  const flush = async () => {
    if (!lines.length) return;
    const gz = gzipSync(lines.join("\n"));
    blocks.push(gz.length);
    if (!out.write(gz)) await new Promise((r) => out.once("drain", r));
    lines = [];
  };
  for await (const line of createInterface({ input: createReadStream(rowsJsonPath), crlfDelay: Infinity })) {
    if (!line) continue;
    lines.push(line);
    if (lines.length === BLOCK_SIZE) await flush();
  }
  await flush();
  await new Promise<void>((r) => out.end(r));
  rmSync(rowsJsonPath, { force: true });
  const totals = JSON.parse(readFileSync(metaPath, "utf8"));
  writeFileSync(metaPath, JSON.stringify({ ...totals, block_size: BLOCK_SIZE, blocks }));
  console.error(`wrote ${blocks.length} row blocks (${(statSync(rowsPath).size / 1e6).toFixed(1)} MB)`);
}

if (upload) {
  for (const [key, file, type] of [
    ["report.parquet", reportPath, "application/vnd.apache.parquet"],
    ["report-index.parquet", indexPath, "application/vnd.apache.parquet"],
    ["report-search.parquet", searchPath, "application/vnd.apache.parquet"],
    ["report-rows.bin", rowsPath, "application/octet-stream"],
    // Last: it describes the block layout of the files above.
    ["report-meta.json", metaPath, "application/json"],
  ]) {
    // With AWS_ENDPOINT_URL_S3 set (R2's S3 endpoint plus a bucket-scoped key), upload with the aws CLI.
    // That also lifts wrangler's ~300 MB object limit.
    const r =
      process.env.AWS_ENDPOINT_URL_S3 && !localR2
        ? spawnSync("aws", ["s3", "cp", file, `s3://osm-website-checker/${key}`, "--content-type", type], { stdio: "inherit" })
        : spawnSync("npx", ["wrangler", "r2", "object", "put", `osm-website-checker/${key}`, "--file", file, localR2 ? "--local" : "--remote", "--content-type", type], {
            stdio: "inherit",
          });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
}
