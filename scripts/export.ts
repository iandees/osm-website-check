/**
 * Download check results from the Worker, join them to the extracted tags, and build
 * the dashboard's parquet file.
 *
 *   WORKER_URL=... API_TOKEN=... npm run export -- [--out data] [--no-upload] [--skip-download] [--local]
 *
 * Writes data/results.ndjson and data/report.parquet, then uploads the parquet to R2.
 */
import { spawnSync } from "node:child_process";
import { createWriteStream, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? args[outIdx + 1] : "data";
const upload = !args.includes("--no-upload");
const skipDownload = args.includes("--skip-download");
const localR2 = args.includes("--local"); // upload to wrangler dev's local R2 instead of production

const resultsPath = join(outDir, "results.ndjson");
const tagsPath = join(outDir, "tags.ndjson");
const reportPath = join(outDir, "report.parquet");
const adminPath = join(outDir, "admin.parquet");

if (!existsSync(tagsPath)) {
  console.error(`${tagsPath} not found — run \`npm run extract\` first`);
  process.exit(1);
}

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
    const res = await fetch(`${WORKER_URL}/api/results?limit=5000&after=${encodeURIComponent(after)}`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    if (!res.ok) throw new Error(`results fetch failed: ${res.status} ${await res.text()}`);
    const j = (await res.json()) as { results: object[]; next: string | null };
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

const sql = `
CREATE TEMP TABLE t AS SELECT * FROM read_json('${tagsPath}', format='newline_delimited', columns={
  osm_type: 'VARCHAR', osm_id: 'BIGINT', name: 'VARCHAR', key: 'VARCHAR', value: 'VARCHAR', part: 'INTEGER',
  part_value: 'VARCHAR', url: 'VARCHAR', issues: 'VARCHAR', lon: 'DOUBLE', lat: 'DOUBLE'});

CREATE TEMP TABLE r AS SELECT * FROM read_json('${resultsPath}', format='newline_delimited', columns={
  url: 'VARCHAR', checked_at: 'VARCHAR', verdict: 'VARCHAR', detail: 'VARCHAR', http_status: 'INTEGER',
  final_url: 'VARCHAR', final_domain: 'VARCHAR', redirect_count: 'INTEGER', chain: 'VARCHAR', https_ok: 'INTEGER',
  https_final_url: 'VARCHAR', suggested_url: 'VARCHAR', title: 'VARCHAR', nameservers: 'VARCHAR'});

${existsSync(adminPath)
  ? `CREATE TEMP TABLE a AS SELECT * FROM '${adminPath}';`
  : `CREATE TEMP TABLE a (osm_type VARCHAR, osm_id BIGINT, country_code VARCHAR, country_name VARCHAR, region VARCHAR, city VARCHAR);`}

CREATE TEMP TABLE j AS
SELECT t.*, a.country_code, a.country_name, a.region, a.city, r.* EXCLUDE (url),
  CASE
    WHEN t.url IS NULL THEN coalesce(split_part(t.issues, ',', 1), 'invalid')
    WHEN r.verdict IS NULL THEN CASE WHEN t.issues LIKE '%missing_scheme%' THEN 'missing_scheme' ELSE 'unchecked' END
    WHEN r.verdict NOT IN ('ok', 'redirect') THEN r.verdict
    WHEN r.https_ok = 1 AND t.url LIKE 'http://%' THEN 'https_available'
    WHEN t.issues LIKE '%missing_scheme%' THEN 'missing_scheme'
    WHEN r.suggested_url IS NOT NULL THEN 'redirect'
    ELSE 'ok'
  END AS problem
FROM t LEFT JOIN r USING (url) LEFT JOIN a USING (osm_type, osm_id);

COPY (
  SELECT * EXCLUDE (suggested_url),
    CASE
      WHEN problem IN ('empty', 'unparseable', 'bad_scheme', 'email', 'invalid_host', 'spam', 'parked', 'dns_dead') THEN 'error'
      WHEN problem IN ('http_error', 'tls_error', 'connect_error', 'timeout', 'redirect_error', 'offsite_redirect') THEN 'warning'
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
  FROM j
  -- Geographic sort lets DuckDB-WASM skip row groups when the dashboard filters by place.
  ORDER BY country_code, region, city, severity, problem, final_domain, osm_type, osm_id
) TO '${reportPath}' (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 50000);

SELECT severity, problem, count(*) AS n FROM '${reportPath}' GROUP BY ALL ORDER BY severity, n DESC;
`;

const duck = spawnSync("duckdb", [":memory:", "-c", sql], { stdio: "inherit", env: { ...process.env, AI_AGENT: "" } });
if (duck.status !== 0) process.exit(duck.status ?? 1);

if (upload) {
  const r = spawnSync(
    "npx",
    ["wrangler", "r2", "object", "put", "osm-website-checker/report.parquet", "--file", reportPath, localR2 ? "--local" : "--remote", "--content-type", "application/vnd.apache.parquet"],
    { stdio: "inherit" },
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
}
