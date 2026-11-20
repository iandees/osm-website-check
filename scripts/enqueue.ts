/**
 * Push unique URLs to the Worker, which queues them for checking.
 *
 *   WORKER_URL=https://osm-website-checker.<you>.workers.dev API_TOKEN=... \
 *     npm run enqueue -- [data/urls.txt] [--limit N] [--max-per-domain N] [--force]
 *
 * URLs are shuffled so no single site gets hammered, and the Worker skips any URL
 * checked within RECHECK_DAYS unless --force is given — so re-running resumes.
 */
import { readFileSync } from "node:fs";
import { registrableDomain } from "../src/shared/url";

const args = process.argv.slice(2);
const file = args.find((a: string) => !a.startsWith("--") && !/^\d+$/.test(a)) ?? "data/urls.txt";
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : undefined;
};
const limit = flag("--limit");
const maxPerDomain = flag("--max-per-domain");
const force = args.includes("--force");

const WORKER_URL = process.env.WORKER_URL;
const API_TOKEN = process.env.API_TOKEN;
if (!WORKER_URL || !API_TOKEN) {
  console.error("set WORKER_URL and API_TOKEN");
  process.exit(1);
}

let urls = readFileSync(file, "utf8").split("\n").filter(Boolean);

// Fisher–Yates shuffle
for (let i = urls.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [urls[i], urls[j]] = [urls[j], urls[i]];
}

if (maxPerDomain) {
  const counts = new Map<string, number>();
  urls = urls.filter((u) => {
    const d = registrableDomain(u) ?? u;
    const n = counts.get(d) ?? 0;
    counts.set(d, n + 1);
    return n < maxPerDomain;
  });
}
if (limit) urls = urls.slice(0, limit);

const CHUNK = 1000;
const chunks: string[][] = [];
for (let i = 0; i < urls.length; i += CHUNK) chunks.push(urls.slice(i, i + CHUNK));

let sent = 0, enqueued = 0, skipped = 0;
let next = 0;
async function worker() {
  while (next < chunks.length) {
    const c = chunks[next++];
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${WORKER_URL}/api/enqueue`, {
        method: "POST",
        headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ urls: c, force }),
      });
      if (res.ok) {
        const j = (await res.json()) as { enqueued: number; skipped: number };
        sent += c.length;
        enqueued += j.enqueued;
        skipped += j.skipped;
        process.stderr.write(`\r${sent}/${urls.length} sent, ${enqueued} enqueued, ${skipped} recently checked`);
        break;
      }
      if (attempt >= 5) throw new Error(`enqueue failed: ${res.status} ${await res.text()}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
process.stderr.write("\n");
