/**
 * Heuristics for parked / for-sale domains and hijacked-domain spam.
 * These lists are deliberately conservative; extend them as false negatives show up
 * in the dashboard.
 */

/** Nameserver domains used by domain-parking / domain-marketplace services. */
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
]);

const PARKING_BODY_PATTERNS: [RegExp, string][] = [
  [/this domain (?:name )?(?:is|may be) for sale/i, "for_sale_text"],
  [/buy this domain/i, "for_sale_text"],
  [/the domain [^<]{0,60} is for sale/i, "for_sale_text"],
  [/(?:this )?domain (?:is |has been )?parked/i, "parked_text"],
  [/parked free,? courtesy of/i, "parked_text"],
  [/this domain has expired/i, "expired_text"],
  [/domain (?:name )?(?:has )?expired and is pending renewal/i, "expired_text"],
  [/window\.park\s*=/, "parking_script"],
  [/sedoparking\.com|parkingcrew\.net|bodis\.com\/|img\.sedoparking/i, "parking_script"],
  [/afternic\.com\/forsale/i, "for_sale_text"],
];

/** Strong indicators of hijacked/expired domains reused for gambling or pharma spam. */
// No loan patterns: payday lenders are real storefront businesses in many countries.
const SPAM_PATTERNS: RegExp[] = [
  /slot\s*gacor/i,
  /situs\s+(?:slot|judi|togel)/i,
  /judi\s+(?:online|bola|slot)/i,
  /\btogel\b/i,
  /\bslot\s?(?:88|777|online|thailand|demo)\b/i,
  /\bmaxwin\b/i,
  /\bsbobet\b/i,
  /bandar\s*(?:bola|togel|slot)/i,
  /\bscatter\s+hitam\b/i,
  /\bbuy\s+(?:cheap\s+)?(?:viagra|cialis|levitra)\b/i,
  /\breplica\s+watches\b/i,
];

export function isParkingNameserver(ns: string): boolean {
  const n = ns.toLowerCase().replace(/\.$/, "");
  return PARKING_NAMESERVERS.some((p) => n === p || n.endsWith("." + p));
}

export function parkingReasonFromBody(html: string): string | null {
  for (const [re, reason] of PARKING_BODY_PATTERNS) {
    if (re.test(html)) return reason;
  }
  return null;
}

/** Returns a description of the spam match, or null. Title matches count double. */
export function spamReason(title: string | null, html: string): string | null {
  let score = 0;
  const hits: string[] = [];
  for (const re of SPAM_PATTERNS) {
    if (title && re.test(title)) {
      score += 2;
      hits.push(re.source);
    } else {
      const g = new RegExp(re.source, "gi");
      const n = Math.min((html.match(g) || []).length, 3);
      if (n > 0) {
        score += n;
        hits.push(re.source);
      }
    }
  }
  return score >= 2 ? `spam:${hits.slice(0, 3).join("|")}` : null;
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
