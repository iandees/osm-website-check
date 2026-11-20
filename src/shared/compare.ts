/**
 * Compare a website's schema.org place data with the OSM object that links to it.
 * Conservative by design: anything ambiguous is skipped rather than reported.
 */
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/min";
import type { SitePlace } from "./structured";
import { parseOpeningHours, sameWeek } from "./hours";

/** OSM tags the comparison reads (extract keeps these per object). */
export const OSM_COMPARE_KEYS = [
  "phone", "contact:phone", "mobile", "contact:mobile",
  "opening_hours",
  "addr:housenumber", "addr:street", "addr:postcode", "addr:city", "addr:country",
];

/** Only these keys describe the place itself; brand:website/operator:website point at the organization. */
const PLACE_KEYS = new Set(["website", "contact:website", "url"]);

/** Site coordinates farther than this from the OSM object mean the data is for some other location. */
const FAR_METERS = 1000;

export interface Comparison {
  findings: string[];
  /** Tag values to add, for findings like phone_missing. */
  suggest: Record<string, string>;
  site_phone: string | null;
  site_opening_hours: string | null;
  site_address: string | null;
  site_distance_m: number | null;
}

function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

/**
 * Comparable phone key: E.164 when libphonenumber can parse it (handles +32 vs 0032 vs the
 * national trunk 0), else the last 8 digits.
 */
function phoneKey(p: string, country: string | null): string | null {
  const cc = country && /^[A-Z]{2}$/i.test(country) ? (country.toUpperCase() as CountryCode) : undefined;
  const n = parsePhoneNumberFromString(p, cc);
  if (n?.isValid()) return n.number;
  const d = p.replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-8) : null;
}

/** Format as an international number (ITU E.123, as the OSM wiki recommends) when possible. */
export function formatPhone(raw: string, country: string | null): string {
  const cc = country && /^[A-Z]{2}$/i.test(country) ? (country.toUpperCase() as CountryCode) : undefined;
  const n = parsePhoneNumberFromString(raw, cc);
  return n?.isValid() ? n.formatInternational() : raw;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");

export function compareWithOsm(
  key: string,
  tags: Record<string, string>,
  lat: number | null,
  lon: number | null,
  site: (SitePlace & { candidates?: number }) | null,
  countryCode: string | null,
): Comparison | null {
  if (!site || !PLACE_KEYS.has(key)) return null;

  const out: Comparison = {
    findings: [],
    suggest: {},
    site_phone: site.phones?.[0] ?? null,
    site_opening_hours: site.opening_hours ?? null,
    site_address: [site.street, [site.postcode, site.locality].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
    site_distance_m: null,
  };

  if ((site.candidates ?? 1) > 1) {
    out.findings.push("multiple_places");
    return out;
  }
  if (site.lat !== undefined && site.lon !== undefined && lat !== null && lon !== null) {
    out.site_distance_m = Math.round(haversine(lat, lon, site.lat, site.lon));
    if (out.site_distance_m > FAR_METERS) {
      out.findings.push("site_location_far");
      return out;
    }
  }

  const country = tags["addr:country"] ?? site.country ?? countryCode;

  // Phone
  const osmPhones = ["phone", "contact:phone", "mobile", "contact:mobile"].flatMap((k) => (tags[k] ? tags[k].split(";") : []));
  const sitePhones = site.phones ?? [];
  if (sitePhones.length) {
    if (!osmPhones.length) {
      out.findings.push("phone_missing");
      out.suggest.phone = formatPhone(sitePhones[0], country);
    } else {
      const osmKeys = new Set(osmPhones.map((p) => phoneKey(p, country)).filter(Boolean));
      if (!sitePhones.some((p) => osmKeys.has(phoneKey(p, country)))) out.findings.push("phone_differs");
    }
  }

  // Opening hours (only when the site's hours converted cleanly)
  if (site.opening_hours) {
    if (!tags.opening_hours) {
      out.findings.push("opening_hours_missing");
      out.suggest.opening_hours = site.opening_hours;
    } else {
      const a = parseOpeningHours(tags.opening_hours);
      const b = parseOpeningHours(site.opening_hours);
      if (a && b && !sameWeek(a, b)) out.findings.push("opening_hours_differ");
    }
  }

  // Address
  if (site.postcode && tags["addr:postcode"] && norm(site.postcode) !== norm(tags["addr:postcode"])) {
    out.findings.push("postcode_differs");
  }
  const hn = tags["addr:housenumber"];
  if (hn && site.street && /\d/.test(site.street)) {
    // "261 N DuPont Hwy" -> ["261"]; "Kerkstraat 5A" -> ["5a"]. A letter must touch the digits.
    const tokens = new Set((site.street.match(/\b\d+[a-z]?\b/gi) ?? []).map(norm));
    const wanted = norm(hn).split(/[;,-]/).filter(Boolean);
    if (!wanted.some((w) => tokens.has(w))) out.findings.push("housenumber_differs");
  }

  return out;
}
