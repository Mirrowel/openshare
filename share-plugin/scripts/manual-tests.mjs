// Open(code)Share manual-mode suite — phase 2 gate.
//
// Exercises the presence-based share mode + flag-driven activation against
// a real `opencode serve` + mock LLM + local worker:
//
//  S1 dormancy:      TUI present (project tui.json registers the package)
//                    -> session + real prompt happen, NO share is created
//  S2 activation:    PATCH session metadata {openshare:{enabled:true}}
//                    -> share appears AND backfills the full pre-flag
//                    history (session, both messages, parts, model, prefs,
//                    session_diff), status reaches completed
//  S3 unshare:       PATCH metadata removing the flag -> share deleted (404)
//  S4 re-share:      enable again -> NEW share id, same backfilled content
//  S5 binding        restart serve (same project dir) -> plugin attaches to
//     resume:        the SAME share id from session metadata, no data loss
//  S6 override:      shareMode "all" in the plugin options + TUI present
//                    -> all-mode wins (explicit config beats detection)
//  S7 no urlFile:    manual mode never writes the urlFile

import { randomBytes } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawn } from "node:child_process"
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
  CREATE_TOKEN,
  PROVIDER,
  bindingUrlOf,
  carriesBinding,
   } from "./suite-lib.mjs"

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const ROOT = here("../")
const PKG = join(ROOT, "dist", "server.js").replace(/\\/g, "/")

const WATCHDOG_MS = 12 * 60 * 1000
const watchdog = setTimeout(() => {
  console.error("WATCHDOG: suite exceeded hard time limit — aborting")
  process.exit(124)
}, WATCHDOG_MS)

const failures = []
let checks = 0
const T0 = Date.now()
const check = (label, ok, detail) => {
  checks++
  const mark = `+${((Date.now() - T0) / 1000).toFixed(1)}s`
  if (ok) console.log(`PASS ${label} [${mark}]`)
  else {
    console.log(`FAIL ${label}${detail ? `: ${detail}` : ""} [${mark}]`)
    failures.push(label)
  }
}

async function createAndPrompt(serve, title) {
  const created = await httpGet(`${serve.base}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  })
  if (!created.ok) throw new Error(`session create ${created.status}: ${(await created.text()).slice(0, 300)}`)
  const session = await created.json()
  const prompted = await httpGet(`${serve.base}/session/${session.id}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: { providerID: PROVIDER.id, modelID: PROVIDER.model },
      parts: [{ type: "text", text: `suite: ${title}` }],
    }),
    timeoutMs: 60000,
  })
  if (!prompted.ok) throw new Error(`prompt ${prompted.status}: ${(await prompted.text()).slice(0, 300)}`)
  return session.id
}

async function patchMetadata(serve, sid, metadata) {
  const r = await httpGet(`${serve.base}/session/${sid}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ metadata }),
  })
  if (!r.ok) throw new Error(`metadata patch ${r.status}: ${(await r.text()).slice(0, 300)}`)
  return r.json()
}

async function promptSession(serve, sid, text) {
  const prompted = await httpGet(`${serve.base}/session/${sid}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: { providerID: PROVIDER.id, modelID: PROVIDER.model },
      parts: [{ type: "text", text: `suite: ${text}` }],
    }),
    timeoutMs: 60000,
  })
  if (!prompted.ok) throw new Error(`prompt ${prompted.status}: ${(await prompted.text()).slice(0, 300)}`)
}

async function readUrlFile(urlFile) {
  try {
    return readFileSync(urlFile, "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

/** Poll the worker /data until the predicate passes on the parsed body. */
async function waitForShareData(shareId, predicate, label) {
  return waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) return undefined
    const parsed = await r.json()
    return predicate(parsed) ?? undefined
  }, label, 45000)
}

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-manual-"))
console.log(`suite dir: ${suiteDir}`)

let worker
let llm
let serveTail = () => ""
/** a serve's engine log (OPENSHARE_DEBUG_LOG): the lines about requests,
 *  stamps and frames, without the rest of a run's traffic */
const engineTrace = (file, tail = 60) => {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => /request|stamps|frame:|share disabled|refused|nack|set aside|error|remov/i.test(l))
    return lines.slice(-tail).join("\n") || "(no matching lines)"
  } catch {
    return "(no engine log)"
  }
}
try {
  llm = await startMockLLM()
  worker = await startWorker(suiteDir)
  console.log("worker ready")

  // Sharding: the matrix driver runs S1-S7 (core), S6+S8 (allmode) and
  // S9-S12 (engine) as three PARALLEL processes — each with its own ports
  // and sandbox — because this suite's serial chain was the matrix's
  // wall-clock bottleneck (live-measured 2026-10-20).
  const SHARD = process.env.OPENSHARE_MANUAL_SHARD ?? "all"
  const shardRuns = (name) => SHARD === "all" || SHARD === name

  if (shardRuns("core")) {
  // ---------------------------------------------------------------- setup
  const sandbox = join(suiteDir, "manual")
  const projectDir = join(sandbox, "project")
  mkdirSync(projectDir, { recursive: true })
  // the TUI presence signal: a project tui.json registering the package
  writeFileSync(join(projectDir, "tui.json"), JSON.stringify({ plugin: [PKG] }, null, 2))
  const urlFile = join(sandbox, "share-url.txt")

  const variant = { name: "manual", path: PKG }
  const serve1Log = join(sandbox, "serve1-engine.log")
  const serve = await startServe(variant, sandbox, projectDir, { OPENSHARE_DEBUG_FILE: join(sandbox, "debug.json"), OPENSHARE_DEBOUNCE_MS: "300", OPENSHARE_DEBUG_LOG: serve1Log })
  serveTail = () => serve.output()

  let sid
  let shareId
  let firstShareBody
  try {
    // S1: dormancy — a full session+prompt cycle with the TUI present
    sid = await createAndPrompt(serve, "manual mode dormancy")
    // at a 300ms debounce, 1.5s is five flush windows: a wrong share would
    // have long since surfaced
    await sleep(1500)
    try {
      console.log("plugin debug:", readFileSync(join(sandbox, "debug.json"), "utf8"))
    } catch {
      console.log("plugin debug: (file not written — plugin did not load?)")
    }
    const sessions = await (await httpGet(`${serve.base}/session`)).json()
    const live = sessions.find?.((s) => s.id === sid)
    check("S1: session exists", !!live)
    const withBinding = live?.metadata?.openshare
    check("S1: no binding written (dormant)", !withBinding, JSON.stringify(withBinding))
    check("S1: no urlFile written in manual mode", !(await readUrlFile(urlFile)))
    // stderr policy: manual mode (TUI present) -> errors only; the
    // informational announce lines must never appear
    check("S1: no info announce lines on stderr (manual mode)", !/\[openshare\] (live:|url file:|share mode:)/.test(serve.output()), serve.output().split("\n").filter((l) => l.includes("[openshare]")).slice(0, 3).join(" | "))

    // S2: activation — set the flag mid-session
    await patchMetadata(serve, sid, { openshare: { enabled: true } })
    const binding = await waitFor(async () => {
      const s = await (await httpGet(`${serve.base}/session/${sid}`)).json()
      const b = s?.metadata?.openshare
      return bindingUrlOf(b) ? b : undefined
    }, "S2: binding (url) written into session metadata")
    check("S2: binding has enabled flag", binding.enabled === true, JSON.stringify(binding))
    shareId = bindingUrlOf(binding).split("/").pop()

    firstShareBody = await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      if (!r.ok) throw new Error(`data fetch ${r.status}`)
      const parsed = await r.json()
      const types = (parsed.data ?? []).map((i) => i.type)
      const assistantWithContent = (parsed.data ?? []).some(
        (i) => i.type === "message" && i.data?.type === "assistant" && Array.isArray(i.data?.content) && i.data.content.length > 0,
      )
      const ready =
        parsed.status === "completed" &&
        types.includes("session") &&
        types.filter((t) => t === "message").length >= 2 &&
        assistantWithContent &&
        types.includes("model") &&
        types.includes("session_diff")
      return ready ? parsed : undefined
    }, "S2: backfilled share complete")
    console.log(`  activated share ${shareId} (backfilled ${firstShareBody.data.length} items)`)
    check("S2: backfill complete", true)

    // cursor-pagination proof against the REAL host handler: v1.x rejects
    // a bare message id in `before` with 400 (the old silent-truncation
    // bug); our base64url({id,time}) cursor must be accepted
    {
      const msgs = await (await httpGet(`${serve.base}/session/${sid}/message`)).json()
      const flat = (msgs ?? []).map((m) => m.info ?? m)
      const last = flat.at(-1)
      if (last?.id && typeof last?.time?.created === "number") {
        const cursor = Buffer.from(JSON.stringify({ id: last.id, time: last.time.created })).toString("base64url")
        const paged = await httpGet(`${serve.base}/session/${sid}/message?limit=1&before=${encodeURIComponent(cursor)}`)
        check("S2: backfill cursor accepted by host (no 400)", paged.status === 200, `status=${paged.status}`)
        const bare = await httpGet(`${serve.base}/session/${sid}/message?limit=1&before=${encodeURIComponent(last.id)}`)
        check("S2: bare message id rejected (cursor is required)", bare.status === 400, `status=${bare.status}`)
      } else {
        check("S2: cursor probe fixture available", false, "no message with time.created")
      }
    }

    // redaction under manual mode too
    const leaked = (firstShareBody.data ?? []).filter(carriesBinding)
    check("S2: binding never reaches viewers", leaked.length === 0)
    check("S2: manual mode never writes urlFile", !(await readUrlFile(urlFile)))
  } finally {
    await stopServe(serve);
  }

  // S5 + S3 + S4 on a fresh serve process (same project dir): the plugin
  // only knows sessions from EVENTS, so the flag is re-fired first
  // (attach to the same share), then removed (unshare), then set again.
  // both serves keep an engine log file (stderr keeps its own rules: S1
  // reads the first serve's): a failed S4 shows what each engine did
  const serve2Log = join(sandbox, "serve2-engine.log")
  const serve2 = await startServe(variant, sandbox, projectDir, { OPENSHARE_DEBUG_LOG: serve2Log })
  serveTail = () => serve2.output()
  const trace = () => {
    try {
      const lines = readFileSync(serve2Log, "utf8").split("\n").filter((l) => !/enqueue dedupe|send auth|policy http|pace http/.test(l))
      const from = lines.lastIndexOf("[openshare] share disabled")
      return from < 0 ? lines.slice(-120).join("\n") : lines.slice(Math.max(0, from - 8), from + 90).join("\n")
    } catch {
      return "(no engine log)"
    }
  }
  try {
    // re-fire the flag so this process sees the session at all
    await patchMetadata(serve2, sid, { openshare: { enabled: true } })
    const reattached = await waitFor(async () => {
      const s = await (await httpGet(`${serve2.base}/session/${sid}`)).json()
      const b = s?.metadata?.openshare
      return bindingUrlOf(b) ? b : undefined
    }, "S5: binding present after restart")
    check("S5: restart attaches SAME share", bindingUrlOf(reattached).split("/").pop() === shareId, `${bindingUrlOf(reattached)} vs ${shareId} binding=${JSON.stringify(reattached)}`)

    await patchMetadata(serve2, sid, {})
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      return r.status === 404 || r.status === 410
    }, "S3: share deleted after flag removal")
    check("S3: unshare deletes the share", true)
    const after = await (await httpGet(`${serve2.base}/session/${sid}`)).json()
    check("S3: binding cleared from metadata", !after?.metadata?.openshare)

    await patchMetadata(serve2, sid, { openshare: { enabled: true } })
    const reactivated = await waitFor(async () => {
      const s = await (await httpGet(`${serve2.base}/session/${sid}`)).json()
      const b = s?.metadata?.openshare
      return bindingUrlOf(b) ? b : undefined
    }, "S4: re-share binding")
    const newShareId = bindingUrlOf(reactivated).split("/").pop()
    const reShared = newShareId !== shareId && !!newShareId
    check("S4: re-share creates a NEW share", reShared, reShared ? "" : `${newShareId} vs ${shareId}; plugin log:\n${trace()}`)

    // backfill parity: the re-share carries the same content as the first
    // share. What a message was stamped with is kept on disk per session,
    // so the fresh host process (which never saw the request and re-sends
    // every message without plugin metadata) re-applies the stamps and
    // re-delivers the saved prompt and tool set they name. The backfill
    // streams in chunks (messages, the diff, the saved request items): the
    // share is complete once it MATCHES the first one, not merely once its
    // messages are there
    const REQUEST_ITEMS = ["system_prompt", "tools"]
    const parityOf = (body) => JSON.stringify(normalizeShare(body, sandbox))
    const a = parityOf(firstShareBody)
    let secondBody
    try {
      secondBody = await waitFor(async () => {
        const r = await httpGet(`${WORKER_URL}/api/share/${newShareId}/data`)
        if (!r.ok) throw new Error(`data fetch ${r.status}`)
        const parsed = await r.json()
        return parsed.status === "completed" && parityOf(parsed) === a ? parsed : undefined
      }, "S4: re-share backfilled (content == first share)")
    } catch (error) {
      // what the re-share holds against the first one: a run that gave up
      // says which way the two differ
      const r = await httpGet(`${WORKER_URL}/api/share/${newShareId}/data`).catch(() => null)
      const parsed = r?.ok ? await r.json().catch(() => null) : null
      console.log(`    (S4 gave up: ${parsed ? `status ${parsed.status}; diff ${diffSummary(a, parityOf(parsed))}` : `data fetch ${r?.status ?? "failed"}`})`)
      console.log(`    S4 first serve, requests:\n${engineTrace(serve1Log)}`)
      console.log(`    S4 engine trace:\n${trace()}`)
      throw error
    }
    const b = parityOf(secondBody)
    check("S4: re-share content == first share content", a === b, diffSummary(a, b))
    const stampsOf = (body) => JSON.stringify(body.data.filter((i) => i.type === "message" && i.data?.metadata?.openshare?.req).map((i) => [i.data.id, i.data.metadata.openshare.req]))
    const stampsA = stampsOf(firstShareBody)
    const stampsB = stampsOf(secondBody)
    check("S4: request capture survives a host restart (same stamps, same items)",
      stampsA !== "[]" && stampsA === stampsB && REQUEST_ITEMS.every((t) => secondBody.data.some((i) => i.type === t)), `${stampsA.length} chars; first stamp: ${stampsA.slice(0, 160)}`)

    // S7 (same serve — reuse beats a fresh spawn): per-session opts —
    // read auth rides the create frame; the share must reject anonymous
    // reads and accept the auth cookie. Uses a FRESH session: the opts ride
    // the share CREATE frame, so the session must be unbound at flag time.
    const s7sid = await createAndPrompt(serve2, "s7 read-auth session")
    await patchMetadata(serve2, s7sid, {
      openshare: { enabled: true, opts: { authLogin: "suite-reader", authPassword: "suite-pass" } },
    })
    const authBinding = await waitFor(async () => {
      const s = await (await httpGet(`${serve2.base}/session/${s7sid}`)).json()
      const b = s?.metadata?.openshare
      return bindingUrlOf(b) ? b : undefined
    }, "S7: share attached with auth opts")
    const authShareId = bindingUrlOf(authBinding).split("/").pop()
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${authShareId}/data`)
      // 200 = open share, 401 = gated (both mean the share exists)
      return r.status === 200 || r.status === 401
    }, "S7: share data present")

    const anon = await httpGet(`${WORKER_URL}/api/share/${authShareId}/data`)
    check("S7: anonymous read rejected (401)", anon.status === 401, `got ${anon.status}`)

    const authRes = await httpGet(`${WORKER_URL}/api/share/${authShareId}/auth`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ login: "suite-reader", password: "suite-pass" }),
    })
    check("S7: auth endpoint grants cookie", authRes.status === 200, `got ${authRes.status}`)
    const setCookie = authRes.headers.get("set-cookie") ?? ""
    const cookie = setCookie.split(";")[0]
    const authed = await httpGet(`${WORKER_URL}/api/share/${authShareId}/data`, { headers: { cookie } })
    check("S7: authed read succeeds (200)", authed.status === 200, `got ${authed.status}`)
  } finally {
    await stopServe(serve2);
  }

  // S20: a viewer's cold open on the worker. The first frame is built in
  // the same transaction as the socket's accept: a throw in there fails
  // the socket itself, which no HTTP read ever sees.
  {
    const R = "ses_s20_viewer"
    const call = (method, path, body) =>
      httpGet(`${WORKER_URL}${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${CREATE_TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) })
    const created = await (await call("POST", "/api/share/00", { sessionID: R })).json()
    const synced = await call("POST", `/api/share/${created.id}/sync`, { data: [{ type: "message", sessionID: R, data: { id: "msg_s20_1", type: "user", time: { created: 1 }, text: "viewer open" } }], status: "live" })
    check("S20: the share took its message", synced.status === 200, `${synced.status}`)
    const first = await new Promise((resolve) => {
      const viewer = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${created.id}/ws?paged=1`)
      const timer = setTimeout(() => resolve({ error: "timeout" }), 8000)
      viewer.onmessage = (ev) => {
        clearTimeout(timer)
        const frame = JSON.parse(String(ev.data))
        resolve({ op: frame.op, kind: frame.kind, items: (frame.items ?? []).length })
        viewer.close()
      }
      viewer.onerror = () => {
        clearTimeout(timer)
        resolve({ error: "the socket was refused" })
      }
    })
    check("S20: a viewer's cold open gets its paged first frame", first.op === "frame" && first.kind === "paged" && first.items === 1, JSON.stringify(first))
    await call("DELETE", `/api/share/${created.id}`, { secret: created.secret })
  }
  } // end core shard

  if (shardRuns("allmode")) {
  // S6: explicit shareMode override ("all") beats TUI presence
  const overrideSandbox = join(suiteDir, "override")
  const overrideProject = join(overrideSandbox, "project")
  mkdirSync(overrideProject, { recursive: true })
  writeFileSync(join(overrideProject, "tui.json"), JSON.stringify({ plugin: [PKG] }, null, 2))

  const serve3 = await startServe(
    { name: "override", path: PKG, options: { shareMode: "all" } },
    overrideSandbox,
    overrideProject,
  )
  try {
    const osid = await createAndPrompt(serve3, "override to all")
    const shareUrl = await waitFor(() => readUrlFile(join(overrideSandbox, "share-url.txt")), "S6: urlFile (all-mode share)")
    check("S6: explicit all override shares despite TUI", !!shareUrl?.trim())
    const oshareId = shareUrl.trim().split("/").pop()
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${oshareId}/data`)
      if (!r.ok) return false
      const parsed = await r.json()
      return parsed.status === "completed"
    }, "S6: override share completes")
    const osession = await (await httpGet(`${serve3.base}/session/${osid}`)).json()
    const ob = osession?.metadata?.openshare
    // Bindings are enabled:true in BOTH modes (live <=> url && enabled !==
    // false), so a shared session never re-consents.
    check("S6: all-mode binding carries enabled:true", !!bindingUrlOf(ob) && ob.enabled === true, JSON.stringify(ob))
  } finally {
    await stopServe(serve3);
  }

  // S8: all-mode pre-existing dormancy — sessions created BEFORE the
  // plugin existed are never auto-shared on resume; explicit flag opts in
  // (with backfill); an already-bound session keeps its share (resume
  // continuity is S5's contract, asserted here in all-mode too)
  const preSandbox = join(suiteDir, "preexisting")
  const preProject = join(preSandbox, "project")
  mkdirSync(preProject, { recursive: true })
  const preUrlFile = join(preSandbox, "share-url.txt")
  // NO tui.json + no shareMode option -> all-mode by presence
  const preVariant = { name: "preexisting", path: PKG }
  // serve-0: NO plugin — creates the "session from before the plugin
  // existed" (never bound; a metadata strip is NOT enough because the
  // all-mode engine rewrites its binding from in-memory state)
  const preServe0 = await startServe({ ...preVariant, name: "preexisting-noplugin", pluginless: true }, preSandbox, preProject, {
    OPENSHARE_URL_FILE: preUrlFile,
    OPENSHARE_DEBOUNCE_MS: "300",
  })
  let preSid
  try {
    preSid = await createAndPrompt(preServe0, "session from before the plugin existed")
    const b = await (await httpGet(`${preServe0.base}/session/${preSid}`)).json()
    if (b?.metadata?.openshare) throw new Error("S8 setup: pluginless serve wrote a binding?!")
    if (!(await readUrlFile(preUrlFile))) {
      // pluginless serve must not write the url file either
    }
  } finally {
    await stopServe(preServe0)
  }
  const preServe1 = await startServe(preVariant, preSandbox, preProject, {
    OPENSHARE_URL_FILE: preUrlFile,
    OPENSHARE_DEBOUNCE_MS: "300",
    OPENSHARE_DEBUG_EVENTS: "1",
    OPENSHARE_DEBUG_FILE: join(preSandbox, "pre-debug.json"),
  })
  let boundSid
  try {
    // session A: created while serve-1 runs -> shared + bound (all-mode)
    boundSid = await createAndPrompt(preServe1, "preexisting bound session")
    const boundUrl = await waitFor(() => readUrlFile(preUrlFile), "S8 setup: bound session shared")
    const boundId = boundUrl.trim().split("/").pop()
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${boundId}/data`)
      return r.ok && (await r.json()).status === "completed"
    }, "S8 setup: bound share completes")
    // stderr ladder, default position ("all"): the status/banner lines and
    // the announce lines all print in all-mode (this serve runs default env)
    const s8Out = preServe1.output()
    check("S8: default ladder prints banner + live:", /\[openshare\] share mode: /.test(s8Out) && /\[openshare\] live: /.test(s8Out), s8Out.split("\n").filter((l) => l.includes("[openshare]")).slice(0, 3).join(" | "))
    // NOTE: serve is deliberately NOT restarted between the bound-session
    // setup and the dormancy/resume assertions below (restart-attach is
    // S5's contract; merging the two serves saves a full spawn cycle)
    const urlCountBefore = ((await readUrlFile(preUrlFile)) ?? "").trim().split("\n").filter(Boolean).length
    // resume the UNBOUND pre-existing session: prompt it — must NOT share
    await promptSession(preServe1, preSid, "resume of an old unbound session")
    await sleep(1200) // give any (wrong) share creation time to surface (debounce 300ms)
    const after = await (await httpGet(`${preServe1.base}/session/${preSid}`)).json()
    const dormantOk = !after?.metadata?.openshare
    if (!dormantOk) {
      const lines = preServe1
        .output()
        .split("\n")
        .filter((l) => l.includes("[openshare]"))
        .join("\n")
      console.log(`--- S8 serve-2 [openshare] log ---\n${lines || "(none)"}\n---`)
    }
    check("S8: pre-existing unbound session NOT shared on resume", dormantOk, JSON.stringify(after?.metadata?.openshare))
    const urlCountAfter = ((await readUrlFile(preUrlFile)) ?? "").trim().split("\n").filter(Boolean).length
    check("S8: no new urlFile line for the dormant session", urlCountAfter === urlCountBefore, `${urlCountBefore} -> ${urlCountAfter}`)

    // explicit opt-in on the pre-existing session: flag -> gated share
    // WITH backfill (the history from before the flag must be on the page)
    await patchMetadata(preServe1, preSid, { openshare: { enabled: true } })
    const optIn = await waitFor(async () => {
      const s = await (await httpGet(`${preServe1.base}/session/${preSid}`)).json()
      const b = s?.metadata?.openshare
      return bindingUrlOf(b) ? b : undefined
    }, "S8: flag-gated binding written")
    const optInId = bindingUrlOf(optIn).split("/").pop()
    const optInBody = await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${optInId}/data`)
      if (!r.ok) throw new Error(`${r.status}`)
      const parsed = await r.json()
      const msgs = (parsed.data ?? []).filter((i) => i.type === "message")
      return parsed.status === "completed" && msgs.length >= 2 ? parsed : undefined
    }, "S8: flag-gated share backfilled with pre-flag history")
    console.log(`  S8 opt-in share ${optInId}: ${optInBody.data.length} items (history backfilled)`)
    check("S8: flag opt-in backfills history", true)

    // resume continuity in all-mode: the BOUND session keeps its share
    await promptSession(preServe1, boundSid, "resume of an old bound session")
    const reBound = await waitFor(async () => {
      const s = await (await httpGet(`${preServe1.base}/session/${boundSid}`)).json()
      const b = s?.metadata?.openshare
      return bindingUrlOf(b) ? b : undefined
    }, "S8: bound session re-attached")
    const reBoundUrl = bindingUrlOf(reBound)
    const boundUrls = ((await readUrlFile(preUrlFile)) ?? "").trim().split("\n").filter(Boolean)
    check(
      "S8: bound session attaches SAME share (no duplicate)",
      boundUrls.includes(reBoundUrl),
      `${reBoundUrl} in [${boundUrls.join(", ")}]`,
    )
  } finally {
    await stopServe(preServe1)
  }
  } // end allmode shard

  // the outer gate must open for the names the matrix actually passes
  // (engine1/engine2): it used to test only the literal "engine", so BOTH
  // engine shards ran zero checks and still reported "all checks passed"
  // - S9-S16 were silently absent from every matrix run
  const engineA = SHARD === "all" || SHARD === "engine" || SHARD === "engine1"
  const engineB = SHARD === "all" || SHARD === "engine" || SHARD === "engine2"
  const engineC = SHARD === "all" || SHARD === "engine3"
  if (engineA || engineB || engineC) {
  if (engineA) {
  // S9: undo tombstones — revert marks (viewer hides), the NEXT prompt
  // hard-deletes the reverted range (message.removed / part.removed).
  // The share must PHYSICALLY drop those items: without tombstones the
  // upsert-only worker keeps them and they reappear when the marker clears.
  {
    const s9Sandbox = join(suiteDir, "undo")
    const s9Project = join(s9Sandbox, "project")
    mkdirSync(s9Project, { recursive: true })
    const s9UrlFile = join(s9Sandbox, "share-url.txt")
    const s9Env = { OPENSHARE_URL_FILE: s9UrlFile }
    if (process.env.S9_DEBUG) s9Env.OPENSHARE_DEBUG_EVENTS = "1"
    const s9Serve = await startServe({ name: "undo", path: PKG }, s9Sandbox, s9Project, s9Env)
    async function s9Body() {
      const s9sid = await createAndPrompt(s9Serve, "undo turn one")
      await promptSession(s9Serve, s9sid, "undo turn two")
      const s9url = (await waitFor(() => readUrlFile(s9UrlFile), "S9: share created")).trim().split("\n").at(-1)
      const s9id = s9url.split("/").pop()
      await waitForShareData(s9id, (parsed) => {
        const msgs = parsed.data.filter((i) => i.type === "message")
        return parsed.status === "completed" && msgs.length >= 4 ? parsed : undefined
      }, "S9: both turns shared")

      // undo the second turn: revert to its user message
      const messages = await (await httpGet(`${s9Serve.base}/session/${s9sid}/message`)).json()
      const flat = messages.map((m) => m.info ?? m)
      const users = flat.filter((m) => m.role === "user").map((m) => m.id)
      const beforeIds = flat.map((m) => m.id)
      const turn2User = users.at(-1)
      const revRes = await httpGet(`${s9Serve.base}/session/${s9sid}/revert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageID: turn2User }),
        timeoutMs: 30000,
      })
      if (!revRes.ok) throw new Error(`S9 revert ${revRes.status}: ${(await revRes.text()).slice(0, 200)}`)
      const marked = await waitForShareData(s9id, (parsed) => {
        const session = parsed.data.find((i) => i.type === "session")
        return session?.data?.revert?.messageID ? session : undefined
      }, "S9: revert marker visible on the share (viewer hides)")
      check("S9: revert marker on the share", !!marked)

      // re-prompt: cleanup hard-deletes the range; tombstones must purge.
      // (the purge lands with or before the new USER message: cleanup runs
      // before the new prompt persists, so waiting for the new user id
      // guarantees the tombstones have been applied too)
      await promptSession(s9Serve, s9sid, "after undo")
      const purged = await waitForShareData(s9id, (parsed) => {
        const msgs = parsed.data.filter((i) => i.type === "message")
        const newUsers = msgs.filter((i) => i.data.type === "user" && !beforeIds.includes(i.data.id))
        return newUsers.length ? parsed : undefined
      }, "S9: new turn visible (tombstones settled)")
      const afterIds = purged.data.filter((i) => i.type === "message").map((i) => i.data.id)
      // content is embedded in v2 messages: a purged message takes its
      // whole content with it; nothing may carry a removed message's id
      const afterItems = purged.data.filter((i) => i.type === "message")
      // the removed range: everything from the revert point onward
      const removedIds = flat.slice(flat.findIndex((m) => m.id === turn2User)).map((m) => m.id)
      check(
        "S9: reverted user message purged from the share",
        !afterIds.includes(turn2User),
        `messages still present: ${JSON.stringify(afterIds)}`,
      )
      check(
        "S9: reverted turn's embedded content purged",
        !afterItems.some((i) => removedIds.includes(i.data.id)),
        `messages of the removed turn still present: ${JSON.stringify(afterItems.filter((i) => removedIds.includes(i.data.id)).map((i) => i.data.id))}`,
      )
      const sessionAfter = purged.data.find((i) => i.type === "session")
      check("S9: revert marker cleared after re-prompt", !sessionAfter?.data?.revert)
      // first turn survived the purge
      check("S9: kept turn's message still present", afterIds.includes(users[0]))

      // multi-undo: two fresh turns, revert to the FIRST of them, re-prompt
      await promptSession(s9Serve, s9sid, "multi undo A")
      await promptSession(s9Serve, s9sid, "multi undo B")
      const messages2 = await (await httpGet(`${s9Serve.base}/session/${s9sid}/message`)).json()
      const flat2 = messages2.map((m) => m.info ?? m)
      const users2 = flat2.filter((m) => m.role === "user").map((m) => m.id)
      const multiTarget = users2.at(-2) // "multi undo A"
      // everything from the revert point onward gets hard-deleted
      const rangeIds = flat2.slice(flat2.findIndex((m) => m.id === multiTarget)).map((m) => m.id)
      const rev2 = await httpGet(`${s9Serve.base}/session/${s9sid}/revert`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageID: multiTarget }),
        timeoutMs: 30000,
      })
      if (!rev2.ok) throw new Error(`S9 multi revert ${rev2.status}: ${(await rev2.text()).slice(0, 200)}`)
      await promptSession(s9Serve, s9sid, "after multi undo")
      const purged2 = await waitForShareData(s9id, (parsed) => {
        const msgs = parsed.data.filter((i) => i.type === "message").map((i) => i.data.id)
        const newUsers = parsed.data.filter((i) => i.type === "message" && i.data.type === "user" && !rangeIds.includes(i.data.id) && !beforeIds.includes(i.data.id))
        return newUsers.length && !msgs.some((id) => rangeIds.includes(id)) ? parsed : undefined
      }, "S9: multi-undo range purged (both turns)")
      const finalIds = purged2.data.filter((i) => i.type === "message").map((i) => i.data.id)
      check("S9: multi-undo: entire reverted range gone", !finalIds.some((id) => rangeIds.includes(id)))
      check("S9: multi-undo: kept history intact", finalIds.includes(users[0]))
    }
    try {
      await s9Body()
    } catch (error) {
      const lines = s9Serve
        .output()
        .split("\n")
        .filter((l) => l.includes("[openshare]") || l.includes("removed"))
        .join("\n")
      console.log(`--- S9 serve [openshare] log ---\n${lines || "(none)"}\n---`)
      throw error
    } finally {
      await stopServe(s9Serve)
    }
  }
  // S10: completed debounce — idle between sequential prompts must NOT
  // flip the share to completed instantly (4s delay here); a genuinely
  // finished session settles to completed after the window; a killed
  // process (dispose) flushes the pending completed immediately.
  {
    const stSandbox = join(suiteDir, "status")
    const stProject = join(stSandbox, "project")
    mkdirSync(stProject, { recursive: true })
    const stUrlFile = join(stSandbox, "share-url.txt")
    const stServe = await startServe({ name: "status", path: PKG }, stSandbox, stProject, {
      OPENSHARE_URL_FILE: stUrlFile,
      OPENSHARE_COMPLETED_DELAY_MS: "4000",
      // stderr ladder, "url" rung: announce lines stay, status/banner lines
      // drop (the CI shape: clean logs, scrapeable share URL)
      OPENSHARE_ANNOUNCE_STDERR: "url",
    })
    // idle-flush latency serve runs CONCURRENTLY on its own port (the old
    // serial ordering existed only because both serves shared one port);
    // its probes are independent of everything below
    const latSandbox = join(suiteDir, "latency")
    const latProject = join(latSandbox, "project")
    mkdirSync(latProject, { recursive: true })
    const latUrlFile = join(latSandbox, "share-url.txt")
    const latChain = (async () => {
      const latServe = await startServe({ name: "latency", path: PKG }, latSandbox, latProject, {
        OPENSHARE_URL_FILE: latUrlFile,
        OPENSHARE_DEBOUNCE_MS: "8000",
        OPENSHARE_COMPLETED_DELAY_MS: "300",
        // stderr ladder, "status" rung: status/banner lines print, the
        // share URL never does (the public-CI shape)
        OPENSHARE_ANNOUNCE_STDERR: "status",
      }, SERVE_PORT + 8)
      try {
        await createAndPrompt(latServe, "latency probe")
        const latUrl = (await waitFor(() => readUrlFile(latUrlFile), "S10: latency share url")).trim().split("\n").at(-1)
        const latId = latUrl.split("/").pop()
        const t0 = Date.now()
        await waitForShareData(latId, (parsed) => {
          const msgs = parsed.data.filter((i) => i.type === "message" && i.data?.type === "user")
          return msgs.length ? parsed : undefined
        }, "S10: turn-end content visible")
        const latency = Date.now() - t0
        check("S10: turn-end content flushed immediately (<3s despite 8s interval)", latency < 3000, `${latency}ms`)
        const latOut = latServe.output()
        check("S10: ladder status keeps the mode banner", latOut.includes("[openshare] share mode:"), latOut.split("\n").filter((l) => l.includes("[openshare]")).slice(0, 2).join(" | "))
        check("S10: ladder status never prints the share URL", !latOut.includes("[openshare] live: ") && !latOut.includes("[openshare] url file:"), latOut.split("\n").filter((l) => l.includes("live:")).slice(0, 2).join(" | "))
      } finally {
        await stopServe(latServe)
      }
    })()
    try {
      const stsid = await createAndPrompt(stServe, "status debounce")
      const sturl = (await waitFor(() => readUrlFile(stUrlFile), "S10: share created")).trim().split("\n").at(-1)
      const stid = sturl.split("/").pop()
      // wait for the assistant response to land, then check the status is
      // still live well inside the 8s window
      await waitForShareData(stid, (parsed) => {
        // v2 drops step-start/finish parts: the signal is a non-empty
        // assistant text entry (v1 counted >=2 part items incl. steps)
        const hasResponse = (parsed.data ?? []).some(
          (i) => i.type === "message" && i.data?.type === "assistant" && (i.data?.content ?? []).some((c) => c?.type === "text" && c?.text),
        )
        return hasResponse ? parsed : undefined
      }, "S10: response parts synced")
      await sleep(900)
      const mid = await (await httpGet(`${WORKER_URL}/api/share/${stid}/data`)).json()
      check("S10: status still live inside the debounce window", mid.status === "live", `status=${mid.status}`)
      const done = await waitForShareData(stid, (parsed) => (parsed.status === "completed" ? parsed : undefined), "S10: completed after the window (4s)")
      check("S10: settles to completed after the delay", done.status === "completed")

      // ladder at "url": announce lines present, banner/status lines absent
      const stOut = stServe.output()
      check("S10: ladder url keeps the live: announce", stOut.includes("[openshare] live: "), stOut.split("\n").filter((l) => l.includes("[openshare]")).slice(0, 3).join(" | "))
      check("S10: ladder url drops the mode banner", !stOut.includes("[openshare] share mode:"), stOut.split("\n").filter((l) => l.includes("share mode")).slice(0, 2).join(" | "))

      // dispose-flush: a GRACEFUL process exit while the 8s pending timer
      // is armed must still land the final completed (the `opencode run`
      // CI contract — a hard kill never runs dispose, so this drives a
      // real run to natural exit)
      const runSid = await new Promise((resolve, reject) => {
        const child = spawn("opencode", ["run", "-m", "mock/mock-1", "--message", "dispose flush probe"], {
          cwd: stProject,
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            XDG_CONFIG_HOME: join(stSandbox, "xdg"),
            XDG_DATA_HOME: join(stSandbox, "xdg-data"),
            XDG_STATE_HOME: join(stSandbox, "xdg-state-run"),
            OPENCODE_CONFIG: join(stSandbox, "opencode.json"),
            OPENSHARE_WORKER_URL: WORKER_URL,
            OPENSHARE_CREATE_TOKEN: "suite-create-token",
            OPENSHARE_URL_FILE: stUrlFile,
            OPENSHARE_SPOOL_DIR: join(stSandbox, "spool"),
            OPENSHARE_DEBOUNCE_MS: "300",
            OPENSHARE_COMPLETED_DELAY_MS: "8000",
          },
        })
        let err = ""
        child.stdout.on("data", (d) => (err += d))
        child.stderr.on("data", (d) => (err += d))
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`run exit ${code}: ${err.slice(-300)}`))))
        child.on("error", reject)
      })
      const runUrl = (await waitFor(() => readUrlFile(stUrlFile), "S10: run share url written")).trim().split("\n").at(-1)
      const runId = runUrl.split("/").pop()
      const flushed = await waitForShareData(runId, (parsed) => (parsed.status === "completed" ? parsed : undefined), "S10: dispose flushed pending completed (graceful run exit)")
      check("S10: graceful run exit still lands final completed despite the delay", flushed.status === "completed")

      // idle-flush latency + real retry + terminal error run AFTER the
      // stServe probes below (a second serve rebinds the port and would
      // kill stServe); ordering documented here, blocks follow.

      // real retry path: mock LLM answers 429 once (retry-after 1s);
      // opencode recovers -> the share must end completed, NOT error
      // (recovered retries are forgiven by the next busy)
      const linesBeforeRetry = ((await readUrlFile(stUrlFile)) ?? "").trim().split("\n").filter(Boolean).length
      await createAndPrompt(stServe, "transient probe RETRY_ONCE").catch(() => {})
      const retryUrl = (
        await waitFor(async () => {
          const lines = ((await readUrlFile(stUrlFile)) ?? "").trim().split("\n").filter(Boolean)
          return lines.length > linesBeforeRetry ? lines.at(-1) : undefined
        }, "S10: retry share url")
      )
      const retryId = retryUrl.split("/").pop()
      const retried = await waitForShareData(retryId, (parsed) => (parsed.status === "completed" ? parsed : undefined), "S10: recovered retry ends completed")
      check("S10: recovered 429 retry -> completed (not error)", retried.status === "completed", `status=${retried.status}`)

      // terminal error path: mock LLM hard-fails every request with a
      // NON-retryable 4xx (a 5xx would ride opencode's own retry ladder,
      // 2+4+8+16+32s); the turn dies immediately as an assistant message
      // with finish:"error" (a 200, not session.error); the share must
      // still say error
      const linesBeforeFail = ((await readUrlFile(stUrlFile)) ?? "").trim().split("\n").filter(Boolean).length
      {
        const created = await httpGet(`${stServe.base}/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "doomed" }),
        })
        const doomed = await created.json()
        await httpGet(`${stServe.base}/session/${doomed.id}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: { providerID: PROVIDER.id, modelID: PROVIDER.model },
            parts: [{ type: "text", text: "suite: doomed probe FAIL_HARD" }],
          }),
          timeoutMs: 150000,
        }).catch(() => {})
      }
      const failUrl = (
        await waitFor(async () => {
          const lines = ((await readUrlFile(stUrlFile)) ?? "").trim().split("\n").filter(Boolean)
          return lines.length > linesBeforeFail ? lines.at(-1) : undefined
        }, "S10: fail share url")
      )
      const failId = failUrl.split("/").pop()
      const failed = await waitForShareData(failId, (parsed) => (parsed.status === "error" ? parsed : undefined), "S10: hard failure ends error")
      check("S10: terminal failure -> error status", failed.status === "error", `status=${failed.status}`)
    } catch (error) {
      // S10 spans three serves and a raw `opencode run`; name the failing
      // step so a "fetch failed" under matrix load is attributable
      const s10Lines = stServe.output().split("\n").filter((l) => l.includes("[openshare]")).slice(-25).join("\n")
      console.log("--- S10 serve [openshare] log ---")
      console.log(s10Lines || "(none)")
      console.log("--- S10 error:", String(error?.stack ?? error).split("\n").slice(0, 8).join(" <- "), "| cause:", String((error?.cause?.code ?? "") + " " + (error?.cause?.message ?? error?.cause ?? "")).slice(0, 200))
      throw error
    } finally {
      await stopServe(stServe)
    }

    // join the concurrent latency/ladder chain (booted above stServe)
    await latChain
  }
  } // end engineA
  if (engineB) {

  // S11: turn-scoped sockets (suite worker: 127.0.0.1 -> auto -> turn,
  // TURN_GRACE_MS=2000): settle -> grace -> clean drop; the next prompt
  // reconnects on demand and nothing is lost
  {
    const s11Sandbox = join(suiteDir, "turn")
    const s11Project = join(s11Sandbox, "project")
    mkdirSync(s11Project, { recursive: true })
    const s11UrlFile = join(s11Sandbox, "share-url.txt")
    const s11Env = { OPENSHARE_URL_FILE: s11UrlFile, OPENSHARE_DEBUG_EVENTS: "1" }
    const s11Serve = await startServe({ name: "turn", path: PKG }, s11Sandbox, s11Project, s11Env)
    try {
      const sid = await createAndPrompt(s11Serve, "turn lifecycle probe")
      const url = (await waitFor(() => readUrlFile(s11UrlFile), "S11: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      await waitForShareData(id, (parsed) => (parsed.status === "completed" ? parsed : undefined), "S11: turn settled (completed)")
      // grace is 2s; wait past it for the deliberate drop
      await waitFor(() => (s11Serve.output().includes("turn: drop socket (turn end)") ? true : undefined), "S11: socket dropped after grace")
      check("S11: socket dropped after settle+grace", true)
      // next turn: reconnect on demand, content + live status must return
      await promptSession(s11Serve, sid, "turn two after drop")
      const revived = await waitForShareData(id, (parsed) => {
        // v2 messages: turn two means a SECOND user message
        const users = parsed.data.filter((i) => i.type === "message" && i.data?.type === "user")
        return users.length >= 2 ? parsed : undefined
      }, "S11: post-drop turn content landed (reconnect)")
      check("S11: post-drop turn content landed", !!revived)
      const done2 = await waitForShareData(id, (parsed) => (parsed.status === "completed" ? parsed : undefined), "S11: second turn settles too")
      check("S11: second turn settles completed", done2.status === "completed")
    } finally {
      await stopServe(s11Serve)
    }
  }

  // S12: worker finalize — plugin socket dies WITHOUT goodbye (kill, crash):
  // after FINALIZE_AFTER_MS (4s in the suite) the share settles "interrupted";
  // a completed share is never touched
  {
    // the plugin mints the share id and opens the share's own socket
    const s12id = randomBytes(16).toString("hex")
    const ws = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${s12id}/ws?role=plugin&token=${CREATE_TOKEN}`)
    const opened = await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true })
      ws.addEventListener("error", () => reject(new Error("S12 ws open failed")), { once: true })
    })
    const init = await new Promise((resolve, reject) => {
      ws.addEventListener("message", (ev) => resolve(JSON.parse(String(ev.data))), { once: true })
      ws.send(JSON.stringify({ op: "init", create: { sessionID: "ses_s12_finalize", ttlDays: 1 } }))
      setTimeout(() => reject(new Error("S12 init timeout")), 10000)
    })
    check("S12: raw ws share created", init.ok === true)
    const syncAck = await new Promise((resolve, reject) => {
      ws.addEventListener("message", (ev) => resolve(JSON.parse(String(ev.data))), { once: true })
      ws.send(JSON.stringify({ op: "sync", items: [{ type: "session", data: { id: "ses_s12_finalize" } }], status: "live" }))
      setTimeout(() => reject(new Error("S12 sync timeout")), 10000)
    })
    check("S12: live sync acked", syncAck.op === "ack")
    ws.close() // NO delete: vanish like a killed process
    const fin = await waitForShareData(init.id, (parsed) => (parsed.status === "interrupted" ? parsed : undefined), "S12: share finalized to interrupted")
    check("S12: no-goodbye death -> interrupted", fin.status === "interrupted")
    // cleanup
    await httpGet(`${WORKER_URL}/api/share/${init.id}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: init.secret }) })
  }

  // S13: queued-prompt semantics (v1 mirrors the host): a prompt queued
  // behind a running turn persists immediately and may appear on the
  // share BEFORE the current turn finishes — host-faithful. What must
  // hold: message ORDER (U1 < A1 < U2 < A2 by time.created — the queued
  // prompt never reorders the streaming assistant above it), the slow
  // turn's content stays attached to A1, and the queued prompt still
  // gets its own answer after the turn drains.
  {
    const s13Sandbox = join(suiteDir, "queued")
    const s13Project = join(s13Sandbox, "project")
    mkdirSync(s13Project, { recursive: true })
    const s13UrlFile = join(s13Sandbox, "share-url.txt")
    const s13Env = { OPENSHARE_URL_FILE: s13UrlFile }
    const s13Serve = await startServe({ name: "queued", path: PKG }, s13Sandbox, s13Project, s13Env)
    try {
      const sid = await createAndPrompt(s13Serve, "queued prompt probe")
      const url = (await waitFor(() => readUrlFile(s13UrlFile), "S13: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      // turn 1: slow (streams ~2.5s); fire prompt 2 ~800ms in — the
      // runner is busy, so the host queues it
      const p1 = promptSession(s13Serve, sid, "slow one SLOW_TURN")
      await sleep(800)
      const p2 = promptSession(s13Serve, sid, "queued behind it")
      await Promise.all([p1, p2])
      const settled = await waitForShareData(id, (parsed) => {
        if (parsed.status !== "completed") return undefined
        const msgs = parsed.data.filter((i) => i.type === "message" && i.data?.type)
        const users = msgs.filter((m) => m.data.type === "user")
        const assistants = msgs.filter((m) => m.data.type === "assistant")
        return users.length >= 2 && assistants.length >= 2 ? parsed : undefined
      }, "S13: both turns landed")
      const msgs = settled.data
        .filter((i) => i.type === "message" && (i.data?.type === "user" || i.data?.type === "assistant") && i.data?.time?.created)
        .sort((a, b) => a.data.time.created - b.data.time.created)
      // createAndPrompt bootstraps one probe turn (U0 A0); the scenario's
      // own messages are the LAST four
      const roles = msgs.slice(-4).map((m) => (m.data.type === "user" ? "U" : "A")).join("")
      check("S13: message order U1 A1 U2 A2", roles === "UAUA", roles)
      const a1 = msgs.filter((m) => m.data.type === "assistant").at(-2)
      const a1Text = (a1?.data?.content ?? []).some((c) => c?.type === "text" && String(c?.text ?? "").includes("slow turn complete"))
      check("S13: slow turn's content stayed on its own message", a1Text, JSON.stringify((a1?.data?.content ?? []).map((c) => c.type)))
      const u2 = msgs.filter((m) => m.data.type === "user")[1]
      const a2 = msgs.filter((m) => m.data.type === "assistant")[1]
      check("S13: queued prompt answered after drain", !!(u2 && a2 && a2.data.time.created >= u2.data.time.created), `${u2?.data?.time?.created} vs ${a2?.data?.time?.created}`)
    } finally {
      await stopServe(s13Serve)
    }
  }

  // S15: per-share pause + backfill. Flipping the share tier's paused
  // flag stops the ENGINE from syncing (the page freezes at its last rev
  // while the session keeps taking turns); unpausing drains everything
  // the pause queued. The metadata PATCH is the exact write the TUI
  // dashboard makes (the binding mirror; the engine resolves the config
  // tier above it).
  {
    const s15Sandbox = join(suiteDir, "paused")
    const s15Project = join(s15Sandbox, "project")
    mkdirSync(s15Project, { recursive: true })
    const s15UrlFile = join(s15Sandbox, "share-url.txt")
    const s15Serve = await startServe({ name: "paused", path: PKG }, s15Sandbox, s15Project, { OPENSHARE_URL_FILE: s15UrlFile, OPENSHARE_DEBUG_EVENTS: "1", OPENSHARE_PARKED_PROBE_MS: "2000", OPENSHARE_BINDING_WRITE_MS: "1000" })
    try {
      const sid = await createAndPrompt(s15Serve, "pause probe")
      const url = (await waitFor(() => readUrlFile(s15UrlFile), "S15: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      const shareJson = async () => (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()
      const userCount = (p) => p.data.filter((i) => i.type === "message" && i.data?.type === "user").length
      const base = await waitForShareData(id, (p) => (userCount(p) >= 1 ? p : undefined), "S15: baseline turn visible")
      const revBase = base.rev
      const usersBase = userCount(base)
      const patchOpts = async (optsPatch) => {
        const info = await (await httpGet(`${s15Serve.base}/session/${sid}`)).json()
        const md = { ...(info.metadata ?? {}) }
        const osh = { ...(md.openshare ?? {}), enabled: true }
        const nextOpts = { ...(osh.opts ?? {}), ...optsPatch }
        for (const k of Object.keys(nextOpts)) if (nextOpts[k] === undefined) delete nextOpts[k]
        osh.opts = nextOpts
        md.openshare = osh
        await httpGet(`${s15Serve.base}/session/${sid}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ metadata: md }) })
      }
      await patchOpts({ paused: true })
      // the dashboard's other half: the REST PATCH gates the server (v1
      // hosts do not emit session.updated for metadata-only changes, so
      // the server-side block is what enforces the freeze; v2 hosts also
      // stop flushing engine-side)
      const s15Info = await (await httpGet(`${s15Serve.base}/session/${sid}`)).json()
      const s15Entry = s15Info?.metadata?.openshare?.servers?.[WORKER_URL]
      const s15Pause = await fetch(`${WORKER_URL}/api/share/${s15Entry?.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: s15Entry?.secret, paused: true }),
      })
      check("S15: pause PATCH ok", s15Pause.ok, `${s15Pause.status}`)
      await sleep(600) // in-flight syncs settle against the closed gate
      await promptSession(s15Serve, sid, "turn while paused")
      await sleep(3000) // past the turn-end flush: the gate must hold
      const frozen = await shareJson()
      if (frozen.rev !== revBase) {
        // content stayed (users unchanged) but a frame applied: show which
        console.log(`  S15 plugin trace (rev moved ${revBase}->${frozen.rev} while paused):\n${(s15Serve.output?.() ?? "").split(/\r?\n/).filter((l) => /openshare/.test(l) && /frame:|send raw|send sync|nack|refused|paus|park|reconcil|ack/.test(l)).slice(-25).join("\n")}`)
      }
      check("S15: page frozen while paused", frozen.rev === revBase && userCount(frozen) === usersBase, `rev ${frozen.rev} vs ${revBase}, users ${userCount(frozen)} vs ${usersBase}`)
      await patchOpts({ paused: undefined })
      const s15Unpause = await fetch(`${WORKER_URL}/api/share/${s15Entry?.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: s15Entry?.secret, paused: false }),
      })
      check("S15: unpause PATCH ok", s15Unpause.ok, `${s15Unpause.status}`)
      const caughtUp = await waitForShareData(id, (p) => (userCount(p) > usersBase && p.rev > revBase ? p : undefined), "S15: backfill after unpause").catch((e) => {
        // the pause machinery is engine-internal: on failure, surface the
        // plugin's own event trace so the cause is in the failure, not in
        // a deleted sandbox
        console.log(`  S15 plugin trace (pause-relevant):\n${(s15Serve.output?.() ?? "").split(/\r?\n/).filter((l) => /openshare/.test(l) && /paus|park|reconcil|nack|refused|probe|flush skip|frame:|send raw|opening|init/.test(l)).slice(-70).join("\n")}`)
        throw e
      })
      check("S15: unpause backfilled the paused turn", userCount(caughtUp) > usersBase && caughtUp.rev > revBase, `rev ${caughtUp.rev} vs ${revBase}, users ${userCount(caughtUp)} vs ${usersBase}`)
    } finally {
      await stopServe(s15Serve)
    }
  }

  // S16: out-of-band unpause. The pause gate lives on the server AND in
  // the plugin's local tiers; S15 clears both. Clearing ONLY the server
  // (the osh console, a raw PATCH) used to leave the plugin parked
  // forever - a live TUI never re-initializes, so it never learned the
  // gate had lifted, and the share froze while the page said "live".
  // The parked probe asks the server; its ack reconciles the local gate.
  {
    const s16Sandbox = join(suiteDir, "oobunpause")
    const s16Project = join(s16Sandbox, "project")
    mkdirSync(s16Project, { recursive: true })
    const s16UrlFile = join(s16Sandbox, "share-url.txt")
    const s16Serve = await startServe({ name: "oobunpause", path: PKG }, s16Sandbox, s16Project, { OPENSHARE_URL_FILE: s16UrlFile, OPENSHARE_BINDING_WRITE_MS: "1000", OPENSHARE_PARKED_PROBE_MS: "2000" })
    try {
      const sid = await createAndPrompt(s16Serve, "oob unpause probe")
      const url = (await waitFor(() => readUrlFile(s16UrlFile), "S16: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      const shareJson = async () => (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()
      const userCount = (p) => p.data.filter((i) => i.type === "message" && i.data?.type === "user").length
      const base = await waitForShareData(id, (p) => (userCount(p) >= 1 ? p : undefined), "S16: baseline turn visible")
      // the baseline turn has late writers (its completed flush, the model's
      // registry tool set that lands async): the frozen-rev baseline is a
      // rev that holds still, not the first read that shows the prompt
      const revBase = await waitFor(async () => {
        const before = (await shareJson()).rev
        await sleep(1200)
        return (await shareJson()).rev === before ? before : false
      }, "S16: baseline rev settled", 30000)
      const usersBase = userCount(base)
      const patchOpts = async (optsPatch) => {
        const info = await (await httpGet(`${s16Serve.base}/session/${sid}`)).json()
        const md = { ...(info.metadata ?? {}) }
        const osh = { ...(md.openshare ?? {}), enabled: true }
        const nextOpts = { ...(osh.opts ?? {}), ...optsPatch }
        for (const k of Object.keys(nextOpts)) if (nextOpts[k] === undefined) delete nextOpts[k]
        osh.opts = nextOpts
        md.openshare = osh
        await httpGet(`${s16Serve.base}/session/${sid}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ metadata: md }) })
      }
      const s16Info = await (await httpGet(`${s16Serve.base}/session/${sid}`)).json()
      const s16Entry = s16Info?.metadata?.openshare?.servers?.[WORKER_URL]
      const serverPatch = (paused) => fetch(`${WORKER_URL}/api/share/${s16Entry?.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ secret: s16Entry?.secret, paused }) })
      // pause BOTH tiers (the dashboard's full write)
      await patchOpts({ paused: true })
      check("S16: pause PATCH ok", (await serverPatch(true)).ok)
      await sleep(600)
      await promptSession(s16Serve, sid, "turn parked under pause")
      await sleep(3000)
      const parked = await shareJson()
      check("S16: page frozen while paused", parked.rev === revBase && userCount(parked) === usersBase, `rev ${parked.rev} vs ${revBase}`)
      // clear ONLY the server: the plugin's local tiers still say paused
      check("S16: oob unpause PATCH ok", (await serverPatch(false)).ok)
      // the parked probe fires within 30s; the ack reconciles + drains
      const drained = await waitForShareData(id, (p) => (userCount(p) > usersBase && p.rev > revBase ? p : undefined), "S16: parked turn drains after out-of-band unpause")
      check("S16: parked turn drained after oob unpause", userCount(drained) > usersBase && drained.rev > revBase, `rev ${drained.rev} vs ${revBase}, users ${userCount(drained)} vs ${usersBase}`)
      // the reconcile persists the correction into the binding tier
      await sleep(1500)
      const reconciledInfo = await (await httpGet(`${s16Serve.base}/session/${sid}`)).json()
      const reconciledPaused = reconciledInfo?.metadata?.openshare?.opts?.paused
      check("S16: local gate reconciled (binding opts.paused cleared)", reconciledPaused === undefined, `opts.paused=${JSON.stringify(reconciledPaused)}`)
    } finally {
      await stopServe(s16Serve)
    }
  }

  // S17: turn-mode persistence (the CI bundle's default). Unwatched, a
  // turn writes nothing until it ends: a slow turn's prompt is NOT on
  // the share mid-turn, the whole turn lands at idle, and nothing more
  // is written between turns. A viewer opened mid-turn flips the share
  // to live: the prompt lands while the turn still runs.
  {
    const s17Sandbox = join(suiteDir, "turnmode")
    const s17Project = join(s17Sandbox, "project")
    mkdirSync(s17Project, { recursive: true })
    const s17UrlFile = join(s17Sandbox, "share-url.txt")
    // an 8s live interval: a mid-turn landing can only be the viewer flip
    const s17Serve = await startServe({ name: "turnmode", path: PKG }, s17Sandbox, s17Project, { OPENSHARE_URL_FILE: s17UrlFile, OPENSHARE_SYNC_MODE: "turn", OPENSHARE_DEBOUNCE_MS: "8000" })
    try {
      const sid = await createAndPrompt(s17Serve, "turn-mode baseline")
      const url = (await waitFor(() => readUrlFile(s17UrlFile), "S17: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      const shareJson = async () => (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()
      const userCount = (p) => p.data.filter((i) => i.type === "message" && i.data?.type === "user").length
      const replies = (p) => p.data.filter((i) => i.type === "message" && i.data?.type === "assistant" && (i.data?.content ?? []).some((c) => c?.type === "text" && c?.text)).length
      const base = await waitForShareData(id, (p) => (userCount(p) >= 1 && replies(p) >= 1 ? p : undefined), "S17: baseline turn landed")
      check("S17: the baseline turn landed whole at its end", base.status === "live" || base.status === "completed", `status=${base.status}`)
      const p2 = promptSession(s17Serve, sid, "slow one SLOW_TURN")
      await sleep(1000) // the slow turn streams ~2.5s: still mid-turn
      const mid = await shareJson()
      check("S17: mid-turn, an unwatched turn-mode share has no prompt yet", userCount(mid) === 1, `users ${userCount(mid)} rev ${mid.rev}`)
      const viewer = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${id}/ws?paged=1`)
      await new Promise((resolve, reject) => {
        viewer.onopen = () => resolve(undefined)
        viewer.onerror = () => reject(new Error("S17 viewer ws failed"))
        setTimeout(() => reject(new Error("S17 viewer open timeout")), 8000)
      })
      const live = await waitForShareData(id, (p) => (userCount(p) >= 2 ? p : undefined), "S17: a viewer flips the share to live mid-turn")
      check("S17: a viewer mid-turn brings the prompt up while the turn runs", live.status === "live" && replies(live) === 1, `status=${live.status} users=${userCount(live)} replies=${replies(live)}`)
      viewer.close()
      await p2
      const done = await waitForShareData(id, (p) => (p.status === "completed" && replies(p) >= 2 ? p : undefined), "S17: turn-end flush")
      check("S17: the turn lands at its end (completed, both replies)", done.status === "completed" && replies(done) >= 2 && userCount(done) >= 2, `status=${done.status} users=${userCount(done)} replies=${replies(done)}`)
      await sleep(3000) // no live interval, no unwatched timer due: the rev holds
      const after = await shareJson()
      check("S17: nothing is written between turns", after.rev === done.rev, `rev ${done.rev} -> ${after.rev}`)
    } finally {
      await stopServe(s17Serve)
    }
  }

  // S18: live hints. While a viewer has the share open, the turn's content
  // reaches the viewer socket as ephemeral hint frames (op:"hint"); every
  // hint extends the persisted rev it was cut from (nothing is written for
  // it), and the turn-end flush lands the turn for good. A viewer joining
  // mid-turn gets the text streamed BEFORE the join (the merged parts grow
  // with the stream), and a secret the model prints mid-stream is redacted
  // in hints exactly as it is in the persisted frame.
  {
    const s18Sandbox = join(suiteDir, "hints")
    const s18Project = join(s18Sandbox, "project")
    mkdirSync(s18Project, { recursive: true })
    const s18UrlFile = join(s18Sandbox, "share-url.txt")
    // a 20s interval on both cadences: nothing mid-turn can be a persist
    const s18Serve = await startServe({ name: "hints", path: PKG }, s18Sandbox, s18Project, { OPENSHARE_URL_FILE: s18UrlFile, OPENSHARE_DEBOUNCE_MS: "20000", OPENSHARE_UNWATCHED_DEBOUNCE_MS: "20000", OPENSHARE_HINT_MS: "300" }, SERVE_PORT + 9)
    try {
      const sid = await createAndPrompt(s18Serve, "hints baseline")
      const url = (await waitFor(() => readUrlFile(s18UrlFile), "S18: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      const p = promptSession(s18Serve, sid, "stream one STREAM_TURN")
      p.catch(() => {}) // awaited below; a failure before that must not be an unhandled rejection
      await sleep(1300) // ~5 chunks streamed with nobody watching
      const viewer = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${id}/ws?paged=1`)
      const hints = []
      const frames = []
      const textOf = (e) => (e.i ? (e.i.data?.content ?? []).map((c) => c?.text ?? "").join("") : e.p ? e.p.p?.text ?? "" : e.a?.t ?? "")
      viewer.onmessage = (m) => {
        const f = JSON.parse(m.data)
        if (f.op === "hint") hints.push(f)
        else if (f.op === "frame") frames.push(f)
      }
      await new Promise((resolve, reject) => {
        viewer.onopen = () => resolve(undefined)
        viewer.onerror = () => reject(new Error("S18 viewer ws failed"))
        setTimeout(() => reject(new Error("S18 viewer open timeout")), 8000)
      })
      // the join flush lands the turn so far: the pre-join chunks ride it
      const joined = await waitFor(() => (frames.some((f) => (f.items ?? []).some((i) => i.type === "message" && i.data?.type === "assistant" && (i.data?.content ?? []).some((c) => c?.text?.includes("chunk1")))) ? frames : undefined), "S18: the join flush carries the pre-join text", 15000)
      // the JOIN flush is the frame that first carries the streamed text; by
      // the time this polls, the turn may already have ended and landed a
      // later frame, so the last frame is not necessarily the join
      const hasJoin = (f) => (f.items ?? []).some((i) => i.type === "message" && i.data?.type === "assistant" && (i.data?.content ?? []).some((c) => c?.text?.includes("chunk1")))
      const rev0 = frames.find(hasJoin).rev
      const before = (await (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()).rev
      check("S18: a viewer joining mid-turn lands the text streamed before the join", rev0 > 0 && before >= rev0, `rev ${rev0}`)
      // the text rides the JOIN flush itself (the first full frame after
      // the attach), not the turn's end flush: a turn that ended before
      // the viewer joined cannot show this and is reported as such
      check("S18: the join flush itself carries the text streamed before the join", frames.find((f) => f.kind !== "paged")?.rev === rev0, `join frame rev ${frames.find((f) => f.kind !== "paged")?.rev}, text at rev ${rev0}`)
      await waitFor(() => (hints.length >= 3 ? hints : undefined), "S18: hints while the turn runs", 30000)
      const grown = hints.map((h) => h.e.map(textOf).join(""))
      const midRev = (await (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()).rev
      const all = grown.join("")
      check("S18: a watched turn streams hints to the viewer", hints.length >= 3, `${hints.length} hints`)
      check("S18: the hints carry the turn's text as it grows", all.includes("chunk") && grown.some((x) => x.length > 0), `${grown.filter((t) => t).length} text-bearing hints, ${all.length} chars`)
      const frameRevs = frames.map((f) => f.rev)
      check("S18: every hint extends a rev the viewer was persisted, none moved it", hints.every((h) => frameRevs.includes(h.rev) && h.rev >= rev0) && midRev >= rev0, `hint revs ${[...new Set(hints.map((h) => h.rev))].join(",")} frame revs ${[...new Set(frameRevs)].join(",")}`)
      check("S18: a secret printed mid-stream is redacted in the hints", !JSON.stringify(hints).includes("AKIA") && JSON.stringify(hints).includes("redacted"), JSON.stringify(hints).match(/redacted[^"]{0,30}/)?.[0] ?? "(no redaction marker seen)")
      viewer.close()
      await p
      const done = await waitForShareData(id, (p) => (p.status === "completed" && p.data.filter((i) => i.type === "message" && i.data?.type === "assistant" && (i.data?.content ?? []).some((c) => c?.type === "text" && c?.text)).length >= 2 ? p : undefined), "S18: turn-end flush")
      check("S18: the turn lands for good at its end, redacted the same way", done.rev > rev0 && !JSON.stringify(done).includes("AKIA") && JSON.stringify(done).includes("redacted"), `rev ${rev0} -> ${done.rev}`)
    } finally {
      await stopServe(s18Serve)
    }
  }
  } // end engineB
  if (engineC) {
  // S19: a frame the server never answers cannot stop the share. The
  // engine talks to a proxy (scripts/stall-proxy.mjs) that completes every
  // handshake and, on demand, swallows sync frames or refuses them for
  // good. A sync with no answer inside the timeout is a strike: the
  // socket is dropped and the frames replayed; on the third the oldest
  // frame in flight is set aside (kept on disk, the chip turns red) and
  // the share moves on. A final refusal sets its frame aside at once.
  {
    const proxyPort = Number(process.env.OPENSHARE_STALL_PROXY_PORT) > 0 ? Number(process.env.OPENSHARE_STALL_PROXY_PORT) : 8799
    const proxy = spawn("bun", [here("stall-proxy.mjs"), String(proxyPort), WORKER_URL], { stdio: ["ignore", "pipe", "pipe"] })
    let proxyLog = ""
    proxy.stderr.on("data", (d) => (proxyLog += String(d)))
    proxy.stdout.on("data", (d) => (proxyLog += String(d)))
    const control = async (mode) => {
      const r = await httpGet(`http://127.0.0.1:${proxyPort}/__stall`, mode ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) } : {})
      return r.ok ? r.json() : undefined
    }
    const s19Sandbox = join(suiteDir, "acktimeout")
    const s19Project = join(s19Sandbox, "project")
    mkdirSync(s19Project, { recursive: true })
    const s19UrlFile = join(s19Sandbox, "share-url.txt")
    const s19Spool = join(s19Sandbox, "spool")
    let s19Serve
      const s19Failures = failures.length
      // the engine's own words for whatever went wrong: on a thrown wait and on a failed check alike
      const dump = async () => {
        console.log("--- S19 serve [openshare] log ---")
        console.log(s19Serve?.output().split("\n").filter((l) => l.includes("[openshare]")).slice(-90).join("\n") || "(none)")
        console.log("--- S19 proxy log ---")
        console.log(proxyLog.trim() || "(none)")
        console.log(`--- S19 proxy counters: ${JSON.stringify(await control())}, share: ${JSON.stringify(await (async () => { try { const s = await share?.(); return { status: s?.status, rev: s?.rev, items: (s?.data ?? []).length } } catch { return null } })())}`)
      }
    try {
      await waitFor(control, "S19: proxy up", 10000)
      // a short answer timeout keeps the three strikes inside seconds. It
      // must still be longer than a loaded box takes to answer a frame:
      // the engine gives up on every frame that went unanswered three
      // times, good ones included, by design
      s19Serve = await startServe({ name: "acktimeout", path: PKG }, s19Sandbox, s19Project, { OPENSHARE_URL_FILE: s19UrlFile, OPENSHARE_WORKER_URL: `http://127.0.0.1:${proxyPort}`, OPENSHARE_ACK_TIMEOUT_MS: "2500" })
      const sid = await createAndPrompt(s19Serve, "ack timeout baseline")
      const url = (await waitFor(() => readUrlFile(s19UrlFile), "S19: share created")).trim().split("\n").at(-1)
      const id = url.split("/").pop()
      const share = async () => (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()
      const base = await waitForShareData(id, (p) => (p.status === "completed" ? p : undefined), "S19: baseline turn landed")
      // the chip's published state: rejected frames per server
      const state = () => {
        try {
          return JSON.parse(readFileSync(join(s19Spool, `${sid}.sync-state.json`), "utf8"))
        } catch {
          return undefined
        }
      }
      const rejected = () => state()?.servers?.reduce((n, s) => n + (s.rejected ?? 0), 0) ?? 0
      const { toneOf } = await import(pathToFileURL(PKG.replace(/server\.js$/, "sync-state.js")).href)

      // 1. the server goes silent on syncs
      await control("stall")
      await promptSession(s19Serve, sid, "stalled turn S19")
      const aside = await waitFor(() => (rejected() >= 1 ? state() : undefined), "S19: the unanswered frame is set aside", 45000)
      const kept = readdirSync(s19Spool).filter((f) => f.endsWith(".rejected")).map((f) => readFileSync(join(s19Spool, f), "utf8")).join("")
      // the file is appended at once and the state file is published 200 ms
      // later: the file may be ahead of the published count, never behind
      check("S19: after three unanswered sends the oldest frame is set aside and the chip is red", toneOf(aside) === "red" && kept.trim().split("\n").length >= rejected(), `${rejected()} set aside, tone ${toneOf(aside)}`)
      const noAck = s19Serve.output().split("\n").filter((l) => l.includes("no ack for")).length
      const silent = (await control())?.stalled ?? 0
      check("S19: while the server is silent the engine keeps dropping the socket and replaying", noAck >= 3 && silent >= 3, `${noAck} timeouts, ${silent} swallowed syncs`)
      // 2. the server answers again: a new turn lands whole (the stalled
      // turn's other frame was a status the share already had)
      await control("pass")
      await promptSession(s19Serve, sid, "moving on S19")
      const moved = await waitForShareData(id, (p) => (p.status === "completed" && p.data.some((i) => JSON.stringify(i).includes("moving on S19")) ? p : undefined), "S19: the share moves on")
      check("S19: once the server answers again the next turn lands and the share is not stuck", moved.rev > base.rev, `rev ${base.rev} -> ${moved.rev}`)
      // 3. a final refusal ends its frame at once
      const before = rejected()
      await control("refuse")
      await promptSession(s19Serve, sid, "refused turn S19")
      await waitFor(async () => ((await control())?.refused >= 1 && rejected() > before ? true : undefined), "S19: a refused frame is set aside", 20000)
      // the answer timer of a frame the proxy swallowed just before it let
      // go may fire once more, and a refused turn keeps producing frames
      // for a while: wait until the timeouts, the set-aside count and the
      // proxy's refusals all stand still
      let timeouts = 0
      for (let stable = 0, last = "", waited = 0; waited < 12000; waited += 500) {
        await sleep(500)
        timeouts = s19Serve.output().split("\n").filter((l) => l.includes("no ack for")).length
        const now = JSON.stringify([timeouts, rejected(), (await control()).refused])
        stable = now === last ? stable + 500 : 0
        last = now
        if (stable >= 2000) break
      }
      const c = await control()
      check("S19: a frame refused for good is set aside at once and never replayed", Object.values(c.refusedSeqs).every((n) => n === 1) && timeouts <= noAck + 1, `${c.refused} refusals over ${Object.keys(c.refusedSeqs).length} frames, timeouts ${noAck} -> ${timeouts}`)
      // 4. and the share takes the next turn as if nothing happened
      const settled = rejected()
      await control("pass")
      await promptSession(s19Serve, sid, "after refusal S19")
      const after = await waitForShareData(id, (p) => (p.status === "completed" && p.data.some((i) => JSON.stringify(i).includes("after refusal S19")) ? p : undefined), "S19: the next turn lands")
      check("S19: the next turn lands whole and nothing more is set aside", after.status === "completed" && rejected() === settled, `status ${after.status}, ${rejected() - settled} more set aside`)
      // 5. a server that keeps failing ONE frame while it acks the frames
      // behind it: the count is that frame's own, so no later ack starts
      // it over (a count kept per server would never reach three)
      const beforeJam = rejected()
      await control("jam")
      await promptSession(s19Serve, sid, "JAMMEPOISON failing frame S19")
      let jammed
      for (let stable = 0, last = "", waited = 0; waited < 25000; waited += 500) {
        await sleep(500)
        const c = await control()
        const now = JSON.stringify([c.jammedSeqs, rejected()])
        stable = now === last ? stable + 500 : 0
        last = now
        const tries = Object.values(c.jammedSeqs ?? {})
        if (stable >= 2000 && tries.length >= 1 && tries.every((n) => n === 3) && rejected() === beforeJam + tries.length) {
          jammed = c
          break
        }
      }
      check("S19: a frame the server keeps failing is set aside on its own third try, the acked frames beside it are kept", jammed !== undefined, `${JSON.stringify((await control()).jammedSeqs)}, ${rejected() - beforeJam} set aside`)
      // 6. and the share moves on again
      await control("pass")
      await promptSession(s19Serve, sid, "after jam S19")
      const afterJam = await waitForShareData(id, (p) => (p.status === "completed" && p.data.some((i) => JSON.stringify(i).includes("after jam S19")) ? p : undefined), "S19: the turn after the failing frame lands")
      check("S19: the share moves on after the failing frame", afterJam.status === "completed", `status ${afterJam.status}`)
      if (failures.length > s19Failures) await dump()
    } catch (error) {
      await dump()
      throw error
    } finally {
      if (s19Serve) await stopServe(s19Serve)
      try {
        proxy.kill()
      } catch {}
    }
  }
  } // end engineC
  } // end engine shard
} catch (error) {
  console.error("SUITE ERROR:", error.message)
  console.error(error.stack?.split("\n").slice(0, 6).join("\n"))
  failures.push(`suite-error: ${error.message}`)
  // the engine's own account of the run (its error-class lines reach the
  // serve's stderr in every mode)
  try {
    const lines = serveTail().split("\n").filter((l) => l.includes("[openshare]"))
    if (lines.length) console.error(`--- serve [openshare] lines ---\n${lines.slice(-80).join("\n")}\n---`)
  } catch {}
} finally {
  try {
    worker?.kill()
  } catch {}
  try {
    llm?.close()
  } catch {}
  if (!process.env.OPENSHARE_TEST_WORKER_URL) killWranglerSuites() // matrix reuse: don't kill the shared worker
  killPortOwners(SERVE_PORT)
  killPortOwners(LLM_PORT)
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s) — suite FAILED`)
  console.error(`suite dir kept for inspection: ${suiteDir}`)
  clearTimeout(watchdog)
  process.exit(1)
}
// a shard that ran NOTHING is a broken shard, not a green one: the engine
// gate once excluded both engine shards by name and they "passed" in 8s
if (checks === 0) {
  console.error(`\nNO CHECKS RAN for shard "${process.env.OPENSHARE_MANUAL_SHARD ?? "all"}" — the shard gate matches nothing (suite FAILED)`)
  clearTimeout(watchdog)
  process.exit(1)
}
console.log(`\nall ${checks} checks passed`)
rmSync(suiteDir, { recursive: true, force: true })
clearTimeout(watchdog)
process.exit(0)
