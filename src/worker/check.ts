import { registrableDomain, isIpHost } from "../shared/url";
import {
  PARKING_DESTINATIONS,
  isParkingNameserver,
  parkingReasonFromBody,
  spamReason,
  extractTitle,
  extractMetaRefresh,
  visibleText,
} from "./detect";
import { extractStructured } from "../shared/structured";

export type Verdict =
  | "ok"
  | "redirect" // same-site redirect(s) to a working page
  | "offsite_redirect" // ends on a different registrable domain
  | "parked"
  | "spam"
  | "dns_dead"
  | "tls_error"
  | "connect_error"
  | "timeout"
  | "redirect_error" // loop / too many / non-http target
  | "http_error" // 4xx (not auth/bot) or 5xx
  | "deep_link_dead" // 404/410 on a sub-page, but the site's home page works
  | "blocked" // 401/403/429/challenge — inconclusive, probably bot protection
  | "skipped";

export interface Hop {
  url: string;
  status: number;
  location?: string;
  kind?: "meta-refresh";
}

export interface CheckResult {
  url: string;
  checked_at: string;
  verdict: Verdict;
  detail: string | null;
  http_status: number | null;
  final_url: string | null;
  final_domain: string | null;
  redirect_count: number;
  chain: string; // JSON-encoded Hop[]
  https_ok: number | null; // 1/0 for http:// URLs, null for https://
  https_final_url: string | null;
  suggested_url: string | null;
  title: string | null;
  nameservers: string | null;
  /** JSON: schema.org place data found on the page ({...SitePlace, candidates}), or null. */
  structured: string | null;
}

export interface CheckOptions {
  userAgent: string;
  timeoutMs: number;
  maxHops?: number;
  maxBodyBytes?: number;
  /** Per-domain politeness gate, consulted before every fetch (including redirect hops). */
  allowFetch?: (domain: string) => Promise<boolean>;
}

/** Thrown when a domain is over its request budget; the caller should retry the whole check later. */
export class RateLimitedError extends Error {
  constructor(public domain: string) {
    super(`rate limited: ${domain}`);
  }
}

type FetchError = "tls_error" | "connect_error" | "timeout" | "redirect_error";

interface ChainOutcome {
  chain: Hop[];
  finalUrl: string;
  status: number | null;
  error: FetchError | null;
  errorDetail: string | null;
  html: string | null;
  blocked: boolean;
}

const DOH = "https://cloudflare-dns.com/dns-query";

interface DohAnswer {
  type: number;
  data: string;
}

async function doh(name: string, type: string): Promise<{ status: number; answers: DohAnswer[] } | null> {
  try {
    const res = await fetch(`${DOH}?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { Status: number; Answer?: DohAnswer[] };
    return { status: j.Status, answers: j.Answer ?? [] };
  } catch {
    return null;
  }
}

/** Returns "nxdomain" / "no_address" if the host clearly doesn't resolve, else null (unknown = assume ok). */
async function dnsProblem(host: string): Promise<string | null> {
  const a = await doh(host, "A");
  if (!a) return null;
  if (a.status === 3) return "nxdomain";
  if (a.status !== 0) return null; // SERVFAIL etc: let the fetch decide
  if (a.answers.some((x) => x.type === 1 || x.type === 5)) return null;
  const aaaa = await doh(host, "AAAA");
  if (aaaa && aaaa.status === 0 && !aaaa.answers.some((x) => x.type === 28 || x.type === 5)) return "no_address";
  return null;
}

async function nameservers(domain: string): Promise<string[]> {
  const r = await doh(domain, "NS");
  if (!r) return [];
  return r.answers.filter((a) => a.type === 2).map((a) => a.data.toLowerCase().replace(/\.$/, ""));
}

async function readLimited(res: Response, limit: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(Math.min(total, limit));
  let off = 0;
  for (const c of chunks) {
    const n = Math.min(c.byteLength, buf.length - off);
    buf.set(c.subarray(0, n), off);
    off += n;
    if (off >= buf.length) break;
  }
  return new TextDecoder("utf-8").decode(buf);
}

/** Cloudflare edge errors that Workers surface as responses rather than exceptions. */
function cloudflareEdgeError(status: number): FetchError | null {
  if (status === 525 || status === 526) return "tls_error";
  if (status === 521 || status === 522 || status === 523 || status === 530) return "connect_error";
  if (status === 524) return "timeout";
  return null;
}

function isBlocked(res: Response): boolean {
  if (res.headers.get("cf-mitigated") === "challenge") return true;
  const s = res.status;
  // 520: Cloudflare got an empty or unexpected reply from the origin, which is often a bot
  // filter dropping the request rather than a broken site.
  return s === 401 || s === 403 || s === 429 || s === 520 || s === 999 || (s === 503 && res.headers.get("server") === "cloudflare");
}

async function followChain(start: string, opts: CheckOptions): Promise<ChainOutcome> {
  const maxHops = opts.maxHops ?? 10;
  const chain: Hop[] = [];
  const seen = new Set<string>();
  // Cookies set along the chain, per registrable domain. Many sites redirect to set a cookie
  // and then back to the same URL; without sending it back, that looks like a loop.
  const jar = new Map<string, Map<string, string>>();
  let current = start;

  for (let i = 0; i <= maxHops; i++) {
    const domain = registrableDomain(current) ?? new URL(current).hostname;
    const cookies = jar.get(domain);
    const cookieHeader = cookies?.size ? [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") : "";
    // Revisiting a URL only counts as a loop if we have nothing new to send it.
    const visit = `${current}\n${cookieHeader}`;
    if (seen.has(visit)) {
      return { chain, finalUrl: current, status: null, error: "redirect_error", errorDetail: "redirect_loop", html: null, blocked: false };
    }
    seen.add(visit);

    if (isIpHost(new URL(current).hostname) && i > 0) {
      // Workers can't fetch bare IPs; record where it went and stop.
      return { chain, finalUrl: current, status: null, error: "redirect_error", errorDetail: "redirect_to_ip", html: null, blocked: false };
    }

    if (opts.allowFetch && !(await opts.allowFetch(domain))) throw new RateLimitedError(domain);

    let res: Response;
    try {
      res = await fetch(current, {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent": opts.userAgent,
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "accept-language": "en;q=0.8,*;q=0.5",
          ...(cookieHeader ? { cookie: cookieHeader } : {}),
        },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      // workerd reports certificate failures (expired, self-signed, wrong host) as an opaque
      // "internal error; reference = ..." on https URLs; refused/reset connections say otherwise.
      const tls = /tls|ssl|certificate/i.test(msg) || (current.startsWith("https:") && /internal error/i.test(msg));
      const kind: FetchError = /timeout|abort/i.test(msg) ? "timeout" : tls ? "tls_error" : "connect_error";
      return { chain, finalUrl: current, status: null, error: kind, errorDetail: msg.slice(0, 300), html: null, blocked: false };
    }

    const hop: Hop = { url: current, status: res.status };
    chain.push(hop);
    for (const c of res.headers.getSetCookie()) {
      const m = /^\s*([^=;\s]+)=([^;]*)/.exec(c);
      if (!m) continue;
      if (!jar.has(domain)) jar.set(domain, new Map());
      jar.get(domain)!.set(m[1], m[2]);
    }

    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      res.body?.cancel().catch(() => {});
      let next: string;
      try {
        next = new URL(loc, current).href;
      } catch {
        return { chain, finalUrl: current, status: res.status, error: "redirect_error", errorDetail: `bad_location:${loc.slice(0, 200)}`, html: null, blocked: false };
      }
      hop.location = next;
      if (!/^https?:/i.test(next)) {
        return { chain, finalUrl: next, status: res.status, error: "redirect_error", errorDetail: "non_http_redirect", html: null, blocked: false };
      }
      current = next;
      continue;
    }

    const edge = cloudflareEdgeError(res.status);
    if (edge) {
      res.body?.cancel().catch(() => {});
      return { chain, finalUrl: current, status: res.status, error: edge, errorDetail: `cf_edge_${res.status}`, html: null, blocked: false };
    }

    const ctype = res.headers.get("content-type") ?? "";
    let html: string | null = null;
    if (res.status < 400 && (ctype.includes("html") || ctype === "")) {
      html = await readLimited(res, opts.maxBodyBytes ?? 512 * 1024);
      const refresh = extractMetaRefresh(html);
      if (refresh) {
        try {
          const next = new URL(refresh, current).href;
          if (next !== current && /^https?:/i.test(next)) {
            hop.location = next;
            hop.kind = "meta-refresh";
            current = next;
            continue;
          }
        } catch {
          /* ignore bad refresh target */
        }
      }
    } else {
      res.body?.cancel().catch(() => {});
    }

    return { chain, finalUrl: current, status: res.status, error: null, errorDetail: null, html, blocked: isBlocked(res) };
  }
  return { chain, finalUrl: current, status: null, error: "redirect_error", errorDetail: "too_many_redirects", html: null, blocked: false };
}

const reachedOk = (o: ChainOutcome) => o.error === null && o.status !== null && o.status >= 200 && o.status < 300;

function stripSlash(s: string) {
  return s.replace(/\/$/, "");
}

/**
 * Suggest a replacement value that only changes scheme/host (never the path), and only
 * when the target is on the same registrable domain and actually works.
 */
function suggestion(original: string, candidate: string | null): string | null {
  if (!candidate) return null;
  const o = new URL(original);
  const c = new URL(candidate);
  if (registrableDomain(o.hostname) !== registrableDomain(c.hostname)) return null;
  if (o.protocol === c.protocol && o.host === c.host) return null;
  const out = `${c.protocol}//${c.host}${o.pathname}${o.search}`;
  return stripSlash(out) === stripSlash(original) ? null : out;
}

/** For a dead sub-page: does the site's home page load? False for the home page itself. */
async function homePageWorks(pageUrl: string, opts: CheckOptions): Promise<boolean> {
  const u = new URL(pageUrl);
  if (u.pathname === "/" && !u.search) return false;
  const home = await followChain(`${u.protocol}//${u.host}/`, opts);
  return reachedOk(home) && registrableDomain(home.finalUrl) === registrableDomain(pageUrl);
}

export async function checkUrl(url: string, opts: CheckOptions): Promise<CheckResult> {
  const base: CheckResult = {
    url,
    checked_at: new Date().toISOString(),
    verdict: "skipped",
    detail: null,
    http_status: null,
    final_url: null,
    final_domain: null,
    redirect_count: 0,
    chain: "[]",
    https_ok: null,
    https_final_url: null,
    suggested_url: null,
    title: null,
    nameservers: null,
    structured: null,
  };

  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ...base, detail: "unparseable" };
  }
  if (isIpHost(u.hostname)) return { ...base, detail: "ip_host" };
  if (u.port && !["80", "443", "8080", "8443"].includes(u.port)) return { ...base, detail: `port_${u.port}` };

  const origDomain = registrableDomain(u.hostname);
  const [dns, ns] = await Promise.all([dnsProblem(u.hostname), origDomain ? nameservers(origDomain) : Promise.resolve([])]);
  base.nameservers = ns.length ? ns.join(",") : null;
  // A hint only (see PARKING_NAMESERVERS): it's added to detail, never a verdict by itself.
  const parkedNs = ns.find(isParkingNameserver);
  const nsHint = parkedNs ? `; parking ns:${parkedNs}` : "";

  if (dns) return { ...base, verdict: "dns_dead", detail: dns + nsHint };

  const isHttp = u.protocol === "http:";
  const httpsUrl = isHttp ? "https://" + url.slice("http://".length) : null;
  const [primary, httpsVariant] = await Promise.all([
    followChain(url, opts),
    httpsUrl ? followChain(httpsUrl, opts) : Promise.resolve(null),
  ]);

  // If the original fails but the https variant works, judge the site by the working one.
  const effective = !reachedOk(primary) && httpsVariant && reachedOk(httpsVariant) ? httpsVariant : primary;
  const finalDomain = registrableDomain(effective.finalUrl);
  const title = effective.html ? extractTitle(effective.html) : null;

  const result: CheckResult = {
    ...base,
    http_status: effective.status,
    final_url: effective.finalUrl,
    final_domain: finalDomain,
    redirect_count: Math.max(0, effective.chain.length - 1),
    chain: JSON.stringify(effective.chain),
    title,
  };

  if (httpsVariant) {
    const sameSite = registrableDomain(httpsVariant.finalUrl) === registrableDomain(primary.finalUrl) || !reachedOk(primary);
    result.https_ok = reachedOk(httpsVariant) && sameSite ? 1 : 0;
    result.https_final_url = httpsVariant.finalUrl;
  }

  // Verdict, most important first.
  const text = effective.html ? visibleText(effective.html) : null;
  const offsite = !!(origDomain && finalDomain && origDomain !== finalDomain);
  const spam = effective.html ? spamReason(effective.html, text!, offsite) : null;
  const parkedBody = effective.html ? parkingReasonFromBody(effective.html, text!) : null;
  // A marketplace anywhere in the chain counts, even when its lander then serves a bot
  // challenge (403) or fails: the redirect itself is the evidence.
  const marketplace = [...effective.chain.map((h) => h.url), effective.finalUrl]
    .map((h) => registrableDomain(h))
    .find((d) => d && PARKING_DESTINATIONS.has(d));
  if (spam) {
    result.verdict = "spam";
    result.detail = spam;
  } else if (marketplace) {
    result.verdict = "parked";
    result.detail = `redirects_to:${marketplace}${nsHint}`;
  } else if (parkedBody && reachedOk(effective)) {
    result.verdict = "parked";
    result.detail = parkedBody + nsHint;
  } else if (effective.error) {
    result.verdict = effective.error;
    result.detail = effective.errorDetail;
  } else if (effective.blocked && offsite) {
    // Where the link goes matters more than the destination's bot wall.
    result.verdict = "offsite_redirect";
    result.detail = `${origDomain} -> ${finalDomain}; destination blocked (status_${effective.status})`;
  } else if (effective.blocked) {
    result.verdict = "blocked";
    result.detail = `status_${effective.status}`;
  } else if (effective.status !== null && effective.status >= 400) {
    result.verdict = "http_error";
    result.detail = `status_${effective.status}`;
    if ((effective.status === 404 || effective.status === 410) && (await homePageWorks(effective.finalUrl, opts))) {
      result.verdict = "deep_link_dead";
      result.detail = `status_${effective.status}; home page works`;
    }
  } else if (offsite) {
    result.verdict = "offsite_redirect";
    result.detail = `${origDomain} -> ${finalDomain}`;
  } else if (result.redirect_count > 0) {
    result.verdict = "redirect";
  } else {
    result.verdict = "ok";
  }
  if (nsHint && !result.detail?.includes("parking ns:")) result.detail = result.detail ? result.detail + nsHint : nsHint.slice(2);

  if ((result.verdict === "ok" || result.verdict === "redirect") && effective.html) {
    try {
      const sd = extractStructured(effective.html);
      if (sd.place) result.structured = JSON.stringify({ ...sd.place, candidates: sd.candidates });
    } catch (e) {
      console.error("structured data extraction failed", url, e);
    }
  }

  if (result.verdict === "ok" || result.verdict === "redirect") {
    const permanent = effective.chain.slice(0, -1).every((h) => h.status === 301 || h.status === 308);
    const candidate = result.https_ok ? httpsVariant!.finalUrl : permanent ? effective.finalUrl : null;
    result.suggested_url = suggestion(url, candidate);
  }

  return result;
}
