# OSM Website Checker

Finds broken, hijacked, parked, and upgradeable `website`-style tags in OpenStreetMap.

- **Local:** extracts URL tags from a `.osm.pbf` with osmium, validates syntax, and dedupes URLs. Each object is also placed in a country, region and city using OSM admin boundaries.
- **Cloudflare Worker:** checks each URL from Cloudflare's network (not your IP) via a Queue, and stores results in D1.
- **Dashboard:** a static page on the same Worker that queries a Parquet report in R2 using DuckDB-WASM.
  - Drill down by country, region and city. The filter state lives in the URL hash, so a view can be shared.
  - Export the obvious fixes as a JOSM-ready `.osm` file.

```
region.osm.pbf ──extract──▶ data/tags.ndjson + data/urls.txt
                                    │ enqueue (POST /api/enqueue)
                                    ▼
                    Queue ──▶ Worker consumer ──fetch──▶ the web
                                    │
                                    ▼
                                    D1 ──export (GET /api/results)──▶ DuckDB join ──▶ report.parquet ──▶ R2 ──▶ dashboard
```

## What gets checked

Each tag value is split on `;` and every part is checked.

**Syntax checks (local):**
- `empty`, `unparseable`, `bad_scheme` (e.g. `http//`, `htp://`, `tel:`), `email`
- `invalid_host` (no valid public suffix), `ip_host`
- `whitespace`, `missing_scheme`, `multiple_values`, `social_media`

**HTTP checks (Worker), per unique URL:**
- DNS over HTTPS to `cloudflare-dns.com` for NXDOMAIN and missing addresses, plus the domain's NS records to spot parking nameservers.
- Follows redirects manually, up to 10 hops, including `<meta http-equiv=refresh>`. Records the full redirect chain.
- For `http://` URLs, also tries `https://` and suggests the upgrade if it reaches the same site.
- Reads at most 128 KB of the final page, looking for parking or for-sale pages and gambling/pharma spam (typical of expired domains that were re-registered).

| verdict | meaning |
|---|---|
| `spam`, `parked`, `dns_dead` | errors: the link should almost certainly be removed or replaced |
| `http_error`, `tls_error`, `connect_error`, `timeout`, `redirect_error`, `offsite_redirect` | warnings: worth a human look |
| `https_available`, `missing_scheme`, `redirect` | fixable: `suggested_value` changes only scheme/host, never the path |
| `blocked` | 401/403/429/bot challenge: **inconclusive**, not evidence the link is broken |

Heuristic lists live in `src/worker/detect.ts`. Extend them when the dashboard shows false negatives.

## Setup (one-time)

```sh
npm install
npx wrangler d1 create osm-website-checker          # paste database_id into wrangler.jsonc
npx wrangler r2 bucket create osm-website-checker
npx wrangler queues create osm-website-checks
npx wrangler queues create osm-website-checks-dlq
npm run migrate
npx wrangler secret put API_TOKEN                    # any long random string
npm run deploy
```

Then set `USER_AGENT` in `wrangler.jsonc` to point at your deployed `/about.html`, and redeploy. Site operators who see the bot in their logs can then find out what it is.

## Running

```sh
export WORKER_URL=https://osm-website-checker.<subdomain>.workers.dev
export API_TOKEN=...

npm run extract -- https://download.geofabrik.de/north-america/us/delaware/delaware-latest.osm.pbf
npm run enqueue                                     # re-runnable; skips URLs checked in last RECHECK_DAYS
npx wrangler queues info osm-website-checks         # watch the backlog drain
npm run export                                      # builds data/report.parquet and uploads to R2
```

`extract` takes a local file or a URL. A URL is downloaded to `data/download.osm.pbf`, filtered once, and then deleted (pass `--keep-input` to keep it). True piping isn't possible: `osmium tags-filter` reads its input twice to collect the nodes and ways that matching objects reference.

### Places (country / region / city)

`extract` also builds polygons from `boundary=administrative` relations in the same file. It then places every object with a point-in-polygon join (DuckDB spatial) and writes `data/admin.parquet`.

| Column | Boundary used |
|---|---|
| country | `admin_level=2` |
| region | `admin_level=4` (state / province) |
| city | `admin_level=8` (municipality) |

These levels mean slightly different things in different countries; see the [admin_level table](https://wiki.openstreetmap.org/wiki/Tag:boundary%3Dadministrative#admin_level).

A regional extract usually lacks the complete country polygon. In that case the country code falls back to the region's `ISO3166-2` prefix (e.g. `US-DE` → `US`). To use boundaries from a different file, pass `--boundaries other.osm.pbf`. Run `npm run admin -- <pbf>` to redo just this step.

### Fixing in JOSM

The dashboard's **Fix in JOSM** panel builds an `.osm` file for everything matching the current filters. You choose which fixes to include: `https_available`, `missing_scheme`, and optionally `redirect`.

1. It fetches the current version of each object from the OSM API. Ways come with their nodes, so JOSM loads them as complete objects.
2. It applies a fix only if the tag still has the exact value the report saw.
3. It marks changed objects `action="modify"`.

Open the file in JOSM, review it, and upload. Large batches fall under the [Automated Edits code of conduct](https://wiki.openstreetmap.org/wiki/Automated_Edits_code_of_conduct). The panel refuses more than 5,000 objects at a time; narrow the filters by place.

Useful enqueue flags:
- `--limit N` for a trial run.
- `--max-per-domain N` to sample big chains instead of hitting every store page.
- `--force` to re-check URLs regardless of when they were last checked.

To debug one URL without storing it:
`curl -H "authorization: Bearer $API_TOKEN" "$WORKER_URL/api/check?url=http%3A%2F%2Fexample.com"`

### Going to planet

- Use `planet-latest.osm.pbf`. `osmium tags-filter` drops the file to a small fraction of the planet before anything else runs. Expect a few million unique URLs.
- Throughput is set by the queue consumer's `max_concurrency` (start at 10) × 3 URLs in flight per invocation. Raise it gradually and watch the `blocked` and `timeout` rates.
- `wrangler r2 object put` tops out around 300 MB. If the planet report is bigger, upload it with an S3-compatible client (rclone or the aws CLI) against R2.

### Local development

```sh
echo "API_TOKEN=devtoken" > .dev.vars
npx wrangler d1 migrations apply osm-website-checker --local
npm run dev
WORKER_URL=http://localhost:8787 API_TOKEN=devtoken npm run export -- --local
```

Note that `wrangler dev` fetches from **your own IP**. Keep local testing to a handful of URLs.

## Caveats

- Workers can't fetch bare-IP URLs, and unusual ports are skipped.
- Certificate failures come back from workerd as an opaque "internal error". On `https://` URLs these are classified as `tls_error`, and the raw message is kept in `detail`.
- Sites behind aggressive bot protection, including Cloudflare's own, will show as `blocked`. That's expected for an honestly identified bot.
