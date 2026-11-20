import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm";

const PAGE = 100;

const HELP = {
  empty: "Tag value is empty (or an empty ;-separated part).",
  unparseable: "Value can't be parsed as a URL.",
  bad_scheme: "Not an http(s) URL, or a mangled scheme like \"http//\".",
  email: "An email address in a website tag — probably belongs in email=*.",
  invalid_host: "Host has no valid public suffix (typo, or a local name).",
  ip_host: "URL points at a bare IP address; not checked.",
  spam: "Page content looks like gambling/pharma spam — typically an expired domain that was re-registered.",
  parked: "Domain is parked or for sale (parking nameservers, marketplace redirect, or for-sale page text).",
  dns_dead: "Host name doesn't resolve (NXDOMAIN or no address records).",
  tls_error: "HTTPS handshake/certificate failed.",
  connect_error: "Couldn't connect to the server.",
  timeout: "Server didn't respond in time.",
  redirect_error: "Redirect loop, too many redirects, or redirect to a non-http target.",
  http_error: "Server returned a 4xx/5xx error (404, 410, 500…).",
  offsite_redirect: "Ends up on a different domain. Often fine (rebrands, chains), but review.",
  https_available: "Tag uses http:// but the site works over https:// — safe to upgrade.",
  missing_scheme: "Value lacks http:// or https://.",
  redirect: "Permanently redirects to a different host on the same domain (e.g. adds www).",
  blocked: "Got 401/403/429 or a bot challenge — inconclusive, probably bot protection.",
  skipped: "Not checked (unusual port, etc.).",
  unchecked: "Not checked yet.",
  ok: "Works as-is.",
};

const $ = (id) => document.getElementById(id);
const state = { page: 0, problem: "", key: "", domain: "", text: "", hideOk: true, total: 0 };

const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
const workerUrl = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
URL.revokeObjectURL(workerUrl);
await db.registerFileURL("report.parquet", new URL("data/report.parquet", location.href).href, duckdb.DuckDBDataProtocol.HTTP, false);
const conn = await db.connect();

async function query(sql, params = []) {
  const stmt = await conn.prepare(sql);
  try {
    return (await stmt.query(...params)).toArray().map((r) => r.toJSON());
  } finally {
    await stmt.close();
  }
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function where() {
  const clauses = [];
  const params = [];
  if (state.problem) {
    clauses.push("problem = ?");
    params.push(state.problem);
  } else if (state.hideOk) {
    clauses.push("severity <> 'info'");
  }
  if (state.key) {
    clauses.push("key = ?");
    params.push(state.key);
  }
  if (state.domain) {
    clauses.push("(contains(lower(coalesce(final_domain, '')), ?) OR contains(lower(coalesce(url, '')), ?))");
    params.push(state.domain.toLowerCase(), state.domain.toLowerCase());
  }
  if (state.text) {
    clauses.push("(contains(lower(coalesce(name, '')), ?) OR contains(lower(value), ?))");
    params.push(state.text.toLowerCase(), state.text.toLowerCase());
  }
  return { sql: clauses.length ? "WHERE " + clauses.join(" AND ") : "", params };
}

async function loadSummary() {
  const rows = await query(`SELECT severity, problem, n FROM (
      SELECT severity, problem, count(*)::INTEGER AS n,
        CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 WHEN 'fixable' THEN 2 ELSE 3 END AS sev_order
      FROM 'report.parquet' GROUP BY severity, problem
    ) ORDER BY sev_order, n DESC`);
  const [m] = await query(`SELECT count(*)::INTEGER AS tags, count(DISTINCT url)::INTEGER AS urls,
    count(DISTINCT url) FILTER (WHERE verdict IS NOT NULL)::INTEGER AS checked, max(checked_at) AS last FROM 'report.parquet'`);
  $("meta").textContent = `${m.tags.toLocaleString()} tag values · ${m.urls.toLocaleString()} unique URLs · ${m.checked.toLocaleString()} checked` +
    (m.last ? ` · last check ${m.last.slice(0, 10)}` : "");

  $("summary").innerHTML = rows
    .map((r) => `<button class="card" data-sev="${r.severity}" data-problem="${esc(r.problem)}">
      <div class="n">${r.n.toLocaleString()}</div><div class="label">${esc(r.problem.replace(/_/g, " "))}</div></button>`)
    .join("");
  $("summary").querySelectorAll(".card").forEach((el) =>
    el.addEventListener("click", () => {
      const p = el.dataset.problem;
      state.problem = state.problem === p ? "" : p;
      $("f-problem").value = state.problem;
      state.page = 0;
      refresh();
    }),
  );

  $("f-problem").innerHTML += rows.map((r) => `<option value="${esc(r.problem)}">${esc(r.problem)} (${r.n})</option>`).join("");
  const keys = await query(`SELECT key, count(*)::INTEGER AS n FROM 'report.parquet' GROUP BY key ORDER BY n DESC`);
  $("f-key").innerHTML += keys.map((k) => `<option value="${esc(k.key)}">${esc(k.key)} (${k.n})</option>`).join("");
}

function osmLinks(r) {
  const t = r.osm_type;
  const short = t[0];
  return `<a href="https://www.openstreetmap.org/${t}/${r.osm_id}" target="_blank" rel="noopener">${short}${r.osm_id}</a>`;
}

function editLinks(r) {
  const t = r.osm_type;
  const id = `https://www.openstreetmap.org/edit?editor=id&${t}=${r.osm_id}`;
  const josm = `http://127.0.0.1:8111/load_object?objects=${t[0]}${r.osm_id}&relation_members=false`;
  return `<a href="${id}" target="_blank" rel="noopener">iD</a><a href="${josm}" data-josm>JOSM</a>`;
}

function renderRow(r) {
  const tag = `<code>${esc(r.key)}=${esc(r.value)}</code>${r.issues ? `<span class="detail">${esc(r.issues)}</span>` : ""}`;
  const problem = `<span class="pill ${r.severity}">${esc(r.problem)}</span>${r.detail ? `<span class="detail">${esc(r.detail)}</span>` : ""}` +
    (r.http_status ? `<span class="detail">HTTP ${r.http_status}${r.redirect_count ? ` after ${r.redirect_count} redirect(s)` : ""}</span>` : "");
  const lands = r.final_url
    ? `<a href="${esc(r.final_url)}" target="_blank" rel="noopener nofollow noreferrer">${esc(r.final_url)}</a>${r.title ? `<span class="detail">${esc(r.title)}</span>` : ""}`
    : "";
  return `<tr>
    <td>${osmLinks(r)}</td>
    <td>${esc(r.name)}</td>
    <td>${tag}</td>
    <td>${problem}</td>
    <td>${lands}</td>
    <td>${r.suggested_value ? `<code>${esc(r.suggested_value)}</code>` : ""}</td>
    <td class="edit">${editLinks(r)}</td>
  </tr>`;
}

async function refresh() {
  $("problem-help").textContent = state.problem ? HELP[state.problem] ?? "" : "";
  document.querySelectorAll(".card").forEach((el) => el.classList.toggle("active", el.dataset.problem === state.problem));

  const w = where();
  const [{ n }] = await query(`SELECT count(*)::INTEGER AS n FROM 'report.parquet' ${w.sql}`, w.params);
  state.total = n;
  const rows = await query(
    `SELECT * FROM 'report.parquet' ${w.sql} ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 WHEN 'fixable' THEN 2 ELSE 3 END, problem, final_domain, osm_id
     LIMIT ${PAGE} OFFSET ${state.page * PAGE}`,
    w.params,
  );
  $("rows").innerHTML = rows.map(renderRow).join("") || `<tr><td colspan="7" class="muted">No matching rows.</td></tr>`;
  const pages = Math.max(1, Math.ceil(n / PAGE));
  $("page-info").textContent = `${n.toLocaleString()} rows · page ${state.page + 1} of ${pages.toLocaleString()}`;
  $("prev").disabled = state.page === 0;
  $("next").disabled = state.page + 1 >= pages;
}

function csvCell(v) {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function downloadCsv() {
  const w = where();
  const cols = ["osm_type", "osm_id", "name", "key", "value", "problem", "severity", "detail", "http_status", "final_url", "suggested_value", "lat", "lon"];
  const rows = await query(`SELECT ${cols.join(", ")} FROM 'report.parquet' ${w.sql} LIMIT 200000`, w.params);
  const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `osm-website-${state.problem || "all"}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

let debounce;
function onFilter() {
  state.problem = $("f-problem").value;
  state.key = $("f-key").value;
  state.domain = $("f-domain").value.trim();
  state.text = $("f-text").value.trim();
  state.hideOk = $("f-hide-ok").checked;
  state.page = 0;
  clearTimeout(debounce);
  debounce = setTimeout(refresh, 250);
}
["f-problem", "f-key", "f-hide-ok"].forEach((id) => $(id).addEventListener("change", onFilter));
["f-domain", "f-text"].forEach((id) => $(id).addEventListener("input", onFilter));
$("prev").addEventListener("click", () => { state.page--; refresh(); });
$("next").addEventListener("click", () => { state.page++; refresh(); });
$("download").addEventListener("click", downloadCsv);
$("rows").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-josm]");
  if (!a) return;
  e.preventDefault();
  fetch(a.href, { mode: "no-cors" }).catch(() => alert("JOSM remote control isn't reachable on 127.0.0.1:8111"));
});

try {
  await loadSummary();
  await refresh();
} catch (e) {
  console.error(e);
  $("meta").textContent = "Couldn't load report.parquet — has `npm run export` been run?";
}
