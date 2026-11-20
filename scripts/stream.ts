/**
 * Filter a remote .osm.pbf by streaming it, without ever storing the whole file.
 *
 * `osmium tags-filter` normally reads its input twice (once to find matches, again to pull in
 * the nodes/ways they reference), which a pipe can't do. Instead the URL is streamed up to
 * three times, each pass writing only a small file:
 *
 *   1. tags-filter -R           matching objects only (ways without nodes, relations without members)
 *   2. getid <missing refs>     nodes of matched ways, member ways/nodes of matched relations
 *   3. getid <missing refs>     nodes of the member ways found in pass 2
 *
 * Missing references are listed by `osmium check-refs`, which keeps its ID sets in compact
 * bitmaps, so this works at planet scale (hundreds of millions of node refs). The cost is
 * downloading the input up to three times instead of needing disk for all of it.
 */
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, rmSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

function run(cmd: string, argv: string[]) {
  console.error(`$ ${cmd} ${argv.join(" ")}`);
  const r = spawnSync(cmd, argv, { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status}`);
}

/** `curl <url> | osmium <argv>`, with no shell. `okCodes` lists acceptable osmium exit codes. */
async function streamInto(url: string, argv: string[], okCodes = [0]) {
  console.error(`$ curl ${url} | osmium ${argv.join(" ")}`);
  const curl = spawn("curl", ["-sSfL", url], { stdio: ["ignore", "pipe", "inherit"] });
  const osm = spawn("osmium", argv, { stdio: ["pipe", "inherit", "inherit"] });
  curl.stdout.pipe(osm.stdin);
  // If osmium dies early, curl would otherwise block forever on a full pipe.
  osm.stdin.on("error", () => {});
  const osmExit = new Promise<number | null>((r) => osm.on("close", r)).then((code) => {
    if (curl.exitCode === null) curl.kill();
    return code;
  });
  const curlExit = new Promise<number | null>((r) => curl.on("close", r));
  const [c, o] = await Promise.all([curlExit, osmExit]);
  if (o === null || !okCodes.includes(o)) throw new Error(`osmium ${argv[0]} failed (exit ${o})`);
  if (c !== 0) throw new Error(`download failed (curl exit ${c})`);
}

/**
 * Write the IDs of nodes and ways referenced from `pbf` but not contained in it, one per line
 * ("n123" / "w456"). Relation members of type relation are skipped: nested relations aren't
 * needed for geometry. Returns the number of lines written (duplicates included).
 */
async function missingRefs(pbf: string, out: string): Promise<number> {
  const cr = spawn("osmium", ["check-refs", "-r", "-i", pbf], { stdio: ["ignore", "pipe", "ignore"] });
  const w = createWriteStream(out);
  let n = 0;
  for await (const line of createInterface({ input: cr.stdout, crlfDelay: Infinity })) {
    const id = line.slice(0, line.indexOf(" "));
    if (id[0] !== "n" && id[0] !== "w") continue;
    if (!w.write(id + "\n")) await new Promise((r) => w.once("drain", r));
    n++;
  }
  await new Promise<void>((r) => w.end(r));
  // check-refs exits 1 when references are missing — that's the point here.
  const code = await new Promise<number | null>((r) => (cr.exitCode !== null ? r(cr.exitCode) : cr.on("close", r)));
  if (code !== 0 && code !== 1) throw new Error(`osmium check-refs failed (exit ${code})`);
  return n;
}

export async function streamFilter(url: string, filters: string[], out: string, workDir: string) {
  const f = (name: string) => join(workDir, name);
  const parts = [f("stream-1.osm.pbf")];

  await streamInto(url, ["tags-filter", "-", "-F", "pbf", "-R", ...filters, "-o", parts[0], "--overwrite"]);

  for (const pass of [2, 3]) {
    const merged = f(`stream-merged-${pass - 1}.osm.pbf`);
    if (parts.length === 1) run("osmium", ["cat", parts[0], "-o", merged, "--overwrite"]);
    else run("osmium", ["merge", ...parts, "-o", merged, "--overwrite"]);
    const ids = f(`stream-ids-${pass}.txt`);
    const n = await missingRefs(merged, ids);
    rmSync(merged, { force: true });
    console.error(`pass ${pass}: ${n.toLocaleString()} missing references`);
    if (n === 0) {
      rmSync(ids, { force: true });
      break;
    }
    const part = f(`stream-${pass}.osm.pbf`);
    // getid exits 1 when some IDs aren't in the input — normal for regional extracts, whose
    // relations reference objects outside the extract.
    await streamInto(url, ["getid", "-", "-F", "pbf", "-i", ids, "-o", part, "--overwrite"], [0, 1]);
    statSync(part); // must exist even if exit was 1
    rmSync(ids, { force: true });
    parts.push(part);
  }

  if (parts.length === 1) run("osmium", ["cat", parts[0], "-o", out, "--overwrite"]);
  else run("osmium", ["merge", ...parts, "-o", out, "--overwrite"]);
  for (const p of parts) rmSync(p, { force: true });
}
