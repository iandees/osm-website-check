# OSM Website Checker

Finds broken, hijacked, parked, and upgradeable `website`-style tags in OpenStreetMap.

- **Local:** extracts URL tags from a `.osm.pbf` with osmium, validates syntax, and dedupes URLs. Each object is also placed in a country, region and city using OSM admin boundaries.
- **Cloudflare Worker:** checks each URL from Cloudflare's network (not your IP) via a Queue, and stores results in D1.
- **Dashboard:** a static page on the same Worker, using DuckDB-WASM. The export writes the files it reads to R2:
  - `report-index.parquet` (~3 MB): the filter and count columns. Downloaded once and queried in memory.
  - `report-search.parquet`: names and domains. Downloaded the first time a search box is used.
  - `report-rows.bin`: full rows as gzip blocks of 1,000. A page fetches its blocks by Range. Block lengths are in `report-meta.json`.
  - `report.parquet`: the full report, for your own analysis.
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
- Follows redirects manually, up to 10 hops, including `<meta http-equiv=refresh>`. Cookies set along the way are sent back, so cookie handshakes aren't mistaken for loops. Records the full redirect chain; the report's `hops` column summarizes it (`301 a.com → 403 b.com`).
- For `http://` URLs, also tries `https://` and suggests the upgrade if it reaches the same site.
- Reads at most 512 KB of the final page, looking for parking or for-sale pages and gambling/pharma spam (typical of expired domains that were re-registered).
  - `parked` needs page or redirect evidence: a domain marketplace (HugeDomains, Atom, Sedo, …) anywhere in the redirect chain, even when its lander serves a bot challenge, or for-sale text in the page's visible text. A parking nameserver is only noted in `detail`, because registrars use the same nameservers for working sites.
  - `spam` needs at least two distinct gambling/pharma patterns in the visible text (scripts and meta keywords don't count). `detail` lists each pattern and its count.
- A 404/410 on a sub-page triggers one extra request for the site's home page. If that works, the verdict is `deep_link_dead` rather than `http_error`.
- On working same-site pages, extracts schema.org place data (JSON-LD and microdata): phone, address, coordinates, and opening hours converted to OSM syntax.

| verdict | meaning |
|---|---|
| `spam`, `parked`, `dns_dead` | errors: the link should almost certainly be removed or replaced |
| `http_error`, `deep_link_dead`, `tls_error`, `connect_error`, `timeout`, `redirect_error`, `offsite_redirect` | warnings: worth a human look |
| `https_available`, `missing_scheme`, `redirect` | fixable: `suggested_value` changes only scheme/host, never the path |
| `blocked` | 401/403/429/520/bot challenge: **inconclusive**, not evidence the link is broken |
| `not_sampled` | not checked: its domain has more than `--max-per-domain` links, and this one wasn't in the sample |

### Website data vs OSM

On working pages, the Worker extracts schema.org place data from JSON-LD and microdata (`src/shared/structured.ts`): phone, address, coordinates and opening hours. Opening hours are converted to OSM `opening_hours` syntax (`src/shared/hours.ts`).

The export compares that with the OSM object's tags (`src/shared/compare.ts`). Only `website`, `contact:website` and `url` are compared; `brand:website` and `operator:website` describe the organization, not the place.

| finding | meaning |
|---|---|
| `phone_missing`, `opening_hours_missing` | the site has it and OSM doesn't (a suggested value is included; phones are formatted as `+CC …`) |
| `phone_differs`, `opening_hours_differ`, `postcode_differs`, `housenumber_differs` | both have a value and they disagree. Hours are compared by meaning, not text; hours outside the common syntax subset aren't compared. |
| `site_location_far` | the site's coordinates are more than 1 km away (another branch, or the HQ). Nothing else is compared. |
| `multiple_places` | the page lists several places (a store finder). Nothing is compared. |

The JOSM panel can optionally add missing `phone` / `opening_hours`. These are off by default, because many communities treat copying website data as an import.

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
npm run enqueue                                     # re-runnable; skips URLs checked in the last 30 days (--recheck-days N)
npx wrangler queues info osm-website-checks         # watch the backlog drain
npm run export                                      # builds data/report*.{parquet,bin,json} and uploads to R2
```

`extract` takes a local file or a URL. A URL is **streamed**: the input is read up to three times straight from the download and never stored.
1. `tags-filter -R` keeps the matching objects.
2. `osmium getid` fetches the nodes and member ways those objects reference.
3. `osmium getid` fetches the nodes of those member ways.

The extra passes exist because a way's coordinates live on its untagged nodes, which come earlier in the file than the way itself. Missing references are found with `osmium check-refs`, which scales to the planet. The cost is about 3× the download size in bandwidth; disk holds only the small filtered files. Pass `--download` to save the file once instead (needs disk; deleted afterwards unless `--keep-input`).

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

The dashboard's **Fix in JOSM** panel builds an `.osm` file for what matches the current filters, at most 5,000 changes per file. Larger selections are split into numbered batches in table order, and the batch number advances after each download. You choose which fixes to include: `https_available`, `missing_scheme`, and optionally `redirect`.

1. It fetches the current version of each object from the OSM API. Ways come with their nodes, so JOSM loads them as complete objects.
2. It applies a fix only if the tag still has the exact value the report saw.
3. It marks changed objects `action="modify"`.

Open the file in JOSM, review it, and upload. Large batches fall under the [Automated Edits code of conduct](https://wiki.openstreetmap.org/wiki/Automated_Edits_code_of_conduct). The panel refuses more than 5,000 objects at a time; narrow the filters by place.

Useful enqueue flags:
- `--limit N` for a trial run.
- `--recheck-days N` to re-check only URLs whose last check (`checked_at`) is older than N days. The default is `RECHECK_DAYS` (30). To refresh every N days, re-run `extract` and then `enqueue --recheck-days N` on that schedule.
- `--force` to re-check URLs regardless of when they were last checked.

To debug one URL without storing it:
`curl -H "authorization: Bearer $API_TOKEN" "$WORKER_URL/api/check?url=http%3A%2F%2Fexample.com"`

### Politeness

- **Per-domain spacing:** every fetch, including each redirect hop, first asks a `DomainGate` Durable Object for a slot. There's one instance per registrable domain worldwide, so fetches to a domain are spaced `DOMAIN_INTERVAL_MS` apart (3 s, so 20 a minute) no matter how many consumers run or where.
  - A check that would wait more than 8 s is re-sent to the queue with a 2–12 minute delay. This doesn't count toward `max_retries`.
  - Don't swap this for the Workers Rate Limiting binding. That binding is per Cloudflare location, and with consumers spread across locations it let roughly 10× the budget through to a single host.
- **Emergency brake:** set `HOLD_DOMAINS` in `wrangler.jsonc` (comma-separated registrable domains) and deploy. Queued URLs for those domains are dropped unchecked. Re-enqueue them later with `--force`.
- **Sampling big domains:** `extract` caps each registrable domain at `--max-per-domain` URLs (default 200; `0` disables). Belgium has 12k links to the Flemish heritage inventory, which would take about 20 hours at 20 fetches a minute.
  - The sample is chosen by a hash of each URL, so it's stable across re-extracts.
  - Left-out URLs go to `data/<region>/sampled-out.txt` and show as `not_sampled` in the report.
  - A URL that already has a result keeps it.

### Regions

Extract each region into its own directory. `npm run export` merges every `data/<region>/` into one report and keeps a single copy of objects that appear in overlapping extracts.

```sh
npm run extract -- https://download.geofabrik.de/europe/belgium/belgium-latest.osm.pbf --out data/belgium
npm run enqueue -- data/belgium/urls.txt
npm run export                         # all regions; or: npm run export -- data/belgium data/delaware
```

### Going to planet

- Stream the planet straight from a mirror, e.g. `npm run extract -- https://planet.openstreetmap.org/pbf/planet-latest.osm.pbf --out ~/osm-data/planet`. That's about 3 × 85 GB of download and little disk. Expect a few million unique URLs.
- Throughput is set by the queue consumer's `max_concurrency` (200 now) × 3 URLs in flight per invocation, capped per domain by the gate. Watch the `timeout` rate grouped by domain. A cluster of timeouts on one host means it's struggling: hold it.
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
