// Boot timing of the built viewer: a cold and a warm load of the rig's
// share in a fresh browser profile, with the long frames each one ran.
//
//   node scripts/probe/boot-perf.mjs [--runs 2] [--dist <dir>] [--gate] [--json] [--profile <file>]
//
// Cold = the profile's first load (no compiled code, nothing cached); the
// later runs in the same profile are warm. Headless Chrome renders in
// software, so the numbers sit above a real browser's: compare one build
// against another, never against a desktop.
//
//   --dist     another build of the viewer (one built with --sourcemap)
//   --gate     exit 1 past loose ceilings (a regression that doubles the
//              boot, not machine noise)
//   --profile  also write every run's CPU profile (Chrome DevTools format):
//              <file> for the first run, <file>.2, <file>.3 ... after it.
//              A profiled run opens with a 60 ms marker task that lines the
//              profile's clock up with the page's, so its timings are 60 ms
//              high
//   --json     also print the raw numbers of every run as one JSON line
//   --trace    also record the loading pipeline's trace and print what
//              each style recalculation and layout cost and which script
//              made it run; `--trace <file>` writes the raw trace as well
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
// the item after a flag, unless that item is a flag itself (`--trace
// --gate` traces and gates; it never names a file "--gate")
const value = (name) => {
  const next = args[args.indexOf(name) + 1]
  return next && !next.startsWith("--") ? next : undefined
}
const dist = path.resolve(value("--dist") ?? path.join(here, "../../dist"))
const runs = Math.max(1, Number(value("--runs")) || 2)
const profileTo = value("--profile")
const tracing = args.includes("--trace")
const traceTo = value("--trace")
const PORT = 8797
const DBG = 9334
const SHARE = "aaaaaaaabbbbbbbbccccccccdddddddd"
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!existsSync(path.join(dist, "index.html"))) {
  console.error(`no built viewer at ${dist}: run "npm run build" in share-viewer first`)
  process.exit(2)
}
if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME} (set CHROME to its path)`)
  process.exit(2)
}
// both ports are this run's own: one already held (an earlier run, another
// rig, another debugging browser) would be measured as if it were
for (const port of [PORT, DBG]) {
  const held = await new Promise((resolve) => {
    const probe = net.connect({ port, host: "127.0.0.1" })
    probe.setTimeout(1500)
    probe.once("connect", () => {
      probe.destroy()
      resolve(true)
    })
    probe.once("error", () => resolve(false))
    probe.once("timeout", () => {
      probe.destroy()
      resolve(false)
    })
  })
  if (held) {
    console.error(`boot-perf: port ${port} is already in use (an earlier run or another rig); stop it first`)
    process.exit(2)
  }
}

// runs before the document's own scripts: the first row's arrival and
// every long frame, with what each frame spent on style, layout and the
// layouts its scripts forced
const INIT = `(() => {
  const boot = (window.__oshBoot = { firstRow: 0, frames: [] })
  const supported = PerformanceObserver.supportedEntryTypes
  const type = supported.includes('long-animation-frame') ? 'long-animation-frame' : 'longtask'
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      const scripts = e.scripts ?? []
      boot.frames.push({
        start: e.startTime,
        dur: e.duration,
        styleLayout: e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0,
        forced: scripts.reduce((sum, s) => sum + (s.forcedStyleAndLayoutDuration || 0), 0),
        scripts: scripts.map((s) => ({ fn: String(s.sourceFunctionName || ''), pos: s.sourceCharPosition ?? -1, dur: s.duration, forced: s.forcedStyleAndLayoutDuration || 0 })),
      })
    }
  }).observe({ type, buffered: true })
  const find = () => {
    if (boot.firstRow || !document.querySelector('[data-row-key]')) return
    boot.firstRow = performance.now()
    boot.rowsAtFirst = document.querySelectorAll('[data-row-key]').length
  }
  new MutationObserver(find).observe(document, { childList: true, subtree: true })
})()`

const COLLECT = `(() => {
  const boot = window.__oshBoot ?? { firstRow: 0, frames: [] }
  const nav = performance.getEntriesByType('navigation')[0] ?? {}
  const res = (re) => { const e = performance.getEntriesByType('resource').find((x) => re.test(x.name)); return e ? { start: Math.round(e.startTime), end: Math.round(e.responseEnd), kb: Math.round(e.transferSize / 1024) } : null }
  const paint = (name) => { const e = performance.getEntriesByType('paint').find((p) => p.name === name); return e ? Math.round(e.startTime) : null }
  return {
    html: Math.round(nav.responseEnd ?? 0), dcl: Math.round(nav.domContentLoadedEventStart ?? 0),
    js: res(/\\/assets\\/index-.*\\.js$/), css: res(/\\/assets\\/.*\\.css$/), page: res(/\\/data\\?/),
    fcp: paint('first-contentful-paint'), firstRow: Math.round(boot.firstRow), rowsAtFirst: boot.rowsAtFirst ?? 0, anchorAt: Math.round(window.__oshBootAnchorAt ?? -1),
    frames: boot.frames.map((f) => ({ start: Math.round(f.start), dur: Math.round(f.dur), styleLayout: Math.round(f.styleLayout), forced: Math.round(f.forced), scripts: f.scripts })),
    rows: document.querySelectorAll('[data-row-key]').length, elements: document.getElementsByTagName('*').length,
    off: [...document.querySelectorAll('[data-row-key]')].filter((r) => { const b = r.getBoundingClientRect(); return b.bottom < 0 || b.top > innerHeight }).length,
    framesAreLoaf: PerformanceObserver.supportedEntryTypes.includes('long-animation-frame'),
  }
})()`

// one profile for every run: its first load is the cold one
const profile = mkdtempSync(path.join(tmpdir(), "osh-bootperf-"))
const hide = { windowsHide: true }
// the rig gets the default fixture: a `PROBE_TURNS` from the caller's
// environment could make a share small enough to fail the gate's
// first-paint rule
const rigEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PROBE_")))
const rig = spawn(process.execPath, [path.join(here, "rig.mjs"), dist, String(PORT)], { stdio: "ignore", env: rigEnv, ...hide })
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, "--disk-cache-size=16777216", "--no-first-run", "--disable-extensions", "--window-size=1280,900", "about:blank"], { stdio: "ignore", ...hide })
let ws
let leaving = false
/** Stop what this run started and remove the profile it created (a fresh
 *  directory of its own under the OS temp dir, nothing else). Every exit
 *  path goes through here: a watchdog, an interrupt or a child that could
 *  not start must not leave a browser, a rig or a profile behind. */
const leave = async (code, why) => {
  if (leaving) return
  leaving = true
  clearTimeout(watchdog)
  if (why) console.error(`boot-perf: ${why}`)
  try {
    ws?.close()
  } catch {}
  chrome.kill()
  rig.kill()
  await sleep(1200)
  if (path.dirname(profile) === path.resolve(tmpdir()) && /^osh-bootperf-/.test(path.basename(profile))) {
    for (let i = 0; i < 8; i++) {
      try {
        rmSync(profile, { recursive: true, force: true })
        break
      } catch {
        await sleep(800)
      }
    }
    console.log(existsSync(profile) ? `profile left at ${profile} (files were still open)` : "profile removed")
  }
  process.exit(code)
}
const watchdog = setTimeout(() => void leave(3, "timed out"), 240_000)
process.on("SIGINT", () => void leave(130, "interrupted"))
process.on("SIGTERM", () => void leave(143, "terminated"))
rig.on("error", (e) => void leave(3, `the rig could not start: ${e.message}`))
chrome.on("error", (e) => void leave(3, `Chrome could not start: ${e.message}`))

const pending = new Map()
let seq = 0
let traceEvents = []
let traceComplete
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method} timed out`))
    }, 30_000)
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      reject: (e) => {
        clearTimeout(timer)
        reject(e)
      },
    })
    ws.send(JSON.stringify({ id, method, params }))
  })
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error("page threw: " + String(r.exceptionDetails.exception?.description ?? "").slice(0, 400))
  return r.result?.value
}

/** What the frames before the first row cost, and the one that produced it. */
function summarize(run) {
  const { firstRow, frames } = run
  const inFrame = frames.find((f) => firstRow >= f.start - 5 && firstRow <= f.start + f.dur)
  const bootFrame = inFrame ? { start: inFrame.start, dur: inFrame.dur, styleLayout: inFrame.styleLayout, forced: inFrame.forced } : null
  const firstRowAt = bootFrame ? bootFrame.start + bootFrame.dur : firstRow
  const before = frames.filter((f) => f.start < firstRowAt)
  const sum = (key) => before.reduce((a, f) => a + f[key], 0)
  return {
    firstRowAt,
    bootFrame,
    framesBefore: before.length,
    blocked: sum("dur"),
    styleLayout: sum("styleLayout"),
    forced: sum("forced"),
    longest: Math.max(0, ...before.map((f) => f.dur)),
    // the viewer's own share of the load: from the bundle's arrival to the
    // first row. A busy machine slows everything alike, so compare this
    // against `bundleMs` of the same run, never across runs
    afterBundle: firstRowAt - (run.js?.end ?? 0),
    bundleMs: run.js ? run.js.end - run.js.start : 0,
  }
}

/** One load's trace: what style and layout cost, and which script made
 * them run (a recalculation or layout inside a script was forced by the
 * read at the top of its stack). */
function traceSummary(events) {
  const nav = events.find((e) => e.name === "navigationStart")
  if (!nav) return console.log("  trace: no navigationStart marker in it")
  const at = (e) => ((e.ts - nav.ts) / 1000).toFixed(0).padStart(5)
  const dur = (e) => (e.dur ?? 0) / 1000
  const forcer = (e) => {
    const f = e.args?.beginData?.stackTrace?.[0]
    return f ? `${f.functionName || "(anon)"}@${f.columnNumber}` : ""
  }
  const sum = (list) => list.reduce((a, e) => a + dur(e), 0)
  const styles = events.filter((e) => e.name === "UpdateLayoutTree")
  const layouts = events.filter((e) => e.name === "Layout")
  const sheets = events.filter((e) => e.name === "ParseAuthorStyleSheet")
  const biggest = Math.max(0, ...styles.map((e) => e.args?.elementCount ?? 0))
  console.log(`  trace: ${styles.length} style recalcs, ${sum(styles).toFixed(0)} ms (largest ${Math.max(0, ...styles.map(dur)).toFixed(0)} ms over ${biggest} elements) · ${layouts.length} layouts, ${sum(layouts).toFixed(0)} ms · stylesheets parsed in ${sum(sheets).toFixed(0)} ms`)
  const forced = new Map()
  for (const e of [...styles, ...layouts]) if (forcer(e)) forced.set(forcer(e), (forced.get(forcer(e)) ?? 0) + dur(e))
  const top = [...forced].sort((a, b) => b[1] - a[1]).slice(0, 7)
  console.log(`  forced by a script's read: ${top.map(([k, v]) => `${k} ${v.toFixed(0)} ms`).join(" · ") || "nothing"}`)
  for (const e of styles.sort((a, b) => dur(b) - dur(a)).slice(0, 4)) console.log(`    style  ${dur(e).toFixed(0).padStart(4)} ms  at ${at(e)} ms  ${String(e.args?.elementCount ?? "?").padStart(5)} elements  ${forcer(e)}`)
  for (const e of layouts.sort((a, b) => dur(b) - dur(a)).slice(0, 3)) console.log(`    layout ${dur(e).toFixed(0).padStart(4)} ms  at ${at(e)} ms  ${forcer(e)}`)
}

try {
  // the rig is this run's own: a port held by an earlier run or another rig
  // would answer with shares and timings that are not this build's
  let rigUp = false
  for (let i = 0; i < 120 && !rigUp; i++) {
    try {
      rigUp = (await (await fetch(`http://127.0.0.1:${PORT}/__state`)).json()).items > 0
    } catch {}
    if (!rigUp) await sleep(250)
  }
  if (!rigUp) throw new Error(`the rig never answered on port ${PORT} (an earlier run or another rig holding it?)`)
  for (let i = 0; i < 120; i++) {
    try {
      const target = await (await fetch(`http://127.0.0.1:${DBG}/json/new?about:blank`, { method: "PUT" })).json()
      ws = new WebSocket(target.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve, { once: true })
        ws.addEventListener("error", reject, { once: true })
      })
      break
    } catch {
      await sleep(250)
    }
  }
  if (!ws) throw new Error("Chrome's debugging port never answered")
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.method === "Tracing.dataCollected") {
      traceEvents.push(...(msg.params.value ?? []))
      return
    }
    if (msg.method === "Tracing.tracingComplete") {
      traceComplete?.()
      return
    }
    const p = pending.get(msg.id)
    if (!p) return
    pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error.message))
    else p.resolve(msg.result)
  })
  await send("Page.enable")
  await send("Runtime.enable")
  await send("Performance.enable")
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  // a profiled run opens with a named 60 ms task: the profile holds it
  // too, which lines its clock up with the page's (anchorAt)
  const anchor = profileTo ? "function oshBootAnchor(){window.__oshBootAnchorAt=performance.now();const end=performance.now()+60;while(performance.now()<end){}}oshBootAnchor();" : ""
  await send("Page.addScriptToEvaluateOnNewDocument", { source: anchor + INIT })

  const all = []
  for (let n = 1; n <= runs; n++) {
    const profileFile = profileTo ? (n === 1 ? profileTo : `${profileTo}.${n}`) : undefined
    if (profileFile) {
      await send("Profiler.enable")
      await send("Profiler.setSamplingInterval", { interval: 250 })
      await send("Profiler.start")
    }
    if (tracing) {
      traceEvents = []
      await send("Tracing.start", { transferMode: "ReportEvents", categories: "devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.stack,disabled-by-default-devtools.timeline" })
    }
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/s/${SHARE}` })
    let rows = 0
    for (let i = 0; i < 600 && rows === 0; i++) {
      rows = await evaluate(`document.querySelectorAll('[data-row-key]').length`)
      if (rows === 0) await sleep(40)
    }
    await sleep(2500)
    if (profileFile) writeFileSync(profileFile, JSON.stringify((await send("Profiler.stop")).profile))
    if (tracing) {
      const complete = new Promise((resolve) => {
        traceComplete = resolve
      })
      await send("Tracing.end")
      await Promise.race([complete, sleep(15_000)])
      traceComplete = undefined
    }
    const raw = await evaluate(COLLECT)
    // the page's own counters for the whole load: how many times style was
    // recalculated and layout ran, and what each cost in total
    const metric = Object.fromEntries(((await send("Performance.getMetrics")).metrics ?? []).map((m) => [m.name, m.value]))
    const run = { n, ...raw, ...summarize(raw), layouts: metric.LayoutCount, layoutMs: Math.round((metric.LayoutDuration ?? 0) * 1000), styles: metric.RecalcStyleCount, styleMs: Math.round((metric.RecalcStyleDuration ?? 0) * 1000), scriptMs: Math.round((metric.ScriptDuration ?? 0) * 1000), taskMs: Math.round((metric.TaskDuration ?? 0) * 1000) }
    all.push(run)
    const kind = n === 1 ? "cold" : "warm"
    const r = run
    console.log(`run ${n} (${kind})`)
    console.log(`  html ${r.html} ms · bundle ${r.js?.start}->${r.js?.end} ms (${r.js?.kb} KB) · first page ${r.page?.start}->${r.page?.end} ms (${r.page?.kb} KB) · first paint ${r.fcp} ms`)
    console.log(
      `  first row in the DOM at ${r.firstRow} ms` +
        (r.bootFrame
          ? `, inside the frame ${r.bootFrame.start}->${r.bootFrame.start + r.bootFrame.dur} ms (${r.bootFrame.dur} ms: style+layout ${r.bootFrame.styleLayout}, forced ${r.bootFrame.forced})`
          : " (no long frame around it)") +
        ` · on screen from ${r.firstRowAt} ms · ${r.rowsAtFirst} rows mounted with it`,
    )
    console.log(`  before it: ${r.framesBefore} long frames, ${r.blocked} ms blocked, style+layout ${r.styleLayout} ms, forced ${r.forced} ms, longest ${r.longest} ms · rows ${r.rows}, ${r.elements} elements${r.framesAreLoaf ? "" : " (longtask only)"}`)
    console.log(`  whole load: ${r.layouts} layouts (${r.layoutMs} ms), ${r.styles} style recalcs (${r.styleMs} ms), script ${r.scriptMs} ms in tasks of ${r.taskMs} ms`)
    console.log(`  from the bundle's arrival to the first row: ${r.afterBundle} ms (the bundle itself took ${r.bundleMs} ms to read)`)
    if (tracing) {
      if (traceTo) writeFileSync(n === 1 ? traceTo : `${traceTo}.${n}`, JSON.stringify({ traceEvents }))
      traceSummary(traceEvents)
    }
    for (const f of run.frames.filter((f) => f.dur >= 150).slice(0, 4)) {
      const top = f.scripts.sort((a, b) => b.dur - a.dur).slice(0, 2)
      console.log(`    frame ${f.start} ms ${f.dur} ms (style+layout ${f.styleLayout}, forced ${f.forced}) scripts: ${top.map((s) => `${s.fn || "anonymous"}@${s.pos} ${Math.round(s.dur)} ms, forced ${Math.round(s.forced)}`).join("; ")}`)
    }
  }
  if (args.includes("--json")) console.log("JSON " + JSON.stringify(all.map((r) => ({ ...r, frames: undefined }))))
  if (args.includes("--gate")) {
    const cold = all[0]
    const warmest = all.slice(1)
    const worst = (key) => Math.max(...warmest.map((r) => r[key]))
    const over = []
    // a page that never reached the viewer has no time to compare: zeros
    // sit under every ceiling, so they are named instead
    for (const r of all) if (!r.firstRowAt || !r.rows) over.push(`run ${r.n} rendered no row (${r.rows} rows, first at ${r.firstRowAt} ms)`)
    if (cold.firstRowAt > 6000) over.push(`cold first row ${cold.firstRowAt} ms > 6000`)
    if (cold.bootFrame?.dur > 4000) over.push(`cold boot frame ${cold.bootFrame.dur} ms > 4000`)
    if (warmest.length) {
      if (worst("firstRowAt") > 4000) over.push(`warm first row ${worst("firstRowAt")} ms > 4000`)
      const warmFrame = Math.max(...warmest.map((r) => r.bootFrame?.dur ?? 0))
      if (warmFrame > 2500) over.push(`warm boot frame ${warmFrame} ms > 2500`)
      // the first paint mounts what is on screen, not the whole render window
      const eager = all.filter((r) => r.rowsAtFirst > r.rows * 0.9)
      if (eager.length) over.push(`run ${eager.map((r) => r.n).join(",")} mounted the render window with the first paint (${eager[0].rowsAtFirst} of ${eager[0].rows} rows)`)
    }
    if (over.length) {
      console.log(`gate: FAILED (${over.join("; ")})`)
      process.exitCode = 1
    } else console.log("gate: within the ceilings")
  }
} catch (e) {
  console.error("boot-perf FAILED: " + (e?.stack ?? e))
  process.exitCode = 3
} finally {
  await leave(process.exitCode ?? 0)
}
