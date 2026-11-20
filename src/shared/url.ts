import { parse as parseHost, getDomain } from "tldts";

/**
 * Keys osmium pre-filters on. osmium only supports prefix wildcards, so suffix
 * keys like `brand:website` have to be listed explicitly. Every tag on a matched
 * object is then run through `isUrlKey`, so this list only needs to be "wide enough".
 */
export const OSMIUM_FILTERS = [
  "nwr/website",
  "nwr/website:*",
  "nwr/url",
  "nwr/url:*",
  "nwr/contact:website",
  "nwr/contact:url",
  "nwr/brand:website",
  "nwr/operator:website",
  "nwr/operator:url",
  "nwr/network:website",
  "nwr/owner:website",
  "nwr/subject:website",
  "nwr/heritage:website",
  "nwr/architect:website",
];

const EXCLUDED_FIRST = new Set(["source", "note", "fixme", "FIXME", "check_date", "disused", "was", "removed", "demolished", "abandoned", "old"]);
const EXCLUDED_LAST = new Set(["check_date", "note", "source", "fixme"]);

export function isUrlKey(key: string): boolean {
  const segs = key.split(":");
  if (!segs.some((s) => s === "website" || s === "url")) return false;
  if (EXCLUDED_FIRST.has(segs[0])) return false;
  if (segs.length > 1 && EXCLUDED_LAST.has(segs[segs.length - 1])) return false;
  return true;
}

/** Issues that mean the value can't be checked over HTTP at all. */
export const BLOCKING_ISSUES = new Set(["empty", "email", "bad_scheme", "unparseable", "invalid_host", "ip_host"]);

export interface ValuePart {
  part: number;
  partValue: string;
  /** Normalized URL to check over HTTP, or null if the value is unusable. */
  url: string | null;
  /** Problem codes, most severe first. */
  issues: string[];
}

const SOCIAL_DOMAINS = new Set([
  "facebook.com", "fb.com", "instagram.com", "twitter.com", "x.com", "tiktok.com",
  "linkedin.com", "youtube.com", "vk.com", "linktr.ee", "wa.me", "t.me",
]);

const EMAIL_RE = /^(mailto:)?[^\s@/]+@[^\s@/]+\.[a-z]{2,}$/i;
// Things like "http//", "htttp//", "https;//", "http:\\" (no proper "scheme:" prefix)
const MANGLED_SCHEME_RE = /^h?t{1,3}ps?\s*[:;]*\s*[\\/]+/i;

export function analyzeValue(raw: string): ValuePart[] {
  const pieces = raw.includes(";") ? raw.split(";") : [raw];
  const multi = pieces.length > 1;
  return pieces.map((piece, part) => {
    const issues: string[] = [];
    if (multi) issues.push("multiple_values");
    const r = analyzePiece(piece, issues);
    return { part, partValue: piece, url: r, issues: sortIssues(issues) };
  });
}

function analyzePiece(piece: string, issues: string[]): string | null {
  let v = piece;
  if (v !== v.trim()) issues.push("whitespace");
  v = v.trim();
  if (!v) {
    issues.push("empty");
    return null;
  }
  if (EMAIL_RE.test(v)) {
    issues.push("email");
    return null;
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(v);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      // "www.example.com:8080" parses as scheme "www.example.com" — treat as missing scheme
      if (scheme.includes(".")) {
        issues.push("missing_scheme");
        v = "http://" + v;
      } else {
        issues.push("bad_scheme");
        return null;
      }
    } else if (!/^https?:\/\/[^/]/i.test(v)) {
      issues.push("bad_scheme");
      return null;
    }
  } else if (MANGLED_SCHEME_RE.test(v)) {
    issues.push("bad_scheme");
    return null;
  } else {
    issues.push("missing_scheme");
    v = "http://" + v.replace(/^\/\//, "");
  }

  if (/\s/.test(v)) {
    issues.push("whitespace");
  }

  let u: URL;
  try {
    u = new URL(v);
  } catch {
    issues.push("unparseable");
    return null;
  }

  const host = u.hostname;
  // ICANN-only parse: private suffixes (github.io, httpbin.org…) all sit under ICANN TLDs.
  const info = parseHost(host);
  if (info.isIp) {
    issues.push("ip_host");
    return null;
  }
  if (!info.domain || !info.isIcann || host.includes("_") || host.endsWith(".")) {
    issues.push("invalid_host");
    return null;
  }
  if (u.username || u.password) issues.push("credentials");

  const d = getDomain(host);
  if (d && SOCIAL_DOMAINS.has(d)) issues.push("social_media");

  u.hash = "";
  return u.href;
}

const SEVERITY = [
  "empty", "unparseable", "bad_scheme", "email", "invalid_host", "ip_host",
  "whitespace", "credentials", "missing_scheme", "multiple_values", "social_media",
];

function sortIssues(issues: string[]): string[] {
  return [...new Set(issues)].sort((a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b));
}

export function registrableDomain(urlOrHost: string): string | null {
  try {
    const host = urlOrHost.includes("://") ? new URL(urlOrHost).hostname : urlOrHost;
    // Prefer private-suffix domains (foo.github.io), but fall back to ICANN when the
    // host *is* a private suffix (httpbin.org, github.io).
    return getDomain(host, { allowPrivateDomains: true }) ?? getDomain(host) ?? host.toLowerCase();
  } catch {
    return null;
  }
}

export function isIpHost(host: string): boolean {
  return parseHost(host).isIp === true;
}
