/**
 * Extract schema.org place/business data from a page's JSON-LD and microdata, normalized
 * to the fields we can compare with OSM tags.
 */
import { Parser } from "htmlparser2";
import { decodeHTML } from "entities";
import { specToOpeningHours, schemaTextToOpeningHours } from "./hours";

export interface SitePlace {
  source: "json-ld" | "microdata";
  type: string;
  name?: string;
  phones?: string[];
  email?: string;
  street?: string;
  postcode?: string;
  locality?: string;
  country?: string;
  lat?: number;
  lon?: number;
  /** Converted to OSM opening_hours syntax; absent if the site's format couldn't be converted. */
  opening_hours?: string;
  same_as?: string[];
}

export interface StructuredResult {
  place: SitePlace | null;
  /** Number of distinct places on the page (a chain's store list, say). >1 means ambiguous. */
  candidates: number;
}

type Obj = Record<string, unknown>;

const MAX = 200;
const str = (v: unknown): string | undefined => {
  if (Array.isArray(v)) return str(v[0]);
  if (v && typeof v === "object") return str((v as Obj)["@value"] ?? (v as Obj).name);
  if (typeof v === "number") return String(v);
  if (typeof v !== "string") return undefined;
  // Some sites HTML-escape text inside JSON-LD ("Hardee&#x27;s"); script content isn't decoded by the parser.
  const s = decodeHTML(v).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, MAX) : undefined;
};
const strs = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).map(str).filter((s): s is string => !!s);
const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim().replace(",", ".")) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const typeName = (t: unknown): string =>
  strs(t)
    .map((s) => s.replace(/^https?:\/\/schema\.org\//i, ""))
    .join(",");

/** Types that describe pages/sites, not places. */
const NON_PLACE = /^(WebSite|WebPage|BreadcrumbList|ListItem|ImageObject|SearchAction|Person|Article|BlogPosting|Product|Offer|FAQPage|Question|Answer|VideoObject|ItemList|SiteNavigationElement|ReadAction|EntryPoint)$/i;

function normalize(o: Obj, source: SitePlace["source"]): SitePlace | null {
  const type = typeName(o["@type"]);
  if (!type || type.split(",").every((t) => NON_PLACE.test(t))) return null;

  const p: SitePlace = { source, type };
  p.name = str(o.name);
  const phones = strs(o.telephone).map((t) => t.replace(/^tel:/i, "").trim()).filter(Boolean);
  if (phones.length) p.phones = phones;
  p.email = str(o.email)?.replace(/^mailto:/i, "");

  const addr = Array.isArray(o.address) ? o.address[0] : o.address;
  if (typeof addr === "string") p.street = str(addr);
  else if (addr && typeof addr === "object") {
    const a = addr as Obj;
    p.street = str(a.streetAddress);
    p.postcode = str(a.postalCode);
    p.locality = str(a.addressLocality);
    p.country = str(a.addressCountry);
  }

  const geo = (Array.isArray(o.geo) ? o.geo[0] : o.geo) as Obj | undefined;
  const lat = num(geo?.latitude ?? o.latitude);
  const lon = num(geo?.longitude ?? o.longitude);
  if (lat !== undefined && lon !== undefined && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)) {
    p.lat = lat;
    p.lon = lon;
  }

  const hours = o.openingHoursSpecification
    ? specToOpeningHours(o.openingHoursSpecification)
    : o.openingHours
      ? schemaTextToOpeningHours(strs(o.openingHours))
      : null;
  if (hours) p.opening_hours = hours;

  const sameAs = strs(o.sameAs).filter((s) => /^https?:\/\//.test(s));
  if (sameAs.length) p.same_as = sameAs.slice(0, 10);

  const useful = p.phones || p.street || p.postcode || p.lat !== undefined || p.opening_hours;
  return useful ? p : null;
}

/** Walk a JSON-LD document and collect every typed node (handles @graph, arrays and nesting). */
function walk(v: unknown, out: Obj[], depth = 0) {
  if (depth > 8 || !v || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v) walk(x, out, depth + 1);
    return;
  }
  const o = v as Obj;
  if (o["@type"]) out.push(o);
  for (const [k, x] of Object.entries(o)) {
    // address/geo/openingHoursSpecification are parts of their parent, not separate places.
    if (k === "address" || k === "geo" || k === "openingHoursSpecification") continue;
    if (x && typeof x === "object") walk(x, out, depth + 1);
  }
}

interface MicroItem {
  type: string;
  props: Record<string, unknown[]>;
}

function microToObj(item: MicroItem): Obj {
  const o: Obj = { "@type": item.type.split(/\s+/)[0] ?? "" };
  for (const [k, vals] of Object.entries(item.props)) {
    const conv = vals.map((v) => (v && typeof v === "object" && "props" in (v as object) ? microToObj(v as MicroItem) : v));
    o[k] = conv.length === 1 ? conv[0] : conv;
  }
  return o;
}

const URL_ATTR: Record<string, string> = {
  a: "href", link: "href", area: "href", img: "src", audio: "src", video: "src", source: "src", iframe: "src", embed: "src",
  object: "data", time: "datetime", data: "value", meter: "value",
};

export function extractStructured(html: string): StructuredResult {
  const jsonLd: string[] = [];
  const topItems: MicroItem[] = [];
  const itemStack: MicroItem[] = [];
  type Open = { name: string; openedItem: boolean; capture?: { item: MicroItem; props: string[]; chunks: string[] }; ld?: string[] };
  const elStack: Open[] = [];

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        const rec: Open = { name, openedItem: false };
        if (name === "script" && /ld\+json/i.test(attrs.type ?? "")) rec.ld = [];
        const props = attrs.itemprop?.trim().split(/\s+/);
        const parent = itemStack[itemStack.length - 1];
        if ("itemscope" in attrs) {
          const item: MicroItem = { type: (attrs.itemtype ?? "").replace(/https?:\/\/schema\.org\//gi, ""), props: {} };
          if (props && parent) for (const p of props) (parent.props[p] ??= []).push(item);
          else topItems.push(item);
          itemStack.push(item);
          rec.openedItem = true;
        } else if (props && parent) {
          const attr = name === "meta" ? "content" : URL_ATTR[name];
          const v = attrs.content ?? (attr ? attrs[attr] : undefined);
          if (v !== undefined) for (const p of props) (parent.props[p] ??= []).push(v);
          else rec.capture = { item: parent, props, chunks: [] };
        }
        elStack.push(rec);
      },
      ontext(text) {
        for (const r of elStack) {
          if (r.capture) r.capture.chunks.push(text);
          if (r.ld) r.ld.push(text);
        }
      },
      onclosetag() {
        const rec = elStack.pop();
        if (!rec) return;
        if (rec.ld) jsonLd.push(rec.ld.join(""));
        if (rec.capture) {
          const t = rec.capture.chunks.join("").replace(/\s+/g, " ").trim();
          if (t) for (const p of rec.capture.props) (rec.capture.item.props[p] ??= []).push(t);
        }
        if (rec.openedItem) itemStack.pop();
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  parser.write(html);
  parser.end();

  const places: SitePlace[] = [];
  for (const raw of jsonLd) {
    const cleaned = raw.replace(/^\s*(<!--|\/\/<!\[CDATA\[|<!\[CDATA\[)/, "").replace(/(-->|\/\/\]\]>|\]\]>)\s*$/, "");
    let doc: unknown;
    try {
      doc = JSON.parse(cleaned);
    } catch {
      continue;
    }
    const nodes: Obj[] = [];
    walk(doc, nodes);
    for (const n of nodes) {
      const p = normalize(n, "json-ld");
      if (p) places.push(p);
    }
  }
  const flatten = (items: MicroItem[]): MicroItem[] =>
    items.flatMap((i) => [i, ...flatten(Object.values(i.props).flat().filter((v): v is MicroItem => !!v && typeof v === "object" && "props" in v))]);
  for (const item of flatten(topItems)) {
    const p = normalize(microToObj(item), "microdata");
    if (p) places.push(p);
  }

  return pick(places);
}

function score(p: SitePlace): number {
  let s = 0;
  if (p.lat !== undefined) s += 2;
  if (p.street || p.postcode) s += 2;
  if (p.opening_hours) s += 2;
  if (p.phones) s += 1;
  if (/^(Organization|Corporation)$/i.test(p.type)) s -= 1;
  return s;
}

function pick(places: SitePlace[]): StructuredResult {
  if (!places.length) return { place: null, candidates: 0 };
  // The same place often appears in both JSON-LD and microdata, or twice in a @graph.
  const key = (p: SitePlace) => [p.postcode, p.street, p.lat?.toFixed(3), p.lon?.toFixed(3)].join("|");
  const distinct = new Set(places.filter((p) => p.street || p.postcode || p.lat !== undefined).map(key));
  const best = [...places].sort((a, b) => score(b) - score(a))[0];
  return { place: best, candidates: Math.max(1, distinct.size) };
}
