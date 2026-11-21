/**
 * Push unique URLs to the Worker, which queues them for checking.
 *
 *   WORKER_URL=https://osm-website-checker.<you>.workers.dev API_TOKEN=... \
 *     npm run enqueue -- [data/urls.txt] [--limit N] [--recheck-days N] [--force]
 *
 * Per-domain sampling happens in `extract` (--max-per-domain), so urls.txt is already sampled.
 *
 * URLs are shuffled so no single site gets hammered, and the Worker skips any URL
 * checked within the last N days (--recheck-days, default the Worker's RECHECK_DAYS of 30)
 * unless --force is given. So re-running resumes, and running it every N days refreshes
 * only the stale results.
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const file = args.find((a: string) => !a.startsWith("--") && !/^\d+$/.test(a)) ?? "data/urls.txt"; // e.g. data/belgium/urls.txt
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : undefined;
};
const limit = flag("--limit");
const force = args.includes("--force");
const recheckDays = flag("--recheck-days");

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
        body: JSON.stringify({ urls: c, force, recheck_days: recheckDays }),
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
