// Open(code)Share regression suite — phase 1 parity gate.
//
// Proves the built artifacts behave identically through the real
// production path:
//   1. openshare.js                   (the new standalone bundle)
//   2. dist/server.js                 (the package server entry)
//
// Method: REAL production path, no shortcuts — a local `wrangler dev`
// worker, a mock OpenAI-compatible provider (so a real `opencode serve`
// instance runs a real prompt pipeline: session created, user+assistant
// messages, text part, status busy/idle), OPENCODE_CONFIG one-file plugin
// config, sandbox spool/urlFile via env. Each variant drives the same
// lifecycle; each share's /data is compared (normalized) across variants.
//
// Lifecycle per variant:
//   POST /session                      -> session.created  (plugin creates share)
//   POST /session/:id/message          -> messages, parts, status busy/idle
//   (poll worker /data until status=completed)
//   DELETE /session/:id                -> session.deleted  (plugin deletes share)
//   (poll worker /data -> 404)

import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  sleep,
  waitFor,
  httpGet,
  killPortOwners,
  killWranglerSuites,
  startMockLLM,
  startWorker,
  startServe,
  stopServe,
  normalizeShare,
  diffSummary,
  WORKER_URL,
  WORKER_PORT,
  SERVE_PORT,
  LLM_PORT,
  PROVIDER,
  carriesBinding,
   } from "./suite-lib.mjs"

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const ROOT = here("../")

const WATCHDOG_MS = 9 * 60 * 1000
const watchdog = setTimeout(() => {
  console.error("WATCHDOG: suite exceeded hard time limit — aborting")
  process.exit(124)
}, WATCHDOG_MS)

async function runVariant(variant, suiteDir, servePort) {
  const sandbox = join(suiteDir, variant.name)
  const projectDir = join(sandbox, "project")
  mkdirSync(projectDir, { recursive: true })

  const serve = await startServe(variant, sandbox, projectDir, {}, servePort)
  const urlFile = join(sandbox, "share-url.txt")
  try {
    const created = await httpGet(`${serve.base}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "parity check" }),
    })
    if (!created.ok) throw new Error(`[${variant.name}] session create ${created.status}: ${(await created.text()).slice(0, 300)}`)
    const session = await created.json()
    const sid = session.id

    const shareUrl = await waitFor(() => {
      try {
        const content = readFileSync(urlFile, "utf8").trim()
        return content || undefined
      } catch {
        return undefined
      }
    }, `[${variant.name}] urlFile (share created)`)
    const shareId = shareUrl.split("/").pop()

    const prompted = await httpGet(`${serve.base}/session/${sid}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: { providerID: PROVIDER.id, modelID: PROVIDER.model },
        parts: [{ type: "text", text: "suite: hello, please respond briefly" }],
      }),
      timeoutMs: 60000,
    })
    if (!prompted.ok) throw new Error(`[${variant.name}] prompt ${prompted.status}: ${(await prompted.text()).slice(0, 300)}`)

    const body = await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      if (!r.ok) throw new Error(`data fetch ${r.status}`)
      const parsed = await r.json()
      const hasContent = (parsed.data ?? []).some(
        (i) => i.type === "message" && i.data?.type === "assistant" && Array.isArray(i.data?.content) && i.data.content.length > 0,
      )
      if (parsed.status === "completed" && hasContent) return parsed
      return undefined
    }, `[${variant.name}] share completed`)

    // redaction: the binding (with the write secret) must never reach viewers
    const withBinding = (body.data ?? []).filter(carriesBinding)
    if (withBinding.length) throw new Error(`[${variant.name}] metadata binding leaked into share data (${withBinding.length} items)`)

    const removed = await httpGet(`${serve.base}/session/${sid}`, { method: "DELETE" })
    if (!removed.ok) throw new Error(`[${variant.name}] session delete ${removed.status}`)
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      return r.status === 404 || r.status === 410
    }, `[${variant.name}] share removed after session delete`)

    const spoolQueue = join(sandbox, "spool", `${sid}.queue.jsonl`)
    return {
      name: variant.name,
      sid,
      shareId,
      normalized: normalizeShare(body, sandbox),
      spoolCleared: !existsSync(spoolQueue) || readFileSync(spoolQueue, "utf8").trim() === "",
      sandbox,
    }
  } finally {
    await stopServe(serve);
  }
}

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-suite-"))
console.log(`suite dir: ${suiteDir}`)

let worker
let llm
const failures = []
try {
  llm = await startMockLLM()
  console.log(`mock llm ready`)
  worker = await startWorker(suiteDir)
  console.log("worker ready")

  const variants = [
    { name: "standalone", path: join(ROOT, "ci", "openshare.js") },
    { name: "package", path: join(ROOT, "dist", "server.js") },
    // the owner's install mode: the package DIRECTORY via file:// URL —
    // proves directory resolution lands on dist/server.js, never the ci file
    { name: "package-dir", path: new URL("../", import.meta.url).href.replace(/\/$/, "") },
  ]

  // The three variants are independent (own sandbox, own share), so they
  // run CONCURRENTLY on disjoint serve ports: the suite's wall clock is
  // one lifecycle, not three.
  const results = await Promise.all(
    variants.map(async (variant, index) => {
      const onDisk = variant.path.startsWith("file://") ? fileURLToPath(variant.path) : variant.path
      if (!existsSync(onDisk)) throw new Error(`variant ${variant.name} missing: ${variant.path}`)
      console.log(`running variant: ${variant.name}`)
      const result = await runVariant(variant, suiteDir, SERVE_PORT + index * 20)
      console.log(`  share ${result.shareId} status=${result.normalized.status} items=${result.normalized.items.map((i) => i.type).join(",")}`)
      return result
    }),
  )

  const check = (label, ok, detail) => {
    if (ok) console.log(`PASS ${label}`)
    else {
      console.log(`FAIL ${label}${detail ? `: ${detail}` : ""}`)
      failures.push(label)
    }
  }

  for (const result of results) {
    const types = result.normalized.items.map((i) => i.type)
    check(`${result.name}: session item`, types.includes("session"))
    check(`${result.name}: user+assistant messages`, types.filter((t) => t === "message").length >= 2)
    check(`${result.name}: assistant content embedded`, result.normalized.items.some((i) => i.type === "message" && Array.isArray(i?.data?.content)))
    check(`${result.name}: model item`, types.includes("model"))
    check(`${result.name}: status completed`, result.normalized.status === "completed", `got ${result.normalized.status}`)
    check(`${result.name}: spool queue cleared`, result.spoolCleared)
  }

  // Parity is VALUE parity: JSON key order is viewer-irrelevant (the
  // fold reads fields), and opencode's own event payloads carry no
  // stable key order between message.updated generations (a late update
  // recomputes e.g. `summary`; which generation an engine last stored
  // depends on flush timing). Compare canonically (keys sorted), and on
  // mismatch ALSO show the raw-order diff for diagnosis.
  const stable = (value) => {
    const sort = (v) => {
      if (Array.isArray(v)) return v.map(sort)
      if (v && typeof v === "object") {
        return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
      }
      return v
    }
    return JSON.stringify(sort(value))
  }
  // The request-capture items are environment-dependent by nature (the
  // system prompt lists the host's skills, whose location and set differ
  // between the variants' sandboxes), so they leave the byte parity and
  // get a shape check: one prompt, one tool set, the same names everywhere
  const REQUEST_ITEMS = ["system_prompt", "tools"]
  const [standalone, pkg, pkgDir] = results.map((r) => stable({ ...r.normalized, items: r.normalized.items.filter((i) => !REQUEST_ITEMS.includes(i.type)) }))
  check("parity: package == standalone", pkg === standalone, diffSummary(standalone, pkg))
  check("parity: package-dir (file:// URL) == standalone", pkgDir === standalone, diffSummary(standalone, pkgDir))
  const requestShapes = results.map((r) => {
    const items = r.normalized.items
    const tools = items.filter((i) => i.type === "tools")
    return JSON.stringify({
      prompts: items.filter((i) => i.type === "system_prompt").length,
      promptChars: items.find((i) => i.type === "system_prompt")?.data?.text?.length > 0,
      tools: tools.length,
      source: tools[0]?.data?.source,
      names: tools[0]?.data?.tools?.map((t) => t.name),
    })
  })
  check("parity: request capture in every variant (one prompt, one registry tool set, same tool names)", requestShapes.length === 3 && requestShapes.every((s) => s === requestShapes[0]) && JSON.parse(requestShapes[0]).prompts === 1 && (JSON.parse(requestShapes[0]).names ?? []).includes("bash"), requestShapes.join(" vs ").slice(0, 300))
} catch (error) {
  console.error("SUITE ERROR:", error.message)
  failures.push(`suite-error: ${error.message}`)
} finally {
  try {
    worker?.kill()
  } catch {}
  try {
    llm?.close()
  } catch {}
  if (!process.env.OPENSHARE_TEST_WORKER_URL) killWranglerSuites() // matrix reuse: don't kill the shared worker
  for (let i = 0; i < 3; i++) killPortOwners(SERVE_PORT + i * 20)
  killPortOwners(LLM_PORT)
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

if (failures.length) {
  console.error(`\n${failures.length} failure(s) — suite FAILED`)
  console.error(`suite dir kept for inspection: ${suiteDir}`)
  clearTimeout(watchdog)
  process.exit(1)
}
console.log("\nall checks passed")
rmSync(suiteDir, { recursive: true, force: true })
clearTimeout(watchdog)
process.exit(0)
