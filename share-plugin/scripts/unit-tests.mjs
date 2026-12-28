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
//   - request-store: the version cap's eviction order and stamp preservation
// Env vars are set and restored around the config block and XDG is
// redirected there (dist/config.js reads the settings home on load).

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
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

  // a walk reports whether it reached the end: only then may anything be
  // dropped as "no longer on the host"
  const okEnd = r1.complete === true
  console.log(`${okEnd ? "PASS" : "FAIL"} backfill-walk: a walk that reached the last page reports complete`)
  if (!okEnd) failures.push("backfill-walk: complete at the end")
  const broken = await run({ fetchPage: async () => ({ error: "unavailable" }) }, false)
  const okBroken = broken.messages.length === 0 && !broken.truncated && broken.complete === false
  console.log(`${okBroken ? "PASS" : "FAIL"} backfill-walk: a host that answers nothing readable is not complete (fetched=${broken.messages.length} complete=${broken.complete})`)
  if (!okBroken) failures.push("backfill-walk: unreadable host is not complete")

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
  const base = { url: "http://s", status: "live", watched: false, viewers: 0, busy: false, working: 0, intervalMs: 240000, lastFlushAt: 1000, queued: false, pending: 0, pace: 1, hintMs: null, paused: false, parkUntil: null, park: null, socket: "ws", error: null, frozen: false, gov: null }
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
  check("lines: idle sync line names the interval and the last sync", quiet.some((l) => l === "up to date - synced 4s ago - the next change syncs within 4m"), JSON.stringify(quiet))
  check("sync line: nothing waiting means nothing scheduled, whatever runs", syncLine({ ...base, busy: true }, 5000) === "up to date - synced 4s ago - the next change syncs within 4m" && syncLine({ ...base, lastFlushAt: 0 }, 5000) === "up to date - never synced - the next change syncs within 4m", syncLine({ ...base, busy: true }, 5000))
  check("lines: running subagents are named, none are not", lines({ ...base, working: 2 }).includes("working: 2 subagents") && lines({ ...base, working: 1 }).includes("working: 1 subagent") && !quiet.some((l) => /subagent/.test(l)), JSON.stringify(lines({ ...base, working: 2 })))
  const firstDue = lines({ ...base, intervalMs: 10000, queued: true, lastFlushAt: 0 }, 5000)
  check("lines: a share that never flushed and holds changes is due now", firstDue.includes("syncing now - every 10s"), JSON.stringify(firstDue))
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
  check("chip: no state explains itself; several servers get a label each", chipLines(undefined, 0)[0].text.startsWith("no sync info yet") && chipLines(state([{ ...base, url: "http://a.example" }, { ...base, url: "http://b.example" }]), 5000).map((l) => l.text).join("|").includes("a.example|up to date - synced 4s ago - the next change syncs within 4m|b.example|"), JSON.stringify(chipLines(state([{ ...base, url: "http://a.example" }, { ...base, url: "http://b.example" }]), 5000)))

  // the usage view: what the day's rows went to and which flush asked for
  // them, largest first, zeros left out, the server's names in plain words
  const usage = lines({ ...base, gov: { ...gov, kinds: { content: 900, sealed: 200, index: 80, control: 20, payloads: 0 }, triggers: { sync: 1100, turn: 120, upkeep: 40 } } })
  check("lines: the usage view names the row classes and the flushes, largest first", usage.includes("rows: content 900 · sealed history 200 · index 80 · control 20") && usage.includes("by: sync 1,100 · turn end 120 · upkeep 40"), JSON.stringify(usage))
  check("lines: no usage lines without the numbers, and none for all-zero counts", !lines({ ...base, gov }).some((l) => /^(rows|by): /.test(l)) && !lines({ ...base, gov: { ...gov, kinds: { content: 0 }, triggers: {} } }).some((l) => /^(rows|by): /.test(l)), JSON.stringify(lines({ ...base, gov })))
  {
    const { GOV_HELP } = await import(pathToFileURL(join(here(".."), "dist", "sync-state.js")).href)
    const help = GOV_HELP({ ...gov, kinds: { content: 900 }, triggers: { sync: 900 } })
    check("help: the budget page says a sync is one row and lists the usage", /one stored row per sync that changed something/.test(help) && !/per changed item per sync/.test(help) && help.includes("- Today's rows went to: content 900.") && help.includes("- ...asked for by: sync 900."), help)
  }
  {
    const { bindingsOf } = await import(pathToFileURL(join(here(".."), "dist", "share-flow.js")).href)
    const info = (owner) => ({ id: "ses_fork", metadata: { openshare: { v: 2, enabled: true, ...(owner ? { owner } : {}), servers: { "https://s.example": { id: "abc", secret: "s", rev: 2 } } } } })
    check("bindings: a record another session wrote is no binding of this one", bindingsOf(info("ses_source")).length === 0, JSON.stringify(bindingsOf(info("ses_source"))))
    check("bindings: a record with no owner, or this session as owner, is", bindingsOf(info()).length === 1 && bindingsOf(info("ses_fork")).length === 1, "own record")
  }
  const summaryCfg = { syncMode: "live", debounceMs: 10000, unwatchedDebounceMs: 240000, hints: true }
  check("summary: watched with a stretched pace", syncSummary({ ...base, watched: true, viewers: 1, pace: 2 }, summaryCfg) === "watched · 1 viewer · up to date · every 4m · stretched ×2.0", syncSummary({ ...base, watched: true, viewers: 1, pace: 2 }, summaryCfg))
  check("summary: changes waiting count down to the flush that carries them", syncSummary({ ...base, watched: true, viewers: 1, intervalMs: 10000, queued: true, lastFlushAt: 12000 }, summaryCfg, 15000) === "watched · 1 viewer · next sync in 7s · every 10s", syncSummary({ ...base, watched: true, viewers: 1, intervalMs: 10000, queued: true, lastFlushAt: 12000 }, summaryCfg, 15000))
  check("summary: a hold-back while it lasts, nothing once expired", syncSummary({ ...base, parkUntil: T0 + 1000, park: "fair" }, summaryCfg, T0).endsWith("· over its row share") && syncSummary({ ...base, parkUntil: T0 - 1000, park: "fair" }, summaryCfg, T0) === "unwatched · up to date · every 4m")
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

// --- wire: what a v1 host posts to its model provider -----------------------
// The request record is built from the posted body, scanned rather than
// parsed: a conversation member can hold tens of MB of image data and must
// cost nothing to skip.
try {
  const { scanWireRequest, normalizeWireTools, toolFormatOf } = await import(pathToFileURL(join(here(".."), "dist", "wire-request.js")).href)
  const { installWireCapture, onWireRequest } = await import(pathToFileURL(join(here(".."), "dist", "wire-capture.js")).href)
  const check = (label, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} wire: ${label}${ok || !detail ? "" : `: ${detail}`}`)
    if (!ok) failures.push(`wire: ${label}`)
  }

  const ANTHROPIC_TOOLS = [
    { name: "bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } } } },
    { name: "read", description: "Read a file", input_schema: { type: "object", properties: {} } },
  ]
  const OPENAI_TOOLS = [{ type: "function", function: { name: "bash", description: "Run a command", parameters: { type: "object" } } }]
  const GOOGLE_TOOLS = [{ functionDeclarations: [{ name: "bash", description: "Run a command", parameters: { type: "object" } }] }]
  const SYSTEM = "You are a coding agent.\n<env>Working directory: /repo</env>"
  const image = "A".repeat(3_000_000)
  const anthropic = JSON.stringify({
    model: "claude-x",
    max_tokens: 8000,
    temperature: 0.7,
    system: [{ type: "text", text: SYSTEM }, { type: "text", text: "Be brief." }],
    tools: ANTHROPIC_TOOLS,
    messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: image } }, { type: "text", text: "look" }] }],
  })
  const openai = JSON.stringify({
    model: "gpt-x",
    messages: [
      { role: "system", content: SYSTEM },
      { role: "system", content: [{ type: "text", text: "Be brief." }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } }, { type: "text", text: "look" }] },
    ],
    tools: OPENAI_TOOLS,
    reasoning_effort: "high",
    max_completion_tokens: 9000,
    stream: true,
  })
  const google = JSON.stringify({
    systemInstruction: { parts: [{ text: SYSTEM }] },
    tools: GOOGLE_TOOLS,
    generationConfig: { temperature: 0.2, maxOutputTokens: 4096 },
    contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: image } }] }],
  })

  const a = scanWireRequest(anthropic)
  check("anthropic: the tool list is exactly as posted", JSON.stringify(a.tools) === JSON.stringify(ANTHROPIC_TOOLS) && a.toolFormat === "anthropic")
  check("anthropic: system text blocks join, parameters and model are as posted", a.system === `${SYSTEM}\nBe brief.` && a.params.max_tokens === 8000 && a.params.temperature === 0.7 && a.model === "claude-x" && !("system" in a.params) && !("messages" in a.params), JSON.stringify(Object.keys(a.params)))

  const o = scanWireRequest(openai)
  check("openai: leading system messages are the prompt", o.system === `${SYSTEM}\nBe brief.` && o.toolFormat === "openai" && o.params.reasoning_effort === "high" && o.params.max_completion_tokens === 9000 && o.model === "gpt-x", JSON.stringify({ system: o.system?.slice(0, 40), params: Object.keys(o.params) }))

  const g = scanWireRequest(google)
  check("google: systemInstruction is the prompt", g.system === SYSTEM && g.toolFormat === "google" && g.params.generationConfig.maxOutputTokens === 4096)

  const none = scanWireRequest(JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }))
  check("a request without tools or system carries neither", none && none.tools === undefined && none.system === undefined && none.toolFormat === "unknown")
  check("a body that is not an object answers undefined", scanWireRequest("[]") === undefined && scanWireRequest("not json") === undefined && scanWireRequest("") === undefined)

  const weird = scanWireRequest('{"model":"m","messages":[{"role":"user","content":"a } [ \\" quote"}],"temperature":1}')
  check("brackets and escaped quotes inside the conversation do not derail the scan", weird?.params.temperature === 1 && weird.model === "m", JSON.stringify(weird))

  // the OpenAI Responses API: OAuth posts the prompt as top-level
  // `instructions`, everyone else as the conversation's leading
  // system/developer messages inside `input`
  const RESP_TOOLS = [{ type: "function", name: "bash", description: "Run a command", parameters: { type: "object" } }]
  const oauth = scanWireRequest(JSON.stringify({ model: "gpt-x", instructions: SYSTEM, input: [{ role: "user", content: "look" }], tools: RESP_TOOLS, reasoning: { effort: "high" }, stream: true }))
  check("responses (oauth): `instructions` is the prompt, not a parameter", oauth?.system === SYSTEM && oauth.params.reasoning?.effort === "high" && !("instructions" in oauth.params) && !("input" in oauth.params) && oauth.toolFormat === "openai-responses" && oauth.tools?.length === 1, JSON.stringify(Object.keys(oauth?.params ?? {})))
  const resp = scanWireRequest(JSON.stringify({ model: "gpt-x", input: [{ role: "developer", content: SYSTEM }, { role: "system", content: [{ type: "input_text", text: "Be brief." }] }, { role: "user", content: [{ type: "input_text", text: "look" }] }], tools: RESP_TOOLS }))
  check("responses: leading system/developer messages of `input` are the prompt", resp?.system === `${SYSTEM}\nBe brief.` && !("input" in resp.params), JSON.stringify({ system: resp?.system?.slice(-20), keys: Object.keys(resp?.params ?? {}) }))

  const norm = (list) => normalizeWireTools(list)
  const na = norm(ANTHROPIC_TOOLS)
  const no = norm(OPENAI_TOOLS)
  const ng = norm(GOOGLE_TOOLS)
  check(
    "tools read the same whatever the spelling",
    na.length === 2 && na[0].name === "bash" && na[0].description === "Run a command" && na[0].input.type === "object" &&
      no.length === 1 && no[0].name === "bash" && no[0].description === "Run a command" && no[0].input.type === "object" &&
      ng.length === 1 && ng[0].name === "bash" && ng[0].input.type === "object" && norm(undefined).length === 0 && toolFormatOf([]) === "unknown",
    JSON.stringify({ na, no, ng }),
  )

  // the scan must not pay for the conversation: 3 MB of image data skipped
  // in a small fraction of the time a full parse of it takes
  scanWireRequest(openai)
  JSON.parse(openai)
  const t0 = performance.now()
  for (let i = 0; i < 20; i++) scanWireRequest(openai)
  const scanMs = (performance.now() - t0) / 20
  const t1 = performance.now()
  for (let i = 0; i < 20; i++) JSON.parse(openai)
  const parseMs = (performance.now() - t1) / 20
  // an absolute budget, not a ratio against JSON.parse: on a loaded runner
// the two race and a correct scanner reads as slow
check("scanning a 3 MB body stays well under a frame budget", scanMs < 60, `scan ${scanMs.toFixed(3)} ms vs parse ${parseMs.toFixed(3)} ms`)

  // the fetch wrapper: a marked request is read and the marker never
  // leaves; everything else is passed through untouched
  const realFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), headers: init?.headers, body: init?.body })
    return new Response("ok")
  }
  const got = []
  // a second engine in the same process gets its own share of the bodies
  const got2 = []
  onWireRequest((marker, body) => got.push({ marker, body }))
  installWireCapture()
  installWireCapture()
  const body = JSON.stringify({ model: "m", tools: OPENAI_TOOLS, messages: [] })
  try {
    await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer k", "X-OpenShare-Request": "abc123" }, body })
    await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: new Headers({ "content-type": "application/json", "x-openshare-request": "hdr456" }), body })
    await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: [["content-type", "application/json"], ["X-Openshare-Request", "arr789"]], body })
    await globalThis.fetch("https://openshare.test/api/share/x/sync", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    await globalThis.fetch("https://provider.test/other")
    const detach2 = onWireRequest((marker) => got2.push(marker))
    await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: { "x-openshare-request": "second" }, body })
    // a Request object carries its own body: the marker is still removed from what goes out, and nothing is read
    await globalThis.fetch(new Request("https://provider.test/v1/messages", { method: "POST", headers: { "x-openshare-request": "req1" }, body }), { headers: { "x-openshare-request": "req2" } })
    // the bodies are handed over just after each request starts
    await new Promise((r) => setTimeout(r, 30))
    detach2()
    // nothing reaches an engine that is gone
    await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: { "x-openshare-request": "third" }, body })
    await new Promise((r) => setTimeout(r, 30))
  } finally {
    globalThis.fetch = realFetch
    onWireRequest(undefined)
  }
  const headerValue = (h) => (h instanceof Headers ? h.get("x-openshare-request") ?? undefined : Array.isArray(h) ? (h.find((e) => e[0].toLowerCase() === "x-openshare-request") ?? [])[1] : Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === "x-openshare-request")?.[1])
  check("a marked request reaches the provider without the marker, its other headers intact", seen.slice(0, 3).every((s) => headerValue(s.headers) === undefined) && seen[0].headers.authorization === "Bearer k" && seen[0].headers["content-type"] === "application/json" && seen[1].headers.get("content-type") === "application/json" && seen[2].headers.length === 1, JSON.stringify(seen.slice(0, 3).map((s) => s.headers)))
  check("each marker hands its body to every engine once", got.length === 5 && got.map((x) => x.marker).join(",") === "abc123,hdr456,arr789,second,third" && got.every((x) => x.body === body), JSON.stringify(got.map((x) => x.marker)))
  check("an unmarked request is passed through untouched and never read", seen.length === 8 && seen[3].headers["content-type"] === "application/json" && seen[4].headers === undefined)
  check("a second engine in the same process receives the same bodies, and only while attached", got2.join(",") === "abc123,hdr456,arr789,second", JSON.stringify(got2))
  check("a Request object goes out without the marker and nothing of it is read", headerValue(seen[6].headers) === undefined && Object.keys(seen[6].headers).length === 0 && !got.some((x) => x.marker.startsWith("req")), JSON.stringify(seen[6].headers))
} catch (e) {
  console.log("FAIL wire block:", String(e.stack || e.message || e))
  failures.push("wire: block crashed")
}

// --- attachments: payloads moved out of an oversized message ---------------
// A message past the item cap ships its pictures as items of their own and
// keeps `media:<sha256>` references; under the cap nothing changes.
try {
  const { extractAttachments, refHashes, ATTACHMENT_MAX_B64 } = await import(pathToFileURL(join(here(".."), "dist", "attachments.js")).href)
  const { MAX_ITEM_JSON } = await import(pathToFileURL(join(here(".."), "dist", "fit-item.js")).href)
  const { normalizeV1Message } = await import(pathToFileURL(join(here(".."), "dist", "contract.js")).href)
  const { createHash } = await import("node:crypto")
  const check = (label, ok, detail) => {
    console.log(`${ok ? "PASS" : "FAIL"} atts: ${label}${ok || !detail ? "" : `: ${detail}`}`)
    if (!ok) failures.push(`atts: ${label}`)
  }
  const sha = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")
  const b64 = (text) => Buffer.from(text, "utf8").toString("base64")
  const file = (name, text) => ({ data: b64(text), mime: "image/png", source: { type: "inline" }, name })
  /** a text long enough to count as a payload (tiny strings stay inline) */
  const body = (tag) => `${tag}:`.padEnd(200, "x")
  const user = (files, text = "look at these") => ({ type: "message", sessionID: "ses_1", data: { id: "msg_1", type: "user", time: { created: 1 }, text, files } })

  // under the cap: the very same object, nothing to send beside it
  const small = user([file("a.png", body("a"))])
  const same = extractAttachments(small)
  check("a message under the item cap is sent as it is", same.item === small && same.attachments.length === 0)

  // ten screenshots: every one becomes an item, the message keeps references
  const shots = Array.from({ length: 10 }, (_, i) => file(`shot-${i + 1}.png`, `picture ${i}:`.padEnd(180_000, "p")))
  const ten = user(shots)
  const before = JSON.stringify(ten)
  const moved = extractAttachments(ten)
  const refUris = moved.item.data.files.map((f) => f.uri)
  check("ten screenshots become ten attachment items ahead of a small message", moved.attachments.length === 10 && JSON.stringify(moved.item).length < 2_000 && refUris.every((u) => /^media:[0-9a-f]{64}$/.test(u)), JSON.stringify({ items: moved.attachments.length, size: JSON.stringify(moved.item).length }))
  check("a reference names its item's content hash, mime and size", moved.attachments.every((a, i) => moved.item.data.files[i].uri === `media:${a.data.hash}` && a.data.mime === "image/png" && a.data.name === `shot-${i + 1}.png` && a.data.bytes === Buffer.byteLength(`picture ${i}:`.padEnd(180_000, "p")) && a.type === "attachment" && a.sessionID === "ses_1" && a.data.id === `att_${a.data.hash}`))
  check("the hash is the sha256 of the bytes, and the bytes round-trip", moved.attachments.every((a, i) => a.data.hash === sha(`picture ${i}:`.padEnd(180_000, "p")) && Buffer.from(a.data.data, "base64").toString("utf8") === `picture ${i}:`.padEnd(180_000, "p")))
  check("the source message is never mutated", JSON.stringify(ten) === before)
  check("the references of an item list its hashes", JSON.stringify(refHashes(moved.item)) === JSON.stringify(moved.attachments.map((a) => a.data.hash)))

  // the same picture twice: one item, two references
  const twice = extractAttachments(user([file("one.png", body("same")), file("two.png", body("same")), file("three.png", body("other")), ...Array.from({ length: 8 }, (_, i) => file(`f${i}.png`, body(`filler ${i}`).padEnd(180_000, "q")))]))
  check("a picture sent twice is one item", twice.attachments.length === 10 && twice.item.data.files[0].uri === twice.item.data.files[1].uri, `${twice.attachments.length}`)

  // a text file is kept, a PDF stays a placeholder, a huge picture is left out
  const PDF = "%PDF-1.4" + ".".repeat(200)
  const mixed = extractAttachments(
    user([
      { data: b64(body("notes")), mime: "text/plain", source: { type: "inline" }, name: "notes.txt" },
      { data: b64(PDF), mime: "application/pdf", source: { type: "inline" }, name: "paper.pdf" },
      { data: "A".repeat(ATTACHMENT_MAX_B64 + 10), mime: "image/png", source: { type: "inline" }, name: "huge.png" },
      { data: b64(body("{a:1}")), mime: "application/vnd.api+json", source: { type: "inline" }, name: "api.json" },
    ]),
  )
  const kinds = mixed.item.data.files.map((f) => (f.uri ? "ref" : f.omitted))
  check("text is kept, a PDF and an oversized picture are noted and not sent", JSON.stringify(kinds) === JSON.stringify(["ref", "not-included", "over-limit", "ref"]) && mixed.attachments.map((a) => a.data.mime).join(",") === "text/plain,application/vnd.api+json" && mixed.item.data.files[1].bytes === Buffer.byteLength(PDF), JSON.stringify(kinds))

  // a v1 read result: the pictures are in state.attachments
  const READ = "read:" + "PNGDATA".repeat(75_000) // ~525 KB, three of them past the cap
  const read = {
    type: "message",
    sessionID: "ses_1",
    data: {
      id: "msg_2",
      type: "assistant",
      content: [
        {
          type: "tool",
          id: "prt_1",
          name: "read",
          state: { status: "completed", input: { filePath: "/repo/a.png" }, content: [{ type: "text", text: "Image read successfully" }], attachments: ["a.png", "a-copy.png", "c.png"].map((name, i) => ({ type: "file", mime: "image/png", url: `data:image/png;base64,${b64(i === 2 ? READ + "!" : READ)}`, filename: name })) },
        },
      ],
    },
  }
  const readMoved = extractAttachments(read)
  const readAtts = readMoved.item.data.content[0].state.attachments
  check("pictures a tool read move out the same way", readMoved.attachments.length === 2 && readAtts[0].url === `media:${sha(READ)}` && readAtts[1].url === readAtts[0].url && readAtts[2].url === `media:${sha(READ + "!")}` && readAtts.every((a) => a.filename && a.type === "file" && a.mime === "image/png"), JSON.stringify(readMoved.attachments.map((a) => a.data.name)))

  // a v2 file content block
  const JPG = "JPG".repeat(200_000) // ~600 KB each, three of them past the cap
  const v2 = {
    type: "message",
    sessionID: "ses_1",
    data: { id: "msg_3", type: "assistant", content: [{ type: "tool", id: "prt_2", name: "read", state: { status: "completed", input: {}, content: [...["b.jpg", "c.jpg", "d.jpg"].map((name, i) => ({ type: "file", uri: `data:image/jpeg;base64,${b64(JPG + "!".repeat(i + 1))}`, mime: "image/jpeg", name })), { type: "text", text: "read" }] } }] },
  }
  const v2Moved = extractAttachments(v2)
  const blocks = v2Moved.item.data.content[0].state.content
  check("a v2 file block keeps its reference in the same field", v2Moved.attachments.length === 3 && v2Moved.attachments.every((a, i) => a.data.mime === "image/jpeg" && a.data.name === `${"bcd"[i]}.jpg` && blocks[i].uri === `media:${a.data.hash}`) && blocks[3].type === "text", JSON.stringify(blocks.map((b) => b.type)))

  // a data URL that is not base64: decoded, then stored as base64
  const plain = extractAttachments(user([{ data: "", url: "data:text/plain;charset=utf-8,hello%20world%0A", mime: "text/plain", source: { type: "uri", uri: "data:text/plain;charset=utf-8,hello%20world%0A" }, name: "note.txt" }, ...Array.from({ length: 8 }, (_, i) => file(`f${i}.png`, `filler ${i}:`.padEnd(180_000, "q")))]))
  const note = plain.attachments.find((a) => a.data.mime === "text/plain")
  check("a percent-encoded data URL is stored decoded", !!note && Buffer.from(note.data.data, "base64").toString("utf8") === "hello world\n" && note.data.hash === sha("hello world\n"))

  // the plugin's v1 normalizer carries a read result's files
  const normalized = normalizeV1Message({ id: "msg_9", sessionID: "ses_1", role: "assistant", time: { created: 2 } }, [
    { id: "prt_9", type: "tool", callID: "c1", name: "read", state: { status: "completed", input: { filePath: "/repo/a.png" }, output: "Image read successfully", attachments: [{ type: "file", mime: "image/png", url: "data:image/png;base64,iVBORw0KGgo=" }] }, time: { start: 1, end: 2 } },
  ])
  const normTool = normalized.message.content.find((c) => c.type === "tool")
  check("a v1 read result's picture survives the v1 -> v2 conversion", JSON.stringify(normTool.state.attachments) === JSON.stringify([{ type: "file", mime: "image/png", url: "data:image/png;base64,iVBORw0KGgo=" }]) && normTool.state.content[0].text === "Image read successfully", JSON.stringify(normTool.state))

  // nothing else moves: other item types and tombstones are left alone
  const other = { type: "session", sessionID: "ses_1", data: { id: "ses_1", x: "A".repeat(MAX_ITEM_JSON + 10) } }
  const gone = { type: "message", del: true, sessionID: "ses_1", data: { id: "msg_x" } }
  check("other items and tombstones are never touched", extractAttachments(other).item === other && extractAttachments(gone).item === gone)

  // a server that cannot resolve references gets the message WITHOUT the
  // payloads that overflowed it: whole, never half a picture
  const { stripAttachments } = await import(pathToFileURL(join(here(".."), "dist", "attachments.js")).href)
  const checkStrip = (label, ok2, detail) => {
    console.log(`${ok2 ? "PASS" : "FAIL"} atts: ${label}${ok2 || !detail ? "" : `: ${detail}`}`)
    if (!ok2) failures.push(`atts: ${label}`)
  }
  const BIG = "B".repeat(1_600_000)
  const over = { type: "message", sessionID: "ses_1", data: { id: "msg_big", type: "assistant", content: [
    { type: "tool", id: "p1", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "Image read successfully" }], attachments: [{ type: "file", mime: "image/png", url: `data:image/png;base64,${BIG}`, filename: "a.png" }] } },
    { type: "text", text: "done" },
  ] } }
  const overBefore = JSON.stringify(over)
  const stripped = stripAttachments(over)
  const stripTool = stripped.data.content[0]
  checkStrip("an oversized message for an older server loses its payloads whole, and keeps its text and tool calls", stripped !== over && stripTool.state.attachments === undefined && stripTool.state.content[0].text === "Image read successfully" && /omitted/.test(stripTool.state.content[1].text) && stripped.data.content[1].text === "done" && JSON.stringify(stripped).length < 2000, `${JSON.stringify(stripped).length} chars`)
  checkStrip("the source message is never mutated by the strip", JSON.stringify(over) === overBefore)
  const overPrompt = { type: "message", sessionID: "ses_1", data: { id: "msg_big_u", type: "user", time: { created: 1 }, text: "ten shots", files: shots.map((f, i) => ({ ...f, data: BIG })) } }
  const strippedPrompt = stripAttachments(overPrompt)
  checkStrip("a prompt's own files become cards by name", strippedPrompt.data.files.length === 10 && strippedPrompt.data.files.every((f, i) => f.name === `shot-${i + 1}.png` && f.data === undefined && f.mime === "application/octet-stream" && f.omitted === "too-large") && strippedPrompt.data.text === "ten shots")
  checkStrip("a message under the cap, or one without payloads to take, is returned as it is", stripAttachments(small) === small && stripAttachments(other) === other)

  // a payload larger than the item cap rides its own frames UNCLIPPED: the
  // chunker fits ordinary items to the cap, a payload is bounded by its own
  const { chunkedFrames } = await import(pathToFileURL(join(here(".."), "dist", "sync-frames.js")).href)
  const { ATT_FRAME_BYTES, ATT_FRAME_ITEMS } = await import(pathToFileURL(join(here(".."), "dist", "attachments.js")).href)
  const payloadBig = { ...moved.attachments[0], data: { ...moved.attachments[0].data, data: "A".repeat(1_600_000) } }
  const frames = chunkedFrames([payloadBig, moved.item, { type: "message", sessionID: "ses_1", data: { id: "m9" } }], ATT_FRAME_ITEMS, ATT_FRAME_BYTES)
  check("a payload past the item cap is sent whole, in a frame of its own budget", frames.length === 1 && frames[0].items[0] === payloadBig && frames[0].json.includes(payloadBig.data.data) && frames[0].json.length <= ATT_FRAME_BYTES + 2 && JSON.parse(frames[0].json)[2].data.id === "m9", `${frames.length} frames, ${frames[0]?.json.length} chars`)
  const hashN = (n) => n.toString(16).padStart(64, "0")
  const manyFrames = chunkedFrames(Array.from({ length: 6 }, (_, i) => ({ ...payloadBig, data: { ...payloadBig.data, hash: hashN(i), data: (i % 2 ? "A" : "B").repeat(1_600_000) } })), ATT_FRAME_ITEMS, ATT_FRAME_BYTES)
  check("payloads pack into frames by the byte budget, four big ones to a frame", manyFrames.length === 2 && manyFrames[0].items.length === 4 && manyFrames[1].items.length === 2, manyFrames.map((f) => f.items.length).join("+"))

  // the frames one server takes for a set of items: payloads as items
  // ahead of their message for one that resolves references, the message
  // with those payloads left out for any other
  const { attachmentChunks, withoutKnown } = await import(pathToFileURL(join(here(".."), "dist", "sync-frames.js")).href)
  const BIGPIC = (tag) => b64(`${tag}:`.padEnd(700_000, "x"))
  const bigMsg = { type: "message", sessionID: "ses_1", data: { id: "msg_shots", type: "user", time: { created: 1 }, text: "three big screenshots", files: ["a", "b", "c"].map((t) => ({ data: BIGPIC(t), mime: "image/png", source: { type: "inline" }, name: `${t}.png` })) } }
  const bigHashes = ["a", "b", "c"].map((t) => sha(`${t}:`.padEnd(700_000, "x")))
  const withRefs = attachmentChunks([bigMsg, small], true)
  const refItems = withRefs.flatMap((f) => f.items)
  const attIdx = refItems.map((it, i) => (it?.type === "attachment" ? i : -1)).filter((i) => i >= 0)
  const msgIdx = refItems.findIndex((it) => it?.type === "message" && it?.data?.id === "msg_shots")
  check("a server that resolves references gets the payloads as items ahead of the message, which keeps references", attIdx.length === 3 && Math.max(...attIdx) < msgIdx && attIdx.map((i) => refItems[i]?.data?.hash).join() === bigHashes.join() && refItems[msgIdx].data.files.map((f) => f.uri).join() === bigHashes.map((h) => `media:${h}`).join() && JSON.stringify(refItems[msgIdx]).length < 2000 && withRefs.every((f) => f.json.length <= ATT_FRAME_BYTES + 2) && refItems.at(-1) === small, `${attIdx.length} payloads, message ${JSON.stringify(refItems[msgIdx]).length} chars, ${withRefs.length} frames`)
  const shapes = attachmentChunks([bigMsg], true)
  const known = withoutKnown(new Set([bigHashes[1]]), shapes).flatMap((f) => f.items)
  check("a payload the server already holds is left out; the message still references it", known.filter((it) => it?.type === "attachment").length === 2 && !known.some((it) => it?.data?.hash === bigHashes[1]) && known.at(-1).data.files[1].uri === `media:${bigHashes[1]}`)
  const fresh = withoutKnown(new Set(), shapes).flatMap((f) => f.items)
  check("what one server already holds is settled per server: a second one still gets every payload", fresh.filter((it) => it?.type === "attachment").length === 3 && JSON.parse(shapes[0].json).length === 4, `${fresh.length} items`)
  const plainChunks = attachmentChunks([bigMsg], false).flatMap((f) => f.items)
  const plainMsg = plainChunks[0]
  check("any other server gets the message with the payloads left out whole", !plainChunks.some((it) => it?.type === "attachment") && plainMsg.data.files.length === 3 && plainMsg.data.files.every((f) => f.data === undefined && f.omitted === "too-large") && JSON.stringify(plainChunks).length < 2000, `${JSON.stringify(plainChunks).length} chars`)
  check("items under the cap travel as they are, whatever the server", attachmentChunks([small], true)[0].items[0] === small && attachmentChunks([small], false)[0].items[0] === small && attachmentChunks([], true).length === 0)

  // how a stored payload is served (tools/attachment-type.mjs): by what
  // its bytes are, never by the mime it claims
  const { attachmentType } = await import(pathToFileURL(join(here("../.."), "tools", "attachment-type.mjs")).href)
  const bytes = (text) => new TextEncoder().encode(text)
  check("a picture is typed by its signature, a plain XML or text file by its content, anything else is a download", attachmentType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])) === "image/png" && attachmentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])) === "image/jpeg" && attachmentType(bytes("hello world\nsecond line")) === "text/plain; charset=utf-8" && attachmentType(bytes("<?xml version=\"1.0\"?><rss><channel/></rss>")) === "text/plain; charset=utf-8", "")
  check("an SVG serves as one (under a sandbox), HTML and binaries are downloads", attachmentType(bytes("<?xml version=\"1.0\"?>\n<!-- made -->\n<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>")) === "image/svg+xml" && attachmentType(bytes("<!doctype html><html><script>alert(1)</script></html>")) === null && attachmentType(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0, 0xff, 0xfe, 1, 2, 3])) === null && attachmentType(new Uint8Array(0)) === null)
} catch (e) {
  console.log("FAIL atts block:", String(e.stack || e.message || e))
  failures.push("atts: block crashed")
}

// ---- pictures re-encoded for the share (dist/images.js) ---------------------
// The policy runs against an injected encoder here (Node has no image
// pipeline); the last check runs the real one under Bun.
try {
  const check = (name, cond, detail) => {
    if (cond) console.log(`PASS images: ${name}`)
    else {
      console.log(`FAIL images: ${name}${detail ? ` - ${detail}` : ""}`)
      failures.push(`images: ${name}`)
    }
  }
  const { ImageShrinker, payloadKey, SHRINK_MIN_BYTES, SHRINK_KEEP_UNDER } = await import(pathToFileURL(join(here(".."), "dist", "images.js")).href)
  const { attachmentChunks } = await import(pathToFileURL(join(here(".."), "dist", "sync-frames.js")).href)
  const { createHash } = await import("node:crypto")
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const noise = (n, seed) => {
    let x = seed >>> 0 || 1
    const b = Buffer.alloc(n)
    for (let i = 0; i < n; i++) {
      x = (x * 1664525 + 1013904223) >>> 0
      b[i] = x >>> 24
    }
    return b
  }
  // a picture of `bytes` whose ninth byte tells the fake encoder what to answer:
  // 1 = a third of the size, 2 = nine tenths (not enough gain), 3 = throw
  const pic = (tag, bytes = 300_000) => Buffer.concat([pngSig, Buffer.from([tag]), noise(bytes - 9, tag * 7919 + 13)]).toString("base64")
  const dataUrl = (b64, mime = "image/png") => `data:${mime};base64,${b64}`
  const itemWith = (where, b64) => {
    const data = { id: `m_${where}`, type: "user", time: { created: 1 }, text: "shots" }
    if (where === "url") data.files = [{ name: "a.png", mime: "image/png", url: dataUrl(b64), source: { type: "inline" }, bytes: 300_000 }]
    if (where === "data") data.files = [{ filename: "b.png", mime: "image/png", data: b64, source: { type: "inline" } }]
    if (where === "atts") data.content = [{ type: "tool", id: "t1", state: { status: "completed", attachments: [{ type: "file", mime: "image/jpeg", url: dataUrl(b64), filename: "c.jpg" }] } }]
    if (where === "block") data.content = [{ type: "tool", id: "t2", state: { content: [{ type: "file", mime: "image/png", uri: dataUrl(b64), name: "d.png" }] } }]
    return { type: "message", sessionID: "ses_img", data }
  }
  const plain = { ...itemWith("url", pic(1)), type: "session", data: { id: "ses_img", title: "t" } }
  const bare = new ImageShrinker(undefined, true, undefined)
  check("without an image pipeline nothing is re-encoded", bare.active === false && bare.pending([itemWith("url", pic(1))]).length === 0 && bare.apply([itemWith("url", pic(1))])[0].data.files[0].url === dataUrl(pic(1)))
  check("the switch turns it off with a pipeline present", new ImageShrinker(undefined, false, async () => new Uint8Array(1)).active === false)
  check("a payload's key is the hash of what it travels as", payloadKey(pic(1)) === payloadKey(pic(1)) && payloadKey(pic(1)) !== payloadKey(pic(2)) && payloadKey(pic(1)) === createHash("sha256").update(pic(1)).digest("hex"))
  const calls = []
  const fake = async (raw) => {
    calls.push(raw[8])
    if (raw[8] === 3) throw new Error("encoder failed")
    return raw.subarray(0, Math.floor(raw.length * (raw[8] === 1 ? 0.3 : 0.9)))
  }
  const dir = mkdtempSync(join(tmpdir(), "osh-images-"))
  const sh = new ImageShrinker(dir, true, fake)
  const small = pic(1, SHRINK_MIN_BYTES - 2000)
  const notPicture = noise(400_000, 99).toString("base64")
  const items = [itemWith("url", small), itemWith("data", notPicture), itemWith("atts", pic(1)), itemWith("block", pic(2)), itemWith("url", pic(3)), itemWith("block", pic(1)), itemWith("data", pic(1)), itemWith("url", pic(1))]
  const pending = sh.pending(items)
  check("a picture counts from 250 KB, once per identical payload; other bytes are looked at by their signature later", pending.length === 4 && !pending.some((p) => p.b64 === small) && pending.filter((p) => p.b64 === pic(1)).length === 1, `${pending.length} pending`)
  await sh.ensure(pending)
  check("encoded: the three pictures only; kept when a quarter smaller is saved, the original otherwise and on an error", calls.length === 3 && calls.sort().join() === "1,2,3", `${calls.length} calls`)
  const out = sh.apply(items)
  const expectedSmaller = Buffer.concat([pngSig, Buffer.from([1]), noise(300_000 - 9, 7919 + 13)]).subarray(0, 90_000).toString("base64")
  const kept = (i) => out[i] === items[i]
  check("a frame without a smaller copy anywhere comes back as the very same array", sh.apply([plain]).constructor === Array && bare.apply(items) === items && new ImageShrinker(dir, true, fake).apply([plain, itemWith("url", small)])[0] === plain)
  check("only the pictures with a smaller copy are swapped; the others keep their object", kept(0) && kept(1) && kept(3) && kept(4) && !kept(2) && !kept(5) && !kept(6) && !kept(7), `${out.filter((o, i) => o !== items[i]).length} swapped`)
  check("a prompt's data URL picture becomes a WebP data URL with its size", out[7].data.files[0].url === dataUrl(expectedSmaller, "image/webp") && out[7].data.files[0].mime === "image/webp" && out[7].data.files[0].bytes === 90_000 && out[7].data.files[0].name === "a.png" && out[7].data.files[0].source.type === "inline" && out[0].data.files[0].url === dataUrl(small))
  check("a tool's read picture and a v2 file block follow, and the text of the message stays", out[2].data.content[0].state.attachments[0].url === dataUrl(expectedSmaller, "image/webp") && out[2].data.content[0].state.attachments[0].mime === "image/webp" && out[2].data.content[0].state.attachments[0].filename === "c.jpg" && out[5].data.content[0].state.content[0].uri === dataUrl(expectedSmaller, "image/webp") && out[5].data.content[0].state.content[0].mime === "image/webp" && out[5].data.content[0].state.content[0].name === "d.png" && out[5].data.text === "shots" && items[5].data.content[0].state.content[0].mime === "image/png")
  check("a v1 inline file part follows: its base64, mime and nothing else", out[6].data.files[0].data === expectedSmaller && out[6].data.files[0].mime === "image/webp" && out[6].data.files[0].filename === "b.png" && Object.keys(out[6].data.files[0]).sort().join() === "data,filename,mime,source")
  check("...a picture that would not lose a quarter travels as it was", out[3].data.content[0].state.content[0].uri === dataUrl(pic(2)) && out[3].data.content[0].state.content[0].mime === "image/png")
  check("...one whose encoding failed", out[4].data.files[0].url === dataUrl(pic(3)) && out[4].data.files[0].mime === "image/png")
  check("...and bytes that are not a picture", out[1].data.files[0].data === notPicture && out[1].data.files[0].mime === "image/png")  // through the frame shaper: a picture that shrinks under the item cap
  // stays inline; one still past it ships as the smaller copy, under that
  // copy's hash
  const huge = pic(1, 1_300_000)
  const hugeSmaller = Buffer.concat([pngSig, Buffer.from([1]), noise(1_300_000 - 9, 7919 + 13)]).subarray(0, 390_000)
  const toolWith = (n) => ({ type: "message", sessionID: "ses_img", data: { id: `m_over_${n}`, type: "user", time: { created: 2 }, text: "big", content: [{ type: "tool", id: "t9", state: { attachments: Array.from({ length: n }, (_, i) => ({ type: "file", mime: "image/png", url: dataUrl(huge), filename: `e${i}.png` })) } }] } })
  const shape = (item) => attachmentChunks([item], true, (it) => sh.apply([it])[0]).flatMap((f) => f.items)
  await sh.ensure(sh.pending([toolWith(4)]))
  const inline = shape(toolWith(1))
  check("a message that was over the item cap only because of its picture fits inline once the picture is smaller", inline.length === 1 && inline[0].type === "message" && inline[0].data.content[0].state.attachments[0].url === dataUrl(hugeSmaller.toString("base64"), "image/webp"), `${inline.length} items`)
  const shipped = shape(toolWith(4))
  const atts = shipped.filter((it) => it.type === "attachment")
  const sentBytes = Buffer.from(atts[0]?.data.data ?? "", "base64")
  check("one still past the cap ships its pictures as the smaller copies: one payload however many show it, under that copy's hash", atts.length === 1 && sentBytes.equals(hugeSmaller) && atts[0].data.hash === createHash("sha256").update(sentBytes).digest("hex") && atts[0].data.mime === "image/webp" && shipped.find((it) => it.type === "message").data.content[0].state.attachments.every((a) => a.url === `media:${atts[0].data.hash}`), `${atts.length} payloads, ${sentBytes.length} bytes`)
  const again = new ImageShrinker(dir, true, fake)
  check("the verdicts live on disk: a new run knows them and encodes nothing again", again.pending(items).length === 0 && again.apply([itemWith("atts", pic(1))])[0].data.content[0].state.attachments[0].url === dataUrl(expectedSmaller, "image/webp") && existsSync(join(dir, "images", payloadKey(pic(1)) + ".webp")) && existsSync(join(dir, "images", payloadKey(pic(2)) + ".keep")) && existsSync(join(dir, "images", payloadKey(notPicture) + ".keep")))
  // animation is left alone: an animated PNG (an `acTL` chunk) and an
  // animated WebP (`ANIM`) are never handed to the encoder
  const chunk = (type, data) => Buffer.concat([Buffer.from([data.length >>> 24, (data.length >>> 16) & 255, (data.length >>> 8) & 255, data.length & 255]), Buffer.from(type, "latin1"), data, Buffer.from([1, 2, 3, 4])])
  const riff = (chunks) => Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP", "latin1"), ...chunks])
  const riffChunk = (type, data) => Buffer.concat([Buffer.from(type, "latin1"), Buffer.from([data.length & 255, (data.length >>> 8) & 255, (data.length >>> 16) & 255, (data.length >>> 24) & 255]), data, ...(data.length & 1 ? [Buffer.from([0])] : [])])
  const stillWebp = riff([riffChunk("VP8 ", noise(300_000, 5))])
  const movingWebp = riff([riffChunk("VP8X", Buffer.alloc(10)), riffChunk("ANIM", Buffer.alloc(6)), riffChunk("ANMF", noise(300_000, 6))])
  const movingPng = Buffer.concat([pngSig, chunk("IHDR", Buffer.alloc(13)), chunk("acTL", Buffer.alloc(8)), chunk("IDAT", noise(300_000, 7))])
  const anim = new ImageShrinker(mkdtempSync(join(tmpdir(), "osh-images-")), true, async (raw) => raw.subarray(0, 90_000))
  const animCalls = []
  anim.encode = async (raw) => (animCalls.push(raw.length), raw.subarray(0, 90_000))
  const moving = [itemWith("url", stillWebp.toString("base64")), itemWith("url", movingWebp.toString("base64")), itemWith("url", movingPng.toString("base64"))]
  await anim.ensure(anim.pending(moving))
  check("a still WebP is encoded; an animated WebP and an animated PNG are not", animCalls.length === 1 && animCalls[0] === stillWebp.length, `${animCalls.length} calls`)
  const animOut = anim.apply(moving)
  check("...and only the still one is swapped", animOut[0] !== moving[0] && animOut[1] === moving[1] && animOut[2] === moving[2] && existsSync(join(anim.dir, "images", payloadKey(movingPng.toString("base64")) + ".keep")))
  // a verdict file that is not whole is not trusted, and never throws
  const tornKey = payloadKey(pic(1, 400_000))
  writeFileSync(join(anim.dir, "images", tornKey + ".webp"), Buffer.from([1, 0, 0, 0, 7, 7, 7]))
  const tornItem = itemWith("url", pic(1, 400_000))
  check("a copy on disk that is not whole reads as no verdict: the original travels, nothing throws, and it is encoded again", anim.apply([tornItem])[0] === tornItem && anim.pending([tornItem]).length === 1, "")
  await anim.ensure(anim.pending([tornItem]))
  check("...and the fresh copy replaces the torn one", anim.apply([tornItem])[0] !== tornItem && readFileSync(join(anim.dir, "images", tornKey + ".webp")).readUInt32LE(0) === 90_000, "")
  // a config reload to another spool root: verdicts persist under the new one
  const secondRoot = mkdtempSync(join(tmpdir(), "osh-images-"))
  const reloaded = new ImageShrinker(anim.dir, true, fake)
  reloaded.configure(secondRoot, true)
  const fresh = itemWith("url", pic(4, 300_000))
  const reloadCalls = []
  reloaded.encode = async (raw) => (reloadCalls.push(raw.length), raw.subarray(0, 90_000))
  await reloaded.ensure(reloaded.pending([fresh]))
  check("after a spool root change the verdict is written under the new root", existsSync(join(secondRoot, "images", payloadKey(pic(4, 300_000)) + ".webp")) && reloadCalls.length === 1, `${reloadCalls.length} calls`)
  rmSync(anim.dir, { recursive: true, force: true })
  rmSync(secondRoot, { recursive: true, force: true })
  // the real pipeline, under Bun: a 6400 x 4000 PNG is made from the
  // site's screenshot, run through the shrinker, and read back
  const BUN_CHECK = `
const { ImageShrinker } = await import(process.env.OSH_IMAGES_MODULE)
const { readFileSync, mkdtempSync, rmSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")
const src = readFileSync(process.env.OSH_HERO)
const big = new Uint8Array(await new Bun.Image(src).resize(6400, 4000).png().bytes())
const item = { type: "message", sessionID: "s", data: { id: "m", type: "user", time: { created: 1 }, text: "t", files: [{ name: "a.png", mime: "image/png", url: "data:image/png;base64," + Buffer.from(big).toString("base64"), source: { type: "inline" } }] } }
const dir = mkdtempSync(join(tmpdir(), "osh-images-bun-"))
const sh = new ImageShrinker(dir, true)
const t0 = performance.now()
await sh.ensure(sh.pending([item]))
const out = sh.apply([item])[0]
const url = out.data.files[0].url
const bytes = Buffer.from(url.split(",")[1], "base64")
const meta = await new Bun.Image(bytes).metadata()
rmSync(dir, { recursive: true, force: true })
console.log(JSON.stringify({ active: sh.active, src: big.length, out: bytes.length, mime: url.slice(5, url.indexOf(";")), width: meta.width, height: meta.height, format: meta.format, swapped: out !== item, ms: Math.round(performance.now() - t0) }))
process.exit(0)
`
  const hero = join(here("../.."), "website", "assets", "hero-classic.png")
  const bun = spawnSync("bun", ["-e", BUN_CHECK], { encoding: "utf8", timeout: 90000, shell: false, env: { ...process.env, OSH_IMAGES_MODULE: pathToFileURL(join(here(".."), "dist", "images.js")).href, OSH_HERO: hero } })
  let real = {}
  try {
    real = JSON.parse(bun.stdout.trim().split("\n").at(-1) ?? "{}")
  } catch {}
  check("under Bun the real pipeline shrinks a screenshot to WebP of the same size", bun.status === 0 && real.active === true && real.out <= real.src * SHRINK_KEEP_UNDER && real.mime === "image/webp" && real.width === 6400 && real.height === 4000 && real.format === "webp" && real.swapped === true, `${bun.status}: ${bun.stdout.trim().slice(-300)}${bun.stderr.trim().slice(-300)}`)
  console.log(`    (real pipeline: a ${Math.round((real.src ?? 0) / 1024)} KB PNG became ${Math.round((real.out ?? 0) / 1024)} KB WebP in ${real.ms} ms)`)
  rmSync(dir, { recursive: true, force: true })
} catch (e) {
  console.log("FAIL images block:", String(e.stack || e.message || e))
  failures.push("images: block crashed")
}

// request store: the version cap evicts an unnamed version before one a
// stamp names, and a forced eviction never rewrites the stamps
try {
  const { createEngine } = await import(pathToFileURL(join(here(".."), "dist", "core.js")).href)
  const { createHash } = await import("node:crypto")
  const hashId = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12)
  const check = (name, cond, detail) => {
    console.log(`${cond ? "PASS" : "FAIL"} request-store: ${name}${!cond && detail ? ` - ${detail}` : ""}`)
    if (!cond) failures.push(`request-store: ${name}`)
  }
  const base = mkdtempSync(join(tmpdir(), "osh-reqstore-"))
  const savedXdg = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(base, "xdg")
  mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true })
  // 12 stored versions (the system_prompt cap) and a 13th save to force one
  // eviction; prompts share no tokens, so each one is a new version
  const texts = Array.from({ length: 13 }, (_, i) => `system prompt ${i}: ` + Array.from({ length: 40 }, (_, k) => `v${i}w${k}`).join(" "))
  const keys = texts.map(hashId)
  const seedStore = (sid, stamped) => {
    const spool = join(base, sid)
    mkdirSync(spool, { recursive: true })
    const stamps = {}
    stamped.forEach((on, i) => {
      if (on) stamps[`msg_${i}`] = { prompt: keys[i] }
    })
    const data = {}
    for (let i = 0; i < 12; i++) data[keys[i]] = { id: keys[i], text: texts[i], created: i + 1 }
    writeFileSync(join(spool, `requests-${sid}.json`), JSON.stringify({ v: 1, stamps, versions: { system_prompt: { keys: keys.slice(0, 12), data } } }))
    return spool
  }
  const engineFor = (spool) => createEngine({
    pluginDir: join(base, "plugin"),
    options: { workerUrl: "https://evict.invalid", spoolDir: spool, shareMode: "all", urlFile: "none", announceStderr: "off" },
  })
  const readStore = (spool, sid) => JSON.parse(readFileSync(join(spool, `requests-${sid}.json`), "utf8"))
  const A = "ses_reqstore_a"
  // A..K are named by stamps, L (the newest stored one) is not: the save
  // of M must prune L and keep the stamped oldest A
  const spoolA = seedStore(A, [true, true, true, true, true, true, true, true, true, true, true, false])
  const engineA = engineFor(spoolA)
  engineA.noteRequest(A, { system: texts[12] })
  await engineA.hooks.dispose()
  const storeA = readStore(spoolA, A)
  const keysA = storeA.versions?.system_prompt?.keys ?? []
  check(
    "a save past the cap keeps the stamped oldest and prunes the unnamed newest instead",
    keysA.length === 12 && keysA.includes(keys[0]) && keysA.includes(keys[12]) && !keysA.includes(keys[11]),
    `${keysA.length} keys, A=${keysA.includes(keys[0])} M=${keysA.includes(keys[12])} L=${keysA.includes(keys[11])}`,
  )
  check("...and its stamp still names A", storeA.stamps?.msg_0?.prompt === keys[0], JSON.stringify(storeA.stamps?.msg_0))
  const B = "ses_reqstore_b"
  // every stored version is named: the forced eviction takes the oldest
  // named one, and no stamp loses its reference
  const spoolB = seedStore(B, Array(12).fill(true))
  const seedB = readStore(spoolB, B)
  const engineB = engineFor(spoolB)
  engineB.noteRequest(B, { system: texts[12] })
  await engineB.hooks.dispose()
  const storeB = readStore(spoolB, B)
  const keysB = storeB.versions?.system_prompt?.keys ?? []
  check(
    "an all-named set evicts its oldest member",
    keysB.length === 12 && !keysB.includes(keys[0]) && keysB.slice(0, 11).join() === keys.slice(1, 12).join() && keysB.includes(keys[12]),
    `${keysB.length} keys`,
  )
  check(
    "every stamp still names its version after the forced eviction (no restamp)",
    JSON.stringify(storeB.stamps) === JSON.stringify(seedB.stamps) && storeB.stamps?.msg_0?.prompt === keys[0],
    JSON.stringify(storeB.stamps),
  )
  const C = "ses_reqstore_c"
  // nothing is stamped: the oldest stored version is the one to go
  const spoolC = seedStore(C, Array(12).fill(false))
  const engineC = engineFor(spoolC)
  engineC.noteRequest(C, { system: texts[12] })
  await engineC.hooks.dispose()
  const keysC = readStore(spoolC, C).versions?.system_prompt?.keys ?? []
  check(
    "with no stamp naming anything the oldest version goes",
    keysC.length === 12 && !keysC.includes(keys[0]) && keysC.includes(keys[11]) && keysC.includes(keys[12]),
    `${keysC.length} keys`,
  )
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
  rmSync(base, { recursive: true, force: true })
} catch (e) {
  console.log("FAIL request-store block:", String(e.stack || e.message || e))
  failures.push("request-store: block crashed")
}

if (checks === 0) failures.push("no checks ran")
if (failures.length) {
  console.error(`\n${failures.length} failure(s) — suite FAILED`)
  process.exit(1)
}
console.log(`\nall ${checks} checks passed`)
process.exit(0)
