/**
 * Assign country / region / city to every extracted object by point-in-polygon against
 * OSM administrative boundaries.
 *
 *   npm run admin -- <boundaries-source.osm.pbf | url> [--out data]
 *
 * Levels used: admin_level=2 (country), 4 (region: state/province), 8 (city/municipality).
 * Cities that aren't level 8 — German kreisfreie Städte (6), Berlin/Hamburg (4), etc. — are
 * found via a level 4–7 boundary tagged place / border_type / <cc>:place = city|town.
 * See https://wiki.openstreetmap.org/wiki/Tag:boundary%3Dadministrative#admin_level
 *
 * A regional extract usually lacks complete country polygons; in that case the country
 * code falls back to the prefix of the region's ISO3166-2 code (e.g. US-DE -> US).
 * Pass the planet (or any file with complete boundaries) as the source to avoid gaps.
 *
 * Writes data/admin.parquet: osm_type, osm_id, country_code, country_name, region, city.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { streamFilter } from "./stream";

function run(cmd: string, argv: string[]) {
  console.error(`$ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status}`);
}

export const ADMIN_FILTERS = ["r/admin_level=2,4,5,6,7,8", "w/admin_level=2,4,5,6,7,8"];

export async function assignAdmin(source: string, outDir: string) {
  const tags = join(outDir, "tags.ndjson");
  if (!existsSync(tags)) throw new Error(`${tags} not found — run extract first`);

  const pbf = join(outDir, "boundaries.osm.pbf");
  const geojson = join(outDir, "boundaries.geojsonseq");
  const out = join(outDir, "admin.parquet");

  // admin_level alone is a tight prefilter; boundary=administrative is checked in SQL.
  if (/^https?:\/\//.test(source)) await streamFilter(source, ADMIN_FILTERS, pbf, outDir);
  else run("osmium", ["tags-filter", source, ...ADMIN_FILTERS, "-o", pbf, "--overwrite"]);
  run("osmium", [
    "export", pbf, "-f", "geojsonseq", "-x", "print_record_separator=false",
    "--geometry-types=polygon", "-o", geojson, "--overwrite",
  ]);

  const sql = `
INSTALL spatial; LOAD spatial;

CREATE TEMP TABLE b AS
SELECT
  TRY_CAST(properties->>'admin_level' AS INTEGER) AS lvl,
  properties->>'name' AS name,
  upper(coalesce(properties->>'ISO3166-1:alpha2', properties->>'ISO3166-1')) AS iso1,
  upper(properties->>'ISO3166-2') AS iso2,
  -- place=city, border_type=town, de:place=city, ...
  regexp_matches(properties::VARCHAR, '"(place|border_type|[a-z_]+:place)":"(city|town)"') AS is_city,
  -- ~10 m tolerance: drastically cuts vertices on coastlines without visible border error.
  ST_SimplifyPreserveTopology(ST_GeomFromGeoJSON(geometry::VARCHAR), 0.0001) AS geom
FROM read_json('${geojson}', format='newline_delimited', columns={geometry: 'JSON', properties: 'JSON'})
WHERE properties->>'boundary' = 'administrative' AND properties->>'admin_level' IN ('2', '4', '5', '6', '7', '8');

CREATE TEMP TABLE b2 AS SELECT *, ST_Area(geom) AS area FROM b WHERE geom IS NOT NULL AND NOT ST_IsEmpty(geom);

CREATE TEMP TABLE p AS
SELECT DISTINCT osm_type, osm_id, lon, lat
FROM read_json('${tags}', format='newline_delimited', columns={osm_type: 'VARCHAR', osm_id: 'BIGINT', lon: 'DOUBLE', lat: 'DOUBLE'})
WHERE lon IS NOT NULL;

CREATE TEMP TABLE m AS
SELECT p.osm_type, p.osm_id, b2.lvl, b2.name, b2.iso1, b2.iso2, b2.is_city, b2.area
FROM p JOIN b2 ON ST_Intersects(b2.geom, ST_Point(p.lon, p.lat));

-- Where boundaries of one level overlap (disputed areas, enclaves), keep the smallest.
COPY (
  SELECT osm_type, osm_id,
    coalesce(
      arg_min(iso1, area) FILTER (WHERE lvl = 2),
      split_part(arg_min(iso2, area) FILTER (WHERE lvl = 4 AND iso2 IS NOT NULL), '-', 1)
    ) AS country_code,
    arg_min(name, area) FILTER (WHERE lvl = 2) AS country_name,
    arg_min(name, area) FILTER (WHERE lvl = 4) AS region,
    coalesce(
      arg_min(name, area) FILTER (WHERE lvl = 8),
      arg_min(name, area) FILTER (WHERE lvl BETWEEN 4 AND 7 AND is_city)
    ) AS city
  FROM m
  GROUP BY osm_type, osm_id
) TO '${out}' (FORMAT parquet, COMPRESSION zstd);

SELECT count(*) AS objects_placed, count(country_code) AS with_country, count(region) AS with_region, count(city) AS with_city
FROM '${out}';
`;
  const r = spawnSync("duckdb", [":memory:", "-c", sql], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`duckdb exited with ${r.status}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const src = args.find((a: string, i: number) => !a.startsWith("--") && args[i - 1] !== "--out");
  const outIdx = args.indexOf("--out");
  if (!src) {
    console.error("usage: npm run admin -- <boundaries-source.osm.pbf> [--out data]");
    process.exit(1);
  }
  await assignAdmin(src, outIdx >= 0 ? args[outIdx + 1] : "data");
}
