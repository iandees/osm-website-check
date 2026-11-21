import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm";
import { buildJosmFile } from "./josm.js";

// NOTE: DuckDB-WASM 1.29 bundles DuckDB 1.1 — test new SQL against that version, not a newer CLI.

const PAGE = 100;
const R = "'report.parquet'";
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

// Precomputed header totals; fetched alongside the DuckDB download so the header fills in first.
const metaPromise = fetch("data/report-meta.json")
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null);

setLoading("Starting the query engine…");
const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
const workerUrl = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
URL.revokeObjectURL(workerUrl);
await db.registerFileURL("report.parquet", new URL("data/report.parquet", location.href).href, duckdb.DuckDBDataProtocol.HTTP, false);
const conn = await db.connect();
// Keep the parquet footer between queries instead of re-reading it every time.
await conn.query("SET enable_object_cache = true");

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
    clauses.push("(contains(lower(coalesce(final_domain, '')), ?) OR contains(lower(coalesce(url, '')), ?))");
    params.push(state.domain.toLowerCase(), state.domain.toLowerCase());
  }
  if (state.text) {
    clauses.push("(contains(lower(coalesce(name, '')), ?) OR contains(lower(value), ?))");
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
  // Older exports have no meta file; fall back to computing it (reads the whole url column).
  const m =
    (await metaPromise) ??
    (await query(`SELECT count(*)::INTEGER AS tags, count(DISTINCT url)::INTEGER AS urls,
      count(DISTINCT url) FILTER (WHERE verdict IS NOT NULL)::INTEGER AS checked, max(checked_at) AS last FROM ${R}`))[0];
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
  const lands = r.final_url ? `${externalLink(r.final_url)}${r.title ? `<span class="detail">${esc(r.title)}</span>` : ""}` : "";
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
  // Two steps: find the page's row ids (reads only the filter columns), then fetch just those
  // rows. The file is sorted by rid, so DuckDB only downloads the row groups they're in;
  // a single SELECT * ... ORDER BY ... LIMIT would download every column of every row.
  const ids = (await query(`SELECT rid FROM ${R} ${w.sql} ORDER BY rid LIMIT ${PAGE} OFFSET ${state.page * PAGE}`, w.params)).map((r) => r.rid);
  const rows = ids.length
    ? await query(`SELECT * FROM ${R} WHERE rid BETWEEN ? AND ? AND rid IN (${ids.join(",")}) ORDER BY rid`, [ids[0], ids.at(-1)])
    : [];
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
  const rows = await query(`SELECT ${cols.join(", ")} FROM ${R} ${w.sql} LIMIT 200000`, w.params);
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
  if (!fixes.length && !addTags.length) {
    status.textContent = "Pick at least one kind of fix.";
    return;
  }
  button.disabled = true;
  try {
    // Uses every filter except the problem/finding pickers, which the checkboxes replace.
    let rows = [];
    if (fixes.length) {
      const w = where({ skipProblem: true, skipFinding: true, extra: [`problem IN (${fixes.map(() => "?").join(",")})`, "suggested_value IS NOT NULL"] });
      rows = await query(`SELECT osm_type, osm_id, key, value, part, suggested_value FROM ${R} ${w.sql}`, [...w.params, ...fixes]);
    }
    let adds = [];
    if (addTags.length) {
      const w = where({ skipProblem: true, skipFinding: true, extra: ["data_suggestions IS NOT NULL"] });
      for (const r of await query(`SELECT DISTINCT osm_type, osm_id, data_suggestions FROM ${R} ${w.sql}`, w.params)) {
        const s = JSON.parse(r.data_suggestions);
        for (const tag of addTags) if (s[tag]) adds.push({ osm_type: r.osm_type, osm_id: r.osm_id, tag, value: s[tag] });
      }
    }
    const { xml, summary } = await buildJosmFile(rows, (msg) => (status.textContent = msg), { adds });
    status.textContent = summary;
    if (xml) saveFile(new Blob([xml], { type: "application/xml" }), `osm-website-fixes-${new Date().toISOString().slice(0, 10)}.osm`);
  } catch (e) {
    console.error(e);
    status.textContent = `Failed: ${e.message}`;
  } finally {
    button.disabled = false;
  }
}


// ---------- wiring ----------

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
  clearTimeout(debounce);
  debounce = setTimeout(() => refresh({ geo }), e.type === "input" ? 250 : 0);
}
["f-problem", "f-key", "f-hide-ok", "f-country", "f-region", "f-city"].forEach((id) => $(id).addEventListener("change", onFilter));
["f-domain", "f-text"].forEach((id) => $(id).addEventListener("input", onFilter));
$("prev").addEventListener("click", () => { state.page--; refresh(); });
$("next").addEventListener("click", () => { state.page++; refresh(); });
$("download").addEventListener("click", downloadCsv);
$("josm-build").addEventListener("click", onBuildJosm);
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
  setLoading("Reading the report…");
  await loadMeta();
  await refresh({ geo: true });
} catch (e) {
  console.error(e);
  setLoading();
  $("meta").textContent = "Couldn't load report.parquet — has `npm run export` been run?";
}
