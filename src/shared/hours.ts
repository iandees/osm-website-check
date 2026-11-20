/**
 * Opening hours: schema.org -> OSM opening_hours, and a parser for the common subset of the
 * OSM syntax ("Mo-Fr 09:00-17:00; Sa 10:00-14:00; Su off", "24/7", "PH off") so values from
 * the site and from OSM can be compared semantically. Anything outside the subset (months,
 * weeks, sunrise, comments, ...) parses to null and is simply not compared.
 */

export const DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;
const DAY_INDEX: Record<string, number> = { mo: 0, tu: 1, we: 2, th: 3, fr: 4, sa: 5, su: 6 };

/** One entry per weekday: sorted list of "HH:MM-HH:MM" ranges (empty = closed). */
export type Week = string[][];

function hhmm(t: unknown): string | null {
  if (typeof t !== "string") return null;
  const m = /^\s*(\d{1,2}):(\d{2})/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  if (h > 24 || Number(m[2]) > 59) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

function dayIndex(d: unknown): number | null {
  if (typeof d !== "string") return null;
  const k = d.replace(/^https?:\/\/schema\.org\//i, "").trim().slice(0, 2).toLowerCase();
  return k in DAY_INDEX ? DAY_INDEX[k] : null;
}

/** Render a Week as compact OSM syntax, merging consecutive days with identical hours. */
export function weekToOpeningHours(week: Week): string | null {
  const keys = week.map((r) => r.join(","));
  if (keys.every((k) => k === "00:00-24:00")) return "24/7";
  const rules: string[] = [];
  let i = 0;
  while (i < 7) {
    if (!keys[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < 7 && keys[j + 1] === keys[i]) j++;
    const days = i === j ? DAYS[i] : j === i + 1 ? `${DAYS[i]},${DAYS[j]}` : `${DAYS[i]}-${DAYS[j]}`;
    rules.push(`${days} ${keys[i]}`);
    i = j + 1;
  }
  return rules.length ? rules.join("; ") : null;
}

/** schema.org OpeningHoursSpecification (object or array) -> OSM opening_hours. */
export function specToOpeningHours(spec: unknown): string | null {
  const entries = (Array.isArray(spec) ? spec : [spec]) as Record<string, unknown>[];
  const week: Week = Array.from({ length: 7 }, () => []);
  let any = false;
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    // validFrom/validThrough marks holiday/seasonal exceptions; don't fold those into the week.
    if (e.validFrom || e.validThrough) continue;
    const opens = hhmm(e.opens);
    let closes = hhmm(e.closes);
    if (!opens || !closes) continue;
    if (opens === "00:00" && closes === "00:00") continue; // common way of saying "closed"
    if (closes === "00:00" || closes === "23:59") closes = "24:00";
    const days = (Array.isArray(e.dayOfWeek) ? e.dayOfWeek : [e.dayOfWeek]).map(dayIndex).filter((d): d is number => d !== null);
    for (const d of days) {
      week[d].push(`${opens}-${closes}`);
      any = true;
    }
  }
  if (!any) return null;
  for (const r of week) r.sort();
  return weekToOpeningHours(week.map((r) => [...new Set(r)]));
}

/** schema.org openingHours text ("Mo-Fr 09:00-17:00") is already close to OSM syntax. */
export function schemaTextToOpeningHours(lines: string[]): string | null {
  const joined = lines.join("; ").replace(/\s+/g, " ").trim();
  const week = parseOpeningHours(joined);
  return week ? weekToOpeningHours(week) : null;
}

const DAY_RE = "(?:Mo|Tu|We|Th|Fr|Sa|Su)";
const DAYSEL_RE = new RegExp(`^${DAY_RE}(?:-${DAY_RE})?(?:,${DAY_RE}(?:-${DAY_RE})?)*$`, "i");
const TIMES_RE = /^\d{1,2}:\d{2}-\d{1,2}:\d{2}(?:,\d{1,2}:\d{2}-\d{1,2}:\d{2})*$/;

function expandDays(sel: string): number[] {
  const out: number[] = [];
  for (const part of sel.split(",")) {
    const [a, b] = part.split("-").map((d) => DAY_INDEX[d.toLowerCase()]);
    if (b === undefined) out.push(a);
    else for (let d = a; ; d = (d + 1) % 7) {
      out.push(d);
      if (d === b) break;
    }
  }
  return out;
}

/** Parse the common subset of OSM opening_hours into a Week, or null if unsupported. */
export function parseOpeningHours(value: string | null | undefined): Week | null {
  if (!value) return null;
  const v = value.trim();
  if (v === "24/7") return Array.from({ length: 7 }, () => ["00:00-24:00"]);
  const week: Week = Array.from({ length: 7 }, () => []);
  let any = false;
  for (const raw of v.split(";")) {
    const rule = raw.trim().replace(/\s+/g, " ");
    if (!rule) continue;
    if (/^PH\b/i.test(rule) || /^SH\b/i.test(rule)) continue; // holidays: out of scope
    const m = /^(?:([A-Za-z,-]+) )?(.+)$/.exec(rule);
    if (!m) return null;
    let [, daySel, times] = m;
    if (!daySel && DAYSEL_RE.test(times)) return null; // days with no times: unsupported
    if (daySel && !DAYSEL_RE.test(daySel)) return null;
    const days = daySel ? expandDays(daySel) : [0, 1, 2, 3, 4, 5, 6];
    if (/^(off|closed)$/i.test(times)) {
      for (const d of days) week[d] = [];
      any = true;
      continue;
    }
    times = times.replace(/\s*,\s*/g, ",").replace(/\s*-\s*/g, "-");
    if (!TIMES_RE.test(times)) return null;
    const ranges = times.split(",").map((r) => r.split("-").map((t) => hhmm(t)).join("-"));
    if (ranges.some((r) => r.includes("null"))) return null;
    // A later rule replaces earlier ones for the days it names (OSM semantics).
    for (const d of days) week[d] = [...ranges].sort();
    any = true;
  }
  return any ? week : null;
}

export function sameWeek(a: Week, b: Week): boolean {
  return a.every((day, i) => day.join(",") === b[i].join(","));
}
