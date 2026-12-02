// Open(code)Share unit suite: the pure blocks, in-process against the
// built dist. No server, no host, no network - this is the fast tier's
// spine and runs in every tier.
//   - contract: the tombstone shape the viewer keys messages by
//   - config: OPENSHARE_CONFIG_JSON layering, enums, meta caps
//   - task-pairing: the prompt pairing ladder, line alignment, and the
//     system-prompt similarity rule
//   - backfill: the history page walk (v1 cursor, v2 cursor, stall guard)
//   - redact: detectors, user rules, tildization, zero-copy
// Env vars are set and restored around the config block and XDG is
// redirected there (dist/config.js reads the settings home on load).

import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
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
if (checks === 0) failures.push("no checks ran")
if (failures.length) {
  console.error(`\n${failures.length} failure(s) — suite FAILED`)
  process.exit(1)
}
console.log(`\nall ${checks} checks passed`)
process.exit(0)
