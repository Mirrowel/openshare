// Open(code)Share unit suite: the pure blocks, in-process against the
// built dist. No server, no host, no network - this is the fast tier's
// spine and runs in every tier.
//   - contract: the tombstone shape the viewer keys messages by
//   - config: OPENSHARE_CONFIG_JSON layering, enums, meta caps
//   - task-pairing: the prompt pairing ladder, line alignment, and the
//     system-prompt similarity rule
//   - backfill: the history page walk (v1 cursor, v2 cursor, stall guard)
//   - redact: detectors, user rules, tildization, zero-copy
//   - sync-frames / fit-item: the chunk budgets, and the item cap the
//     plugin clips to before sending (a port of the servers' clip)
// Env vars are set and restored around the config block and XDG is
// redirected there (dist/config.js reads the settings home on load).

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const failures = []
// every block prints its own PASS/FAIL line; the count guards the
// "all checks passed" summary against a block that silently ran nothing
let checks = 0
const print = console.log
console.log = (...args) => {
  if (/^(PASS|FAIL)/.test(String(args[0]))) checks++
  print(...args)
}
// contract shape gate (pure): the tombstone item must carry sessionID —
// viewers key messages as message/<sessionID>/<id>; an unstamped del
// misses the key and undone turns resurrect on the live page
try {
  const { messageTombstone } = await import(
    pathToFileURL(join(here(".."), "dist", "contract.js")).href
  )
  const t = messageTombstone("ses_shape", "msg_x")
  const ok =
    t.del === true && t.type === "message" && !!t.sessionID &&
    `message/${t.sessionID}/${t.data.id}` === "message/ses_shape/msg_x"
  console.log(`${ok ? "PASS" : "FAIL"} contract: tombstone keys like the viewer derives it`)
  if (!ok) failures.push("contract: tombstone shape")
} catch (e) {
  console.log("FAIL contract: messageTombstone importable from dist:", String(e.message || e))
  failures.push("contract: messageTombstone import")
}


// config unit gate (pure): OPENSHARE_CONFIG_JSON sits between files and
// per-key env; urlFileFormat is a known enum; meta caps apply. These run
// in-process against dist/config.js with env vars set and restored.
try {
  const cfgmod = await import(pathToFileURL(join(here(".."), "dist", "config.js")).href)
  const { loadConfig } = cfgmod
  const saved = { ...process.env }
  const sandboxDir = mkdtempSync(join(tmpdir(), "osh-cfg-"))
  const pluginDir = join(sandboxDir, "plugin")
  mkdirSync(pluginDir, { recursive: true })
  // hermetic: dist config reads the real settings home otherwise
  // (suite rule - importing dist with env effects requires XDG redirect)
  process.env.XDG_CONFIG_HOME = join(sandboxDir, "xdg")
  mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true })
  try {
    // no config anywhere: CONFIG_JSON supplies everything
    process.env.OPENSHARE_WORKER_URL = ""
    process.env.OPENSHARE_CONFIG_JSON = JSON.stringify({
      workerUrl: "https://cfgjson.example",
      urlFileFormat: "json",
      meta: { run: "r-${OSH_TEST_RUN}", keep: "x" },
    })
    process.env.OSH_TEST_RUN = "42"
    let cfg = loadConfig(pluginDir)
    let ok =
      cfg.workerUrl === "https://cfgjson.example" &&
      cfg.urlFileFormat === "json" &&
      cfg.meta?.run === "r-${OSH_TEST_RUN}" && // interpolation is engine-side (metaFor); the loader keeps the literal
      cfg.meta?.keep === "x"
    console.log(`${ok ? "PASS" : "FAIL"} config: CONFIG_JSON supplies full config object`)
    if (!ok) failures.push("config: CONFIG_JSON load")
    // per-key env BEATS CONFIG_JSON
    process.env.OPENSHARE_WORKER_URL = "https://env-wins.example"
    cfg = loadConfig(pluginDir)
    ok = cfg.workerUrl === "https://env-wins.example"
    console.log(`${ok ? "PASS" : "FAIL"} config: specific env var beats CONFIG_JSON`)
    if (!ok) failures.push("config: CONFIG_JSON precedence")
    // malformed CONFIG_JSON must not throw and must not clear prior layers
    process.env.OPENSHARE_WORKER_URL = ""
    process.env.OPENSHARE_CONFIG_JSON = "{broken"
    cfg = loadConfig(pluginDir)
    ok = cfg.workerUrl === "" // nothing else configured
    console.log(`${ok ? "PASS" : "FAIL"} config: malformed CONFIG_JSON tolerated`)
    if (!ok) failures.push("config: CONFIG_JSON malformed")
    // urlFileFormat env enum
    process.env.OPENSHARE_CONFIG_JSON = ""
    process.env.OPENSHARE_URL_FILE_FORMAT = "json"
    cfg = loadConfig(pluginDir)
    ok = cfg.urlFileFormat === "json"
    delete process.env.OPENSHARE_URL_FILE_FORMAT
    process.env.OPENSHARE_URL_FILE_FORMAT = "bogus"
    cfg = loadConfig(pluginDir)
    ok = ok && cfg.urlFileFormat === "url" // bogus value ignored, default stays
    console.log(`${ok ? "PASS" : "FAIL"} config: urlFileFormat enum honored`)
    if (!ok) failures.push("config: urlFileFormat")
    // announceStderr ladder: all four enum values honored, legacy
    // booleans coerce, bogus values fall back to the default position
    process.env.OPENSHARE_URL_FILE_FORMAT = ""
    process.env.OPENSHARE_ANNOUNCE_STDERR = "url"
    cfg = loadConfig(pluginDir)
    ok = cfg.announceStderr === "url"
    process.env.OPENSHARE_ANNOUNCE_STDERR = "status"
    cfg = loadConfig(pluginDir)
    ok = ok && cfg.announceStderr === "status"
    process.env.OPENSHARE_ANNOUNCE_STDERR = "false"
    cfg = loadConfig(pluginDir)
    ok = ok && cfg.announceStderr === "off"
    process.env.OPENSHARE_ANNOUNCE_STDERR = "bogus"
    cfg = loadConfig(pluginDir)
    ok = ok && cfg.announceStderr === "all"
    delete process.env.OPENSHARE_ANNOUNCE_STDERR
    process.env.OPENSHARE_CONFIG_JSON = JSON.stringify({ announceStderr: "status" })
    cfg = loadConfig(pluginDir)
    ok = ok && cfg.announceStderr === "status"
    console.log(`${ok ? "PASS" : "FAIL"} config: announceStderr ladder (4 positions + legacy boolean + fallback)`)
    if (!ok) failures.push("config: announceStderr ladder")
    // meta caps: non-string values dropped, over-long dropped
    process.env.OPENSHARE_URL_FILE_FORMAT = ""
    process.env.OPENSHARE_CONFIG_JSON = JSON.stringify({ meta: { good: "v", bad: 5, long: "y".repeat(501) } })
    cfg = loadConfig(pluginDir)
    ok = cfg.meta && cfg.meta.good === "v" && cfg.meta.bad === undefined && cfg.meta.long === undefined
    console.log(`${ok ? "PASS" : "FAIL"} config: meta normalization caps`)
    if (!ok) failures.push("config: meta caps")
  } finally {
    for (const k of Object.keys(saved)) process.env[k] = saved[k]
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
    rmSync(sandboxDir, { recursive: true, force: true })
  }
} catch (e) {
  console.log("FAIL config unit block:", String(e.message || e))
  failures.push("config: unit block crashed")
}

// Task-call -> child-prompt pairing ladder (pure): text coverage with an
// arrival tiebreaker, no re-claiming, and unpaired when nothing clears
// the bar (an unanchored card beats a wrong anchor).
try {
  const { pairPromptID, promptCoverage, promptChanged } = await import(pathToFileURL(join(here(".."), "dist", "task-pairing.js")).href)
  const PREAMBLE = "You are a subagent spawned by another session.\n"
  const t0 = 1_000_000
  const cands = [
    { id: "p1", created: t0 + 100, text: PREAMBLE + "review the config file" },
    // auto-continue, not linked to any call
    { id: "p_pre", created: t0 + 400, text: "continue: summarize findings so far" },
    { id: "p2", created: t0 + 1_000, text: "check these files:\n<<<host-inlined file contents>>>\nreport issues" },
    { id: "p3", created: t0 + 2_000, text: "review the config file" },
  ].sort((a, b) => a.created - b.created)
  const claimed = new Set()
  const pick1 = pairPromptID({ partID: "a", created: t0 + 50, prompt: "review the config file" }, cands, claimed)
  claimed.add(pick1)
  const pick2 = pairPromptID({ partID: "b", created: t0 + 900, prompt: "check these files:\nreport issues" }, cands, claimed)
  claimed.add(pick2)
  const pick3 = pairPromptID({ partID: "c", created: t0 + 1_900, prompt: "review the config file" }, cands, claimed)
  claimed.add(pick3)
  // nothing in the window and no text match: unpaired
  const pickNone = pairPromptID({ partID: "d", created: t0 + 60_000, prompt: "something else entirely" }, cands, claimed)
  const ok = pick1 === "p1" && pick2 === "p2" && pick3 === "p3" && pickNone === undefined
  console.log(`${ok ? "PASS" : "FAIL"} task-pairing: ladder (${[pick1, pick2, pick3, pickNone].join(",")})`)
  if (!ok) failures.push("task-pairing: ladder")

  // line-alignment coverage: junk around/inside the prompt costs nothing,
  // spread internal edits cost only their own length, shuffles fail
  const body = Array.from({ length: 40 }, (_, i) => `step ${i}: examine module${i} and verify outputs`).join("\n")
  const renamed = body.replaceAll("module", "widget")
  // 2k lines of host-inlined file content before AND after the prompt
  const junk = Array.from({ length: 2_000 }, (_, i) => `inlined file line ${i}`).join("\n")
  const c_inline = promptCoverage(`${junk}\n${body}\n${junk}`, body)
  const c_renamed = promptCoverage(renamed, body)
  const c_shuffle = promptCoverage(body.split("\n").reverse().join("\n"), body)
  const c_pre = promptCoverage(PREAMBLE + body, body)
  const ok2 = c_inline === 1 && c_renamed >= 0.75 && c_pre === 1 && c_shuffle < 0.75
  console.log(`${ok2 ? "PASS" : "FAIL"} task-pairing: line alignment (inline=${c_inline} renamed=${c_renamed.toFixed(2)} preamble=${c_pre} shuffled=${c_shuffle.toFixed(2)})`)
  if (!ok2) failures.push("task-pairing: line alignment")

  // the system-prompt similarity rule: the hosts inject the date into
  // every request, so date-only drift (and a renamed file or two) reuses
  // the saved prompt; another agent's prompt is a new item
  const bigPrompt = Array.from({ length: 600 }, (_, i) => `- Rule ${i + 1}: keep the answer short, verify every assumption before acting, and never edit files outside the project.`).join("\n")
  const P = (date, rules = bigPrompt) => `You are a coding agent.\n<env>\n  Today's date: ${date}\n</env>\n${rules}`
  const driftSame = !promptChanged(P("Wed Dec 02 2026"), P("Tue Dec 01 2026"))
  const driftEdited = !promptChanged(P("Tue Dec 01 2026", bigPrompt.replace("Rule 300:", "Rule three hundred:")), P("Tue Dec 01 2026"))
  const driftReal = promptChanged(P("Tue Dec 01 2026", "You are the plan agent. " + "Plan carefully and never edit files. ".repeat(400)), P("Tue Dec 01 2026"))
  const driftExact = !promptChanged(P("Tue Dec 01 2026"), P("Tue Dec 01 2026"))
  // a block relocated (the host moved a section) is not an edit: the token
  // pass re-matches it inside the unmatched region
  const movedRules = [bigPrompt.split("\n")[0], ...bigPrompt.split("\n").slice(200), ...bigPrompt.split("\n").slice(1, 200)].join("\n")
  const driftMoved = !promptChanged(P("Tue Dec 01 2026", movedRules), P("Tue Dec 01 2026"))
  const t0d = performance.now()
  for (let i = 0; i < 20; i++) promptChanged(P(`Tue Dec 0${(i % 9) + 1} 2026`), P("Tue Dec 01 2026"))
  const perCallMs = (performance.now() - t0d) / 20
  const ok3 = driftSame && driftEdited && driftReal && driftExact && driftMoved && perCallMs < 20
  console.log(`${ok3 ? "PASS" : "FAIL"} prompt similarity (date=${driftSame} edited=${driftEdited} real=${driftReal} exact=${driftExact} moved=${driftMoved} ${perCallMs.toFixed(1)}ms/call on a ${bigPrompt.length}-char prompt)`)
  if (!ok3) failures.push("prompt similarity")
} catch (e) {
  console.log("FAIL task-pairing unit block:", String(e.message || e))
  failures.push("task-pairing: unit block crashed")
}

// Backfill history walk (pure): the v1 cursor advances from the OLDEST row
// of each page, so a session over one page is read once through; a v2 host
// is followed by its own cursor; a host that keeps answering the same
// window stops the walk instead of reaching the page cap.
try {
  const { walkMessagePages, isV2Page } = await import(pathToFileURL(join(here(".."), "dist", "backfill-pages.js")).href)
  const PAGE = 100
  // a v1 host: rows newest-first internally, each page returned oldest-first
  const v1Host = (total) => {
    const rows = Array.from({ length: total }, (_, i) => ({ id: `msg_${String(i).padStart(4, "0")}`, time: { created: 1_000 + i } }))
    let calls = 0
    const fetchPage = async ({ before }) => {
      calls++
      let pool = rows
      if (before) {
        const c = JSON.parse(Buffer.from(before, "base64url").toString())
        pool = rows.filter((r) => r.time.created < c.time)
      }
      const slice = pool.slice(-PAGE) // newest PAGE of the remaining window
      return slice // oldest-first, as the host returns it
    }
    return { fetchPage, calls: () => calls }
  }
  const cursorFor = (id, time) => Buffer.from(JSON.stringify({ id, time })).toString("base64url")
  const run = (host, isV2) =>
    walkMessagePages({ fetchPage: host.fetchPage, pageSize: PAGE, maxPages: 50, isV2, cursorFor })

  const h1 = v1Host(250)
  const r1 = await run(h1, false)
  const u1 = new Set(r1.messages.map((m) => m.id)).size
  const ok1 = r1.messages.length === 250 && u1 === 250 && !r1.truncated
  console.log(`${ok1 ? "PASS" : "FAIL"} backfill-walk: v1 250 messages (fetched=${r1.messages.length} unique=${u1} pages=${r1.pages} calls=${h1.calls()} truncated=${r1.truncated})`)
  if (!ok1) failures.push("backfill-walk: v1 full history")

  // the original failure shape: with the cursor taken from the newest row
  // the same host yields 50 pages / 5,000 fetched / 149 unique
  const h1b = v1Host(1098)
  const r1b = await run(h1b, false)
  const u1b = new Set(r1b.messages.map((m) => m.id)).size
  const ok1b = r1b.messages.length === 1098 && u1b === 1098 && !r1b.truncated
  console.log(`${ok1b ? "PASS" : "FAIL"} backfill-walk: v1 1098 messages (fetched=${r1b.messages.length} unique=${u1b} pages=${r1b.pages} truncated=${r1b.truncated})`)
  if (!ok1b) failures.push("backfill-walk: v1 long session")

  // a v2 host: {data, cursor} pages, `asc` first, cursor.next onward
  const v2Host = (total) => {
    const rows = Array.from({ length: total }, (_, i) => ({ id: `m_${i}` }))
    const fetchPage = async ({ cursor, first }) => {
      const start = first || !cursor ? 0 : Number(Buffer.from(cursor, "base64url").toString())
      const data = rows.slice(start, start + PAGE)
      const next = start + PAGE < rows.length ? Buffer.from(String(start + PAGE)).toString("base64url") : undefined
      return { data, cursor: { next } }
    }
    return { fetchPage }
  }
  const shapeV2 = isV2Page({ data: [], cursor: { next: undefined } })
  const shapeV1 = isV2Page([{ id: "x" }])
  const r2 = await run(v2Host(250), true)
  const ok2 = shapeV2 && !shapeV1 && r2.messages.length === 250 && !r2.truncated
  console.log(`${ok2 ? "PASS" : "FAIL"} backfill-walk: v2 paged (fetched=${r2.messages.length} pages=${r2.pages} detect=${shapeV2}/${shapeV1})`)
  if (!ok2) failures.push("backfill-walk: v2 paged")

  // a stalling host: every page answers the same window. Page 1 is all
  // new; page 2 repeats it, adds nothing, and ends the walk.
  const stall = { fetchPage: async () => Array.from({ length: PAGE }, (_, i) => ({ id: `s_${i}`, time: { created: i } })) }
  let stallCalls = 0
  const stallCounting = { fetchPage: async (s) => { stallCalls++; return stall.fetchPage(s) } }
  const r3 = await run(stallCounting, false)
  const ok3 = stallCalls === 2 && new Set(r3.messages.map((m) => m.id)).size === PAGE && !r3.truncated
  console.log(`${ok3 ? "PASS" : "FAIL"} backfill-walk: stall guard (calls=${stallCalls} fetched=${r3.messages.length} truncated=${r3.truncated})`)
  if (!ok3) failures.push("backfill-walk: stall guard")
} catch (e) {
  console.log("FAIL backfill-walk unit block:", String(e.message || e))
  failures.push("backfill-walk: unit block crashed")
}

// Wave 3 redaction (pure): detectors fire, markers are stable, user
// rules extend, tildization is display-only, and CLEAN items pass
// through zero-copy.
try {
  const { redactItem, activeRules, tildePath } = await import(
    pathToFileURL(join(here(".."), "dist", "redact.js")).href
  )
  const home = process.platform === "win32" ? "C:\\Users\\someone" : "/home/someone"
  const rules = activeRules(["PROJECT_\\d+_CODE"])
  const mk = (text) => ({ type: "message", data: { id: "m1", role: "user", content: [{ type: "text", text }] } })
  const withSecrets = {
    type: "message",
    data: {
      id: "m1", role: "user",
      content: [{ type: "text", text: `deploy with ghp_${"a".repeat(36)} and AKIA1234567890ABCDEF. API_KEY=live-secret-99. The PROJECT_42_CODE is internal.` }],
    },
    // path FIELDS tildize (prose paths deliberately do not)
    file: `${home}\\proj\\a.ts`,
  }
  const pass = redactItem(withSecrets, { rules, home, enabled: true })
  const flat = JSON.stringify(pass.item)
  const okR =
    pass.item !== withSecrets && // deep-cloned, host object untouched
    flat.includes("[redacted:gh-token]") &&
    flat.includes("[redacted:aws-key]") &&
    flat.includes("[redacted:env-secret]") &&
    flat.includes("[redacted:user]") && // config regex rule fired
    flat.includes("~/proj/a.ts") && // path FIELD tildized
    !flat.includes("AKIA1234567890ABCDEF") &&
    !flat.includes("live-secret-99") &&
    JSON.stringify(withSecrets).includes("AKIA1234567890ABCDEF") && // original intact
    JSON.stringify(withSecrets).includes("live-secret-99")
  console.log(`${okR ? "PASS" : "FAIL"} redact: detectors + user rules + tildization`)
  if (!okR) failures.push("redact: detectors")
  const hitKinds = pass.hits.map((h) => h.kind)
  const okS = hitKinds.includes("gh-token") && hitKinds.includes("user") && pass.hits.length >= 3
  console.log(`${okS ? "PASS" : "FAIL"} redact: hit ledger carries samples (${hitKinds.join(",")})`)
  if (!okS) failures.push("redact: ledger")
  const clean = mk("just normal text about files and paths")
  const passClean = redactItem(clean, { rules, home, enabled: true })
  const okZ = passClean.item === clean && passClean.hits.length === 0
  console.log(`${okZ ? "PASS" : "FAIL"} redact: clean item zero-copy`)
  if (!okZ) failures.push("redact: zero-copy")
  const gated = redactItem(withSecrets, { rules, home, enabled: false })
  const okG = JSON.stringify(gated.item).includes("AKIA1234567890ABCDEF") && gated.item.file === undefined ? true : JSON.stringify(gated.item).includes("AKIA1234567890ABCDEF")
  console.log(`${okG ? "PASS" : "FAIL"} redact: gated shares keep verbatim`)
  if (!okG) failures.push("redact: gated verbatim")
  const okT = tildePath(home + "/x/y.txt", home).startsWith("~") && tildePath("/elsewhere/z", home) === "/elsewhere/z"
  console.log(`${okT ? "PASS" : "FAIL"} redact: tildePath boundaries`)
  if (!okT) failures.push("redact: tilde")
} catch (e) {
  console.log("FAIL redact block:", String(e.message || e))
  failures.push("redact: block crashed")
}

// --- pace: the write governor's math (tools/pace.mjs) ----------------------
// A share writing inside its fair share is never paced; one writing past
// it brakes at once and eases back at most a quarter per sample; a spent
// day is a flat maximum. Rates are base-normalized (what the share would
// have written unpaced), so pacing never feeds back into its own measure.
try {
  const { governPace, paced, windowRate, restoreGovern, overFair, PACE_FACTOR_MAX, ROW_BUDGET_PER_DAY } = await import(new URL("../../tools/pace.mjs", import.meta.url))
  const DAY = 86_400_000
  const MIN = 60_000
  const at = (hours) => hours * 3600_000
  const FAIR = 8000
  const r = FAIR / DAY // a share pacing exactly at its fair share, rows per ms
  const g = (o) => governPace({ fair: FAIR, now: at(12), dayEnd: DAY, ...o })
  const inside = g({ rows: 4000, rate30: r, rate6: r })
  const okA = inside === 1
  console.log(`${okA ? "PASS" : "FAIL"} pace: a share inside its fair share is not paced (x${inside.toFixed(2)})`)
  if (!okA) failures.push("pace: inside budget")
  // same share at double the rate: brakes in one sample
  const hot = g({ rows: 4000, rate30: 2 * r, rate6: 2 * r })
  const okB = hot > 1.7 && hot < 2.1
  console.log(`${okB ? "PASS" : "FAIL"} pace: a doubled rate brakes at once (x${hot.toFixed(2)})`)
  if (!okB) failures.push("pace: brake")
  // sharp rise: the 6-minute window leads within one sample
  const spike = g({ rows: 4000, rate30: r, rate6: 9 * r })
  const okC = spike > 4
  console.log(`${okC ? "PASS" : "FAIL"} pace: a sharp rise leads the 30-minute trend (x${spike.toFixed(2)})`)
  if (!okC) failures.push("pace: spike")
  // easing: still over budget but less so, at most a quarter comes off,
  // never below 1
  const e1 = g({ rows: 4000, rate30: 2 * r, rate6: 2 * r, prev: 4 })
  const e2 = g({ rows: 4000, rate30: r, rate6: r, prev: e1 })
  const e3 = g({ rows: 4000, rate30: r, rate6: r, prev: 1.1 })
  const okD = e1 === 3 && e2 === 2.25 && e3 === 1
  console.log(`${okD ? "PASS" : "FAIL"} pace: easing sheds at most a quarter per sample (x4 -> x${e1} -> x${e2} -> x${e3})`)
  if (!okD) failures.push("pace: easing")
  // a spent day: the maximum, whatever the rate
  const spent = g({ rows: FAIR + 1, rate30: r / 100, rate6: r / 100 })
  const okF = spent === PACE_FACTOR_MAX
  console.log(`${okF ? "PASS" : "FAIL"} pace: a spent day paces at the maximum`)
  if (!okF) failures.push("pace: spent")
  // windowRate: a share that started writing a minute ago shows its true
  // rate at once (the window shrinks to its first sample); one lone flush
  // after hours idle reads diluted, not as a spike; a day's first burst
  // reads at the floor span
  const busy = []
  let tt = at(5)
  for (let i = 0; i < 7; i++) {
    tt += 10_000
    busy.push([tt, (i + 1) * 4])
  }
  const fresh = windowRate(busy, 28, tt, 30 * MIN)
  const lone = windowRate([[at(1), 0], [at(3), 4]], 4, at(3), 30 * MIN)
  const burst = windowRate([[at(0.005), 1600]], 1600, at(0.005), 6 * MIN)
  const okW = Math.abs(fresh - 4 / 10_000) < 1e-9 && lone < 4 / 10_000 / 10 && burst === 0
  console.log(`${okW ? "PASS" : "FAIL"} pace: windowRate reads a fresh share at once, a lone flush diluted, a day's first burst as no trend`)
  if (!okW) failures.push("pace: windowRate")
  // convergence: a watched share (4 rows per flush on a 10s base) settles
  // at the factor its fair share allows (~4.1x: the demand over the
  // allowance, margin included) and stays there, writing at the allowance
  let f = 1
  let t = at(1)
  let rows = 0
  let norm = 0
  const samples = []
  const hist = []
  const fs = []
  for (let i = 0; i < 150; i++) {
    t += 10_000 * f
    rows += 4
    norm += 4 * f
    samples.push([t, norm])
    hist.push([t, rows])
    while (samples.length > 2 && samples[1][0] <= t - 30 * MIN) samples.shift()
    f = governPace({ rows, rate30: windowRate(samples, norm, t, 30 * MIN), rate6: windowRate(samples, norm, t, 6 * MIN), fair: FAIR, prev: f, now: t, dayEnd: DAY })
    fs.push(f)
  }
  const tail = fs.slice(-20)
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length
  let rowsAt30 = 0
  for (const [ht, hr] of hist) {
    if (ht <= t - 30 * MIN) rowsAt30 = hr
    else break
  }
  const last30 = rows - rowsAt30
  const allowed30 = ((FAIR - rows) / (DAY - t)) * 30 * MIN
  const okE = tail.every((x) => Math.abs(x - mean) <= 0.25 * mean) && mean > 3.4 && mean < 4.6 && last30 <= allowed30 * 1.1 && last30 >= allowed30 * 0.7
  console.log(`${okE ? "PASS" : "FAIL"} pace: a pacing share settles (x${mean.toFixed(2)}, writing ${Math.round((last30 / allowed30) * 100)}% of its allowance)`)
  if (!okE) failures.push("pace: convergence")
  // the plan's worst case: 10 shares all watched nonstop at 3 agents each
  // (4 rows per 10s flush = 34,560 rows/day against a fair 8000) -> live
  // stretches ~4.5x and stays under the ceiling
  const worst = governPace({ rows: 1000, rate30: 4 / 10_000, rate6: 4 / 10_000, fair: ROW_BUDGET_PER_DAY / 10, now: at(1), dayEnd: DAY })
  const live = paced(10000, { factor: worst, liveMaxMs: 120000 }, "liveMaxMs")
  const okG = worst > 4.8 && worst < 5.6 && live > 48000 && live <= 120000
  console.log(`${okG ? "PASS" : "FAIL"} pace: 10 watched shares nonstop pace live to ${Math.round(live / 1000)}s (x${worst.toFixed(2)})`)
  if (!okG) failures.push("pace: worst case")
  // 100 shares writing at the same rate: the ceiling binds, hints carry
  // the live look
  const wide = governPace({ rows: 100, rate30: 4 / 10_000, rate6: 4 / 10_000, fair: ROW_BUDGET_PER_DAY / 100, now: at(1), dayEnd: DAY })
  const liveWide = paced(10000, { factor: wide, liveMaxMs: 120000 }, "liveMaxMs")
  const hintWide = paced(500, { factor: wide, hintMaxMs: 1000 }, "hintMaxMs")
  const okH = liveWide === 120000 && hintWide === 1000
  console.log(`${okH ? "PASS" : "FAIL"} pace: 100 shares hit the ceilings (live ${liveWide / 1000}s, hints ${hintWide}ms)`)
  if (!okH) failures.push("pace: ceilings")
  const okI = paced(240000, { factor: 1, unwatchedMaxMs: 900000 }, "unwatchedMaxMs") === 240000 && paced(240000, { factor: 3.75, unwatchedMaxMs: 900000 }, "unwatchedMaxMs") === 900000
  // the margin: 4% over the allowance reads as inside it, 6% as over
  const okJ = g({ rows: 4000, rate30: 1.04 * r, rate6: 1.04 * r }) === 1 && g({ rows: 4000, rate30: 1.06 * r, rate6: 1.06 * r }) > 1
  console.log(`${okJ ? "PASS" : "FAIL"} pace: the margin absorbs a 4% overshoot, not a 6% one`)
  if (!okJ) failures.push("pace: margin")
  // --- requests: hints slow first, and never speed back up within a day ---
  // The request budget is spent mostly by hints (two messages a second
  // while a share is watched). A stage reached holds for the day: a
  // slowed stream reads as falling demand, and a controller easing on
  // that would swing.
  const { hintMsFor, REQ_BUDGET_PER_DAY, REQ_STAGES, paceAdvice } = await import(new URL("../../tools/pace.mjs", import.meta.url))
  const fair10 = REQ_BUDGET_PER_DAY / 10
  const [s1, s2] = REQ_STAGES
  const okR1 = hintMsFor(0, fair10) === 0 && hintMsFor(fair10 * s1[0] - 1, fair10) === 0 && hintMsFor(Math.ceil(fair10 * s1[0]), fair10) === s1[1] && hintMsFor(Math.ceil(fair10 * s2[0]), fair10) === s2[1]
  console.log(`${okR1 ? "PASS" : "FAIL"} requests: hints step at 60% and 85% of the fair share`)
  if (!okR1) failures.push("requests: stages")
  const okR2 = hintMsFor(10, fair10, s1[1]) === s1[1] && hintMsFor(10, fair10, s2[1]) === s2[1] && hintMsFor(10, 0) === s2[1]
  console.log(`${okR2 ? "PASS" : "FAIL"} requests: a stage holds for the day, and no fair share sits at the top stage`)
  if (!okR2) failures.push("requests: ratchet")
  const okR3 = paceAdvice(1, s1[1]).hintMs === s1[1] && paceAdvice(1).hintMs === 0 && paceAdvice(1).hintMaxMs === 1000
  console.log(`${okR3 ? "PASS" : "FAIL"} requests: the advice carries the hint floor; the row factor's own hint ceiling stays 1s`)
  if (!okR3) failures.push("requests: advice")
  // ten shares watched and streaming nonstop: 2 hints a second is 360
  // billed requests an hour (8,640 a day, the whole fair share of ten),
  // so the first stage lands early in the afternoon and the second in
  // the evening; at the top stage the stream costs a quarter of its
  // unpaced rate for the rest of the day
  const perHour = 2 * 3600 * 0.05
  const hoursTo = (frac) => (frac * fair10) / perHour
  const okR4 = hoursTo(s1[0]) > 13 && hoursTo(s1[0]) < 14 && hoursTo(s2[0]) > 18 && hoursTo(s2[0]) < 20 && s1[1] === 2 * 500 && s2[1] === 4 * 500
  console.log(`${okR4 ? "PASS" : "FAIL"} requests: a nonstop watched share reaches the stages at ${hoursTo(s1[0]).toFixed(1)}h and ${hoursTo(s2[0]).toFixed(1)}h`)
  if (!okR4) failures.push("requests: worst case")
  // a base past the ceiling is the user's own cadence: never sped up
  const okK = paced(300000, { factor: 1, liveMaxMs: 120000 }, "liveMaxMs") === 300000 && paced(300000, { factor: 12, liveMaxMs: 120000 }, "liveMaxMs") === 300000
  console.log(`${okK ? "PASS" : "FAIL"} pace: a base past the ceiling keeps its own cadence`)
  if (!okK) failures.push("pace: base over cap")
  // restore: the current day's state inside the window comes back on a
  // woken object; stale state or yesterday's starts fresh
  const restored = restoreGovern({ govDay: 10, govNorm: 500, govAt: 10 * DAY + 3600_000, govF: 3 }, 10, 10 * DAY + 3600_000 + 60_000)
  const staleR = restoreGovern({ govDay: 10, govNorm: 500, govAt: 10 * DAY + 3600_000, govF: 3 }, 10, 10 * DAY + 3600_000 + 3600_000)
  const yester = restoreGovern({ govDay: 9, govNorm: 500, govAt: 9 * DAY + 86_000_000, govF: 12 }, 10, 10 * DAY + 1000)
  const okL = restored.factor === 3 && restored.samples.length === 1 && staleR.factor === 1 && yester.factor === 1 && yester.samples.length === 0
  console.log(`${okL ? "PASS" : "FAIL"} pace: a woken object restores today's state, not stale or yesterday's`)
  if (!okL) failures.push("pace: restore")
  // the hard stop: items past the slack are refused, a status-only frame never
  const okM = overFair(1200, 1000, true) && !overFair(1199, 1000, true) && !overFair(5000, 1000, false) && !overFair(5000, 0, true)
  console.log(`${okM ? "PASS" : "FAIL"} pace: the hard stop is the slack, and never for a status-only frame`)
  if (!okM) failures.push("pace: overFair")
  console.log(`${okI ? "PASS" : "FAIL"} pace: unwatched stretches 240s to its 900s ceiling and no further`)
  if (!okI) failures.push("pace: unwatched")
} catch (e) {
  console.log("FAIL pace block:", String(e.message || e))
  failures.push("pace: block crashed")
}

// sync-state: the TUI's readers over the engine's published file (pure)
try {
  const { toneOf, serverLines, syncLine, syncSummary, readSyncState, parseSyncState, chipLines } = await import(pathToFileURL(join(here(".."), "dist", "sync-state.js")).href)
  const dir = mkdtempSync(join(tmpdir(), "osh-syncstate-"))
  const base = { url: "http://s", status: "live", watched: false, viewers: 0, intervalMs: 240000, lastFlushAt: 1000, queued: false, pending: 0, pace: 1, hintMs: null, paused: false, parkUntil: null, park: null, socket: "ws", error: null, frozen: false, gov: null }
  const state = (servers) => ({ v: 1, sessionID: "s1", at: 0, servers })
  const lines = (s, now = 5000) => serverLines(s, now).map((l) => l.text)
  const T0 = Date.parse("2026-12-02T18:00:00Z")
  const check = (name, cond, detail) => {
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || detail === undefined ? "" : ` :: ${detail}`}`)
    if (!cond) failures.push(name)
  }

  check("tone: a quiet share is green", toneOf(state([base])) === "green")
  check("tone: a stretched pace is blue", toneOf(state([{ ...base, pace: 2.5 }])) === "blue")
  check("tone: a write hold-back is blue while it lasts, green once expired", toneOf(state([{ ...base, parkUntil: T0 + 60000, park: "fair" }]), T0) === "blue" && toneOf(state([{ ...base, parkUntil: T0 - 60000, park: "fair" }]), T0) === "green")
  check("tone: an error outranks the governor", toneOf(state([{ ...base, pace: 3, error: "init refused" }])) === "red")
  check("tone: an unreachable server is red", toneOf(state([{ ...base, socket: "down" }])) === "red")
  check("tone: a turn that ended in an error is red", toneOf(state([{ ...base, status: "error" }])) === "red")
  check("tone: red on any server outranks blue on another", toneOf(state([{ ...base, pace: 4 }, { ...base, frozen: true }])) === "red")
  check("tone: no state reads green (nothing to alarm about)", toneOf(undefined) === "green")
  check("tone: a frame the server refused for good is red", toneOf(state([{ ...base, rejected: 1 }])) === "red")
  check("lines: refused frames say so, once for any count", serverLines({ ...base, rejected: 2 }, 0).some((l) => l.tone === "red" && l.text.startsWith("! 2 frames refused by the server")) && serverLines(base, 0).every((l) => !/refused/.test(l.text)))

  const quiet = lines(base)
  check("lines: an unwatched share shows no watched line and no hints", !quiet.some((l) => /watched|hints/.test(l)), JSON.stringify(quiet))
  check("lines: idle sync line names the interval and the last sync", quiet.some((l) => l === "last sync 4s ago - every 4m"), JSON.stringify(quiet))
  const watched = lines({ ...base, watched: true, viewers: 2, intervalMs: 10000, queued: true, lastFlushAt: 8000, hintMs: 500 }, 15000)
  check("lines: a watched share shows its viewers, a countdown and hints", watched.includes("watched - 2 viewers") && watched.includes("next sync in 3s - every 10s") && watched.includes("live hints on"), JSON.stringify(watched))
  const turn = lines({ ...base, intervalMs: null, queued: true })
  check("lines: turn mode says so instead of an interval", turn.includes("syncs at turn end"), JSON.stringify(turn))
  const paced = lines({ ...base, pace: 4.25 }, 5000)
  check("lines: the governor's stretch is spelled out", paced.some((l) => l === "server load x4.3 - sync stretched"), JSON.stringify(paced))
  const parked = lines({ ...base, parkUntil: Date.parse("2026-12-03T00:00:00Z"), park: "quota" }, T0)
  check("lines: the quota park names its return time in UTC and hides the stretch line", parked.some((l) => l === "parked - server quota, back 00:00 UTC") && !parked.some((l) => /server load/.test(l)), JSON.stringify(parked))
  const fair = lines({ ...base, parkUntil: Date.parse("2026-12-02T18:30:00Z"), park: "fair" }, T0)
  check("lines: a fair-share hold-back is not called a quota park", fair.includes("over today's row share - persisting again at 18:30 UTC"), JSON.stringify(fair))
  const gov = { rows: 1240, fair: 8000, n: 7, budget: 70000 }
  check("lines: the operator line appears only with operator numbers", lines({ ...base, gov: null }).every((l) => !/^server \d/.test(l)) && lines({ ...base, gov }).includes("server 1,240 / 8,000 rows today - 7 active shares - budget 70k"), JSON.stringify(lines({ ...base, gov })))
  const trouble = lines({ ...base, error: "init refused: frozen", socket: "down", status: "error" })
  check("lines: problems lead the block", trouble[0] === "! the last turn ended in an error" && trouble[1] === "! init refused: frozen" && trouble[2] === "! server unreachable - retrying", JSON.stringify(trouble))
  check("lines: a paused server's sync line carries the warning tone", serverLines({ ...base, paused: true }, 0).some((l) => l.text === "paused - nothing is sent" && l.tone === "warning"))
  check("sync line: paused says nothing is sent", syncLine({ ...base, paused: true }, 0) === "paused - nothing is sent")
  check("chip: no state explains itself; several servers get a label each", chipLines(undefined, 0)[0].text.startsWith("no sync info yet") && chipLines(state([{ ...base, url: "http://a.example" }, { ...base, url: "http://b.example" }]), 5000).map((l) => l.text).join("|").includes("a.example|last sync 4s ago - every 4m|b.example|"), JSON.stringify(chipLines(state([{ ...base, url: "http://a.example" }, { ...base, url: "http://b.example" }]), 5000)))

  const summaryCfg = { syncMode: "live", debounceMs: 10000, unwatchedDebounceMs: 240000, hints: true }
  check("summary: watched with a stretched pace", syncSummary({ ...base, watched: true, viewers: 1, pace: 2 }, summaryCfg) === "watched · 1 viewer · every 4m · stretched ×2.0", syncSummary({ ...base, watched: true, viewers: 1, pace: 2 }, summaryCfg))
  check("summary: a hold-back while it lasts, nothing once expired", syncSummary({ ...base, parkUntil: T0 + 1000, park: "fair" }, summaryCfg, T0).endsWith("· over its row share") && syncSummary({ ...base, parkUntil: T0 - 1000, park: "fair" }, summaryCfg, T0) === "unwatched · every 4m")
  check("summary: turn mode", syncSummary({ ...base, intervalMs: null }, summaryCfg) === "unwatched · syncs at turn end")
  check("summary: no state", syncSummary(undefined, summaryCfg) === "no sync info yet")

  check("file: absent reads as no state", readSyncState(dir, "s1") === undefined)
  writeFileSync(join(dir, "s1.sync-state.json"), JSON.stringify(state([{ ...base, watched: true }])))
  check("file: a published state reads back", readSyncState(dir, "s1")?.servers[0]?.watched === true)
  check("file: a foreign version or a torn body is ignored", parseSyncState(JSON.stringify({ v: 2, servers: [] })) === undefined && parseSyncState("{ not json") === undefined)
  rmSync(dir, { recursive: true, force: true })
} catch (e) {
  console.log("FAIL sync-state block:", String(e.message || e))
  failures.push("sync-state: block crashed")
}

// sync-frames: the chunk budget, the chunker at its boundaries, and the
// servers' receive caps, which must sit above a whole chunk (pure; the
// caps are read from the two server sources)
try {
  const { SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES, SYNC_HTTP_BYTES, chunkedFrames } = await import(pathToFileURL(join(here(".."), "dist", "sync-frames.js")).href)
  const { MAX_ITEM_JSON } = await import(pathToFileURL(join(here(".."), "dist", "fit-item.js")).href)
  const check = (name, cond, detail) => {
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || detail === undefined ? "" : ` :: ${detail}`}`)
    if (!cond) failures.push(name)
  }
  const num = (s) => Number(s.replace(/_/g, ""))
  const capOf = (src, re, name) => {
    const m = src.match(re)
    if (!m) throw new Error(`receive cap not found: ${name}`)
    return num(m[1])
  }
  const workerSrc = readFileSync(join(here(".."), "..", "share-worker", "worker.js"), "utf8")
  const bunSrc = readFileSync(join(here(".."), "..", "share-server", "server.ts"), "utf8")
  const caps = {
    "worker socket": capOf(workerSrc, /async pluginFrame\(ws, message\) \{[\s\S]*?String\(message\)\.length > ([\d_]+)/, "worker socket"),
    "worker http": capOf(workerSrc, /if \(text\.length > ([\d_]+)\) return json\(413, \{ error: "payload too large"/, "worker http"),
    "bun socket": capOf(bunSrc, /function pluginMessage\([\s\S]*?String\(raw\)\.length > ([\d_]+)/, "bun socket"),
    "bun http": capOf(bunSrc, /op === "\/sync"\) \{[\s\S]*?bodyJson\(req, ([\d_]+)\)/, "bun http"),
  }
  check("frames: the budget is 500 items / 2 MB over the socket, 4 MB per HTTP body", SYNC_FRAME_ITEMS === 500 && SYNC_FRAME_BYTES === 2 * 1024 * 1024 && SYNC_HTTP_BYTES === 4 * 1024 * 1024, `${SYNC_FRAME_ITEMS} / ${SYNC_FRAME_BYTES} / ${SYNC_HTTP_BYTES}`)
  // a chunk's JSON = its items plus a comma per item and two brackets
  const room = SYNC_FRAME_BYTES + SYNC_FRAME_ITEMS + 2
  check("frames: the socket caps sit above a whole chunk plus its envelope", caps["worker socket"] >= SYNC_FRAME_BYTES + 1000 && caps["bun socket"] >= SYNC_FRAME_BYTES + 1000, JSON.stringify(caps))
  check("frames: the HTTP body caps sit above a whole fallback chunk plus its envelope", caps["worker http"] >= SYNC_HTTP_BYTES + SYNC_FRAME_ITEMS + 1000 && caps["bun http"] >= SYNC_HTTP_BYTES + SYNC_FRAME_ITEMS + 1000, JSON.stringify(caps))
  const tiny = (i) => ({ type: "message", data: { id: `m${i}`, text: "x" } })
  const byCount = chunkedFrames(Array.from({ length: 1200 }, (_, i) => tiny(i)), SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES)
  check("frames: the item budget splits 1200 small items into 500 / 500 / 200", byCount.map((c) => c.items.length).join("/") === "500/500/200", byCount.map((c) => c.items.length).join("/"))
  const big = (i, kb) => ({ type: "message", data: { id: `b${i}`, text: "y".repeat(kb * 1024) } })
  const byBytes = chunkedFrames([big(1, 700), big(2, 700), big(3, 700)], SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES)
  check("frames: the byte budget splits before a chunk would pass 2 MB", byBytes.map((c) => c.items.length).join("/") === "2/1" && byBytes.every((c) => c.json.length <= room), byBytes.map((c) => c.items.length).join("/"))
  // at the byte boundary: 500 items too big to fit one chunk, so the
  // first chunk holds the most that fit (each item costs its JSON and a
  // separator) and the second the remainder
  const edgeItem = (i) => ({ type: "message", data: { id: `e${String(i).padStart(4, "0")}`, text: "z".repeat(4300) } })
  const edgeLen = JSON.stringify(edgeItem(0)).length
  const fit = Math.floor(SYNC_FRAME_BYTES / (edgeLen + 1))
  const atEdge = chunkedFrames(Array.from({ length: SYNC_FRAME_ITEMS }, (_, i) => edgeItem(i)), SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES)
  check("frames: a chunk is the most items whose JSON and separators fit the budget", fit < SYNC_FRAME_ITEMS && atEdge[0].items.length === fit && atEdge[0].json.length <= SYNC_FRAME_BYTES + 2 && atEdge[1].items.length === SYNC_FRAME_ITEMS - fit, `${edgeLen} x ${SYNC_FRAME_ITEMS}: first ${atEdge[0].items.length}, json ${atEdge[0].json.length}`)
  // an item past the item cap is clipped before it is chunked: the server
  // would clip it the same way on arrival, and unclipped it made a frame
  // the server refuses and the plugin replays forever
  const huge = big(9, 3000)
  const hugeBefore = JSON.stringify(huge)
  const clipped = chunkedFrames([tiny(1), huge, tiny(2)], SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES)
  const fitted = clipped.flatMap((c) => c.items).find((it) => it.data.id === "b9")
  check("frames: an item past the item cap is clipped to it, flagged, and its source left alone", fitted !== huge && fitted._oshTruncated === true && JSON.stringify(fitted).length <= MAX_ITEM_JSON && fitted.data.text.endsWith("[openshare: field truncated for share]") && JSON.stringify(huge) === hugeBefore, `${JSON.stringify(fitted).length} chars, source ${hugeBefore.length}`)
  check("frames: with every item within the cap no chunk can pass the byte budget", clipped.every((c) => c.json.length <= room), clipped.map((c) => c.json.length).join("/"))
  check("frames: a chunk with the envelope room never crosses it", [...byCount, ...byBytes, ...atEdge].every((c) => c.items.length === 1 || c.json.length <= room))
  // two items of exactly half the budget: their items alone fit one
  // chunk, the separator between them does not
  const halfBase = { type: "message", data: { id: "h0", text: "" } }
  const half = { ...halfBase, data: { ...halfBase.data, text: "w".repeat(SYNC_FRAME_BYTES / 2 - JSON.stringify(halfBase).length) } }
  const halves = chunkedFrames([{ ...half, data: { ...half.data, id: "h1" } }, { ...half, data: { ...half.data, id: "h2" } }], SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES)
  check("frames: the separator counts against the byte budget", JSON.stringify(half).length === SYNC_FRAME_BYTES / 2 && halves.length === 2, `${JSON.stringify(half).length} each, ${halves.length} chunks`)
  check("frames: each chunk's prebuilt JSON is exactly its items", [...byCount, ...byBytes, ...clipped].every((c) => JSON.stringify(c.items) === c.json))
  check("frames: nothing in, nothing out", chunkedFrames([], SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES).length === 0)
} catch (e) {
  console.log("FAIL sync-frames block:", String(e.message || e))
  failures.push("sync-frames: block crashed")
}

// fit-item: the plugin's port of the servers' item cap (tools/fit-item.mjs,
// what the worker and the Bun server import). The plugin clips BEFORE
// sending, so the stored result is the same only if both clip alike.
try {
  const { fitItem: pluginFit, fitWithJson, MAX_ITEM_JSON } = await import(pathToFileURL(join(here(".."), "dist", "fit-item.js")).href)
  const { fitItem: serverFit } = await import(pathToFileURL(join(here(".."), "..", "tools", "fit-item.mjs")).href)
  const check = (name, cond, detail) => {
    console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond || detail === undefined ? "" : ` :: ${detail}`}`)
    if (!cond) failures.push(name)
  }
  const nested = {
    type: "message",
    sessionID: "ses_fit",
    data: {
      id: "msg_fit",
      content: [{ type: "tool", state: { input: { path: "C:\\long\\path\\file.ts", cmd: "c".repeat(5000) }, output: "o".repeat(9000), metadata: { note: "n".repeat(2500) } } }, { type: "text", text: "t".repeat(1200) }],
      summary: "s".repeat(1100),
    },
  }
  const nestedBefore = JSON.stringify(nested)
  // the same item at caps that need one clip, several rounds, and a stub
  const same = [nested, { type: "message", data: { id: "m" } }, { type: "prefs", data: { a: "x".repeat(4000), b: ["y".repeat(3000), { c: "z".repeat(2000) }] } }]
    .flatMap((f) => [MAX_ITEM_JSON, 9000, 3000, 60].map((cap) => JSON.stringify(pluginFit(f, cap)) === JSON.stringify(serverFit(f, cap)) || `cap ${cap}`))
    .filter((x) => x !== true)
  check("fit: the plugin clips an item exactly as the servers do, at every cap", same.length === 0, same.join(", "))
  check("fit: an item that fits is returned untouched", pluginFit(nested) === nested && fitWithJson(nested).item === nested)
  check("fit: the longest strings go first and the item is flagged", pluginFit(nested, 9000)._oshTruncated === true && JSON.stringify(pluginFit(nested, 9000)).length <= 9000)
  check("fit: a structure that cannot fit becomes the stub", pluginFit({ type: "message", data: { id: "m", ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "v"])) } }, 60)._oshDropped === "oversize")
  check("fit: the source item is never mutated", JSON.stringify(nested) === nestedBefore)
  check("fit: an item that fits serializes once, and its JSON is the wire form", fitWithJson(nested).json === nestedBefore)
} catch (e) {
  console.log("FAIL fit-item block:", String(e.message || e))
  failures.push("fit-item: block crashed")
}

if (checks === 0) failures.push("no checks ran")
if (failures.length) {
  console.error(`\n${failures.length} failure(s) — suite FAILED`)
  process.exit(1)
}
console.log(`\nall ${checks} checks passed`)
process.exit(0)
