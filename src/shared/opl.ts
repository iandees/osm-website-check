/** Minimal parser for osmium's OPL output (https://osmcode.org/opl-file-format/). */

export interface OplObject {
  type: "node" | "way" | "relation";
  id: number;
  tags: Record<string, string>;
  lon: number | null;
  lat: number | null;
  /** Relation members (type + ref only; roles are ignored). */
  members?: { type: "node" | "way" | "relation"; ref: number }[];
}

const TYPES = { n: "node", w: "way", r: "relation" } as const;

function unescape(s: string): string {
  return s.replace(/%([0-9a-fA-F]+)%/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

export function parseOplLine(line: string): OplObject | null {
  const t = line[0] as keyof typeof TYPES;
  if (!(t in TYPES)) return null;
  const fields = line.split(" ");
  const obj: OplObject = { type: TYPES[t], id: Number(fields[0].slice(1)), tags: {}, lon: null, lat: null };
  let nodes: string | null = null;

  for (const f of fields.slice(1)) {
    const k = f[0];
    const v = f.slice(1);
    if (k === "T" && v) {
      for (const kv of v.split(",")) {
        const eq = kv.indexOf("=");
        if (eq < 0) continue;
        obj.tags[unescape(kv.slice(0, eq))] = unescape(kv.slice(eq + 1));
      }
    } else if (k === "x" && v) obj.lon = Number(v);
    else if (k === "y" && v) obj.lat = Number(v);
    else if (k === "N") nodes = v;
    else if (k === "M" && obj.type === "relation") {
      obj.members = v
        ? v.split(",").map((m) => ({ type: TYPES[m[0] as keyof typeof TYPES], ref: Number(m.slice(1, m.indexOf("@"))) }))
        : [];
    }
  }

  // Ways from `osmium add-locations-to-ways` carry inline node coordinates: n1x1.0y2.0,n2x...
  if (obj.type === "way" && nodes) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const m of nodes.matchAll(/x(-?[\d.]+)y(-?[\d.]+)/g)) {
      const x = Number(m[1]), y = Number(m[2]);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (minX !== Infinity) {
      obj.lon = Math.round(((minX + maxX) / 2) * 1e7) / 1e7;
      obj.lat = Math.round(((minY + maxY) / 2) * 1e7) / 1e7;
    }
  }
  return obj;
}
