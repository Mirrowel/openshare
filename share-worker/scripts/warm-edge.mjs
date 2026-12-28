// Ask the edge for the viewer a deploy just shipped. The first request for
// a new asset at each Cloudflare location reaches the origin (the bundle
// measured 1.25 s there against 0.15 s from the cache), so the load right
// after a deploy was the slowest one. One request per file warms the
// location this machine is served from; other locations warm on their own
// first visitor.
//
//   node scripts/warm-edge.mjs
//
// The worker's address comes from openshare.local.json (`workerUrl`, never
// committed); without it, or without a built viewer, there is nothing to warm.
// The warm is best effort: a failure is reported and never fails the deploy
// it follows, which has already succeeded by then.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const report = (line) => console.log(`warm-edge: ${line}`)
const local = path.join(here, "../../openshare.local.json")
const htmlFile = path.join(here, "../../share-viewer/dist/index.html")
let base = ""
try {
  if (!existsSync(local) || !existsSync(htmlFile)) {
    report("no local worker address or no built viewer, skipped")
    process.exit(0)
  }
  base = String(JSON.parse(readFileSync(local, "utf8")).workerUrl ?? "").trim().replace(/\/+$/, "")
} catch (e) {
  report(`openshare.local.json could not be read (${e?.message ?? e}), skipped`)
  process.exit(0)
}
if (!base) {
  report("openshare.local.json has no workerUrl, skipped")
  process.exit(0)
}
// what the page itself loads: the bundle and the stylesheet (chunks a view
// loads on demand stay cold until a reader opens one)
let page = ""
try {
  page = readFileSync(htmlFile, "utf8")
} catch (e) {
  report(`the built index.html could not be read (${e?.message ?? e}), nothing warmed`)
  process.exit(0)
}
const files = [...new Set([...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))]
if (!files.length) {
  report("the built index.html names no asset, nothing warmed")
  process.exit(0)
}
let missed = 0
for (const file of files) {
  const started = Date.now()
  try {
    // no redirects followed: a login page in the asset's place would be
    // cached as the asset
    let res, type, bytes, good, tries = 0
    do {
      if (tries) await new Promise((r) => setTimeout(r, 1500))
      res = await fetch(base + file, { signal: AbortSignal.timeout(60_000), redirect: "manual" })
      type = res.headers.get("content-type") ?? ""
      bytes = (await res.arrayBuffer()).byteLength
      // warmed only when the edge answered with the file itself. An asset
      // uploaded a moment ago can still answer as the page at an edge
      // that has not heard of it: ask again
      good = res.ok && type.includes(file.endsWith(".css") ? "text/css" : "javascript")
    } while (!good && res.ok && type.includes("text/html") && ++tries < 4)
    if (!good) missed++
    report(`${file} ${res.status} ${res.headers.get("cf-cache-status") ?? "-"} ${(bytes / 1024).toFixed(0)} KB ${Date.now() - started} ms${good ? "" : ` NOT warmed (${type || "no content type"})`}${tries ? ` after ${tries + 1} tries` : ""}`)
  } catch (e) {
    missed++
    report(`${file} NOT warmed: ${String(e?.cause?.code ?? e?.message ?? e)}`)
  }
}
report(missed ? `${missed} of ${files.length} files not warmed; the first load at each location reaches the origin for them` : `${files.length} of ${files.length} files warm at this location`)
