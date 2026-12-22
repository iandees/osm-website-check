import { checkUrl, RateLimitedError, type CheckOptions, type CheckResult } from "./check";
import { registrableDomain } from "../shared/url";
import type { DomainGate } from "./gate";

export { DomainGate } from "./gate";

export interface Env {
  DB: D1Database;
  QUEUE: Queue<CheckMessage>;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  /** Global per-registrable-domain request spacing (one Durable Object per domain). */
  DOMAIN_GATE: DurableObjectNamespace<DomainGate>;
  /** Minimum milliseconds between fetches to one registrable domain. */
  DOMAIN_INTERVAL_MS: string;
  API_TOKEN: string;
  USER_AGENT: string;
  FETCH_TIMEOUT_MS: string;
  RECHECK_DAYS: string;
  /** Comma-separated registrable domains to drop from the queue unchecked (emergency brake). */
  HOLD_DOMAINS?: string;
}

export interface CheckMessage {
  url: string;
}

const REPORT_FILES: Record<string, string> = {
  "report.parquet": "application/vnd.apache.parquet",
  "report-meta.json": "application/json",
  "report-index.parquet": "application/vnd.apache.parquet",
  "report-search.parquet": "application/vnd.apache.parquet",
  "report-rows.bin": "application/octet-stream",
};

function authorized(req: Request, env: Env): boolean {
  const h = req.headers.get("authorization") ?? "";
  return !!env.API_TOKEN && h === `Bearer ${env.API_TOKEN}`;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function pool<T>(items: readonly T[], concurrency: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** POST /api/enqueue {urls: string[], force?: boolean} — skips URLs checked recently unless force. */
async function handleEnqueue(req: Request, env: Env): Promise<Response> {
  const body = (await req.json()) as { urls?: string[]; force?: boolean; recheck_days?: number };
  const urls = [...new Set((body.urls ?? []).filter((u) => typeof u === "string" && /^https?:\/\//.test(u)))];
  if (urls.length > 5000) return json({ error: "max 5000 urls per request" }, 400);

  let todo = urls;
  if (!body.force) {
    // recheck_days lets a run choose its own refresh interval; RECHECK_DAYS is the default.
    const days = Number.isFinite(body.recheck_days) && body.recheck_days! >= 0 ? body.recheck_days! : Number(env.RECHECK_DAYS || "30");
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
    const recent = new Set<string>();
    // D1 caps bound parameters at 100 per statement.
    const stmts = chunk(urls, 99).map((c) =>
      env.DB.prepare(`SELECT url FROM results WHERE checked_at > ? AND url IN (${c.map(() => "?").join(",")})`).bind(cutoff, ...c),
    );
    for (const r of await env.DB.batch<{ url: string }>(stmts)) for (const row of r.results) recent.add(row.url);
    todo = urls.filter((u) => !recent.has(u));
  }

  for (const c of chunk(todo, 100)) {
    await env.QUEUE.sendBatch(c.map((url) => ({ body: { url } })));
  }
  return json({ received: urls.length, enqueued: todo.length, skipped: urls.length - todo.length });
}

/** GET /api/results?after=<url>&limit=N — keyset pagination over all results. */
async function handleResults(url: URL, env: Env): Promise<Response> {
  const after = url.searchParams.get("after") ?? "";
  const limit = Math.min(Number(url.searchParams.get("limit") ?? "2000"), 5000);
  const { results } = await env.DB.prepare("SELECT * FROM results WHERE url > ? ORDER BY url LIMIT ?").bind(after, limit).all();
  return json({ results, next: results.length === limit ? (results[results.length - 1] as { url: string }).url : null });
}

async function handleStats(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare("SELECT verdict, COUNT(*) AS n FROM results GROUP BY verdict ORDER BY n DESC").all();
  const t = await env.DB.prepare("SELECT COUNT(*) AS checked, MAX(checked_at) AS last FROM results").first<{ checked: number; last: string | null }>();
  return json({ verdicts: results, checked: t?.checked ?? 0, last: t?.last ?? null });
}

/** Serve the report parquet from R2 with Range support (DuckDB-WASM reads it in pieces). */
async function handleReport(req: Request, env: Env): Promise<Response> {
  const name = new URL(req.url).pathname.replace(/^\/data\//, "");
  if (!Object.hasOwn(REPORT_FILES, name)) return new Response("not found", { status: 404 });

  const headers = new Headers({
    "accept-ranges": "bytes",
    "content-type": REPORT_FILES[name],
    "cache-control": "public, max-age=300",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "content-length, content-range, accept-ranges, etag",
  });

  if (req.method === "HEAD") {
    const head = await env.BUCKET.head(name);
    if (!head) return new Response(null, { status: 404 });
    headers.set("content-length", String(head.size));
    headers.set("etag", head.httpEtag);
    return new Response(null, { headers });
  }

  const obj = await env.BUCKET.get(name, { range: req.headers, onlyIf: req.headers });
  if (!obj) return new Response("report not uploaded yet — run `npm run export`", { status: 404 });
  headers.set("etag", obj.httpEtag);
  if (!("body" in obj)) return new Response(null, { status: 304, headers });

  const r = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (req.headers.has("range") && r) {
    const offset = r.suffix !== undefined ? obj.size - r.suffix : (r.offset ?? 0);
    const length = r.suffix !== undefined ? r.suffix : (r.length ?? obj.size - offset);
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("content-length", String(obj.size));
  return new Response(obj.body, { headers });
}

const UPSERT = `INSERT OR REPLACE INTO results
  (url, checked_at, verdict, detail, http_status, final_url, final_domain, redirect_count, chain,
   https_ok, https_final_url, suggested_url, title, nameservers, structured)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function bindResult(stmt: D1PreparedStatement, r: CheckResult): D1PreparedStatement {
  return stmt.bind(
    r.url, r.checked_at, r.verdict, r.detail, r.http_status, r.final_url, r.final_domain, r.redirect_count,
    r.chain, r.https_ok, r.https_final_url, r.suggested_url, r.title, r.nameservers, r.structured,
  );
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/data/")) return handleReport(req, env);

    if (url.pathname.startsWith("/api/")) {
      if (!authorized(req, env)) return json({ error: "unauthorized" }, 401);
      if (url.pathname === "/api/enqueue" && req.method === "POST") return handleEnqueue(req, env);
      if (url.pathname === "/api/results" && req.method === "GET") return handleResults(url, env);
      if (url.pathname === "/api/stats" && req.method === "GET") return handleStats(env);
      if (url.pathname === "/api/check" && req.method === "GET") {
        // Debug helper: check one URL synchronously without storing it.
        const target = url.searchParams.get("url");
        if (!target) return json({ error: "missing url" }, 400);
        return json(await checkUrl(target, options(env)));
      }
      return json({ error: "not found" }, 404);
    }

    return env.ASSETS.fetch(req);
  },

  async queue(batch: MessageBatch<CheckMessage>, env: Env): Promise<void> {
    const opts: CheckOptions = {
      ...options(env),
      allowFetch: async (domain) => {
        const gate = env.DOMAIN_GATE.get(env.DOMAIN_GATE.idFromName(domain));
        const r = await gate.acquire(Number(env.DOMAIN_INTERVAL_MS || "3000"), 8000);
        if ("retryAfterMs" in r) return false;
        if (r.waitMs > 0) await new Promise((res) => setTimeout(res, r.waitMs));
        return true;
      },
    };
    const hold = new Set((env.HOLD_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean));
    const todo = batch.messages.filter((msg) => {
      const d = registrableDomain(msg.body.url);
      if (d && hold.has(d)) {
        msg.ack(); // dropped unchecked; re-enqueue later once throttling allows
        return false;
      }
      return true;
    });
    const done: { msg: Message<CheckMessage>; result: CheckResult }[] = [];
    // Workers allow 6 simultaneous outbound connections per invocation; each check
    // runs the http and https variants in parallel, so 3 checks at a time saturates it.
    await pool(todo, 3, async (msg) => {
      try {
        done.push({ msg, result: await checkUrl(msg.body.url, opts) });
      } catch (e) {
        if (e instanceof RateLimitedError) {
          // Re-send as a fresh delayed message instead of retry(), so waiting for a busy domain
          // doesn't use up max_retries and land the URL in the DLQ. Random spread avoids herds.
          await env.QUEUE.send(msg.body, { delaySeconds: 120 + Math.floor(Math.random() * 600) });
          msg.ack();
          return;
        }
        console.error("check failed", msg.body.url, e);
        msg.retry({ delaySeconds: 60 });
      }
    });
    if (done.length) {
      const stmt = env.DB.prepare(UPSERT);
      // Ack only after results are durably stored; a failed write retries the messages.
      await env.DB.batch(done.map((d) => bindResult(stmt, d.result)));
      for (const d of done) d.msg.ack();
    }
  },
} satisfies ExportedHandler<Env, CheckMessage>;

function options(env: Env) {
  return { userAgent: env.USER_AGENT, timeoutMs: Number(env.FETCH_TIMEOUT_MS || "15000") };
}
