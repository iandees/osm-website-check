/**
 * Build a JOSM-ready .osm file with website fixes applied.
 *
 * The report only knows the URL tag, so the current version of every object is fetched from
 * the OSM API. A fix is applied only if the tag still has exactly the value the report saw;
 * otherwise it's counted as stale and left alone. Modified objects get action="modify", so
 * JOSM shows them as edits ready to review and upload. Ways also get their nodes, so JOSM
 * loads them as complete objects.
 */

export const OSM_API = "https://api.openstreetmap.org/api/0.6";
export const MAX_OBJECTS = 5000;
const CHUNK = 400; // ids per multi-fetch; keeps URLs well under length limits

const PLURAL = { node: "nodes", way: "ways", relation: "relations" };

async function fetchChunk(type, ids, fetchImpl, attempt = 1) {
  const res = await fetchImpl(`${OSM_API}/${PLURAL[type]}.json?${PLURAL[type]}=${ids.join(",")}`, {
    headers: { accept: "application/json" },
  });
  if (res.ok) return (await res.json()).elements ?? [];
  // A single missing/redacted id fails the whole multi-fetch: split until we find it.
  if (res.status === 404 || res.status === 410) {
    if (ids.length === 1) return [];
    const mid = Math.ceil(ids.length / 2);
    return [
      ...(await fetchChunk(type, ids.slice(0, mid), fetchImpl)),
      ...(await fetchChunk(type, ids.slice(mid), fetchImpl)),
    ];
  }
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    await new Promise((r) => setTimeout(r, 2000 * attempt));
    return fetchChunk(type, ids, fetchImpl, attempt + 1);
  }
  throw new Error(`OSM API ${res.status} fetching ${PLURAL[type]}`);
}

export async function fetchElements(type, ids, { fetchImpl = fetch, onProgress } = {}) {
  const out = new Map();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    onProgress?.(`Fetching ${PLURAL[type]} from the OSM API… ${Math.min(i + CHUNK, unique.length).toLocaleString()}/${unique.length.toLocaleString()}`);
    for (const el of await fetchChunk(type, unique.slice(i, i + CHUNK), fetchImpl)) {
      if (el.visible !== false) out.set(el.id, el);
    }
  }
  return out;
}

/**
 * Apply one tag's fixes. `fixes` maps ;-part index -> replacement. Returns the new value, or
 * null if nothing changes.
 */
export function applyFixes(value, fixes) {
  const pieces = value.includes(";") ? value.split(";") : [value];
  for (const [part, replacement] of fixes) {
    if (part >= 0 && part < pieces.length) pieces[part] = replacement;
  }
  const next = pieces.join(";");
  return next === value ? null : next;
}

function attr(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, "&#10;")
    .replace(/\r/g, "&#13;")
    .replace(/\t/g, "&#9;");
}

function metaAttrs(el, modified) {
  const a = [`id="${el.id}"`, `version="${el.version}"`, 'visible="true"'];
  if (el.changeset != null) a.push(`changeset="${el.changeset}"`);
  if (el.timestamp) a.push(`timestamp="${attr(el.timestamp)}"`);
  if (el.user != null) a.push(`user="${attr(el.user)}"`);
  if (el.uid != null) a.push(`uid="${el.uid}"`);
  if (modified) a.push('action="modify"');
  return a.join(" ");
}

function tagXml(tags) {
  return Object.entries(tags ?? {})
    .map(([k, v]) => `    <tag k="${attr(k)}" v="${attr(v)}"/>`)
    .join("\n");
}

function elementXml(type, el, modified) {
  const children = [];
  if (type === "way") for (const ref of el.nodes ?? []) children.push(`    <nd ref="${ref}"/>`);
  if (type === "relation") {
    for (const m of el.members ?? []) children.push(`    <member type="${m.type}" ref="${m.ref}" role="${attr(m.role ?? "")}"/>`);
  }
  const tags = tagXml(el.tags);
  if (tags) children.push(tags);
  const coords = type === "node" ? ` lat="${el.lat}" lon="${el.lon}"` : "";
  const open = `  <${type} ${metaAttrs(el, modified)}${coords}`;
  return children.length ? `${open}>\n${children.join("\n")}\n  </${type}>` : `${open}/>`;
}

/**
 * rows: [{osm_type, osm_id, key, value, part, suggested_value}] from the report (URL fixes).
 * adds: [{osm_type, osm_id, tag, value}] tags to add, applied only if the tag is still absent.
 * Returns {xml, summary}; xml is null when there is nothing to write.
 */
export async function buildJosmFile(rows, onProgress = () => {}, { fetchImpl = fetch, adds = [] } = {}) {
  // object -> {keys: key -> {value, fixes: Map(part -> replacement)}, adds: Map(tag -> value)}
  const wanted = new Map();
  const entry = (type, osmId) => {
    const id = `${type}/${osmId}`;
    if (!wanted.has(id)) wanted.set(id, { type, id: Number(osmId), keys: new Map(), adds: new Map() });
    return wanted.get(id);
  };
  for (const r of rows) {
    const keys = entry(r.osm_type, r.osm_id).keys;
    if (!keys.has(r.key)) keys.set(r.key, { value: r.value, fixes: new Map() });
    keys.get(r.key).fixes.set(Number(r.part), r.suggested_value);
  }
  for (const a of adds) entry(a.osm_type, a.osm_id).adds.set(a.tag, a.value);
  if (!wanted.size) return { xml: null, summary: "No fixable rows match the current filters." };
  if (wanted.size > MAX_OBJECTS) {
    return {
      xml: null,
      summary: `${wanted.size.toLocaleString()} objects match — narrow the filters to ${MAX_OBJECTS.toLocaleString()} or fewer (e.g. pick a region).`,
    };
  }

  const byType = { node: [], way: [], relation: [] };
  for (const w of wanted.values()) byType[w.type].push(w.id);
  const current = {};
  for (const type of ["node", "way", "relation"]) current[type] = await fetchElements(type, byType[type], { fetchImpl, onProgress });

  const modified = { node: new Set(), way: new Set(), relation: new Set() };
  let tagChanges = 0;
  let stale = 0;
  let gone = 0;
  for (const w of wanted.values()) {
    const el = current[w.type].get(w.id);
    if (!el) {
      gone++;
      continue;
    }
    for (const [key, { value, fixes }] of w.keys) {
      if (el.tags?.[key] !== value) {
        stale++;
        continue;
      }
      const next = applyFixes(value, fixes);
      if (next !== null) {
        el.tags[key] = next;
        tagChanges++;
        modified[w.type].add(w.id);
      }
    }
    for (const [tag, value] of w.adds) {
      el.tags ??= {};
      if (el.tags[tag] !== undefined) {
        stale++;
        continue;
      }
      el.tags[tag] = value;
      tagChanges++;
      modified[w.type].add(w.id);
    }
  }

  const modifiedCount = modified.node.size + modified.way.size + modified.relation.size;
  const notes = [stale && `${stale} skipped (tag changed since the report)`, gone && `${gone} objects deleted since the report`].filter(Boolean);
  if (!modifiedCount) return { xml: null, summary: `Nothing to fix. ${notes.join("; ")}` };

  // Complete the modified ways with their nodes so JOSM doesn't treat them as incomplete.
  const nodes = new Map([...current.node].filter(([id]) => modified.node.has(id)));
  const ways = [...modified.way].map((id) => current.way.get(id));
  const needed = ways.flatMap((w) => w.nodes ?? []).filter((id) => !nodes.has(id));
  for (const [id, el] of await fetchElements("node", needed, { fetchImpl, onProgress })) nodes.set(id, el);

  const parts = [`<?xml version="1.0" encoding="UTF-8"?>`, `<osm version="0.6" generator="OSM Website Checker">`];
  for (const [id, el] of [...nodes].sort((a, b) => a[0] - b[0])) parts.push(elementXml("node", el, modified.node.has(id)));
  for (const el of ways.sort((a, b) => a.id - b.id)) parts.push(elementXml("way", el, true));
  for (const id of [...modified.relation].sort((a, b) => a - b)) parts.push(elementXml("relation", current.relation.get(id), true));
  parts.push("</osm>", "");

  return {
    xml: parts.join("\n"),
    summary: `Saved ${modifiedCount.toLocaleString()} modified objects (${tagChanges.toLocaleString()} tag changes).${notes.length ? " " + notes.join("; ") + "." : ""} Open it in JOSM, review, then upload.`,
  };
}
