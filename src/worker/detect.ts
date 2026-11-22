/**
 * Heuristics for parked / for-sale domains and hijacked-domain spam.
 * These lists are deliberately conservative; extend them as false negatives show up
 * in the dashboard.
 */

/**
 * Nameserver domains used by domain-parking / domain-marketplace services. Only a hint:
 * registrars also use these for ordinary, working sites, so a parking nameserver is noted in
 * `detail` but never makes a site `parked` on its own.
 */
export const PARKING_NAMESERVERS = [
  "sedoparking.com",
  "parkingcrew.net",
  "bodis.com",
  "above.com",
  "undeveloped.com", // Dan.com
  "afternic.com",
  "hugedomains.com",
  "parklogic.com",
  "uniregistrymarket.link",
  "dnparking.com",
  "parking.reg.ru",
  "ztomy.com",
  "domainnamesales.com",
  "fabulous.com",
  "park-my-domain.net",
];

/** Registrable domains that a "website" should never end up on. */
export const PARKING_DESTINATIONS = new Set([
  "sedo.com",
  "dan.com",
  "afternic.com",
  "hugedomains.com",
  "buydomains.com",
  "domainmarket.com",
  "atom.com",
  "squadhelp.com",
  "undeveloped.com",
  "bodis.com",
  "parkingcrew.net",
  "efty.com",
  "brandbucket.com",
  "domainagents.com",
  "expireddomains.com",
  "impactdomains.com",
  "domainnamesales.com",
]);

/** Matched against the page's visible text (title included), not its markup or scripts. */
const PARKING_TEXT_PATTERNS: [RegExp, string][] = [
  [/this (?:domain(?: name)?|website|site) (?:is|may be) for sale/i, "for_sale_text"],
  [/buy this domain/i, "for_sale_text"],
  [/the domain .{0,60} is for sale/i, "for_sale_text"],
  [/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,} (?:is|may be) for sale\b/i, "for_sale_text"],
  [/\bdomain (?:name )?for sale\b/i, "for_sale_text"],
  [/make an offer on this domain/i, "for_sale_text"],
  [/inquire about (?:this|the) domain/i, "for_sale_text"],
  [/(?:this )?domain(?: name)? is available for (?:purchase|sale)/i, "for_sale_text"],
  [/(?:this )?domain (?:is |has been )?parked/i, "parked_text"],
  [/parked free,? courtesy of/i, "parked_text"],
  [/this domain has expired/i, "expired_text"],
  [/domain (?:name )?(?:has )?expired and is pending renewal/i, "expired_text"],
];

/** Matched against the raw HTML: parking-service scripts and links. */
const PARKING_MARKUP_PATTERNS: [RegExp, string][] = [
  [/window\.park\s*=/, "parking_script"],
  [/sedoparking\.com|parkingcrew\.net|bodis\.com\/|img\.sedoparking/i, "parking_script"],
  [/afternic\.com\/forsale/i, "for_sale_link"],
];

/** Strong indicators of hijacked/expired domains reused for gambling or pharma spam. */
// No loan patterns: payday lenders are real storefront businesses in many countries.
const SPAM_PATTERNS: [RegExp, string][] = [
  [/slot\s*gacor/gi, "slot gacor"],
  [/situs\s+(?:slot|judi|togel)/gi, "situs slot/judi/togel"],
  [/judi\s+(?:online|bola|slot)/gi, "judi online/bola/slot"],
  [/\btogel\b/gi, "togel"],
  [/\bslot\s?(?:88|777|online|thailand|demo)\b/gi, "slot 88/777/online"],
  [/\bmaxwin\b/gi, "maxwin"],
  [/\bsbobet\b/gi, "sbobet"],
  [/bandar\s*(?:bola|togel|slot)/gi, "bandar bola/togel/slot"],
  [/\bscatter\s+hitam\b/gi, "scatter hitam"],
  [/\bbuy\s+(?:cheap\s+)?(?:viagra|cialis|levitra)\b/gi, "buy viagra/cialis"],
  [/\breplica\s+watches\b/gi, "replica watches"],
];

/**
 * Distinct spam patterns a page must match before it counts as spam: two on its own domain,
 * or one when the link was redirected to a different domain (the usual hijack).
 */
const SPAM_MIN_PATTERNS = 2;
const SPAM_MIN_PATTERNS_OFFSITE = 1;

/**
 * Roughly the text a visitor sees: markup, scripts, styles, comments and attribute values
 * (including meta keywords) removed. Spam injected into hidden elements still counts, since
 * hiding it doesn't make the site any less hacked.
 */
export function visibleText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function isParkingNameserver(ns: string): boolean {
  const n = ns.toLowerCase().replace(/\.$/, "");
  return PARKING_NAMESERVERS.some((p) => n === p || n.endsWith("." + p));
}

/** `text` is visibleText(html). */
export function parkingReasonFromBody(html: string, text = visibleText(html)): string | null {
  for (const [re, reason] of PARKING_TEXT_PATTERNS) {
    const m = re.exec(text);
    if (m) return `${reason}:"${m[0].slice(0, 60)}"`;
  }
  for (const [re, reason] of PARKING_MARKUP_PATTERNS) {
    if (re.test(html)) return reason;
  }
  return null;
}

/**
 * Returns which spam patterns matched and how often ("slot gacor x4, togel x2"), or null.
 * Needs SPAM_MIN_PATTERNS distinct patterns in the visible text: one stray phrase (a
 * curling club's "slot online" booking) isn't enough. `text` is visibleText(html), which
 * includes the title.
 */
export function spamReason(html: string, text = visibleText(html), offsite = false): string | null {
  const hits: string[] = [];
  for (const [re, label] of SPAM_PATTERNS) {
    const n = text.match(re)?.length ?? 0;
    if (n > 0) hits.push(`${label} x${n}`);
  }
  return hits.length >= (offsite ? SPAM_MIN_PATTERNS_OFFSITE : SPAM_MIN_PATTERNS) ? `spam:${hits.join(", ")}${offsite && hits.length < SPAM_MIN_PATTERNS ? " (after an off-site redirect)" : ""}` : null;
}

export function extractTitle(html: string): string | null {
  const m = /<title[^>]*>([\s\S]{0,500}?)<\/title>/i.exec(html);
  if (!m) return null;
  return decodeEntities(m[1]).replace(/\s+/g, " ").trim().slice(0, 300) || null;
}

export function extractMetaRefresh(html: string): string | null {
  const m = /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*>/i.exec(html);
  if (!m) return null;
  const c = /content\s*=\s*["']?\s*\d*\s*;?\s*url\s*=\s*['"]?([^"'>\s]+)/i.exec(m[0]);
  return c ? decodeEntities(c[1]) : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}
