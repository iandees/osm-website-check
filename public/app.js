import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm";
import { buildJosmFile, MAX_OBJECTS as JOSM_BATCH } from "./josm.js";

// NOTE: DuckDB-WASM 1.29 bundles DuckDB 1.1 — test new SQL against that version, not a newer CLI.

const PAGE = 100;
/** The table queries run against: the index, plus the search columns once they're loaded. */
let R = "report";
const SEV_ORDER = "CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 WHEN 'fixable' THEN 2 ELSE 3 END";

/** Every status the report can contain, in display order, with a one-line explanation. */
const STATUSES = [
  ["error", "spam", "The page is gambling or pharma spam. Usually an expired domain someone re-registered, or a hacked site."],
  ["error", "parked", "The domain is parked or for sale (parking nameservers, a marketplace redirect, or for-sale page text)."],
  ["error", "dns_dead", "The host name doesn't exist anymore (NXDOMAIN or no address records)."],
  ["error", "empty", "The tag value, or one of its ;-separated parts, is empty."],
  ["error", "unparseable", "The value can't be parsed as a URL at all."],
  ["error", "bad_scheme", "Not an http(s) URL, or a mangled scheme like \"http//\" or \"htp://\"."],
  ["error", "email", "An email address in a website tag. It probably belongs in email=*."],
  ["error", "invalid_host", "The host has no valid domain suffix (a typo or a local network name)."],
  ["warning", "http_error", "The server answered with an error page such as 404 Not Found or 500."],
  ["warning", "deep_link_dead", "This page is gone (404 or 410), but the site's home page works. Link to a current page or the home page instead."],
  ["warning", "tls_error", "The HTTPS certificate is expired, self-signed, or for a different host."],
  ["warning", "connect_error", "Couldn't connect to the server at all."],
  ["warning", "timeout", "The server didn't respond within 15 seconds."],
  ["warning", "redirect_error", "Redirect loop, too many redirects, or a redirect to something that isn't a web page."],
  ["warning", "offsite_redirect", "Ends up on a different domain. Often fine (rebrands, chain store pages), but worth a look."],
  ["fixable", "https_available", "Uses http:// but the same site works over https://, so it's safe to upgrade."],
  ["fixable", "missing_scheme", "The value lacks http:// or https:// in front."],
  ["fixable", "redirect", "Permanently redirects to another host on the same domain (e.g. adds www.)."],
  ["info", "ok", "Works as-is."],
  ["info", "blocked", "Got 401/403/429 or a bot challenge. Inconclusive; the site probably just blocks bots."],
  ["info", "ip_host", "Points at a bare IP address, which the checker can't fetch."],
  ["info", "skipped", "Not checked (e.g. an unusual port)."],
  ["info", "not_sampled", "Not checked: this domain has hundreds or thousands of links, so only a sample of them was checked."],
  ["info", "unchecked", "Not checked yet."],
];
const HELP = Object.fromEntries(STATUSES.map(([, p, h]) => [p, h]));

/** Findings from comparing the site's schema.org data with the OSM tags. */
const FINDINGS = [
  ["phone_missing", "The website lists a phone number; OSM has none."],
  ["phone_differs", "The website's phone number doesn't match any phone tag in OSM."],
  ["opening_hours_missing", "The website publishes opening hours; OSM has none."],
  ["opening_hours_differ", "The website's opening hours differ from opening_hours in OSM."],
  ["postcode_differs", "The website's postcode differs from addr:postcode."],
  ["housenumber_differs", "The website's street address doesn't contain addr:housenumber."],
  ["site_location_far", "The website's coordinates are over 1 km away, so its data is probably for another branch or the HQ. Not compared."],
  ["multiple_places", "The page lists several places (e.g. a store finder). Not compared."],
];
const FINDING_HELP = Object.fromEntries(FINDINGS);
const FIXABLE = STATUSES.filter(([s]) => s === "fixable").map(([, p]) => p);

const $ = (id) => document.getElementById(id);
const HASH_KEYS = ["problem", "finding", "key", "domain", "text", "country", "region", "city"];
const state = { page: 0, problem: "", finding: "", key: "", domain: "", text: "", country: "", region: "", city: "", hideOk: true };
const NONE = "__none__";

let countryNames;
try {
  countryNames = new Intl.DisplayNames(navigator.languages, { type: "region" });
} catch {
  countryNames = null;
}
function countryLabel(code, name) {
  if (!code) return name || "(unknown)";
  try {
    return countryNames?.of(code) ?? name ?? code;
  } catch {
    return name ?? code;
  }
}

// ---------- DuckDB ----------

// The dashboard reads three files written by `npm run export`, all in rid order (row n is rid n):
//   report-index.parquet   filter/count columns for every row; downloaded whole and queried in memory
//   report-search.parquet  name/host/final_domain; downloaded the first time a search box is used
//   report-rows.bin        full rows, gzipped in blocks of meta.block_size; fetched per page by Range
// Querying one big parquet over HTTP instead costs a request per column per row group, and
// DuckDB-WASM makes those one at a time.
const metaPromise = fetch("data/report-meta.json").then((r) => {
  if (!r.ok) throw new Error(`report-meta.json: HTTP ${r.status}`);
  return r.json();
});
metaPromise.catch(() => {}); // reported when awaited

/** Download a whole file as bytes, reporting progress in the loading line. */
async function download(path, label) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    setLoading(`${label} ${(got / 1e6).toFixed(1)}${total ? ` of ${(total / 1e6).toFixed(1)}` : ""} MB`);
  }
  const buf = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  return buf;
}

async function startDuckDB() {
  const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
  const workerUrl = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  URL.revokeObjectURL(workerUrl);
  return db;
}

let db, conn;
async function boot() {
  setLoading("Loading the report…");
  let indexBytes;
  [db, indexBytes] = await Promise.all([startDuckDB(), download("data/report-index.parquet", "Loading the report…")]);
  setLoading("Indexing…");
  await db.registerFileBuffer("report-index.parquet", indexBytes);
  conn = await db.connect();
  await conn.query(`CREATE TABLE report AS
    SELECT (file_row_number + 1)::INTEGER AS rid, * EXCLUDE (file_row_number)
    FROM read_parquet('report-index.parquet', file_row_number = true)`);
  await db.dropFile("report-index.parquet");
}

let searchLoading;
/** Load the search columns and switch queries over to the joined table. */
function ensureSearch() {
  searchLoading ??= (async () => {
    const bytes = await download("data/report-search.parquet", "Loading names and domains for search…");
    await db.registerFileBuffer("report-search.parquet", bytes);
    await conn.query(`CREATE TABLE report_search AS
      SELECT r.*, s.* EXCLUDE (file_row_number) FROM report r
      JOIN read_parquet('report-search.parquet', file_row_number = true) s ON s.file_row_number + 1 = r.rid`);
    await db.dropFile("report-search.parquet");
    R = "report_search";
  })();
  return searchLoading;
}

// ---------- full rows ----------

const blockCache = new Map(); // block number -> Promise<row[]>
const BLOCK_CACHE_MAX = 300;

function fetchBlock(meta, b) {
  if (blockCache.has(b)) return blockCache.get(b);
  const offset = meta.offsets[b];
  const p = fetch("data/report-rows.bin", { headers: { range: `bytes=${offset}-${offset + meta.blocks[b] - 1}` } })
    .then((res) => {
      if (res.status !== 206) throw new Error(`report-rows.bin: HTTP ${res.status}`);
      return new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).text();
    })
    .then((text) => text.split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  p.catch(() => blockCache.delete(b));
  blockCache.set(b, p);
  if (blockCache.size > BLOCK_CACHE_MAX) blockCache.delete(blockCache.keys().next().value);
  return p;
}

/** Full rows for these rids, in the same order. Fetches up to 6 blocks at a time. */
async function getRows(rids, onProgress) {
  const meta = await metaPromise;
  if (!meta.offsets) {
    meta.offsets = [];
    let o = 0;
    for (const len of meta.blocks) {
      meta.offsets.push(o);
      o += len;
    }
  }
  const blockOf = (rid) => Math.floor((rid - 1) / meta.block_size);
  const needed = [...new Set(rids.map(blockOf))];
  const blocks = new Map();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, needed.length) }, async () => {
      while (next < needed.length) {
        const b = needed[next++];
        blocks.set(b, await fetchBlock(meta, b));
        onProgress?.(blocks.size, needed.length);
      }
    }),
  );
  return rids.map((rid) => {
    const row = blocks.get(blockOf(rid))[(rid - 1) % meta.block_size];
    if (row?.rid !== rid) throw new Error("report files are out of sync — reload the page");
    return row;
  });
}

async function query(sql, params = []) {
  const stmt = await conn.prepare(sql);
  try {
    return (await stmt.query(...params)).toArray().map((r) => r.toJSON());
  } finally {
    await stmt.close();
  }
}

// ---------- helpers ----------

/** Show (msg) or hide (no msg) the loading indicator above the table. */
function setLoading(msg) {
  const el = document.getElementById("loading");
  el.hidden = !msg;
  el.querySelector(".msg").textContent = msg ?? "";
  document.querySelector("main").setAttribute("aria-busy", msg ? "true" : "false");
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/**
 * Link to a site taken from OSM data or a crawl result. These are untrusted and sometimes
 * spam, so: new tab, no opener, no referrer, and nofollow/ugc so we don't lend them rank.
 */
function externalLink(href, text = href) {
  if (!/^https?:\/\//i.test(href ?? "")) return esc(text);
  return `<a href="${esc(href)}" target="_blank" rel="nofollow ugc noopener noreferrer">${esc(text)}</a>`;
}

/** Link to openstreetmap.org (trusted, but still opened without an opener). */
function osmLink(href, text) {
  return `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;
}

function where({ skipProblem = false, skipFinding = false, extra = [] } = {}) {
  const clauses = [];
  const params = [];
  if (!skipProblem) {
    if (state.problem) {
      clauses.push("problem = ?");
      params.push(state.problem);
    } else if (state.hideOk && !state.finding) {
      // Website-data findings mostly live on links that work, so don't hide "ok" rows then.
      clauses.push("severity <> 'info'");
    }
  }
  if (!skipFinding && state.finding) {
    clauses.push("list_contains(string_split(coalesce(data_findings, ''), ','), ?)");
    params.push(state.finding);
  }
  if (state.key) {
    clauses.push("key = ?");
    params.push(state.key);
  }
  for (const [col, val] of [["country_code", state.country], ["region", state.region], ["city", state.city]]) {
    if (!val) continue;
    if (val === NONE) clauses.push(`${col} IS NULL`);
    else {
      clauses.push(`${col} = ?`);
      params.push(val);
    }
  }
  if (state.domain) {
    clauses.push("(contains(coalesce(host, ''), ?) OR contains(lower(coalesce(final_domain, '')), ?))");
    params.push(state.domain.toLowerCase(), state.domain.toLowerCase());
  }
  if (state.text) {
    clauses.push("(contains(lower(coalesce(name, '')), ?) OR contains(coalesce(host, ''), ?))");
    params.push(state.text.toLowerCase(), state.text.toLowerCase());
  }
  clauses.push(...extra);
  return { sql: clauses.length ? "WHERE " + clauses.join(" AND ") : "", params };
}

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  for (const k of HASH_KEYS) state[k] = p.get(k) ?? "";
  state.hideOk = p.get("all") !== "1";
  state.page = Math.max(0, Number(p.get("page") ?? 1) - 1) || 0;
}

function writeHash() {
  const p = new URLSearchParams();
  for (const k of HASH_KEYS) if (state[k]) p.set(k, state[k]);
  if (!state.hideOk) p.set("all", "1");
  if (state.page) p.set("page", String(state.page + 1));
  const h = p.toString();
  history.replaceState(null, "", h ? `#${h}` : location.pathname + location.search);
}

function fillSelect(el, allLabel, rows, value, label = (r) => r.v) {
  el.innerHTML =
    `<option value="">${esc(allLabel)}</option>` +
    rows.map((r) => `<option value="${esc(r.v ?? NONE)}">${esc(r.v == null ? "(unknown)" : label(r))} (${r.n.toLocaleString()})</option>`).join("");
  el.value = value;
  if (el.value !== value) el.value = "";
}

// ---------- geography ----------

async function loadGeo() {
  const countries = await query(
    `SELECT country_code AS v, any_value(country_name) AS name, count(*)::INTEGER AS n FROM ${R} GROUP BY country_code ORDER BY n DESC`,
  );
  fillSelect($("f-country"), "All countries", countries, state.country, (r) => countryLabel(r.v, r.name));

  const regionSel = $("f-region");
  const citySel = $("f-city");
  regionSel.disabled = !state.country;
  citySel.disabled = !state.region;

  if (state.country) {
    const [cc, ccParams] = state.country === NONE ? ["country_code IS NULL", []] : ["country_code = ?", [state.country]];
    const regions = await query(`SELECT region AS v, count(*)::INTEGER AS n FROM ${R} WHERE ${cc} GROUP BY region ORDER BY n DESC`, ccParams);
    fillSelect(regionSel, "All regions", regions, state.region);
    if (state.region) {
      const [rc, rcParams] = state.region === NONE ? ["region IS NULL", []] : ["region = ?", [state.region]];
      const cities = await query(`SELECT city AS v, count(*)::INTEGER AS n FROM ${R} WHERE ${cc} AND ${rc} GROUP BY city ORDER BY n DESC`, [
        ...ccParams,
        ...rcParams,
      ]);
      fillSelect(citySel, "All cities", cities, state.city);
    } else fillSelect(citySel, "All cities", [], "");
  } else {
    fillSelect(regionSel, "All regions", [], "");
    fillSelect(citySel, "All cities", [], "");
  }
}

// ---------- summary ----------

async function loadMeta() {
  const m = await metaPromise;
  $("meta").textContent =
    `${m.tags.toLocaleString()} tag values · ${m.urls.toLocaleString()} unique URLs · ${m.checked.toLocaleString()} checked` +
    (m.last ? ` · last check ${m.last.slice(0, 10)}` : "");
  const keys = await query(`SELECT key AS v, count(*)::INTEGER AS n FROM ${R} GROUP BY key ORDER BY n DESC`);
  fillSelect($("f-key"), "All keys", keys, state.key);
}

async function loadSummary() {
  const w = where({ skipProblem: true });
  const rows = await query(
    `SELECT severity, problem, n FROM (
       SELECT severity, problem, count(*)::INTEGER AS n, ${SEV_ORDER} AS sev_order FROM ${R} ${w.sql} GROUP BY severity, problem
     ) ORDER BY sev_order, n DESC`,
    w.params,
  );
  $("summary").innerHTML = rows
    .map(
      (r) => `<button class="card${r.problem === state.problem ? " active" : ""}" data-sev="${r.severity}" data-problem="${esc(r.problem)}" type="button">
        <span class="n">${r.n.toLocaleString()}</span>
        <span class="label">${esc(r.problem.replace(/_/g, " "))}</span>
        <span class="desc">${esc(HELP[r.problem] ?? "")}</span>
      </button>`,
    )
    .join("");
  fillSelect(
    $("f-problem"),
    "All problems",
    rows.map((r) => ({ v: r.problem, n: r.n })),
    state.problem,
  );

  const fw = where({ skipFinding: true, skipProblem: true });
  const findings = await query(
    `SELECT f, count(*)::INTEGER AS n FROM (SELECT unnest(string_split(data_findings, ',')) AS f FROM ${R} ${fw.sql ? fw.sql + " AND" : "WHERE"} data_findings IS NOT NULL)
     GROUP BY f ORDER BY n DESC`,
    fw.params,
  );
  $("findings").innerHTML = findings
    .map(
      (r) => `<button class="card${r.f === state.finding ? " active" : ""}" data-sev="data" data-finding="${esc(r.f)}" type="button">
        <span class="n">${r.n.toLocaleString()}</span>
        <span class="label">${esc(r.f.replace(/_/g, " "))}</span>
        <span class="desc">${esc(FINDING_HELP[r.f] ?? "")}</span>
      </button>`,
    )
    .join("");
  $("findings-section").hidden = !findings.length;
}

// ---------- table ----------

function renderRow(r) {
  const t = r.osm_type;
  const tag = `<code>${esc(r.key)}=${esc(r.value)}</code>${r.issues ? `<span class="detail">${esc(r.issues)}</span>` : ""}`;
  const problem =
    `<span class="pill ${r.severity}">${esc(r.problem)}</span>` +
    (r.detail ? `<span class="detail">${esc(r.detail)}</span>` : "") +
    (r.http_status ? `<span class="detail">HTTP ${r.http_status}${r.redirect_count ? ` after ${r.redirect_count} redirect(s)` : ""}</span>` : "");
  const lands = r.final_url
    ? `${externalLink(r.final_url)}${r.title ? `<span class="detail">${esc(r.title)}</span>` : ""}${r.hops ? `<span class="detail">via ${esc(r.hops)}</span>` : ""}`
    : "";
  const place = [r.city, r.region, r.country_code].filter(Boolean).join(", ");
  const suggestions = r.data_suggestions ? JSON.parse(r.data_suggestions) : {};
  const siteData = r.data_findings
    ? r.data_findings
        .split(",")
        .map((f) => `<span class="pill data">${esc(f)}</span>`)
        .join(" ") +
      Object.entries(suggestions)
        .map(([k, v]) => `<span class="detail">add <code>${esc(k)}=${esc(v)}</code></span>`)
        .join("") +
      (r.data_findings.includes("phone_differs") && r.site_phone ? `<span class="detail">site phone: ${esc(r.site_phone)}</span>` : "") +
      (r.data_findings.includes("opening_hours_differ") && r.site_opening_hours ? `<span class="detail">site hours: <code>${esc(r.site_opening_hours)}</code></span>` : "") +
      (/postcode|housenumber/.test(r.data_findings) && r.site_address ? `<span class="detail">site address: ${esc(r.site_address)}</span>` : "") +
      (r.site_distance_m != null && r.data_findings.includes("far") ? `<span class="detail">${(r.site_distance_m / 1000).toFixed(1)} km away</span>` : "")
    : "";
  const josm = `http://127.0.0.1:8111/load_object?objects=${t[0]}${r.osm_id}&relation_members=false`;
  return `<tr>
    <td>${osmLink(`https://www.openstreetmap.org/${t}/${r.osm_id}`, `${t[0]}${r.osm_id}`)}${place ? `<span class="detail">${esc(place)}</span>` : ""}</td>
    <td>${esc(r.name)}</td>
    <td>${tag}</td>
    <td>${problem}</td>
    <td>${lands}</td>
    <td>${r.suggested_value ? `<code>${esc(r.suggested_value)}</code>` : ""}</td>
    <td>${siteData}</td>
    <td class="edit">${osmLink(`https://www.openstreetmap.org/edit?editor=id&${t}=${r.osm_id}`, "iD")}<a href="${josm}" data-josm>JOSM</a></td>
  </tr>`;
}

async function loadTable() {
  const w = where();
  const [{ n }] = await query(`SELECT count(*)::INTEGER AS n FROM ${R} ${w.sql}`, w.params);
  const pages = Math.max(1, Math.ceil(n / PAGE));
  if (state.page >= pages) state.page = pages - 1;
  // rid is the display order; the page's full rows come from their gzip blocks.
  const ids = (await query(`SELECT rid FROM ${R} ${w.sql} ORDER BY rid LIMIT ${PAGE} OFFSET ${state.page * PAGE}`, w.params)).map((r) => r.rid);
  const rows = await getRows(ids);
  $("rows").innerHTML = rows.map(renderRow).join("") || `<tr><td colspan="8" class="muted">No matching rows.</td></tr>`;
  $("page-info").textContent = `${n.toLocaleString()} rows · page ${state.page + 1} of ${pages.toLocaleString()}`;
  $("prev").disabled = state.page === 0;
  $("next").disabled = state.page + 1 >= pages;
}

let generation = 0;
async function refresh({ geo = false } = {}) {
  const g = ++generation;
  writeHash();
  setLoading("Loading…");
  try {
    if ((state.domain || state.text) && R !== "report_search") await ensureSearch();
    if (g !== generation) return;
    if (geo) await loadGeo();
    if (g !== generation) return;
    setLoading("Counting problems…");
    await loadSummary();
    if (g !== generation) return;
    setLoading("Loading rows…");
    await loadTable();
  } catch (e) {
    console.error(e);
    $("meta").textContent = `Query failed: ${e.message}`;
  } finally {
    if (g === generation) setLoading();
  }
}

// ---------- CSV ----------

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function downloadCsv() {
  const w = where();
  const cols = ["osm_type", "osm_id", "name", "key", "value", "problem", "severity", "detail", "http_status", "final_url", "suggested_value",
    "country_code", "region", "city", "lat", "lon"];
  const ids = (await query(`SELECT rid FROM ${R} ${w.sql} ORDER BY rid LIMIT 200000`, w.params)).map((r) => r.rid);
  const rows = await getRows(ids, (done, total) => setLoading(`Preparing CSV… ${Math.round((100 * done) / total)}%`));
  setLoading();
  const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n");
  saveFile(new Blob([csv], { type: "text/csv" }), `osm-website-${state.problem || "all"}.csv`);
}

function saveFile(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- JOSM ----------

async function onBuildJosm() {
  const fixes = [...document.querySelectorAll("input[name=fix]:checked")].map((el) => el.value).filter((p) => FIXABLE.includes(p));
  const addTags = [...document.querySelectorAll("input[name=add]:checked")].map((el) => el.value);
  const status = $("josm-status");
  const button = $("josm-build");
  const batchInput = $("josm-batch");
  if (!fixes.length && !addTags.length) {
    status.textContent = "Pick at least one kind of fix.";
    return;
  }
  button.disabled = true;
  try {
    // Uses every filter except the problem/finding pickers, which the checkboxes replace.
    const kinds = [];
    if (fixes.length) kinds.push(`(problem IN (${fixes.map(() => "?").join(",")}) AND fixable)`);
    if (addTags.length) kinds.push("has_adds");
    const w = where({ skipProblem: true, skipFinding: true, extra: [`(${kinds.join(" OR ")})`] });
    const params = [...w.params, ...fixes];
    const [{ n }] = await query(`SELECT count(*)::INTEGER AS n FROM ${R} ${w.sql}`, params);
    // One report row is one tag change (or one website-data addition), so batches of
    // JOSM_BATCH rows keep each file at or under that many changes and objects.
    const batches = Math.max(1, Math.ceil(n / JOSM_BATCH));
    const batch = Math.min(Math.max(1, Math.floor(Number(batchInput.value)) || 1), batches);
    batchInput.value = String(batch);
    batchInput.max = String(batches);
    $("josm-batches").textContent = `of ${batches.toLocaleString()}`;
    const ids = (
      await query(`SELECT rid FROM ${R} ${w.sql} ORDER BY rid LIMIT ${JOSM_BATCH} OFFSET ${(batch - 1) * JOSM_BATCH}`, params)
    ).map((r) => r.rid);
    const rows = await getRows(ids, (done, total) => (status.textContent = `Reading report rows… ${done}/${total} blocks`));

    const fixRows = rows.filter((r) => fixes.includes(r.problem) && r.suggested_value != null);
    const adds = [];
    for (const r of rows) {
      if (!addTags.length || !r.data_suggestions) continue;
      const s = JSON.parse(r.data_suggestions);
      for (const tag of addTags) if (s[tag]) adds.push({ osm_type: r.osm_type, osm_id: r.osm_id, tag, value: s[tag] });
    }
    const { xml, summary } = await buildJosmFile(fixRows, (msg) => (status.textContent = msg), { adds });
    const range = `rows ${((batch - 1) * JOSM_BATCH + 1).toLocaleString()}–${((batch - 1) * JOSM_BATCH + ids.length).toLocaleString()} of ${n.toLocaleString()}`;
    status.textContent = `Batch ${batch} of ${batches} (${range}). ${summary}`;
    if (xml) {
      const suffix = batches > 1 ? `-batch${batch}` : "";
      saveFile(new Blob([xml], { type: "application/xml" }), `osm-website-fixes-${new Date().toISOString().slice(0, 10)}${suffix}.osm`);
      if (batch < batches) batchInput.value = String(batch + 1);
    }
  } catch (e) {
    console.error(e);
    status.textContent = `Failed: ${e.message}`;
  } finally {
    button.disabled = false;
  }
}

// ---------- wiring ----------

/** A different selection means different batches, so start again from the first. */
function resetJosmBatch() {
  $("josm-batch").value = "1";
  $("josm-batches").textContent = "";
}

let debounce;
function onFilter(e) {
  const id = e.target.id;
  state.problem = $("f-problem").value;
  state.key = $("f-key").value;
  state.domain = $("f-domain").value.trim();
  state.text = $("f-text").value.trim();
  state.hideOk = $("f-hide-ok").checked;
  let geo = false;
  if (id === "f-country") {
    state.country = $("f-country").value;
    state.region = state.city = "";
    geo = true;
  } else if (id === "f-region") {
    state.region = $("f-region").value;
    state.city = "";
    geo = true;
  } else if (id === "f-city") {
    state.city = $("f-city").value;
  }
  state.page = 0;
  resetJosmBatch();
  clearTimeout(debounce);
  debounce = setTimeout(() => refresh({ geo }), e.type === "input" ? 250 : 0);
}
["f-problem", "f-key", "f-hide-ok", "f-country", "f-region", "f-city"].forEach((id) => $(id).addEventListener("change", onFilter));
["f-domain", "f-text"].forEach((id) => $(id).addEventListener("input", onFilter));
$("prev").addEventListener("click", () => { state.page--; refresh(); });
$("next").addEventListener("click", () => { state.page++; refresh(); });
$("download").addEventListener("click", downloadCsv);
$("josm-build").addEventListener("click", onBuildJosm);
document.querySelectorAll("input[name=fix], input[name=add]").forEach((el) => el.addEventListener("change", resetJosmBatch));
$("summary").addEventListener("click", (e) => {
  const card = e.target.closest(".card");
  if (!card) return;
  state.problem = state.problem === card.dataset.problem ? "" : card.dataset.problem;
  state.page = 0;
  refresh();
});
$("findings").addEventListener("click", (e) => {
  const card = e.target.closest(".card");
  if (!card) return;
  state.finding = state.finding === card.dataset.finding ? "" : card.dataset.finding;
  state.page = 0;
  refresh();
});
$("rows").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-josm]");
  if (!a) return;
  e.preventDefault();
  fetch(a.href, { mode: "no-cors" }).catch(() => alert("JOSM remote control isn't reachable on 127.0.0.1:8111"));
});

try {
  readHash();
  $("f-domain").value = state.domain;
  $("f-text").value = state.text;
  $("f-hide-ok").checked = state.hideOk;
  await boot();
  await loadMeta();
  await refresh({ geo: true });
} catch (e) {
  console.error(e);
  setLoading();
  $("meta").textContent = `Couldn't load the report (${e.message}) — has \`npm run export\` been run?`;
}
