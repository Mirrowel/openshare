// Viewer probe battery: drives the REAL built viewer (share-viewer/dist) in
// headless Chrome against a local rig that speaks the production paged
// protocol (rig.mjs + fixture.mjs). Opt-in: needs the agent-browser CLI
// (npm i -g agent-browser; `agent-browser install`).
//
//   npm run build && npm run test:viewer              # every check
//   npm run test:viewer -- seek reload child          # named checks only
//   npm run test:viewer -- --keep                    # leave rigs + browser up
//
// Every check starts from a fresh page and a reset rig, asserts on what the
// page SHOWS (rows, scroll position, nav text, status), and fails on any
// uncaught page error. Checks that reproduce a reported bug name it.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { buildFixture, ROOT as FIXTURE_ROOT } from "./fixture.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
// the built viewer under test; PROBE_DIST points the battery at another
// build (an A/B against an older one)
const dist = path.resolve(process.env.PROBE_DIST ?? path.join(here, "../../dist"))
const SHARE = "aaaaaaaabbbbbbbbccccccccdddddddd"
// prompts in the fixture's root session, in time order (the nav lists them
// so): their count is what the nav must list, their place is where a click lands
const ROOT_PROMPTS = buildFixture()
  .items.filter((it) => it.type === "message" && it.sessionID === FIXTURE_ROOT && it.data.type === "user")
  .sort((a, b) => a.data.time.created - b.data.time.created)
  .map((it) => it.data.id)
const TURNS = ROOT_PROMPTS.length
/** The 1-based nav position of a root prompt. */
const navIndex = (id) => ROOT_PROMPTS.indexOf(id) + 1
// the browser CLI: an explicit path, the global npm install, else whatever
// `agent-browser` resolves to on PATH
const CLI_ON_PATH = "agent-browser"
const npmCli = process.env.APPDATA ? path.join(process.env.APPDATA, "npm/node_modules/agent-browser/bin/agent-browser.js") : undefined
const AB = process.env.AGENT_BROWSER ?? (npmCli && existsSync(npmCli) ? npmCli : CLI_ON_PATH)
const SESSION = "viewer-probe"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const args = process.argv.slice(2)
const keep = args.includes("--keep")
// fail fast on the two things every check needs: a built viewer and the
// browser CLI (a missing one would otherwise read as a page that never
// renders, thirty seconds per check)
if (!existsSync(path.join(dist, "index.html"))) {
  console.error(`no built viewer at ${dist}: run "npm run build" in share-viewer first`)
  process.exit(2)
}
if (AB !== CLI_ON_PATH && !existsSync(AB)) {
  console.error(`agent-browser CLI not found at ${AB}: npm i -g agent-browser && agent-browser install (or set AGENT_BROWSER)`)
  process.exit(2)
}
const wanted = args.filter((a) => !a.startsWith("--"))

// ---------------------------------------------------------------- browser
const cmdLog = []
const ab = (args) => {
  const r = spawnSync(process.execPath, [AB, "--session", SESSION, ...args], { encoding: "utf8", timeout: 90_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  const out = { out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), status: r.status }
  cmdLog.push(`${new Date().toISOString().slice(11, 23)} ${args.slice(0, 2).join(" ").slice(0, 40)}${args[0] === "eval" ? "" : " " + args.slice(2).join(" ").slice(0, 50)} -> ${out.status}${out.err ? " " + out.err.replace(/\s+/g, " ").slice(0, 80) : ""}`)
  if (cmdLog.length > 400) cmdLog.shift()
  return out
}
/** Evaluate a script in the page; a JSON answer comes back parsed. (The
 * CLI's eval rejects an expression that ENDS in `??` or `||` with a syntax
 * error that reads as "nothing there"; mid-expression ones are fine.) */
const js = (code) => {
  const r = ab(["eval", "-b", Buffer.from(code).toString("base64")])
  try { return JSON.parse(r.out) } catch { return r.out }
}
async function waitFor(fn, ms = 15_000, step = 150) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      // await: an async probe returns a promise, which is truthy on its own
      const v = await fn()
      if (v) return v
    } catch {}
    await sleep(step)
  }
  return null
}
const rowsNow = () => (js("document.querySelectorAll('[data-row-key]').length") ?? 0)
const pageErrors = () => ab(["errors"]).out

/** Page geometry as the reader sees it: mounted rows by visual order. */
const GEOM = `(() => {
  const sc = document.querySelector('[data-transcript-scroll]')
  if (!sc) return null
  const top = sc.getBoundingClientRect().top
  const ch = sc.clientHeight
  const rows = [...document.querySelectorAll('[data-row-key]')].map((el) => {
    const r = el.getBoundingClientRect()
    const inner = el.querySelector('[data-message-id]')
    return { key: el.dataset.rowKey, id: inner ? inner.dataset.messageId : '', top: Math.round(r.top - top), h: Math.round(r.height) }
  }).filter((r) => r.h > 0).sort((a, b) => a.top - b.top)
  let ov = 0
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i]
    if (a.top + a.h <= 0 || b.top >= ch) continue
    ov = Math.max(ov, a.top + a.h - b.top)
  }
  const vis = rows.filter((r) => r.top + r.h > 0 && r.top < ch)
  return { st: Math.round(sc.scrollTop), sh: sc.scrollHeight, ch, n: rows.length, ov, vis: vis.length, top: vis[0] ?? null, last: rows[rows.length - 1] ?? null }
})()`
/** Geometry; the page can answer a moment before the scroller exists. */
const geom = async () => {
  for (let i = 0; i < 4; i++) {
    const v = js(GEOM)
    if (v && typeof v === "object") return v
    await sleep(300)
  }
  console.log(`    (geometry unavailable: rows=${rowsNow()} status=${status()} url=${js("location.href")} errors=${pageErrors().slice(0, 200)} viewport=${js("window.innerWidth")}`)
  console.log("    recent browser commands:\n      " + cmdLog.filter((l) => !/\beval /.test(l)).slice(-14).join("\n      "))
  return null
}
// the turn nav: the classic sidebar rows, or the conversation view's list
const NAV_SEL = ".osh-pnav-row, nav[aria-label='Conversation turns'] button[title^='Prompt']"
const navCount = () => js(`document.querySelectorAll(${JSON.stringify(NAV_SEL)}).length`)
const navTexts = () => js(`[...document.querySelectorAll(${JSON.stringify(NAV_SEL)})].map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim())`)
const banner = () => js(`(() => { const b = document.querySelector('.osh-older'); return b ? (b.textContent || '').replace(/\\s+/g, ' ').trim() : '' })()`)
const status = () => js(`(() => { const h = document.querySelector('header'); return h ? (h.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60) : '' })()`)
/** Is a message row visible (its box intersects the viewport)? */
/** A message's row once it is mounted: the prompt's own row, or the first
 * row of an assistant message's parts. (A row's `data-message-id` names
 * the TURN's prompt for every row of the turn, so the row key is the
 * identity here.) */
const visibleRow = (id) => js(`(() => {
  const rows = [...document.querySelectorAll('[data-row-key]')]
  const el = rows.find((e) => e.dataset.rowKey === ${JSON.stringify("user-message:" + id)}) ?? rows.find((e) => !e.dataset.rowKey.startsWith('turn-gap') && e.dataset.rowKey.includes(${JSON.stringify(":" + id + ":")}))
  if (!el) return null
  const sc = document.querySelector('[data-transcript-scroll]').getBoundingClientRect()
  const r = el.getBoundingClientRect()
  return { key: el.dataset.rowKey, top: Math.round(r.top - sc.top), h: Math.round(r.height), inView: r.bottom > sc.top && r.top < sc.bottom }
})()`)
/** The row of a message once it is mounted (an object: a top of 0 is a
 * landing, not "not yet"). */
const rowAt = async (id) => {
  const v = await visibleRow(id)
  return v ? v : null
}
const partRow = (partID) => js(`(() => { const p = document.querySelector('[data-timeline-part-id=${JSON.stringify(partID)}]'); if (!p) return null; const sc = document.querySelector('[data-transcript-scroll]').getBoundingClientRect(); const r = p.getBoundingClientRect(); return { top: Math.round(r.top - sc.top), h: Math.round(r.height), inView: r.bottom > sc.top && r.top < sc.bottom } })()`)
/** A row's place on screen, by its key. */
const rowTopByKey = (key) => js(`(() => { const el = [...document.querySelectorAll('[data-row-key]')].find((e) => e.dataset.rowKey === ${JSON.stringify(key)}); if (!el) return null; const sc = document.querySelector('[data-transcript-scroll]').getBoundingClientRect(); return { top: Math.round(el.getBoundingClientRect().top - sc.top), h: Math.round(el.getBoundingClientRect().height) } })()`)

/** Leave the page and forget everything it stored for the rig origin.
 * The browser itself stays up: relaunching it between checks dropped the
 * next navigation (the page sat at about:blank). */
async function freshPage() {
  ab(["open", "about:blank"])
  await waitFor(() => js("location.href") === "about:blank", 10_000, 200)
}
async function launchBrowser() {
  ab(["close"])
  ab(["open"])
  // a command sent before the relaunched browser answers is dropped: the
  // viewport then stays at the default width and the page renders narrow
  await waitFor(() => js("1") === 1, 20_000, 200)
  ab(["set", "viewport", "1280", "900"])
  await waitFor(() => js("window.innerWidth") === 1280, 10_000, 200)
}
const forgetOrigin = () => js(`(() => { try { sessionStorage.clear(); document.cookie = 'osh_settings=; Path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT' } catch {} return 1 })()`)
async function open(base, hash = "", settle = 2500) {
  const url = `${base}/s/${SHARE}${hash}`
  let there = false
  for (let attempt = 0; attempt < 3 && !there; attempt++) {
    const r = ab(["open", url])
    // a browser command costs ~100ms and can be dropped right after a heavy
    // page unloaded: verify the navigation instead of trusting it
    there = !!(await waitFor(() => js(`location.href.startsWith(${JSON.stringify(base)})`), 10_000, 250))
    if (!there) {
      console.log(`    (navigation did not land: ${(r.err || r.out).replace(/\s+/g, " ").slice(0, 160)})`)
      await freshPage()
    }
  }
  const rows = await waitFor(() => rowsNow() > 3, 25_000)
  if (!rows || process.env.PROBE_DEBUG) console.log(`    (after open: rows=${rowsNow()} href=${js("location.href")} tabs=${ab(["tab"]).out.replace(/\s+/g, " ").slice(0, 160)}${rows ? "" : " body=" + js("(document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160)")}`)
  await sleep(settle)
}
/** Jump with a real nav click (the reader's way). `n` is 1-based. */
const clickNav = (n) => js(`(() => { const b = document.querySelectorAll(${JSON.stringify(NAV_SEL)})[${n - 1}]; if (!b) return false; b.click(); return true })()`)
async function wheel(dy, times = 1, pause = 450) {
  ab(["mouse", "move", "800", "500"])
  for (let i = 0; i < times; i++) {
    // `mouse wheel <dy> [dx]`: dy comes FIRST. A horizontal wheel is
    // Chrome's swipe navigation - it left the page for about:blank
    ab(["mouse", "wheel", String(dy)])
    await sleep(pause)
  }
}
const resetRig = async (port) => {
  await fetch(`http://127.0.0.1:${port}/__reset`)
  await fetch(`http://127.0.0.1:${port}/__latency?ms=0`)
}
const rigState = async (port) => (await fetch(`http://127.0.0.1:${port}/__state`)).json()
const rigLog = async (port) => (await fetch(`http://127.0.0.1:${port}/__log`)).json()
const rigPost = async (port, path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json()

// ------------------------------------------------------------------ rigs
const rigs = []
async function startRig(port, env = {}) {
  const child = spawn(process.execPath, [path.join(here, "rig.mjs"), dist, String(port)], { env: { ...process.env, ...env }, stdio: "ignore", windowsHide: true })
  rigs.push(child)
  const up = await waitFor(async () => {
    try { return (await rigState(port)).items > 0 } catch { return false }
  }, 15_000, 250)
  if (!up) throw new Error(`rig on ${port} did not start`)
}
const LIVE = 8791, PAUSED = 8794, NOWS = 8796
const base = (port) => `http://127.0.0.1:${port}`

// --------------------------------------------------------------- checks
const checks = new Map()
const check = (name, fn, needs = [LIVE]) => checks.set(name, { fn, needs })
const results = []
const ok = (name, cond, label, detail = "") => {
  results.push({ name, label, pass: !!cond, detail })
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}${detail ? "  [" + detail + "]" : ""}`)
  return !!cond
}
const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol

// A fresh load asks for the FIRST page exactly once (the boot poll). The
// shell's first-page effect and the history machine's probe used to fetch
// it twice more before it landed: three first pages per load.
check("boot", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  const g = await geom()
  ok("boot", g && g.n > 3, "rows render", `${g?.n} rows`)
  ok("boot", js("document.querySelector('[data-osh-vc]')?.dataset.oshVc") === "patched", "patched virtual core is the one running")
  ok("boot", /live/.test(await status()), "status live", await status())
  ok("boot", (await navCount()) === TURNS, "nav lists every turn from the index", `${await navCount()}`)
  const firsts = (await rigLog(LIVE)).filter((l) => /budget=first/.test(l.q) && !/session=/.test(l.q))
  ok("boot", firsts.length === 1, "the first page is fetched exactly once", `${firsts.length}x`)
  ok("boot", /earlier messages/.test(await banner()), "banner names the unloaded count", await banner())
  ok("boot", g.st + g.ch >= g.sh - 4, "opens at the end", `st=${g.st} sh=${g.sh}`)
  // the first paint mounts the rows on screen; the render window (about a
  // screen and a half of reserve per edge) opens in the frame after
  await sleep(1500)
  const off = js(`[...document.querySelectorAll('[data-row-key]')].filter((r) => { const b = r.getBoundingClientRect(); return b.bottom < 0 || b.top > innerHeight }).length`)
  ok("boot", off >= 6, "the render window is mounted beyond the screen once the first paint is over", `${off} rows off screen`)
})

// A share created but not yet synced into sits at rev 0, the same number a
// fresh page holds. Its first page must still be adopted: read as
// "unchanged", the page waited forever.
check("boot-rev0", async () => {
  await resetRig(NOWS)
  await rigPost(NOWS, "/__rev?n=0")
  await freshPage()
  await open(base(NOWS))
  const g = await geom()
  ok("boot-rev0", g && g.n > 3, "a share at rev 0 renders its first page", `${g?.n} rows`)
}, [NOWS])

// While the bundle is still on its way, a share page shows the viewer's
// waiting screen from the document itself (index.html): not a blank page.
// It comes with the theme the reader forced and a deployment's brand, and
// the viewer removes that copy once its own screen has rendered.
check("bootscreen", async () => {
  const screen = `(() => { const b = document.getElementById('osh-boot'); if (!b) return null; const s = getComputedStyle(b); const d = document.documentElement.dataset; const img = b.querySelector('img'); return { display: s.display, bg: s.backgroundColor, words: [...b.querySelectorAll('p')].map((x) => x.textContent.trim()).join('|'), mark: !!b.querySelector('svg[data-component="logo-mark"]'), logo: img ? img.getAttribute('src') : null, theme: d.oshTheme ?? null, scheme: d.colorScheme ?? null, ln: d.ln ?? null, app: document.getElementById('root').childElementCount } })()`
  // the share page with the bundle held back; the settings cookie is set
  // first from a page of the same origin (the rig's /__state: JSON, no
  // script, and nothing the rig's log counts)
  const show = async () => {
    await freshPage()
    ab(["open", `${base(LIVE)}/__state`])
    await waitFor(() => js("location.pathname") === "/__state", 10_000, 150)
    js(`document.cookie = ${JSON.stringify(`osh_settings=${encodeURIComponent(JSON.stringify({ theme: "nord" }))}; Path=/; Max-Age=3600; SameSite=Lax`)}; 1`)
    // not `open`: that waits for the load, and the load is what is held
    js(`location.href = ${JSON.stringify(`${base(LIVE)}/s/${SHARE}`)}; 1`)
    return waitFor(() => js(screen), 8000, 100)
  }
  await resetRig(LIVE)
  await fetch(`http://127.0.0.1:${LIVE}/__holdjs?ms=4000`)
  const early = await show()
  const rows = await waitFor(() => rowsNow() > 3, 25_000)
  await sleep(500)
  const firsts = (await rigLog(LIVE)).filter((l) => /budget=first/.test(l.q) && !/session=/.test(l.q))
  // resource timing: the first page was asked for while the bundle was held
  const order = js(`(() => { const all = performance.getEntriesByType('resource'); const page = all.find((e) => /\\/data\\?/.test(e.name)); const bundle = all.find((e) => /\\/assets\\/index-.*\\.js$/.test(e.name)); return page && bundle ? { pageAt: Math.round(page.startTime), bundleAt: Math.round(bundle.responseEnd) } : null })()`)
  // the document asked for the brand and the viewer took that request over
  const brands = (await rigLog(LIVE)).filter((l) => l.q === "/branding").length
  ok("bootscreen", !!early && early.display === "flex" && early.mark && /^waiting\|openshare/.test(early.words), "the document shows the waiting screen while the bundle is on its way", JSON.stringify(early))
  ok("bootscreen", !!early && early.app === 0 && !!early.bg && early.bg !== "rgba(0, 0, 0, 0)", "on the page's background, before the viewer has rendered anything", JSON.stringify(early))
  ok("bootscreen", !!early && early.theme === "nord" && early.scheme === "dark" && early.ln === "dark", "in the theme the reader forced (nord is a dark premade)", JSON.stringify(early))
  ok("bootscreen", !!order && order.pageAt < order.bundleAt && firsts.length === 1, "the first page was asked for by the document and taken over, once", JSON.stringify({ ...order, firsts: firsts.length }))
  ok("bootscreen", brands === 1, "the brand was asked for once", `${brands}x`)
  const after = js(`(() => ({ boot: !!document.getElementById('osh-boot'), wait: document.documentElement.dataset.oshWait ?? null, root: document.getElementById('root').childElementCount }))()`)
  ok("bootscreen", !!rows && after.boot === false && after.wait === null && after.root > 0, "the viewer removes it once its own screen has rendered", JSON.stringify(after))
  // a branded deployment: its logo and name dress the screen as soon as
  // /branding answers
  await fetch(`http://127.0.0.1:${LIVE}/__brand?name=Acme&logo=/branding/acme.svg`)
  await show()
  const branded = await waitFor(() => { const s = js(screen); return s && s.logo ? s : null }, 8000, 100)
  ok("bootscreen", !!branded && branded.logo === "/branding/acme.svg" && !branded.mark && /^waiting\|Acme — shared agent sessions, self-hosted$/.test(branded.words), "a deployment's brand is on it before the bundle", JSON.stringify(branded))
  await waitFor(() => rowsNow() > 3, 25_000)
  await forgetOrigin()
  await fetch(`http://127.0.0.1:${LIVE}/__brand`)
  await fetch(`http://127.0.0.1:${LIVE}/__holdjs?ms=0`)
})

// A nav click to a LOADED turn lands on its prompt and stays there.
check("seek", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(navIndex("msg_p53_user"))
  const landed = await waitFor(() => rowAt("msg_p53_user"), 5000, 100)
  ok("seek", landed !== null && landed.top >= -2 && landed.top <= 8, "lands on the prompt at the viewport top", JSON.stringify(landed))
  const st1 = (await geom()).st
  await sleep(2500)
  const g = await geom()
  ok("seek", near(g.st, st1, 2), "holds after landing (no snap)", `st ${st1} -> ${g.st}`)
  ok("seek", g.ov === 0, "no overlapping rows", `ov=${g.ov}`)
})

// A nav click into UNLOADED history pages toward the turn, lands on it, and
// reconnects the gap to the newest page without moving the reader.
check("seek-unloaded", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(20)
  // the landing's own geometry: where the prompt sits over time (a landing
  // that is right and then drifts is a different bug from one that never lands)
  const series = []
  let landed = null
  for (let t = 0; t < 4000; t += 120) {
    if (t) await sleep(120)
    const row = await rowAt("msg_p19_user")
    if (row) series.push(row.top)
  }
  landed = await rowAt("msg_p19_user")
  ok("seek-unloaded", landed !== null && landed.top >= -2 && landed.top <= 8, "lands on the unloaded prompt", `top=${landed?.top} row=${landed?.key} over time: ${series.join(",")}`)
  const st1 = (await geom()).st
  const rowNow = (await geom()).top
  const filled = await waitFor(async () => ((await rigLog(LIVE)).some((l) => /dir=after/.test(l.q))), 8000, 250)
  await sleep(1500)
  const g = await geom()
  ok("seek-unloaded", filled, "the gap toward the newest page is filled in the background")
  ok("seek-unloaded", g && g.top && rowNow && g.top.key === rowNow.key && near(g.top.top, rowNow.top, 4), "the reader is not moved by the fill", `${rowNow?.key?.slice(-28)}@${rowNow?.top} -> ${g?.top?.key?.slice(-28)}@${g?.top?.top} st ${st1} -> ${g?.st}`)
  ok("seek-unloaded", g.ov === 0, "no overlapping rows", `ov=${g.ov}`)
  // the fill reconnects the gap TOWARD THE NEWEST page (history older than
  // the seek page stays lazy): a turn inside the former gap is then loaded,
  // and a jump to it needs no page request
  const logLen = (await rigLog(LIVE)).length
  await clickNav(41)
  const mid = await waitFor(() => rowAt("msg_p40_user"), 6000, 150)
  ok("seek-unloaded", !!mid && (await rigLog(LIVE)).length === logLen, "a turn inside the former gap is loaded (the jump fetched nothing)", `landed=${!!mid} new requests=${(await rigLog(LIVE)).length - logLen} banner=${await banner()}`)
})

// Reported: "after clicking turn 49, then scrolling up until a page loads,
// it scrolls me back to 49". The row under the reader must survive landing.
check("noyank", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(49)
  await waitFor(() => rowAt("msg_p48_user"), 5000, 100)
  await sleep(2000)
  let landed = null
  for (let i = 0; i < 60 && !landed; i++) {
    const before = await geom()
    const log0 = (await rigLog(LIVE)).length
    await wheel(-500, 1, 350)
    await sleep(450)
    if ((await rigLog(LIVE)).length > log0) {
      await sleep(2500)
      landed = { before, after: await geom() }
    }
  }
  ok("noyank", !!landed, "a history page landed", `banner=${await banner()}`)
  // the row that sat at the viewport top before the wheel must sit lower
  // by exactly the wheel's own scroll afterwards - a landing adds nothing
  // on screen (it does grow scrollTop by the prepended height: that is
  // the anchor compensation doing its job, not the reader moving)
  const row = landed ? await rowTopByKey(landed.before.top.key) : null
  ok("noyank", !!row && near(row.top - landed.before.top.top, 500, 4), "the row under the reader moved only by the wheel's own scroll", `${landed?.before?.top?.key?.slice(-28)}@${landed?.before?.top?.top} -> ${row?.top}  st=${landed?.after?.st}`)
  ok("noyank", landed && landed.after.ov === 0, "no overlapping rows", `ov=${landed?.after?.ov}`)
})

// Wheeling to the very top keeps loading until the first prompt, each
// landing anchored.
check("topland", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  let worst = 0
  let landings = 0
  const shifts = []
  for (let i = 0; i < 80; i++) {
    const before = await geom()
    if (!before) break
    if (before.st <= 1 && !/earlier messages/.test(await banner())) break
    const log0 = (await rigLog(LIVE)).length
    await wheel(-700, 1, 350)
    await sleep(450)
    if ((await rigLog(LIVE)).length > log0) {
      landings++
      await sleep(1600)
      const after = await geom()
      // at the very top a landing may legitimately scroll to 0 (the reader
      // asked for the top); everywhere else the row that sat at the top
      // before the wheel sits lower by the wheel's own scroll, nothing more
      if (after.st > 2 && before.st > 700 && before.top) {
        const row = await rowTopByKey(before.top.key)
        if (row) {
          const d = row.top - before.top.top - 700
          shifts.push(`${before.top.key.slice(-22)}:${d > 0 ? "+" : ""}${d}`)
          worst = Math.max(worst, Math.abs(d))
        }
      }
    }
  }
  const g = await geom()
  ok("topland", landings >= 3, "several pages landed on the way up", `${landings}`)
  ok("topland", g.st <= 2 && !/earlier messages/.test(await banner()), "reaches the first prompt", `st=${g.st} banner=${await banner()}`)
  ok("topland", worst <= 4, "no landing shifted the reader", `worst=${worst}px  ${shifts.join(" ")}`)
  ok("topland", g.ov === 0, "no overlapping rows", `ov=${g.ov}`)
})

// Reported: "reload while inside the loaded zone landed me far away".
check("reload", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(30)
  await waitFor(() => rowAt("msg_p29_user"), 8000, 150)
  await sleep(2500)
  const before = await geom()
  const beforeRow = await rowAt("msg_p29_user")
  ab(["reload"])
  await waitFor(() => rowsNow() > 3, 25_000)
  // where the prompt sits over time: a landing that is right and then
  // drifts is a different bug from one that never lands
  const series = []
  for (let t = 0; t < 4500; t += 150) {
    if (t) await sleep(150)
    const g = await geom()
    series.push(g && g.top ? `${g.top.key.slice(-14)}@${g.top.top}` : "-")
  }
  console.log(`    top row over time: ${series.join(" ")}`)
  const after = await geom()
  const afterRow = await rowAt("msg_p29_user")
  // the prompt itself is the anchor (the 16px gap row above it may or may
  // not count as "at the top" by a pixel or two)
  ok("reload", !!afterRow && !!beforeRow && Math.abs(afterRow.top - beforeRow.top) <= 6, "the prompt sits where it sat", `prompt top ${beforeRow?.top} -> ${afterRow?.top}  st ${before.st} -> ${after.st}`)
  // scrollTop itself is not the contract: rows above the anchor that were
  // never mounted sit at estimates, so the document above it can differ
  ok("reload", after.ov === 0, "no overlapping rows", `ov=${after.ov}`)
})

// A closed thinking panel mounts no body; opening one pours in and ends
// at its cap. Reported: pop-in around rows with a long thought.
// The pill's open list opens on the turn the reader is on (a long session's
// current turn sits pages down), and the number column is as wide as the
// count's digits (a 3-digit turn never runs into its label)
const PILL_STATE = `(() => { const row = document.querySelector('.osh-rail-pop [data-osh-nav-row][aria-current="true"]'); const list = row && row.closest('.osh-rail-pop .overflow-y-auto'); if (!row || !list) return null; const lr = list.getBoundingClientRect(); const rr = row.getBoundingClientRect(); const spans = row.querySelectorAll('span'); const num = spans[1]; return { top: Math.round(list.scrollTop), count: document.querySelectorAll('.osh-rail-pop [data-osh-nav-row]').length, inView: rr.top >= lr.top - 1 && rr.bottom <= lr.bottom + 1, listH: Math.round(lr.height), numWidth: num ? num.style.width : null, align: num ? getComputedStyle(num).textAlign : null, labelLeft: Math.round((spans[2]?.getBoundingClientRect().left ?? 0) - (num?.getBoundingClientRect().right ?? 0)) } })()`
check("navpill", async () => {
  await resetRig(LIVE)
  await freshPage()
  // the cookie is set from a page of the rig's own origin (as the theme
  // check does): about:blank has none to write
  ab(["open", `${base(LIVE)}/__state`])
  await waitFor(() => js("location.pathname") === "/__state", 10_000, 150)
  js(`(() => { document.cookie = 'osh_settings=' + encodeURIComponent(JSON.stringify({ promptNav: 'pill' })) + '; Path=/; Max-Age=3600; SameSite=Lax'; return 1 })()`)
  await open(base(LIVE), "", 4500)
  const pill = js(`(() => { const p = document.querySelector('.osh-rail-pill'); if (!p) return null; const r = p.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
  ok("navpill", !!pill, "the pill variant shows the pill", JSON.stringify(pill))
  if (pill) ab(["mouse", "move", String(pill.x), String(pill.y)])
  const state = await waitFor(async () => { const v = js(PILL_STATE); return v ? v : false }, 8000, 250)
  ok("navpill", !!state && state.count > 10 && state.top > 0, "the open list lands on the turn the reader is on instead of its first row", JSON.stringify(state))
  // the reader is on the last turn: centered as far as the list's end allows, and whole in view
  ok("navpill", !!state && state.inView && state.listH > 300, "...in view, as far down as its end allows", JSON.stringify(state))
  const digits = state ? String(state.count).length : 0
  ok("navpill", !!state && state.numWidth === `${Math.max(2, digits)}ch` && state.align === "right" && state.labelLeft >= 5, "the number column is as wide as the count's digits, right-aligned, clear of the label", JSON.stringify({ ...state, digits }))
  js(`(() => { document.cookie = 'osh_settings=; Path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'; return 1 })()`)
  ok("navpill", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})
// A hidden tab is no viewer: the page tells its socket (the plugin then
// syncs a watched share at the live cadence and this one as unwatched),
// says nothing more while it stays hidden, and counts again when it is back
const setHidden = (hidden) => js(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${hidden ? "true" : "false"} }); document.dispatchEvent(new Event('visibilitychange')); return document.hidden })()`)
const watches = async () => (await rigLog(LIVE)).map((l) => l.q).filter((q) => q.startsWith("ws:")).map((q) => q.slice(3))
check("hidden", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "", 4500)
  ok("hidden", (await watches()).length === 0, "a visible tab says nothing: the server counts it as watching", JSON.stringify(await watches()))
  setHidden(true)
  await sleep(400)
  setHidden(true)
  await sleep(200)
  ok("hidden", JSON.stringify(await watches()) === JSON.stringify(['{"op":"watch","on":false}']), "a tab going hidden says so once", JSON.stringify(await watches()))
  setHidden(false)
  await sleep(400)
  ok("hidden", JSON.stringify(await watches()) === JSON.stringify(['{"op":"watch","on":false}', '{"op":"watch","on":true}']), "and says so when it is back", JSON.stringify(await watches()))
  ok("hidden", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})
// The live line under "Thinking" (the `thinkingLive` setting): the tail
// of the thought (the default), the last heading, or both. An open
// streaming panel follows its own tail until the reader scrolls up
const THINK_SUB = `(() => { const s = document.querySelector('[data-component="reasoning-part"] [data-osh-think-live]'); return s ? { mode: s.dataset.oshThinkLive, text: (s.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 220), heading: (s.querySelector('[data-osh-think-heading]')?.textContent || '').trim() } : null })()`
// the streaming thought's own part: the working turn's live thought renders
// where the kit puts it (its own row, or a part row), so it is found by
// the live line it carries, never by a row key
const THINK_PART = `[...document.querySelectorAll('[data-component="reasoning-part"]')].find((p) => p.querySelector('[data-osh-think-live]'))`
// the part is caught before the click: opening the panel replaces the live line
// with nothing, and the lookup is by that line
const THINK_OPEN = `(() => { const part = ${THINK_PART}; if (!part) return false; window.__thinkPart = part; const b = part.querySelector('button'); if (!b) return false; b.click(); return true })()`
const THINK_BODY = `(() => { const b = (window.__thinkPart || ${THINK_PART})?.querySelector('.osh-think-body'); return b ? { top: Math.round(b.scrollTop), gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight) } : null })()`
const THINK_SETTING = (mode) => `(() => { document.cookie = 'osh_settings=' + encodeURIComponent(JSON.stringify({ thinkingLive: ${JSON.stringify(mode)} })) + '; Path=/; Max-Age=3600; SameSite=Lax'; return 1 })()`
check("thinklive", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "", 4500)
  const thought = "## First heading\n\n" + "Planning the change in detail before anything is touched, one step at a time. ".repeat(60) + "\n\n## Second heading\n\nTAIL START: reading the loader before editing it."
  await rigPost(LIVE, "/__append?role=assistant&open=1&think=" + encodeURIComponent(thought))
  const sub = await waitFor(async () => { const v = js(THINK_SUB); return v ? v : false }, 8000, 200)
  ok("thinklive", sub?.mode === "tail" && /TAIL START: reading the loader before editing it\.$/.test(sub.text) && !sub.heading, "a streaming thought shows the tail of what the model writes (the default)", JSON.stringify(sub))
  await rigPost(LIVE, "/__think?id=msg_live_1&append=" + encodeURIComponent(" Now checking the second caller."))
  const grown = await waitFor(async () => { const v = js(THINK_SUB); return v && /Now checking the second caller\.$/.test(v.text) ? v : false }, 8000, 200)
  ok("thinklive", !!grown, "the tail follows each new sentence", JSON.stringify(grown))
  js(THINK_SETTING("heading"))
  await open(base(LIVE), "", 4500)
  const headingOnly = js(THINK_SUB)
  ok("thinklive", headingOnly?.mode === "heading" && headingOnly.text === "Second heading" && !headingOnly.heading, "heading mode keeps the last heading the model wrote", JSON.stringify(headingOnly))
  js(THINK_SETTING("both"))
  await open(base(LIVE), "", 4500)
  const both = js(THINK_SUB)
  ok("thinklive", both?.mode === "both" && both.heading === "Second heading" && /Now checking the second caller\.$/.test(both.text) && both.text.includes("Second heading"), "both stacks the heading above the tail", JSON.stringify(both))
  js(THINK_SETTING("tail"))
  await open(base(LIVE), "", 4500)
  js(THINK_OPEN)
  const followed = await waitFor(async () => { const v = js(THINK_BODY); return v && v.gap < 4 ? v : false }, 8000, 200)
  ok("thinklive", !!followed && followed.top > 40, "an open streaming thought opens at its end and follows it", JSON.stringify(followed))
  // the reader scrolls up inside the body: the following stops and
  // their place holds while the thought keeps growing
  js(`(() => { const b = window.__thinkPart?.querySelector('.osh-think-body'); if (!b) return null; b.scrollTop = 40; return b.scrollTop })()`)
  await sleep(300)
  await rigPost(LIVE, "/__think?id=msg_live_1&append=" + encodeURIComponent(" More thought after the reader looked away.".repeat(3)))
  await sleep(900)
  const held = js(THINK_BODY)
  ok("thinklive", !!held && Math.abs(held.top - 40) <= 2, "scrolling up stops the following: the reader's place holds", JSON.stringify(held))
  js(`(() => { const b = window.__thinkPart?.querySelector('.osh-think-body'); if (!b) return null; b.scrollTop = b.scrollHeight; return b.scrollTop })()`)
  await sleep(300)
  await rigPost(LIVE, "/__think?id=msg_live_1&append=" + encodeURIComponent(" Back at the end.".repeat(3)))
  const again = await waitFor(async () => { const v = js(THINK_BODY); return v && v.gap < 4 ? v : false }, 6000, 200)
  ok("thinklive", !!again, "back at the bottom, it follows again", JSON.stringify(again))
  // an open thought keeps growing with what the model writes: the panel is
  // sized by the height cached when it opened, and that cache must follow
  // a body that is still streaming (a short thought, opened, then long)
  await rigPost(LIVE, "/__close?id=msg_live_1")
  await rigPost(LIVE, "/__append?role=assistant&open=1&think=" + encodeURIComponent("A short opening thought that will grow."))
  await waitFor(() => js(`(() => { const p = ${THINK_PART}; return p ? /A short opening thought/.test(p.textContent || "") : false })()`), 8000, 200)
  await sleep(500)
  js(THINK_OPEN)
  const PANEL_H = `(() => { const c = window.__thinkPart?.querySelector('[data-slot="collapsible-content"]'); return c ? Math.round(c.getBoundingClientRect().height) : null })()`
  const short = await waitFor(async () => { const v = js(PANEL_H); return v !== null && v > 20 ? v : false }, 8000, 200)
  await rigPost(LIVE, "/__think?id=msg_live_2&append=" + encodeURIComponent(" The thought keeps going.".repeat(120)))
  const tall = await waitFor(async () => { const v = js(PANEL_H); return v >= 400 ? v : false }, 8000, 200)
  ok("thinklive", !!short && short < 200 && !!tall, "an open thought keeps growing with what the model writes (the panel is not held at the height it opened at)", JSON.stringify({ short, tall }))
  ok("thinklive", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})
check("think", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(21)
  await waitFor(() => rowAt("msg_p20_as0"), 8000, 150)
  await sleep(1500)
  const LONG_ROW = `[...document.querySelectorAll('[data-row-key]')].find((e) => e.dataset.rowKey.includes(':msg_p20_as0:'))`
  const stats = js(`(() => { const row = ${LONG_ROW}; if (!row) return null; return { nodes: row.querySelectorAll('*').length, bodies: row.querySelectorAll('.osh-think-panel').length, h: Math.round(row.getBoundingClientRect().height) } })()`)
  ok("think", stats && stats.nodes > 0, "the long-thought row is mounted", JSON.stringify(stats))
  ok("think", stats && stats.bodies === 0, "a closed panel mounts no body", `${stats?.bodies} bodies`)
  ok("think", stats && stats.nodes < 400, "the row stays light while closed", `${stats?.nodes} nodes`)
  // the row box reserves its full height at the click (rows below move at
  // once); the pour is the CONTENT's clip growing inside it. Sampled in
  // the page per frame: every browser command costs ~100ms, far longer
  // than the whole 290ms animation
  const clicked = js(`(() => {
    const row = ${LONG_ROW}
    const part = row && row.querySelector('[data-component="reasoning-part"]')
    const b = part && part.querySelector('button')
    if (!b) return false
    const frames = []
    window.__thinkFrames = frames
    const t0 = performance.now()
    b.click()
    const tick = () => {
      const c = part.querySelector('[data-slot="collapsible-content"]')
      frames.push(c ? Math.round(c.getBoundingClientRect().height) : -1)
      if (performance.now() - t0 < 560) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    return true
  })()`)
  await sleep(900)
  const clips = js("window.__thinkFrames ?? []")
  const bodies = js(`(() => { const row = ${LONG_ROW}; return row ? row.querySelectorAll('.osh-think-panel').length : -1 })()`)
  const finalRow = await visibleRow("msg_p20_as0")
  ok("think", clicked && bodies === 1, "opening mounts the body", `clicked=${clicked} bodies=${bodies}`)
  ok("think", (finalRow?.h ?? 0) > (stats?.h ?? 0) + 200, "the row grows to the panel", `${stats?.h} -> ${finalRow?.h}`)
  const rising = clips.filter((c, i) => i > 0 && c > 2 && c < (clips.at(-1) ?? 0) - 2)
  ok("think", rising.length >= 3 && clips[0] <= 2, "the content pours in through intermediate heights on a first open", `${clips.length} frames, ${rising.length} rising: ${clips.filter((_, i) => i % 2 === 0).join(",")}`)
})

// Subagent pages load their own content and link back to the spawning card.
check("child", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(5)
  await waitFor(() => rowAt("msg_p4_user"), 5000, 100)
  await sleep(1500)
  const card = js(`(() => { const a = document.querySelector('a[href*="ses_probe_child_4"]'); return a ? a.getAttribute('href') : null })()`)
  ok("child", !!card, "the task card links to its child session", String(card))
  ok("child", card && !/ses_probe_internal/.test(card), "an internal (no task call) child is never linked")
  js(`(() => { const a = document.querySelector('a[href*="ses_probe_child_4"]'); a.click(); return 1 })()`)
  await waitFor(() => js("location.pathname.includes('ses_probe_child_4')"), 5000, 100)
  await waitFor(() => rowsNow() > 0, 10_000, 150)
  await sleep(2000)
  ok("child", rowsNow() > 0, "the child page renders rows", `${rowsNow()} rows`)
  ok("child", !!js("document.querySelector('button[title^=\\\"back to parent\\\"]')"), "the back chip is present")
  ok("child", (await geom())?.n > 0 && js("document.querySelectorAll('[data-running]').length") === 0, "nothing is marked running on a settled share")
})

// A cold link straight into a child's prompt lands on that prompt.
check("child-cold", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "/ses_probe_child_4#msg_c4_user")
  const landed = await waitFor(() => rowAt("msg_c4_user"), 10_000, 150)
  const g = await geom()
  // a child shorter than the viewport cannot scroll the prompt to the top:
  // then "landed" means it is on screen
  const fits = !!g && g.sh <= g.ch + 2
  ok("child-cold", landed !== null && (fits ? landed.top < 160 : landed.top >= -2 && landed.top <= 8), "lands on the linked prompt", `top=${landed?.top} row=${landed?.key} fits=${fits}`)
  ok("child-cold", !!js("document.querySelector('button[title^=\\\"back to parent\\\"]')"), "the back chip is present")
})

// "Back to parent" lands on the spawning tool call: for a child deleted on
// the client (no stamps) the link is the parent's index tuple alone.
check("backto", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "/ses_probe_child_11")
  await waitFor(() => rowsNow() > 0, 10_000, 150)
  await sleep(1500)
  ok("backto", !!js("document.querySelector('button[title^=\\\"back to parent\\\"]')"), "an unstamped child still has the back chip")
  js(`(() => { document.querySelector('button[title^="back to parent"]').click(); return 1 })()`)
  await waitFor(() => js("!location.pathname.includes('ses_probe_child_11')"), 5000, 100)
  const landed = await waitFor(async () => (await partRow("prt_p11_task"))?.inView, 10_000, 150)
  const p = await partRow("prt_p11_task")
  ok("backto", !!landed, "the spawning card is in view", JSON.stringify(p))
  ok("backto", (await geom())?.ov === 0, "no overlapping rows")
  // the same return made in-app (card -> child -> back chip): a remount
  // of the parent timeline used to re-pin the row the reader left, far
  // from the card; it must land where the cold load does
  await open(base(LIVE))
  await clickNav(12)
  await waitFor(() => rowAt("msg_p11_user"), 5000, 100)
  const card = await waitFor(() => js(`(() => { const a = document.querySelector('a[href*="ses_probe_child_11"]'); return a ? a.getAttribute('href') : null })()`), 8000, 250)
  if (card) js(`(() => { document.querySelector('a[href*="ses_probe_child_11"]').click(); return 1 })()`)
  await waitFor(() => js("location.pathname.includes('ses_probe_child_11')"), 5000, 100)
  await waitFor(() => rowsNow() > 0, 10_000, 150)
  await sleep(1200)
  js(`(() => { document.querySelector('button[title^="back to parent"]').click(); return 1 })()`)
  await waitFor(() => js("!location.pathname.includes('ses_probe_child_11')"), 5000, 100)
  const inApp = await waitFor(async () => (await partRow("prt_p11_task"))?.inView, 10_000, 150)
  const p2 = await partRow("prt_p11_task")
  ok("backto", !!card && !!inApp && !!p && !!p2 && Math.abs(p2.top - p.top) <= 12, "an in-app return lands on the card where a cold load does", `cold=${p?.top} in-app=${p2?.top}`)
})

// Live updates on a paged share while the reader sits in loaded history:
// the new turn appears, the nav grows, nothing moves, and an undone turn
// leaves no phantom in the nav. WebSocket path.
check("ws-live", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(40)
  await waitFor(() => rowAt("msg_p39_user"), 5000, 100)
  await sleep(2000)
  const before = await geom()
  ok("ws-live", ((await rigState(LIVE)).sockets ?? 0) >= 1, "the page holds a socket", `sockets=${(await rigState(LIVE)).sockets}`)
  await rigPost(LIVE, "/__append?role=assistant&bytes=3000")
  // the new message sits at the end, far below the reader, so only its
  // ESTIMATE enters the document: any growth means it landed
  const grew = await waitFor(async () => (await geom()).sh > before.sh + 20, 10_000, 250)
  await sleep(600)
  const afterAssist = await geom()
  ok("ws-live", !!grew, "the streamed assistant message arrives", `sh ${before.sh} -> ${afterAssist?.sh} sockets=${(await rigState(LIVE)).sockets} rev=${(await rigState(LIVE)).rev} log=${(await rigLog(LIVE)).map((l) => l.q.replace(/^./, "")).join(" | ")}`)
  ok("ws-live", afterAssist.top && before.top && afterAssist.top.id === before.top.id && near(afterAssist.st, before.st, 2), "the reader is not moved", `${before.top?.id}@${before.st} -> ${afterAssist.top?.id}@${afterAssist.st}`)
  await rigPost(LIVE, "/__append?role=user&text=" + encodeURIComponent("Live prompt from the rig"))
  await waitFor(async () => (await navCount()) === TURNS + 1, 6000, 200)
  const texts = await navTexts()
  ok("ws-live", texts.length === TURNS + 1 && /Live prompt from the rig/.test(texts.at(-1) ?? ""), "the new prompt joins the nav with its title", texts.at(-1))
  await rigPost(LIVE, "/__tombstone?id=msg_live_2")
  const gone = await waitFor(async () => (await navCount()) === TURNS, 6000, 200)
  ok("ws-live", !!gone && !(await navTexts()).some((t) => /Live prompt from the rig/.test(t)), "an undone turn leaves no phantom in the nav", `${await navCount()}`)
  ok("ws-live", (await geom())?.ov === 0, "no overlapping rows")
})

// No periodic polling: a viewer whose socket never opens loads once and
// then sits still (a 5s poll was 17k requests a day per tab and kept the
// share object awake). The header says so, and a returning tab or the
// refresh button catches up with one fetch each.
check("catchup-live", async () => {
  await resetRig(NOWS)
  await freshPage()
  await open(base(NOWS))
  const dataHits = () => js(`performance.getEntriesByType("resource").filter((e) => /\\/api\\/share\\/[^/]+\\/data/.test(e.name)).length`)
  const refreshBtn = `[...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "refresh")`
  await sleep(5500)
  const before = dataHits()
  await rigPost(NOWS, "/__append?role=user&text=" + encodeURIComponent("Queued prompt"))
  await sleep(6500)
  ok("catchup-live", dataHits() === before, "no periodic fetches while the socket is down", `${before} -> ${dataHits()}`)
  ok("catchup-live", (await navCount()) === TURNS, "nothing arrives without a catch-up", `${await navCount()}`)
  ok("catchup-live", !!js(`!!(${refreshBtn})`), "the header offers a refresh")
  js(`document.dispatchEvent(new Event("visibilitychange")); 1`)
  const grew = await waitFor(async () => (await navCount()) === TURNS + 1, 6000, 200)
  ok("catchup-live", !!grew, "a returning tab catches up", `${await navCount()}`)
  await rigPost(NOWS, "/__tombstone?id=msg_live_1")
  const clicked = !!js(`(() => { const b = ${refreshBtn}; if (!b) return false; b.click(); return true })()`)
  const gone = await waitFor(async () => (await navCount()) === TURNS, 6000, 200)
  ok("catchup-live", clicked && !!gone, "the refresh button catches up", `${await navCount()}`)
  // a pause bumps no rev: with no socket the page never hears the
  // status-only frame, and a catch-up at the SAME rev must still show it
  await rigPost(NOWS, "/__status?s=paused")
  js(`(() => { const b = ${refreshBtn}; if (b) b.click(); return 1 })()`)
  const paused = await waitFor(async () => /paused/.test(await status()), 6000, 200)
  ok("catchup-live", !!paused, "a catch-up at an unchanged rev shows a status that moved", await status())
  // a title moves no rev either: set, then cleared (the answer stops
  // naming it), both reach the page through a catch-up at the same rev.
  // The page's title block is what shows it (the browser tab's own title
  // is written once per load)
  const namesIt = () => js(`/Renamed share/.test(document.body.innerText || '')`)
  const clickRefresh = () => js(`(() => { const b = ${refreshBtn}; if (b) b.click(); return 1 })()`)
  await rigPost(NOWS, "/__title?text=Renamed share")
  clickRefresh()
  const renamed = await waitFor(async () => (await namesIt()) === true, 6000, 200)
  ok("catchup-live", !!renamed, "a title set without a rev bump is shown after a catch-up")
  await rigPost(NOWS, "/__title")
  clickRefresh()
  const cleared = await waitFor(async () => (await namesIt()) === false, 6000, 200)
  ok("catchup-live", !!cleared, "a title cleared without a rev bump is cleared after a catch-up")
  // an answer that is not an envelope is a failed catch-up, never a
  // state: a 500 `{error}` used to stamp rev 0 and "live" over the page
  await rigPost(NOWS, "/__faildata?n=1")
  clickRefresh()
  await sleep(700)
  ok("catchup-live", /paused/.test(await status()), "a failed catch-up leaves the page's state alone", await status())
}, [NOWS])

// Live hints: ephemeral frames extend the persisted rev without a write.
// A whole entry lands a message, an append grows its text, a part entry
// adds a tool card mid-turn; a gap in the sequence closes the stream until
// the next snapshot (the plugin sends one on every viewer join).
check("hint-live", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  const hint = (body) => fetch(`http://127.0.0.1:${LIVE}/__hint`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json())
  const body = () => js(`(document.body.innerText || '').replace(/\\s+/g, ' ')`)
  const shown = async () => (await body()).match(/HINTMARK[^.]{0,40}/)?.[0] ?? "(not shown)"
  const textPart = (text) => ({ type: "text", id: "prt_hint_text", text })
  const msg = (content) => ({ type: "message", sessionID: "ses_probe_root", data: { id: "msg_hint_1", type: "assistant", modelID: "md_probe", time: { created: 99_000_000 }, content } })
  await hint({ hseq: 1, e: [{ i: msg([textPart("HINTMARK")]) }] })
  const landed = await waitFor(async () => /HINTMARK/.test(await body()), 8000, 200)
  ok("hint-live", !!landed, "a whole-entry hint lands its message", await shown())
  await hint({ hseq: 2, e: [{ a: { m: "msg_hint_1", p: "prt_hint_text", f: "text", t: " world", at: 8 } }] })
  const grew = await waitFor(async () => /HINTMARK world/.test(await body()), 8000, 200)
  ok("hint-live", !!grew, "an append entry grows the text", await shown())
  await js("(() => { window.__errs = []; const oe = console.error; console.error = (...a) => { window.__errs.push(a.map((x) => (x && x.stack) || String(x)).join(' ')); oe(...a) }; return 1 })()")
  const tool = { type: "tool", id: "prt_hint_tool", callID: "call_hint", name: "bash", state: { status: "running", input: { cmd: "ls" }, time: { start: 0 }, metadata: {}, content: [{ type: "text", text: "PARTIALTOOL" }] } }
  await hint({ hseq: 3, e: [{ p: { m: "msg_hint_1", p: tool } }] })
  const tooled = await waitFor(async () => (await partRow("prt_hint_tool")) !== null, 8000, 200)
  const errs = await js("(window.__errs || []).join(' | ').slice(0, 1500)")
  ok("hint-live", !!tooled, "a part entry adds the tool card mid-turn", errs || JSON.stringify(await partRow("prt_hint_tool")))
  // a suffix cut from the wrong place (a hint lost around a persist) is
  // refused and the stream re-attaches rather than skipping a chunk...
  await hint({ hseq: 4, e: [{ a: { m: "msg_hint_1", p: "prt_hint_text", f: "text", t: " WRONG", at: 5 } }] })
  await sleep(1200)
  const afterWrong = await body()
  ok("hint-live", !/WRONG/.test(afterWrong) && /HINTMARK world/.test(afterWrong), "a suffix from the wrong offset is refused", await shown())
  // ...until a snapshot re-opens it
  await hint({ hseq: 5, snapshot: true, e: [{ i: msg([textPart("HINTMARK world"), tool]) }] })
  await hint({ hseq: 6, e: [{ a: { m: "msg_hint_1", p: "prt_hint_text", f: "text", t: " SNAP", at: 14 } }] })
  const snapped = await waitFor(async () => /HINTMARK world SNAP/.test(await body()), 8000, 200)
  ok("hint-live", !!snapped, "a snapshot re-opens the stream", await shown())
  // a gap in the sequence number closes the stream the same way
  await hint({ hseq: 9, e: [{ a: { m: "msg_hint_1", p: "prt_hint_text", f: "text", t: " GAP", at: 19 } }] })
  await sleep(1200)
  const afterGap = await body()
  ok("hint-live", !/GAP/.test(afterGap) && /HINTMARK world SNAP/.test(afterGap), "a gap closes the stream: the append behind it waits", await shown())
  await hint({ hseq: 10, snapshot: true, e: [{ i: msg([textPart("HINTMARK world SNAP")]) }] })
  await hint({ hseq: 11, e: [{ a: { m: "msg_hint_1", p: "prt_hint_text", f: "text", t: " END", at: 19 } }] })
  const resumed = await waitFor(async () => /HINTMARK world SNAP END/.test(await body()), 8000, 200)
  ok("hint-live", !!resumed, "the stream resumes after its snapshot", await shown())
  // one frame, two entries for the same message (by content index): the
  // part upsert and the text suffix both land, each building on the last
  const tool2 = { ...tool, id: "prt_hint_tool2", callID: "call_hint2", state: { ...tool.state, input: { cmd: "pwd" } } }
  await hint({ hseq: 12, e: [{ p: { m: "msg_hint_1", i: 1, s: "ses_probe_root", p: tool2 } }, { a: { m: "msg_hint_1", i: 0, f: "text", t: " MULTI", at: 23 } }] })
  const both = await waitFor(async () => (await partRow("prt_hint_tool2")) !== null && /HINTMARK world SNAP END MULTI/.test(await body()), 8000, 200)
  ok("hint-live", !!both, "a part upsert and a text suffix for one message both land in one frame", await shown())
  // a part that is not the one the entry names at that index (a reorder
  // behind a lost frame) is refused and the stream re-attaches...
  await hint({ hseq: 13, e: [{ p: { m: "msg_hint_1", i: 0, s: "ses_probe_root", p: { type: "text", id: "prt_other", text: "REORDERED" } } }] })
  await sleep(1200)
  const afterReorder = await body()
  ok("hint-live", !/REORDERED/.test(afterReorder) && /HINTMARK world SNAP END MULTI/.test(afterReorder), "a part that is not at its named index is refused", await shown())
  // ...and a snapshot re-opens it
  await hint({ hseq: 14, snapshot: true, e: [{ i: msg([textPart("HINTMARK world SNAP END MULTI"), tool2]) }] })
  await hint({ hseq: 15, e: [{ a: { m: "msg_hint_1", i: 0, f: "text", t: " OK", at: 29 } }] })
  const final = await waitFor(async () => /HINTMARK world SNAP END MULTI OK/.test(await body()), 8000, 200)
  ok("hint-live", !!final, "the stream resumes after the refused part", await shown())
  ok("hint-live", (await geom())?.ov === 0, "no overlapping rows")
})

// `paused` is a status the page shows; nothing animates.
check("paused", async () => {
  await resetRig(PAUSED)
  await freshPage()
  await open(base(PAUSED))
  ok("paused", /paused/.test(await status()), "status reads paused", await status())
  ok("paused", js("document.querySelectorAll('[data-running]').length") === 0, "no running indicators", `${js("document.querySelectorAll('[data-running]').length")}`)
}, [PAUSED])

// The conversation view (the second core view) under paging.
check("conversation", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  js(`(() => { document.cookie = 'osh_settings=' + encodeURIComponent(JSON.stringify({ view: 'conversation' })) + '; Path=/; Max-Age=31536000; SameSite=Lax'; return 1 })()`)
  ab(["reload"])
  await waitFor(() => rowsNow() > 3, 25_000)
  await sleep(2500)
  const view = js("document.documentElement.dataset.oshView ?? document.body.dataset.oshView ?? ''")
  ok("conversation", (await navCount()) > 0, "turn nav renders", `nav=${await navCount()} view=${view}`)
  await clickNav(20)
  const landed = await waitFor(() => rowAt("msg_p19_user"), 8000, 150)
  ok("conversation", landed !== null && landed.top >= -2 && landed.top <= 300, "a jump into unloaded history lands", `top=${landed?.top}`)
  // the scroll save is debounced: give it the landing before reloading
  await sleep(1500)
  const before = await geom()
  const beforeRow = await rowAt("msg_p19_user")
  ab(["reload"])
  await waitFor(() => rowsNow() > 3, 25_000)
  await sleep(4500)
  const after = await geom()
  const afterRow = await rowAt("msg_p19_user")
  ok("conversation", !!afterRow && !!beforeRow && Math.abs(afterRow.top - beforeRow.top) <= 6, "reload restores the row", `prompt top ${beforeRow?.top} -> ${afterRow?.top}  top row ${before.top?.id} -> ${after.top?.id}`)
  await clickNav(5)
  await sleep(1200)
  js(`(() => { const a = document.querySelector('a[href*="ses_probe_child_4"]'); if (a) a.click(); return !!a })()`)
  await waitFor(() => js("location.pathname.includes('ses_probe_child_4')"), 5000, 100)
  const rows = await waitFor(() => rowsNow() > 0, 10_000, 150)
  ok("conversation", !!rows, "a child page renders", `${rowsNow()} rows`)
  js(`(() => { document.cookie = 'osh_settings=; Path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'; return 1 })()`)
})

// The narrow (<900px) single-turn view.
check("narrow", async () => {
  await resetRig(LIVE)
  await freshPage()
  ab(["set", "viewport", "820", "900"])
  try {
    await waitFor(() => js("window.innerWidth") === 820, 10_000, 200)
    await open(base(LIVE))
    ok("narrow", rowsNow() > 0 && js("window.innerWidth") === 820, "the single-turn view renders", `${rowsNow()} rows width=${js("window.innerWidth")}`)
    await open(base(LIVE), "#msg_p19_user")
    const landed = await waitFor(async () => (await visibleRow("msg_p19_user"))?.inView, 8000, 150)
    ok("narrow", !!landed, "a link into unloaded history lands in the narrow view")
  } finally {
    // the viewport is browser state: every later check expects the desktop width
    ab(["set", "viewport", "1280", "900"])
    await waitFor(() => js("window.innerWidth") === 1280, 10_000, 200)
  }
}, [LIVE])

// "Subagent opens at" (owner decision): a task card lands on the prompt
// the call made - bottom (default) = that prompt's last response at the
// viewport bottom, top = the prompt itself at the top.
// The LAST row of a message (a response can span reasoning, tool and text
// rows: the bottom edge lands on its final row) and its place on screen.
const BOTTOM = (id) => `(() => { const all = [...document.querySelectorAll('[data-row-key]')]; let el = null; for (let i = all.length - 1; i >= 0; i--) { const k = all[i].dataset.rowKey; if (k.indexOf('turn-gap') !== 0 && k.indexOf(${JSON.stringify(":" + id + ":")}) >= 0) { el = all[i]; break } } if (!el) return null; const sc = document.querySelector('[data-transcript-scroll]').getBoundingClientRect(); const r = el.getBoundingClientRect(); return { top: Math.round(r.top - sc.top), bottom: Math.round(r.bottom - sc.top), h: Math.round(r.height), ch: Math.round(sc.height), key: el.dataset.rowKey.slice(-24) } })()`
check("subopen", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  await clickNav(33)
  await waitFor(() => rowAt("msg_p32_user"), 5000, 100)
  await sleep(1500)
  const href = await waitFor(() => js(`(() => { const l = [...document.querySelectorAll('a[href*="ses_probe_child_32"]')]; return l.length ? l[0].getAttribute('href') : null })()`), 8000, 250)
  if (!href) console.log(`    (no card link: href=${js("location.href")} nav=${await navCount()} vis=${JSON.stringify((await geom())?.top)} links=${JSON.stringify(js("[...document.querySelectorAll('a[href*=\\\"ses_probe_child\\\"]')].map((a) => a.getAttribute('href').slice(-30))"))} cards=${JSON.stringify(js("[...document.querySelectorAll('[data-component=\\\"task-tool-card\\\"]')].map((c) => (c.textContent || '').replace(/\\s+/g, ' ').slice(0, 40))"))}`)
  ok("subopen", !!href && /#msg_c32_user:end$/.test(href), "the card links to the call's prompt, bottom edge (the default)", String(href))
  if (!href) return
  js(`(() => { document.querySelector('a[href*="ses_probe_child_32"]').click(); return 1 })()`)
  await waitFor(() => js("location.pathname.includes('ses_probe_child_32')"), 5000, 100)
  await waitFor(() => rowsNow() > 0, 10_000, 150)
  // child 32 has TWO turns (the first one taller than the view): the landing is on the FIRST turn's last
  // response (its final row at the viewport bottom), with the second turn
  // below the fold - "open at the bottom" would show the second turn instead
  const b = await waitFor(async () => { const v = await js(BOTTOM("msg_c32_as7")); return v && typeof v === "object" && v.key && v.key.endsWith("text:0") ? v : null }, 10_000, 150)
  const later = await js(BOTTOM("msg_c32_as10"))
  if (!b) console.log(`    (no landing: href=${js("location.href")} geom=${JSON.stringify(await geom())} as2rows=${JSON.stringify(js("(() => { const sc = document.querySelector('[data-transcript-scroll]').getBoundingClientRect().top; return [...document.querySelectorAll('[data-row-key]')].filter((e) => e.dataset.rowKey.indexOf(':msg_c32_as2:') >= 0).map((e) => e.dataset.rowKey.slice(-22) + '@' + Math.round(e.getBoundingClientRect().top - sc) + '+' + Math.round(e.getBoundingClientRect().height)) })()"))} banner=${await banner()} log=${(await rigLog(LIVE)).map((l) => l.q.replace(/^./, "")).join(" | ")} console=${ab(["console"]).out.split("\n").filter((l) => /error|warn/i.test(l)).slice(0, 3).join(" | ").slice(0, 300)}`)
  ok("subopen", !!b && b.bottom >= b.ch - 150 && b.top > 40 && !!later && later.top >= b.ch - 2, "lands on the call's turn: its last response at the viewport bottom, the next turn below the fold", `turn end=${JSON.stringify(b)} next turn end=${JSON.stringify(later)}`)
  // a child opened without a target opens at its end
  await open(base(LIVE), "/ses_probe_child_53")
  await waitFor(() => rowsNow() > 0, 10_000, 150)
  const end = await js(BOTTOM("msg_c53_as2"))
  const g = await geom()
  // a child shorter than the viewport has no end to sit at: it all fits
  const fits = !!g && g.sh <= g.ch + 2
  ok("subopen", !!g && (fits || g.st + g.ch >= g.sh - 4) && !!end && end.bottom <= g.ch, "a child opened without a target sits at its end", `st=${g?.st} sh=${g?.sh} fits=${fits} last=${JSON.stringify(end)}`)
})

check("subopen-top", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  js(`(() => { document.cookie = 'osh_settings=' + encodeURIComponent(JSON.stringify({ subagentOpen: 'top' })) + '; Path=/; Max-Age=31536000; SameSite=Lax'; return 1 })()`)
  ab(["reload"])
  await waitFor(() => rowsNow() > 3, 25_000)
  await sleep(2000)
  await clickNav(47)
  await waitFor(() => rowAt("msg_p46_user"), 5000, 100)
  await sleep(1500)
  const href = await waitFor(() => js(`(() => { const l = [...document.querySelectorAll('a[href*="ses_probe_child_46"]')]; return l.length ? l[0].getAttribute('href') : null })()`), 8000, 250)
  ok("subopen-top", !!href && /#msg_c46_user$/.test(href), "the card links to the call's prompt, top edge", String(href))
  js(`(() => { document.querySelector('a[href*="ses_probe_child_46"]').click(); return 1 })()`)
  await waitFor(() => js("location.pathname.includes('ses_probe_child_46')"), 5000, 100)
  const landed = await waitFor(() => rowAt("msg_c46_user"), 10_000, 150)
  await sleep(1500)
  const after = await rowAt("msg_c46_user")
  ok("subopen-top", !!after && after.top >= -2 && after.top <= 8, "lands on the prompt at the viewport top", `top=${landed?.top} then ${after?.top}`)
  // a child opened without a target opens at its first prompt
  await open(base(LIVE), "/ses_probe_child_53")
  await waitFor(() => rowsNow() > 0, 10_000, 150)
  const first = await rowAt("msg_c53_user")
  // a child shorter than the viewport cannot scroll: then it is on screen
  // under the header
  const g = await geom()
  const fits = !!g && g.sh <= g.ch + 2
  ok("subopen-top", !!first && (fits ? first.top < 160 : first.top >= -2 && first.top <= 8), "a child opened without a target sits at its first prompt", `top=${first?.top} fits=${fits}`)
  forgetOrigin()
})

// "Download snapshot" assembles the WHOLE share in the browser, page by
// page and session by session (the server-built whole share is capped by
// the worker's memory ceiling, so big shares used to fail with 413).
check("snapshot", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  ab(["find", "role", "button", "click", "--name", "transcript actions"])
  await sleep(700)
  const snap = ab(["snapshot", "-i"]).out
  // not a turn of the fixture (its prompts mention the word too)
  const line = snap.split("\n").find((l) => /snapshot/i.test(l) && !/Prompt \d+:/.test(l))
  ok("snapshot", !!line, "the actions menu offers the snapshot download", (line ?? snap.split("\n").slice(0, 8).join(" | ")).slice(0, 160))
  if (!line) return
  // headless Chrome cancels the anchor-click download of a blob built over
  // several seconds: hand the blob to the rig instead (the page's own
  // build path runs unchanged; only the final "save as" is replaced)
  js(`(() => {
    URL.createObjectURL = (blob) => { window.__snapSize = blob.size; blob.arrayBuffer().then((buf) => fetch('/__snapshot', { method: 'POST', body: buf })).then((r) => { window.__snapSent = r.status }, (e) => { window.__snapSent = 'err ' + e }); return 'blob:probe' }
    HTMLAnchorElement.prototype.click = function () {}
    return 1
  })()`)
  const file = path.join(os.tmpdir(), "osh-probe-snapshot.html")
  try { unlinkSync(file) } catch {}
  const label = /^[^"]*"([^"]+)"/.exec(line)?.[1] ?? ""
  ab(["find", "text", label, "click"])
  const got = await waitFor(() => existsSync(file) && statSync(file).size > 200_000, 120_000, 1000)
  const size = existsSync(file) ? statSync(file).size : 0
  ok("snapshot", !!got, "the file is built", `${(size / 1048576).toFixed(1)} MB size=${js("window.__snapSize")} sent=${js("window.__snapSent")} label=${label} href=${js("location.href")} console=${ab(["console"]).out.split("\n").filter((l) => /error|snapshot/i.test(l)).slice(0, 3).join(" | ").slice(0, 300)}`)
  if (!got) return
  const html = readFileSync(file, "utf8")
  ok("snapshot", html.includes("msg_p0_user") && html.includes("msg_c53_as2") && html.includes("msg_c46_as9"), "it carries the whole share: the oldest prompt and every subagent", "")
  const url = pathToFileURL(file).href
  ab(["open", url])
  await waitFor(() => rowsNow() > 3, 25_000, 250)
  await sleep(2500)
  ok("snapshot", rowsNow() > 3 && js("location.protocol") === "file:", "the offline file renders the transcript", `${rowsNow()} rows`)
  // the file opens at its end; a turn with a subagent card may be far above
  await clickNav(47)
  await waitFor(() => rowsNow() > 0, 5000, 150)
  const href = await waitFor(() => js(`(() => { const a = document.querySelector('a[href^="#n"]'); return a ? a.getAttribute('href') : null })()`), 10_000, 250)
  ok("snapshot", !!href, "subagent links use the embedded route", String(href))
  if (!href) return
  js(`(() => { document.querySelector('a[href^="#n"]').click(); return 1 })()`)
  await waitFor(() => js("location.hash.startsWith('#n')"), 8000, 200)
  await sleep(2000)
  ok("snapshot", rowsNow() > 0 && js("location.hash.startsWith('#n')"), "a subagent page opens inside the offline file", `${rowsNow()} rows hash=${js("location.hash")}`)
  if (!process.env.PROBE_KEEP_SNAPSHOT) {
    try { unlinkSync(file) } catch {}
  }
})

// A deep landing on a long child: rows never mounted sit at ESTIMATED
// heights, so an estimate-based scroll lands in blank space (seen on
// production: 4,462px past the content). The landing corrects to the
// target's real position and the view shows content, not blank space.
check("deepland", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "/ses_probe_child_18#msg_c18_user:end", 4500)
  const g = await geom()
  const end = await waitFor(async () => { const v = await js(BOTTOM("msg_c18_as39")); return v && typeof v === "object" && v.key && v.key.endsWith("text:0") ? v : null }, 10_000, 150)
  ok("deepland", !!g && g.vis > 3, "the view shows rows, not blank space", `mounted=${g?.n} visible=${g?.vis}`)
  ok("deepland", !!g && !!end && Math.abs(end.bottom - g.ch) <= 12 && end.top > 0, "the turn's last row sits at the viewport bottom", `turn end=${JSON.stringify(end)} ch=${g?.ch}`)
  ok("deepland", !!g && g.ov === 0, "no overlapping rows", `ov=${g?.ov}`)
  await open(base(LIVE), "/ses_probe_child_18#msg_c18_user", 4500)
  const g2 = await geom()
  const prompt = await rowAt("msg_c18_user")
  ok("deepland", !!g2 && g2.vis > 3 && !!prompt && Math.abs(prompt.top) <= 6, "the top edge lands on the prompt with content below it", `prompt=${JSON.stringify(prompt)} visible=${g2?.vis}`)
})

// The turn footer's request-info button (plugin-stamped turns only) opens
// the request dialog: the overview first (model, variant, parameters), the
// saved system prompt and the tool set one tab behind. The fixture stamps
// the last finished turn only, so exactly one button exists on the page.
// pierce shadow roots: the kit's File renders its lines inside pierre's
// shadow tree, which innerText never sees
const DEEP_TEXT = `(() => {
  const deep = (root) => {
    let out = ""
    const walk = (n) => {
      if (n.shadowRoot) out += deep(n.shadowRoot)
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out += c.textContent
        else if (c.nodeType === 1 && !(c instanceof HTMLScriptElement) && !(c instanceof HTMLStyleElement)) walk(c)
      }
    }
    walk(root)
    return out
  }
  const d = document.querySelector('[data-component="osh-turn-info"]')
  return d ? d.getAttribute("data-tab") + "|" + deep(d).replace(/\\s+/g, " ") : ""
})()`
const turnInfo = () => js(DEEP_TEXT)
/** close the request-info dialog if it is open */
const closeInfo = async () => {
  for (let i = 0; i < 8; i++) {
    if (!js(`!!document.querySelector('[data-component="osh-turn-info"]')`)) break
    js(`(() => {
      const close = document.querySelector('[data-component="dialog-v2"] button[aria-label="Close"]')
      if (close) close.click()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      return 1
    })()`)
    await sleep(250)
  }
}
/** close the request-info dialog, then open it for one message */
const openInfo = async (messageID) => {
  await closeInfo()
  js(`(() => { globalThis.__oshTurnInfo({ messageID: ${JSON.stringify(messageID)} }); return 1 })()`)
  await sleep(600)
}
const clickInfoTab = (label) =>
  js(`(() => {
    const b = [...document.querySelectorAll('[data-component="osh-turn-info"] button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)})
    if (b) b.click()
    return b ? 1 : 0
  })()`)
check("turninfo", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "", 4500)
  // one captured button per stamped turn; every other settled turn's is
  // muted. Counted on the turn's TEXT footer only (the prompt's footer and
  // the footer of a turn that ends off its text carry buttons of their own);
  // a streaming turn shows none
  const count = () => js(`(() => ({ captured: document.querySelectorAll('[data-component="text-part"] [data-osh-turn-info="captured"] button').length, muted: document.querySelectorAll('[data-component="text-part"] [data-osh-turn-info="muted"]').length }))()`)
  const atOpen = count()
  // the stamped turns sit above the mounted window at open (the fixture
  // ends with special turns): a real jump to one mounts them
  js(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(NAV_SEL)})].find((x) => /Prompt 55:/.test((x.textContent || '').replace(/\\s+/g, ' '))); if (b) b.click(); return !!b })()`)
  await waitFor(() => rowAt("msg_p54_user"), 8000, 200)
  await sleep(1800)
  const stamped = count()
  ok("turninfo", stamped.captured >= 3, "a jump to the stamped turns mounts their footers, each with a captured info button", JSON.stringify({ atOpen, stamped }))
  // a real jump to an older loaded turn mounts turns that all end unstamped
  clickNav(41)
  await sleep(2200)
  const scrolled = count()
  await openInfo("msg_p45_as1")
  const overview = turnInfo()
  ok("turninfo", overview.startsWith("overview|") && /probe\/probe-1/.test(overview) && /Variant/.test(overview) && /high/.test(overview) && /temperature/.test(overview) && /0\.7/.test(overview) && /reasoningEffort/.test(overview), "the dialog opens on the overview: model, variant, parameters", overview.slice(0, 200))
  ok("turninfo", !/\bTokens\b/.test(overview) && !/\bCost\b/.test(overview), "a turn whose host recorded no usage shows no tokens and no cost, not zeros", overview.slice(0, 200))
  ok("turninfo", scrolled.muted >= 3 && scrolled.captured === 0, "a settled turn without a stamp gets a muted info button", JSON.stringify({ stamped, scrolledUp: scrolled }))
  ok("turninfo", clickInfoTab("System prompt") === 1, "the system prompt is a secondary tab")
  const prompt = await waitFor(async () => {
    const text = turnInfo()
    return text.startsWith("prompt|") && /PROBE SYSTEM PROMPT MARKER/.test(text) ? text : false
  }, 8000, 250)
  ok("turninfo", !!prompt && /Rule 40/.test(prompt), "the system prompt tab renders the saved prompt", String(prompt).slice(0, 160))
  // the kit pins a dialog body to overflow hidden; this one opts into scrolling
  const body = js(`(() => { const b = document.querySelector('[data-component="osh-turn-info"] [data-slot="dialog-body"]'); const cs = getComputedStyle(b); b.scrollTop = 300; return { oy: cs.overflowY, ch: b.clientHeight, sh: b.scrollHeight, st: b.scrollTop, bar: (() => { const s = b.querySelector('.sticky'); return s ? getComputedStyle(s).position : 'none' })() } })()`)
  ok("turninfo", body.oy === "auto" && body.sh > body.ch + 40 && body.st > 0 && body.bar === "sticky", "the dialog body scrolls under a sticky tab bar", JSON.stringify(body))
  // the formatted view is the default: real markdown (a heading, list items, emphasis, code)
  const formatted = js(`(() => { const d = document.querySelector('[data-component="osh-turn-info"] [data-view="formatted"]'); return d ? { h2: d.querySelectorAll('h2').length, li: d.querySelectorAll('li').length, strong: d.querySelectorAll('strong').length, code: d.querySelectorAll('code').length } : null })()`)
  ok("turninfo", !!formatted && formatted.h2 === 1 && formatted.li === 40 && formatted.strong === 1 && formatted.code === 1, "the system prompt renders as markdown by default", JSON.stringify(formatted))
  js(`(() => { const b = [...document.querySelectorAll('[data-component="osh-turn-info"] button')].find((x) => x.textContent.trim() === 'Source'); if (b) b.click(); return b ? 1 : 0 })()`)
  const source = await waitFor(async () => {
    const s = js(`(() => {
      const d = document.querySelector('[data-component="osh-turn-info"]')
      const host = d.querySelector('diffs-container')
      const root = host && host.shadowRoot
      if (!root) return false
      const lines = root.querySelectorAll('[data-line]').length
      const colored = [...root.querySelectorAll('[data-line] span')].filter((x) => /diffs-token/.test(x.getAttribute('style') || '')).length
      return lines > 0 ? { lines, colored, formatted: !!d.querySelector('[data-view="formatted"]') } : false
    })()`)
    return s && s.colored > 0 ? s : false
  }, 10000, 300)
  ok("turninfo", !!source && source.formatted === false, "the source view is a highlighted file with line numbers", JSON.stringify(source))
  // a wire-read request: its parameters exactly as posted
  await openInfo("msg_p44_as1")
  const wire = turnInfo()
  ok("turninfo", wire.startsWith("overview|") && /model \(as posted\)/.test(wire) && /max_tokens/.test(wire) && /8000/.test(wire), "parameters read off the posted request list as posted", wire.slice(0, 220))
  ok("turninfo", clickInfoTab("Tools") === 1, "the tools are a secondary tab")
  await sleep(600)
  const tools = turnInfo()
  ok("turninfo", tools.startsWith("tools|") && /3 tools/.test(tools) && /as posted · anthropic format/.test(tools) && /bash/.test(tools) && /grep/.test(tools) && !/Run a shell command/.test(tools), "the tools tab lists the saved tool set, by name, and where it came from", tools.slice(0, 200))
  js(`(() => { const b = [...document.querySelectorAll('[data-component="osh-turn-info"] button')].find((x) => x.textContent.trim() === 'As posted'); if (b) b.click(); return b ? 1 : 0 })()`)
  const rawView = await waitFor(async () => {
    const text = turnInfo()
    return text.startsWith("tools|") && /input_schema/.test(text) ? text : false
  }, 8000, 250)
  ok("turninfo", !!rawView, "the tool list exactly as the provider spelled it is one click away", String(rawView).slice(0, 200))
  js(`(() => { const b = [...document.querySelectorAll('[data-component="osh-turn-info"] button')].find((x) => x.textContent.trim().startsWith("bash")); if (b) b.click(); return b ? 1 : 0 })()`)
  const schema = await waitFor(async () => {
    const text = turnInfo()
    return text.startsWith("tools|") && /"required"/.test(text) && /"command"/.test(text) ? text : false
  }, 8000, 250)
  ok("turninfo", !!schema, "a tool expands to its JSON schema", String(schema).slice(0, 160))
  // a row shows the name alone; the expanded block carries the whole
  // description above the schema as plain text with its line breaks, in
  // the dialog's body color (the row used to cut it to two lines)
  const descOf = (name) => js(`(() => {
    const d = document.querySelector('[data-component="osh-turn-info"]')
    const row = [...d.querySelectorAll('button[aria-expanded="true"]')].find((x) => x.textContent.trim() === ${JSON.stringify(name)})
    const block = row?.parentElement.querySelector(':scope > div > [data-slot="osh-tool-description"]')
    if (!row || !block) return row ? { row: row.textContent.trim(), text: null } : null
    const cs = getComputedStyle(block)
    return {
      row: row.textContent.trim(),
      text: block.textContent,
      size: cs.fontSize,
      ws: cs.whiteSpace,
      color: cs.color,
      base: getComputedStyle(d.querySelector('input[aria-label="Filter tools"]')).color,
      weaker: getComputedStyle(d.querySelector('[data-slot="osh-tools-source"]')).color,
      cut: block.scrollHeight - block.clientHeight,
      lines: Math.round(block.getBoundingClientRect().height / parseFloat(cs.lineHeight)),
    }
  })()`)
  const shortDesc = descOf("bash")
  ok("turninfo", !!shortDesc && shortDesc.row === "bash" && shortDesc.text === "Run a shell command in the project directory" && shortDesc.cut === 0, "the row shows the name alone; the expanded block carries the description", JSON.stringify(shortDesc))
  js(`(() => {
    const rows = [...document.querySelectorAll('[data-component="osh-turn-info"] ul button[aria-expanded]')]
    const bash = rows.find((x) => x.textContent.trim() === 'bash')
    const grep = rows.find((x) => x.textContent.trim() === 'grep')
    if (bash) bash.click()
    if (grep) grep.click()
    return 1
  })()`)
  await sleep(400)
  const longDesc = descOf("grep")
  ok("turninfo", !!longDesc && longDesc.text?.startsWith("Search the repository by pattern.\n\nA ripgrep search") && /\n\n- The pattern is a regular expression/.test(longDesc.text) && longDesc.text?.endsWith("are skipped.") && longDesc.lines >= 6 && longDesc.cut === 0, "a long description reads in full inside the expanded block, its paragraphs kept, not cut to two lines", JSON.stringify(longDesc))
  ok("turninfo", !!longDesc && longDesc.size === "13px" && longDesc.ws === "pre-wrap" && longDesc.color === longDesc.base && longDesc.color !== longDesc.weaker, "it reads as body text, not as a muted caption", JSON.stringify(longDesc && { size: longDesc.size, color: longDesc.color, base: longDesc.base, weaker: longDesc.weaker }))

  // an item the plugin dropped for size says so instead of throwing
  await openInfo("msg_p43_as1")
  ok("turninfo", clickInfoTab("System prompt") === 1, "the dropped prompt's tab opens")
  await sleep(400)
  const dropped = turnInfo()
  ok("turninfo", dropped.startsWith("prompt|") && /too large to share/.test(dropped), "a dropped item is reported, not rendered", dropped.slice(0, 200))
  // a loaded turn without any stamp: the message's own facts and an explicit not captured
  await openInfo("msg_p42_as1")
  const muted = turnInfo()
  ok("turninfo", muted.startsWith("overview|") && /not captured/.test(muted) && /Duration/.test(muted) && /Started/.test(muted) && !/Requests/.test(muted), "an unstamped turn shows its own facts and says the requests were not captured", muted.slice(0, 240))
})

// A turn that ends off its text (a tool call after the text, or no text at
// all) carries its footer under its LAST row instead of nowhere: time, copy
// of the turn's last text, request info. A turn that ends on its text keeps
// the kit's footer inside that text. And the PROMPT's own footer carries
// the request info of the turn it made, so nothing is hunted down in the
// last message.
const TURN_ROWS = (uid) => `(() => {
  const sc = document.querySelector('[data-transcript-scroll]').getBoundingClientRect()
  const rows = [...document.querySelectorAll('[data-timeline-row][data-message-id=${JSON.stringify(uid)}]')].map((el) => {
    const r = el.getBoundingClientRect()
    const f = el.querySelector('[data-osh-turn-footer]')
    const cs = f ? getComputedStyle(f) : null
    return {
      tag: el.dataset.timelineRow,
      top: Math.round(r.top - sc.top),
      h: Math.round(r.height),
      x: Math.round(r.left),
      w: Math.round(r.width),
      footer: !!f,
      op: cs?.opacity,
      pe: cs?.pointerEvents,
      text: f ? (f.textContent || '').replace(/\\s+/g, ' ').trim() : '',
      copy: !!f?.querySelector('button[aria-label*="opy"]'),
      info: f?.querySelector('[data-osh-turn-info]')?.getAttribute('data-osh-turn-info') ?? null,
      interrupted: f?.hasAttribute('data-interrupted') ?? null,
    }
  }).sort((a, b) => a.top - b.top)
  const parts = rows.filter((x) => x.tag === 'AssistantPart')
  return { scTop: Math.round(sc.top), rows, last: parts.at(-1) ?? null, footers: rows.filter((x) => x.footer).length }
})()`
const PROMPT_INFO = (uid) => js(`(() => {
  const row = [...document.querySelectorAll('[data-row-key]')].find((e) => e.dataset.rowKey === ${JSON.stringify("user-message:" + uid)})
  const wrap = row?.querySelector('[data-slot="user-message-actions"] [data-osh-turn-info]')
  const b = wrap?.querySelector('button')
  return wrap && b ? { state: wrap.getAttribute('data-osh-turn-info'), label: b.getAttribute('aria-label') } : null
})()`)
/** What the turn-info dialog shows: its state, whether it offers a request picker (it never does), and its overview rows by label. */
const turnDialog = () =>
  js(`(() => { const d = document.querySelector('[data-component="osh-turn-info"]'); if (!d) return null; const rows = [...d.querySelectorAll('.grid')].map((x) => (x.textContent || '').replace(/\\s+/g, ' ').trim()); const pick = (label) => rows.find((t) => t.startsWith(label)) ?? null; return { captured: d.getAttribute('data-captured'), pickers: d.querySelectorAll('[role="tablist"], [aria-label$=" versions"]').length, requests: pick('Requests'), model: pick('Model'), agent: pick('Agent'), duration: pick('Duration'), tokens: pick('Tokens'), cost: pick('Cost') } })()`)

const textPart = (marker) => `[...document.querySelectorAll('[data-component="text-part"]')].find((e) => (e.textContent || '').includes(${JSON.stringify(marker)}))`
check("turnfooter", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "", 4500)
  const cut = js(TURN_ROWS("msg_cut_user"))
  const noText = js(TURN_ROWS("msg_notext_user"))
  const total = js(`document.querySelectorAll('[data-osh-turn-footer]').length`)
  ok("turnfooter", !!cut && cut.footers === 1 && !!cut.last && cut.last.footer && cut.rows.length >= 3, "a turn a tool call closes carries its footer under its LAST assistant row, once, as the live share's trailing (active) turn", JSON.stringify(cut?.rows.map((x) => [x.tag, x.h, x.footer])))
  ok("turnfooter", !!cut?.last && cut.last.copy && cut.last.info === "captured" && cut.last.interrupted === true && /Interrupted/i.test(cut.last.text) && /\d\s?(s|ms)/.test(cut.last.text), "the footer holds copy, the turn's time and its interrupt, and the request info", JSON.stringify(cut?.last))
  ok("turnfooter", js(`(() => { const t = ${textPart("CUT TURN MARKER")}; return t ? !t.querySelector('[data-slot="text-part-copy-wrapper"]') : null })()`) === true, "the text before the tool call shows no footer of its own")
  ok("turnfooter", !!noText && noText.footers === 1 && !!noText.last?.footer && !noText.last.copy && noText.last.info === "muted" && /\d/.test(noText.last.text), "a turn without any text gets the footer too, without a copy button", JSON.stringify(noText?.last))
  // hidden with the pointer elsewhere (two rows above, still inside the
  // scroller), shown over the row (a real pointer)
  const parked = cut?.last
  ab(["mouse", "move", "900", String(Math.round((cut?.scTop ?? 0) + Math.max(10, (parked?.top ?? 200) - 100)))])
  await sleep(300)
  const before = js(TURN_ROWS("msg_cut_user"))?.last
  ab(["mouse", "move", String(Math.round(parked.x + parked.w / 2)), String(Math.round(cut.scTop + parked.top + Math.min(parked.h / 2, 12)))])
  await sleep(300)
  const after = js(TURN_ROWS("msg_cut_user"))?.last
  ok("turnfooter", !!before && before.op === "0" && before.pe === "none" && !!after && after.op === "1" && after.pe === "auto", "the footer hides until the row is hovered", JSON.stringify({ before: before && [before.op, before.pe], after: after && [after.op, after.pe] }))
  // the prompt's own footer: a stamped turn, an unstamped one, and a prompt
  // that carries a picture and no text (it had no footer at all before)
  const cutPrompt = PROMPT_INFO("msg_cut_user")
  const noTextPrompt = PROMPT_INFO("msg_notext_user")
  const onlyPrompt = PROMPT_INFO("msg_only_user")
  ok("turnfooter", cutPrompt?.state === "captured" && noTextPrompt?.state === "muted" && onlyPrompt?.state === "muted", "the prompt's hover footer carries the request info of the turn it made, a prompt of only a picture included", JSON.stringify({ cutPrompt, noTextPrompt, onlyPrompt }))
  js(`(() => { const row = [...document.querySelectorAll('[data-row-key]')].find((e) => e.dataset.rowKey === 'user-message:msg_cut_user'); const b = row?.querySelector('[data-slot="user-message-actions"] [data-osh-turn-info] button'); if (b) b.click(); return !!b })()`)
  const dialog = await waitFor(async () => { const t = turnInfo(); return t.startsWith("overview|") ? t : false }, 6000, 250)
  ok("turnfooter", !!dialog && /probe\/probe-1/.test(dialog) && /Variant/.test(dialog) && /high/.test(dialog) && /reasoningEffort/.test(dialog), "the prompt's button opens the turn's request: model, variant, parameters", String(dialog).slice(0, 200))
  await closeInfo()
  ok("turnfooter", total === 2 && js(`(() => { const t = ${textPart("screenshots are attached")}; return t ? !!t.querySelector('[data-slot="text-part-copy-wrapper"]') && !t.querySelector('[data-osh-turn-footer]') : null })()`) === true, "a turn that ends on its text keeps the kit's footer inside that text, nowhere else", `footers=${total}`)
  // a closed active turn that ends on its TEXT shows the kit's footer too
  // (the trailing turn of a live share stayed "working" until the next
  // prompt): a new prompt and its reply arrive over the socket
  await rigPost(LIVE, "/__append?role=user&text=" + encodeURIComponent("Follow-up after the interrupt"))
  await rigPost(LIVE, "/__append?role=assistant&bytes=300")
  const live = await waitFor(async () => {
    const v = js(`(() => { const t = ${textPart("Live update 2")}; return t ? { footer: !!t.querySelector('[data-slot="text-part-copy-wrapper"]'), info: !!t.querySelector('[data-osh-turn-info="muted"]') } : null })()`)
    return v && v.footer ? v : false
  }, 10_000, 250)
  ok("turnfooter", !!live && live.info && PROMPT_INFO("msg_live_1")?.state === "muted", "a closed turn that ends on its text shows the kit's footer while it is the live share's active turn", JSON.stringify(live))
  const still = js(TURN_ROWS("msg_cut_user"))
  ok("turnfooter", still?.footers === 1 && !!still.last?.footer && js(`document.querySelectorAll('[data-osh-turn-footer]').length`) === 2, "the interrupted turn keeps its footer once it is no longer the active one", JSON.stringify({ footers: still?.footers }))
  ok("turnfooter", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})

// A turn that straddles the first page: the page ends between its first
// reply (600 KB) and its second, so its prompt and first reply are
// unloaded placeholders while its last two replies are loaded and captured
// (the state of every turn longer than a first page, for as long as the
// reader stays away from the loaded top). The loaded replies keep their
// request info and count their own requests; nothing hides and nothing
// claims the turn was not captured.
// The share's working set: the server states which sessions the plugin's
// host reports working. Where it does, the trailing turn streams until
// the host says otherwise (between two replies of one turn its last
// reply is closed, and a rule that reads the last message flashes the
// end footer at every tool call); where it does not, the last message decides
// every end footer on the page: the kit's own inside a closing text part
// and the relocated one under a turn's last row
const footerCount = () => js(`document.querySelectorAll('[data-osh-turn-footer], [data-slot="text-part-copy-wrapper"]').length`)
check("working", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "", 4500)
  // no working set stated (a server or share from before the fact): the
  // trailing turn's last message is closed, so the turn reads closed
  const footers0 = footerCount()
  ok("working", footers0 >= 2, "a share that states no working set reads its trailing turn by its last message (closed)", footers0)
  await rigPost(LIVE, "/__busy?sids=" + FIXTURE_ROOT)
  const running = await waitFor(async () => (footerCount() === footers0 - 1 ? true : false), 6000, 250)
  ok("working", running, "the host reporting the root working makes the trailing turn a working one: its end footer goes", JSON.stringify({ atStart: footers0, now: footerCount() }))
  // hints carry the working set too (they are never stored: a watched
  // viewer learns of a change at once, the stored set follows at the
  // next sync). A snapshot hint opens the stream; an empty set closes
  // the trailing turn again
  await fetch(`http://127.0.0.1:${LIVE}/__hint`, { method: "POST", body: JSON.stringify({ snapshot: true, hseq: 1, e: [], busy: [] }) })
  const hinted = await waitFor(async () => (footerCount() === footers0 ? true : false), 6000, 250)
  ok("working", hinted, "a hint can move the working set on its own", JSON.stringify({ atStart: footers0, now: footerCount() }))
  // the persisted set is the truth a frame states: back to working
  await rigPost(LIVE, "/__busy?sids=" + FIXTURE_ROOT)
  const again = await waitFor(async () => (footerCount() === footers0 - 1 ? true : false), 6000, 250)
  ok("working", again, "the set a frame carries wins over the hint", JSON.stringify({ atStart: footers0, now: footerCount() }))
  // the turn's next reply lands while the root is still working: it must
  // not show an end footer of its own (the flash the rule exists for)
  await rigPost(LIVE, "/__append?role=assistant&bytes=300")
  await sleep(900)
  ok("working", footerCount() === footers0 - 1, "a reply landing mid-turn brings no end footer while the host still works", JSON.stringify({ atStart: footers0, now: footerCount() }))
  await rigPost(LIVE, "/__busy?sids=")
  const settled = await waitFor(async () => (footerCount() === footers0 ? true : false), 6000, 250)
  ok("working", settled, "the host reporting the root idle closes the trailing turn: its footer is back", JSON.stringify({ atStart: footers0, now: footerCount() }))
  // the focus overlay mounts a second timeline for the same session; its
  // leaving used to take the main timeline's answer with it, and the end
  // footer flashed again on the main view
  await rigPost(LIVE, "/__busy?sids=" + FIXTURE_ROOT)
  await waitFor(async () => (footerCount() === footers0 - 1 ? true : false), 6000, 250)
  js(`(() => { const row = document.querySelector(${JSON.stringify(NAV_SEL)}); if (!row) return false; row.dispatchEvent(new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true })); return true })()`)
  const overlay = await waitFor(async () => (js(`!!document.querySelector('[data-osh-focus]')`) ? true : false), 6000, 250)
  js(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return 1 })()`)
  const closed = await waitFor(async () => (js(`!document.querySelector('[data-osh-focus]')`) ? true : false), 6000, 250)
  await rigPost(LIVE, "/__append?role=assistant&bytes=300")
  await sleep(900)
  ok("working", overlay && closed && footerCount() === footers0 - 1, "after the focus overlay leaves, the main view still knows the session works: no end footer", JSON.stringify({ overlay, closed, now: footerCount() }))
  ok("working", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})
check("turnstraddle", async () => {
  await resetRig(LIVE)
  // slow pages hold the prefetch (the landing sits within its reach of the
  // loaded top) back for the first look
  await fetch(`http://127.0.0.1:${LIVE}/__latency?ms=6000`)
  await freshPage()
  // the turn's own prompt is unloaded (a link to it would fetch this very
  // page): land on the next newer prompt, two rows under the answer
  await open(base(LIVE), "#msg_p48_user", 1200)
  // the answer sits under the loaded top, far from the end the page opens
  // at: wait for the row the landing mounts next to it
  const there = await waitFor(() => rowAt("msg_st_as3"), 20_000, 250)
  const state = () =>
    js(`(() => { const t = ${textPart("STRADDLE TURN ANSWER")}; const w = t?.querySelector('[data-slot="text-part-copy-wrapper"]'); const i = w?.querySelector('[data-osh-turn-info]'); const d = w?.querySelector('[data-osh-seg="duration"]'); return { footer: !!w, info: i?.getAttribute('data-osh-turn-info') ?? null, n: i?.getAttribute('data-osh-requests') ?? null, duration: (d?.textContent ?? '').trim() || null, prompts: document.querySelectorAll('[data-row-key="user-message:msg_st_user"]').length } })()`)
  const cut = state()
  const note = await banner()
  const total = buildFixture().straddleRequests
  ok("turnstraddle", !!there && !!cut && cut.footer && cut.info === "captured" && cut.n === String(total) && !!cut.duration && cut.prompts === 0 && /earlier messages/.test(note), "a turn the first page cut counts every request it made and keeps its duration: both come from the server's index, not from the loaded bodies", JSON.stringify({ cut, note }))
  // its info sums the requests a page has not delivered too
  js(`(() => { const b = ${textPart("STRADDLE TURN ANSWER")}?.querySelector('[data-slot="text-part-copy-wrapper"] [data-osh-turn-info] button'); b?.click(); return !!b })()`)
  const cutDialog = await waitFor(() => turnDialog(), 6000, 250)
  ok("turnstraddle", !!cutDialog && cutDialog.requests === `Requests${total} requests · 1 not loaded yet` && /in 2,100/.test(cutDialog.tokens ?? "") && /cache read 21,000/.test(cutDialog.tokens ?? "") && /920 ms/.test(cutDialog.duration ?? "") && cutDialog.cost === null, "its info sums every request of the turn, the one a page has not delivered included, and says that one is still unloaded, and shows no cost the host never recorded", JSON.stringify(cutDialog))
  await closeInfo()
  await fetch(`http://127.0.0.1:${LIVE}/__latency?ms=0`)
  // once the page before arrives the prompt's footer agrees
  let loaded = null
  for (let i = 0; i < 6 && !loaded; i++) {
    await wheel(-600, 2, 300)
    loaded = await waitFor(() => {
      const s = state()
      return s.prompts === 1 && s.n === String(total) ? s : false
    }, 4000, 400)
  }
  const prompt = PROMPT_INFO("msg_st_user")
  ok("turnstraddle", !!loaded && prompt?.state === "captured" && prompt?.label === `Turn info · ${total} requests in this turn`, "when the page before arrives the prompt's footer carries the same count", JSON.stringify({ loaded: loaded ?? null, prompt }))
  ok("turnstraddle", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})

// The footers of one turn: the prompt's and the turn's end speak for the
// same requests, the request count rides the info button, the dialog lists
// every request of the turn, a reply that ran uncaptured opens on itself, a
// running turn shows nothing on its open reply while the prompt's footer
// already has the info, a prompt whose replies are not loaded says nothing,
// a stamp whose version was pruned says so, the footer is one caption bar
// with the info button joined on, and the reveal slides out of the message.
// The footers of one turn: the prompt's and the turn's end speak for the
// same requests, the request count rides the info button, the dialog
// describes the whole turn (every request counted, tokens and cost summed),
// a running turn shows nothing on its open reply while the prompt's footer
// already has the info, a prompt whose replies are not loaded says nothing,
// a stamp whose version was pruned says so, and the reveal slides out of
// the message.
check("footer", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE), "#msg_multi_user", 4500)
  const actions = js(`(() => { const a = document.querySelector('[data-row-key="user-message:msg_multi_user"] [data-slot="user-message-actions"]'); return a ? [...a.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || '') : null })()`)
  ok("footer", Array.isArray(actions) && actions[0] === "Turn info · 3 requests in this turn" && /opy/.test(actions[1] ?? ""), "the prompt's footer lists turn info before copy", JSON.stringify(actions))
  // the info button of one footer: its state, its count attribute, the figure it shows
  const INFO = (el) =>
    js(`(() => { const w = (${el})?.querySelector('[data-osh-turn-info]'); return w ? { state: w.getAttribute('data-osh-turn-info'), n: w.getAttribute('data-osh-requests'), shown: (w.querySelector('[data-slot="osh-turn-info-count"]')?.textContent ?? '').trim() } : null })()`)
  const p = INFO(`document.querySelector('[data-row-key="user-message:msg_multi_user"] [data-slot="user-message-actions"]')`)
  const r = INFO(`${textPart("MULTI TURN ANSWER")}?.querySelector('[data-slot="text-part-copy-wrapper"]')`)
  ok("footer", p?.state === "captured" && p?.n === "3" && p?.shown === "3" && r?.state === "captured" && r?.n === "3" && r?.shown === "3", "a turn of three requests carries its count on the prompt's and the reply's info button", JSON.stringify({ p, r }))
  // the reply's footer opens one overview of the turn: no request picker,
  // the three requests' use summed
  js(`(() => { const b = ${textPart("MULTI TURN ANSWER")}?.querySelector('[data-slot="text-part-copy-wrapper"] [data-osh-turn-info] button'); b?.click(); return !!b })()`)
  const own = await waitFor(() => turnDialog(), 6000, 250)
  ok(
    "footer",
    !!own &&
      own.captured === "true" &&
      own.pickers === 0 &&
      own.requests === "Requests3 requests" &&
      /probe\/probe-1/.test(own.model ?? "") &&
      own.agent === "Agentbuild" &&
      /989 ms/.test(own.duration ?? "") &&
      /in 3,100 · out 370 · reasoning 110 · cache read 65,000 · cache write 300/.test(own.tokens ?? "") &&
      own.cost === "Cost$0.00340",
    "the reply's footer opens one overview of the whole turn: requests, duration, tokens and cost summed over all three",
    JSON.stringify(own),
  )
  await closeInfo()
  // the prompt's footer opens the same overview of the same turn
  js(`(() => { const b = document.querySelector('[data-row-key="user-message:msg_multi_user"] [data-osh-turn-info] button'); b?.click(); return !!b })()`)
  const first = await waitFor(() => turnDialog(), 6000, 250)
  ok("footer", !!first && first.requests === own?.requests && first.tokens === own?.tokens && first.duration === own?.duration && first.model === own?.model, "the prompt's footer opens the same overview", JSON.stringify(first ? { requests: first.requests, duration: first.duration } : null))
  await closeInfo()
  // a reply that ran uncaptured inside a captured turn: the turn is still
  // captured, and its bar names its facts to the styles
  await open(base(LIVE), "#msg_mixed_as2", 3500)
  const hooks = js(`(() => { const w = ${textPart("MIXED TURN ANSWER")}?.querySelector('[data-slot="text-part-copy-wrapper"]'); return w ? { segs: [...w.querySelectorAll('[data-osh-seg]')].map((s) => s.dataset.oshSeg), dim: w.querySelector('[data-osh-dim]')?.textContent ?? null, info: w.querySelector('[data-osh-turn-info]')?.getAttribute('data-osh-turn-info') ?? null } : null })()`)
  js(`(() => { const b = ${textPart("MIXED TURN ANSWER")}?.querySelector('[data-slot="text-part-copy-wrapper"] [data-osh-turn-info] button'); b?.click(); return !!b })()`)
  const mixed = await waitFor(() => turnDialog(), 6000, 250)
  ok("footer", hooks?.segs.join() === "model,duration" && hooks?.dim === "probe/" && hooks?.info === "captured", "the answer's bar names its facts and sets the provider dim; its button still says the turn was captured", JSON.stringify(hooks))
  ok("footer", mixed?.captured === "true" && mixed.requests === "Requests1 request" && mixed.pickers === 0, "an uncaptured reply's footer opens the turn's overview: its one captured request, no picker for the rest", JSON.stringify(mixed ? { captured: mixed.captured, requests: mixed.requests } : null))
  await closeInfo()
  // a stamp whose version was pruned: captured, and the dialog says so
  const pruned = PROMPT_INFO("msg_prune_user")
  js(`(() => { const b = document.querySelector('[data-row-key="user-message:msg_prune_user"] [data-osh-turn-info] button'); b?.click(); return !!b })()`)
  const kept = await waitFor(
    () =>
      js(`(() => { const b = [...document.querySelectorAll('[data-component="osh-turn-info"] button')].find((x) => x.textContent?.trim() === 'System prompt'); b?.click(); return !!b })()`),
    6000,
    250,
  )
  await sleep(300)
  const prunedText = js(`(() => { const d = document.querySelector('[data-component="osh-turn-info"]'); return d ? { captured: d.getAttribute('data-captured'), text: (d.innerText || '').replace(/\\s+/g, ' ') } : null })()`)
  ok("footer", pruned?.state === "captured" && !!kept && prunedText?.captured === "true" && /no longer kept/.test(prunedText.text) && !/not captured/i.test(prunedText.text), "a stamp whose version was pruned reads captured, no longer kept", JSON.stringify({ state: pruned?.state, text: prunedText?.text.slice(0, 140) }))
  await closeInfo()
  // a turn that runs on the live share: nothing on its open reply, the info already on the prompt
  const runPrompt = await rigPost(LIVE, "/__append?role=user&text=" + encodeURIComponent("FOOTER RUN MARKER: a turn that runs"))
  const runReply = await rigPost(LIVE, "/__append?role=assistant&text=" + encodeURIComponent("FOOTER RUN REPLY: still measuring") + "&stamp=1&open=1")
  const opened = await waitFor(() => rowAt(runPrompt.id), 10_000, 250)
  // the reply's own row first: an unmounted reply would pass "no footer" for the wrong reason
  const replyRow = await waitFor(() => rowAt(runReply.id), 10_000, 250)
  const running = js(`(() => { const t = ${textPart("FOOTER RUN REPLY")}; return { footer: !!t?.querySelector('[data-slot="text-part-copy-wrapper"]'), end: !!t?.closest('[data-timeline-row]')?.querySelector('[data-osh-turn-footer]') } })()`)
  const runningPrompt = PROMPT_INFO(runPrompt.id)
  ok("footer", !!opened && !!replyRow && running && !running.footer && !running.end && runningPrompt?.state === "captured", "a running turn shows no footer on its open reply while the prompt's footer already carries the request info", JSON.stringify({ running, runningPrompt }))
  await fetch(`http://127.0.0.1:${LIVE}/__close?id=${runReply.id}`)
  const closed = await waitFor(() => js(`(() => { const t = ${textPart("FOOTER RUN REPLY")}; return !!t?.querySelector('[data-slot="text-part-copy-wrapper"] [data-osh-turn-info="captured"]') })()`), 10_000, 250)
  ok("footer", !!closed, "the reply's footer appears when the message closes")
  // a prompt whose replies are not loaded yet: nothing is known about its
  // requests, so the footer says nothing; once they load, the finished turn
  // reads not captured. Slow reads keep the gap open long enough to look.
  await fetch(`http://127.0.0.1:${LIVE}/__latency?ms=4000`)
  await freshPage()
  await open(base(LIVE), "#msg_p19_user", 800)
  const landed = await waitFor(() => rowAt("msg_p19_user"), 20_000, 250)
  const earlyView = js(`(() => { const v = globalThis.__oshTurn?.(undefined, 'msg_p19_user'); return v ? { pending: v.pending, first: v.first ?? null, finished: v.finished } : null })()`)
  const early = { view: earlyView, info: PROMPT_INFO("msg_p19_user") }
  await fetch(`http://127.0.0.1:${LIVE}/__latency?ms=0`)
  ok("footer", !!landed && early.view?.pending === true && early.info === null, "a prompt whose replies are still unloaded carries no request info", JSON.stringify(early))
  const later = await waitFor(async () => {
    const v = PROMPT_INFO("msg_p19_user")
    return v && v.state ? v : false
  }, 25_000, 400)
  ok("footer", later?.state === "muted" && later?.label === "Turn info (not captured)", "once its replies load, the finished turn's prompt says not captured", JSON.stringify(later ?? null))
  // the footer: one caption bar holding the facts, the info button joined on
  // as its last segment, the copy button bare outside it; no style switch
  // remains on the page
  const look = () =>
    js(`(() => {
      const row = document.querySelector('[data-row-key="user-message:msg_multi_user"]')
      const bar = row?.querySelector('[data-slot="user-message-meta"]')
      const agent = bar?.querySelector('[data-slot="user-message-meta-item"][data-osh-seg="agent"]')
      const tail = bar?.querySelector('[data-slot="user-message-meta-tail"]')
      const info = row?.querySelector('[data-osh-turn-info] [data-component="icon-button-v2"]')
      const copy = [...(row?.querySelectorAll('[data-slot="user-message-actions"] button') ?? [])].find((b) => /copy/i.test(b.getAttribute('aria-label') || ''))
      const cs = (el, pseudo) => (el ? getComputedStyle(el, pseudo) : null)
      const b = cs(bar), i = cs(info), c = cs(copy), a = cs(agent), rail = cs(agent, '::before')
      const mark = a?.getPropertyValue('--osh-agent').trim()
      let markRgb = null
      if (mark) { const p = document.createElement('span'); p.style.background = mark; document.body.append(p); markRgb = getComputedStyle(p).backgroundColor; p.remove() }
      const rb = bar?.getBoundingClientRect(), ri = info?.getBoundingClientRect(), rc = copy?.getBoundingClientRect()
      return {
        attr: document.documentElement.dataset.oshFooter ?? null,
        h: Math.round(rb?.height ?? 0), bg: b?.backgroundColor, radius: b?.borderRadius, rightRadius: b?.borderTopRightRadius,
        joined: !!ri && !!rb && Math.abs(ri.left - rb.right) < 1, infoBg: i?.backgroundColor, infoRadius: i?.borderRadius,
        copyBg: c?.backgroundColor, gapCopy: ri && rc ? Math.round(rc.left - ri.right) : null,
        rail: rail ? { w: rail.width, h: rail.height, bg: rail.backgroundColor, markRgb } : null,
        hairline: tail ? cs(tail).backgroundImage !== 'none' : null,
      }
    })()`)
  await freshPage()
  await open(base(LIVE), "#msg_multi_user", 4000)
  const s = look()
  ok("footer", s.attr === null, "no footer style switch remains on the page", JSON.stringify(s.attr))
  ok("footer", s.h === 20 && !!s.bg && s.bg !== "rgba(0, 0, 0, 0)" && s.radius === "6px 0px 0px 6px", "the footer is one 20px caption bar", JSON.stringify({ h: s.h, bg: s.bg, radius: s.radius }))
  ok("footer", s.joined && s.rightRadius === "0px" && s.infoBg === s.bg && s.infoRadius === "0px 6px 6px 0px", "the info button joins the bar as its last segment", JSON.stringify({ joined: s.joined, rightRadius: s.rightRadius, infoBg: s.infoBg, barBg: s.bg, infoRadius: s.infoRadius }))
  ok("footer", s.copyBg === "rgba(0, 0, 0, 0)" && s.gapCopy !== null && s.gapCopy >= 4, "the copy button stays bare, outside the bar", JSON.stringify({ copyBg: s.copyBg, gapCopy: s.gapCopy }))
  ok("footer", !!s.rail && s.rail.w === "3px" && s.rail.h === "12px" && s.rail.bg !== "rgba(0, 0, 0, 0)" && s.rail.bg === s.rail.markRgb && s.hairline === true, "the agent's mark leads its name in the agent's color, and a hairline divides the clock", JSON.stringify({ rail: s.rail, hairline: s.hairline }))
  // the reveal: a pointer arriving slides the footer out of its message; the
  // page scrolling under a still pointer only fades it; reduced motion does neither
  await open(base(LIVE), "#msg_multi_user", 4000)
  const box = js(`(() => { const r = document.querySelector('[data-row-key="user-message:msg_multi_user"]').getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height) } })()`)
  ab(["mouse", "move", "700", String(Math.max(40, box.top - 140))])
  await sleep(250)
  ab(["mouse", "move", "700", String(box.top + 12)])
  await sleep(90)
  const WRAP = `[data-row-key="user-message:msg_multi_user"] [data-slot="user-message-copy-wrapper"]`
  const mid = js(`(() => { const w = document.querySelector(${JSON.stringify(WRAP)}); const k = w?.firstElementChild; return w && k ? { op: getComputedStyle(w).opacity, name: getComputedStyle(k).animationName, moved: getComputedStyle(k).transform !== "none" } : null })()`)
  ok("footer", !!mid && mid.op !== "0" && mid.name === "osh-footer-drawer" && mid.moved, "a pointer arriving at a prompt slides its footer out of the message", JSON.stringify(mid))
  // A row arriving under a still pointer while the page scrolls only
  // fades: the scroll arms a short window, the pointer's next arrival marks
  // that footer's wrapper. The root is never marked: an attribute on <html>
  // restyled the whole document on every scroll
  const ROW = `[data-row-key="user-message:msg_multi_user"]`
  const over = (target) => `(() => { document.querySelector(${JSON.stringify(target)})?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return 1 })()`
  js(`(() => { document.querySelector('[data-transcript-scroll]').dispatchEvent(new Event('scroll')); return ${over(ROW + ' [data-slot="user-message-text"]')} })()`)
  await sleep(120)
  const fade = js(`(() => { const w = document.querySelector(${JSON.stringify(WRAP)}); return { marked: w?.hasAttribute('data-osh-fade') ?? null, name: w ? getComputedStyle(w.firstElementChild).animationName : null } })()`)
  ok("footer", fade?.marked === true && fade.name === "osh-footer-fade", "a footer arriving under a still pointer while the page scrolls only fades", JSON.stringify(fade))
  // the mark holds while the pointer stays in the row, and goes when the
  // pointer arrives elsewhere: the next arrival slides again
  js(over(ROW + ' [data-component="user-message"]'))
  await sleep(550)
  const held = js(`document.querySelector(${JSON.stringify(WRAP)}).hasAttribute('data-osh-fade')`)
  js(over('[data-row-key]:not([data-row-key="user-message:msg_multi_user"])'))
  await sleep(120)
  const gone = js(`!document.querySelector(${JSON.stringify(WRAP)}).hasAttribute('data-osh-fade')`)
  ok("footer", held && gone, "the mark holds while the pointer stays in the row and goes when it arrives elsewhere", JSON.stringify({ held, gone }))
  // a real scroll leaves the root alone
  ab(["mouse", "wheel", "-240"])
  await sleep(150)
  ok("footer", js(`!document.documentElement.hasAttribute('data-osh-scrolling')`) === true, "a scroll never marks the page root", "")
  js(`document.documentElement.dataset.motion = 'reduce'`)
  const calm = js(`(() => { const cs = getComputedStyle(document.querySelector(${JSON.stringify(WRAP)})); return { y: cs.getPropertyValue('--osh-reveal-y').trim(), from: cs.getPropertyValue('--osh-reveal-from').trim(), overflow: cs.overflow } })()`)
  js(`delete document.documentElement.dataset.motion`)
  ok("footer", calm.y === "0" && calm.from === "1" && calm.overflow === "visible", "reduced motion collapses the reveal", JSON.stringify(calm))
  // a phone-width turn footer: the duration alone, inside the band (its
  // visibility follows the pointer, not the width: the rig's narrow viewport
  // still has a mouse)
  ab(["set", "viewport", "390", "760"])
  await sleep(1200)
  const phone = js(`(() => { const t = document.querySelector('[data-component="text-part"] [data-slot="text-part-copy-wrapper"]'); const m = t?.querySelector('[data-slot="text-part-meta"]'); return t && m ? { segs: [...m.querySelectorAll('[data-osh-seg]')].map((s) => s.dataset.oshSeg), h: Math.round(m.getBoundingClientRect().height) } : null })()`)
  ab(["set", "viewport", "1280", "900"])
  ok("footer", !!phone && phone.segs.join() === "duration" && phone.h === 20, "a phone-width turn footer is one duration segment, inside the band", JSON.stringify(phone))
  ok("footer", (await pageErrors()) === "", "no page errors", pageErrors().slice(0, 200))
})

// Pictures a share carries: inline, by reference (`media:<hash>`, fetched
// from the server when shown), a read result of each kind, and a read from
// a share made before tool attachments existed (never a fake picture).
const MSG_ROW = (id) => `[...document.querySelectorAll('[data-row-key]')].find((e) => e.dataset.rowKey.endsWith(${JSON.stringify(`:${id}`)}) && e.dataset.rowKey.startsWith('user-message'))`
const PART = (id) => `document.querySelector('[data-timeline-part-id=${JSON.stringify(id)}]')`
check("attachments", async () => {
  await resetRig(LIVE)
  await freshPage()
  await open(base(LIVE))
  const promptImgs = () => js(`(() => { const row = ${MSG_ROW("msg_att_user")}; if (!row) return null; return [...row.querySelectorAll('[data-slot="user-message-attachment-image"]')].map((i) => ({ src: i.src.slice(0, 12), w: i.naturalWidth, alt: i.alt })) })()`)
  const prompt = await waitFor(async () => { const v = promptImgs(); return v && v.length === 2 && v.every((i) => i.w > 0) ? v : false }, 8000, 250)
  ok("attachments", !!prompt && prompt.some((i) => i.src.startsWith("blob:")) && prompt.some((i) => i.src.startsWith("data:image")), "the prompt shows both pictures, decoded: the inline one and the one by reference", JSON.stringify(promptImgs()))
  const fetched = (await rigLog(LIVE)).filter((l) => l.attachment)
  ok("attachments", fetched.length === 1 && /^[0-9a-f]{64}$/.test(fetched[0].attachment), "the picture by reference was fetched once, by its hash", JSON.stringify(fetched))
  // a read whose picture travels by reference: our own picture in the card
  const opened = js(`(() => { const part = ${PART("prt_att_ref")}; const b = part && part.querySelector('[data-component="tool-trigger"]'); if (!b) return false; b.click(); return true })()`)
  const shown = await waitFor(async () => {
    const v = js(`(() => { const part = ${PART("prt_att_ref")}; const img = part && part.querySelector('[data-slot="osh-read-media"] [data-slot="osh-attachment-image"]'); return img && img.naturalWidth > 0 ? { src: img.src.slice(0, 5), w: img.naturalWidth } : false })()`)
    return v || false
  }, 8000, 250)
  ok("attachments", opened && !!shown && shown.src === "blob:", "a picture a tool read by reference shows in its card", JSON.stringify({ opened, shown }))
  ok("attachments", (await rigLog(LIVE)).filter((l) => l.attachment).length === 1, "and it is the picture already loaded, not a second request")
  // a read from before attachments were carried: the status line stays
  // text, says what happened, and is never painted as a picture
  js(`(() => { const part = ${PART("prt_att_old")}; const b = part && part.querySelector('[data-component="tool-trigger"]'); if (b) b.click(); return !!b })()`)
  await sleep(900)
  const old = js(`(() => { const part = ${PART("prt_att_old")}; if (!part) return null; return { imgs: part.querySelectorAll('img').length, note: !!part.querySelector('[data-slot="osh-media-missing-note"]') } })()`)
  ok("attachments", !!old && old.imgs === 0 && old.note, "a read with no picture in the share says so instead of a broken image", JSON.stringify(old))
  ok("attachments", js(`[...document.images].filter((i) => /^data:image\\/png;base64,SW1hZ2U/.test(i.src)).length`) === 0, "no status line is ever turned into a picture")
  // the other views: the prompt's pictures under its text
  for (const view of ["reader", "casefile"]) {
    js(`(() => { document.cookie = 'osh_settings=' + encodeURIComponent(JSON.stringify({ view: ${JSON.stringify(view)} })) + '; Path=/; Max-Age=31536000; SameSite=Lax'; return 1 })()`)
    await freshPage()
    await open(base(LIVE), "", 1500)
    // a skin opens on the first turn; the pictures sit at the end
    js(`(() => { const sc = document.querySelector('[data-transcript-scroll]'); if (sc) sc.scrollTop = sc.scrollHeight; return 1 })()`)
    await sleep(800)
    js(`(() => { const sc = document.querySelector('[data-transcript-scroll]'); if (sc) sc.scrollTop = sc.scrollHeight; return 1 })()`)
    // (the fixture holds a second prompt of one picture: the box with both
    // pictures is the one meant here)
    const skin = await waitFor(async () => {
      const v = js(`(() => { for (const box of document.querySelectorAll('[data-slot="osh-prompt-files"]')) { const imgs = [...box.querySelectorAll('[data-slot="osh-attachment-image"]')]; if (imgs.length === 2 && imgs.every((i) => i.naturalWidth > 0)) return imgs.map((i) => i.src.slice(0, 5)) } return false })()`)
      return v || false
    }, 10000, 250)
    ok("attachments", !!skin && skin.includes("blob:") && skin.includes("data:"), `the ${view} view shows the prompt's pictures too`, JSON.stringify(skin))
  }
  js(`(() => { document.cookie = 'osh_settings=; Path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT'; return 1 })()`)
})

// ------------------------------------------------------------------ run
const order = ["boot", "boot-rev0", "bootscreen", "seek", "seek-unloaded", "noyank", "topland", "reload", "think", "child", "child-cold", "backto", "subopen", "subopen-top", "deepland", "ws-live", "hint-live", "catchup-live", "hidden", "paused", "conversation", "narrow", "thinklive", "navpill", "snapshot", "turninfo", "turnfooter", "working", "turnstraddle", "footer", "attachments"]
const run = wanted.length ? order.filter((n) => wanted.includes(n)) : order
const unknown = wanted.filter((n) => !checks.has(n))
if (unknown.length) {
  console.error("unknown checks: " + unknown.join(", ") + "\nknown: " + order.join(", "))
  process.exit(2)
}
// a check defined but missing from `order` would never run in a full pass
const unlisted = [...checks.keys()].filter((n) => !order.includes(n))
if (unlisted.length) {
  console.error("checks missing from the run order: " + unlisted.join(", "))
  process.exit(2)
}
const started = Date.now()
try {
  await launchBrowser()
  const ports = new Set(run.flatMap((n) => checks.get(n).needs))
  for (const port of ports) await startRig(port, port === PAUSED ? { PROBE_STATUS: "paused" } : port === NOWS ? { PROBE_NOWS: "1" } : {})
  for (const name of run) {
    console.log(`\n[${name}]`)
    try {
      await checks.get(name).fn()
      const errs = pageErrors()
      ok(name, errs === "", "no uncaught page errors", errs.split("\n").slice(0, 3).join(" | ").slice(0, 300))
    } catch (e) {
      ok(name, false, "check crashed", String(e?.stack ?? e).split("\n").slice(0, 3).join(" | ").slice(0, 400))
    }
    if (!keep) {
      forgetOrigin()
      await freshPage()
    }
  }
} finally {
  if (!keep) {
    for (const r of rigs) r.kill()
    ab(["close"])
  }
}
const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? "  FAILED: " + failed.map((f) => f.name + ":" + f.label).join("; ") : ""}  (${((Date.now() - started) / 1000).toFixed(0)}s)`)
process.exit(failed.length ? 1 : 0)
