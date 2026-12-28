// OpenShare v2 server adapter tests — a scripted mock v2 plugin host.
//
// Verifies createV2ServerSetup() end-to-end against the real worker:
//   V1 manual mode: package declares oc-plugin tui -> sessions dormant
//      until the metadata flag event, then share + backfill with CONVERTED
//      v1 items (v2 flat messages -> message + parts)
//   V2 live content: fine-grained text/step events drive debounced
//      re-syncs through the engine (streaming text lands, idle completes)
//   V3 delete: session.deleted removes the share
//   V4 status seeding: activation of an idle session -> completed

import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sleep, waitFor, httpGet, killPortOwners, bindingUrlOf,
  killWranglerSuites, startWorker, startBunServer, CREATE_TOKEN, WORKER_URL, WORKER_PORT,
} from "./suite-lib.mjs"

// The engines run in this process. Their lines (info and error class) are
// collected instead of printed, with debug events on, so a failed run ends
// with its socket and frame trace and a passing one stays quiet.
process.env.OPENSHARE_DEBUG_EVENTS = "1"
const engineLines = []
const printError = console.error
console.error = (...args) => {
  if (args[0] !== "[openshare]") return printError(...args)
  engineLines.push(args.map(String).join(" "))
  if (engineLines.length > 4000) engineLines.shift()
}
// the whole trace for a passing run too, on request
if (process.env.OPENSHARE_V2_TRACE) process.on("exit", () => printError(`--- engine trace ---\n${engineLines.join("\n")}\n---`))

const distUrl = (name) => new URL(`../dist/${name}`, import.meta.url).href

const WATCHDOG_MS = 6 * 60 * 1000
const watchdog = setTimeout(() => {
  console.error("WATCHDOG: suite exceeded hard time limit — aborting")
  process.exit(124)
}, WATCHDOG_MS)

const failures = []
const check = (label, ok, detail) => {
  if (ok) console.log(`PASS ${label}`)
  else {
    console.log(`FAIL ${label}${detail ? `: ${detail}` : ""}`)
    failures.push(label)
  }
}
// a timer armed with a negative delay is a scheduler bug: the runtime
// clamps it to 1 ms and warns. The engines run in this process, so the
// warning lands here (the flush scheduler used to say "already due" that
// way on a share's first flush and after any idle longer than the interval)
const negativeTimers = []
process.on("warning", (w) => {
  if (w.name === "TimeoutNegativeWarning") negativeTimers.push(String(w.message))
})

const sleepAsync = sleep

/** the spool file name's hash of a server url (core.ts `h8`) */
function h8(url) {
  let h = 5381
  for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, "0")
}

// --- a scripted v2 host -----------------------------------------------------------

function makeMockV2Host() {
  const SID = "ses_v2mock_0001"
  const MSG_USER = "msg_v2mock_u1"
  const MSG_ASSISTANT = "msg_v2mock_a1"

  const now = () => Date.now()
  // stable creation stamps: a message's identity must not change between
  // store re-sets — real hosts keep time.created fixed per message id, and
  // the enqueue-dedupe rev check relies on re-feeds hashing identically
  const T_USER = now() - 50000
  const T_ASSISTANT = now() - 49000
  const T_COMPACTION = now() - 30000
  const store = {
    sessions: new Map(),
    messages: new Map(), // sessionID -> V2Message[]
    updates: [], // recorded session.update calls
    listCalls: [], // recorded message.list queries (the adapter's read pattern)
  }

  const sessionInfo = () => ({
    id: SID,
    slug: "v2-mock",
    projectID: "global",
    directory: "/mock/project",
    parentID: undefined,
    title: "v2 mock session",
    agent: "build",
    model: { providerID: "mockv2", id: "v2model", variant: undefined },
    version: "2.0.0-beta",
    metadata: {},
    time: { created: now() - 60000, updated: now() },
  })

  const userMessage = () => ({
    id: MSG_USER,
    type: "user",
    time: { created: T_USER },
    text: "v2 mock prompt",
  })

  // second user prompt: queued mid-turn (the inbox scenario). Its row
  // EXISTS in the store while queued — mirroring the v2 host persisting
  // the message at inbox-enqueue time — but the share must not see it
  // until inbox.delivered fires.
  const T_USER2 = now() - 20000
  const MSG_USER2 = "msg_v2mock_u2"
  const MSG_USER3 = "msg_v2mock_u3"
  const queuedUserMessage = (id, text, t) => ({
    id,
    type: "user",
    time: { created: t },
    text,
  })

  const assistantMessage = (text) => ({
    id: MSG_ASSISTANT,
    type: "assistant",
    agent: "build",
    model: { providerID: "mockv2", id: "v2model" },
    time: { created: T_ASSISTANT, completed: text === "done" ? T_ASSISTANT : undefined },
    content: [
      { type: "text", text },
      {
        type: "tool",
        id: "tool_v2mock_1",
        name: "read",
        state: { status: "completed", input: { path: "/mock/file" }, output: [{ type: "text", text: "file body" }] },
      },
    ],
  })

  // v2 compaction is a first-class message — must pass through verbatim
  // (the old v1 converter silently dropped type:"compaction")
  const MSG_COMPACTION = "msg_v2mock_compaction"
  const compactionMessage = () => ({
    id: MSG_COMPACTION,
    type: "compaction",
    status: "completed",
    reason: "auto",
    summary: "v2 mock checkpoint: the session was compacted",
    recent: "",
    time: { created: T_COMPACTION },
  })

  const event = (type, data) => ({ id: `evt_${type}_${now()}`, created: now(), type, durable: { aggregateID: SID, seq: 1, version: 1 }, data: { sessionID: SID, ...data } })

  const scripted = [] // {delayMs, event | () => event}
  const script = (delayMs, evt) => scripted.push({ delayMs, evt })
  // live emissions: the test body emits events mid-flight (rev-stability
  // probes, the final delete) instead of pre-scripting everything — the
  // generator drains the queue around each scripted step and forever after
  const live = []
  const emit = (evt) => live.push(evt)

  const context = {
    options: {},
    app: { name: "opencode", version: "2.0.0-beta" },
    event: {
      async *subscribe() {
        for (const step of scripted) {
          await sleepAsync(step.delayMs)
          while (live.length) yield live.shift()
          const evt = typeof step.evt === "function" ? await step.evt() : step.evt
          yield evt
        }
        while (true) {
          if (live.length) yield live.shift()
          else await sleepAsync(50)
        }
      },
    },
    client: {
      session: {
        async get({ sessionID }) {
          const stored = store.sessions.get(sessionID)
          if (!stored) throw new Error("not found")
          return { ...stored, metadata: { ...(stored.metadata ?? {}) } }
        },
        async update(input) {
          store.updates.push(input)
          const stored = store.sessions.get(input.sessionID)
          if (input.metadata) stored.metadata = { ...input.metadata }
          return undefined
        },
        async list() {
          return { data: [...store.sessions.values()], cursor: { next: null } }
        },
        async diff() {
          return { files: [] }
        },
      },
      message: {
        async list(input) {
          store.listCalls.push(input)
          const all = store.messages.get(input.sessionID) ?? []
          // host parity: order desc answers the newest page first
          if (input.order === "desc") return { data: [...all].reverse().slice(0, input.limit ?? 50), cursor: { next: null } }
          return { data: all, cursor: { next: null } }
        },
      },
    },
  }

  return { SID, MSG_USER, MSG_ASSISTANT, MSG_COMPACTION, MSG_USER2, MSG_USER3, T_USER2, store, sessionInfo, userMessage, queuedUserMessage, assistantMessage, compactionMessage, event, script, emit, context }
}

// --- run --------------------------------------------------------------------------

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-v2-"))
mkdirSync(suiteDir, { recursive: true })
console.log(`suite dir: ${suiteDir}`)

process.env.OPENSHARE_WORKER_URL = WORKER_URL
process.env.OPENSHARE_CREATE_TOKEN = "suite-create-token"
process.env.OPENSHARE_DEBOUNCE_MS = "200"
process.env.OPENSHARE_COMPLETED_DELAY_MS = "300"
// binding-write coalescer: the multi-remote section asserts the SETTLED
// two-server binding; the default 30s window would dominate suite time
process.env.OPENSHARE_BINDING_WRITE_MS = "1500"
// pinned spool dir: the suite asserts the spool lifecycle (files written
// while live, cleared on session delete)
process.env.OPENSHARE_SPOOL_DIR = join(suiteDir, "spool")

let worker
let bunWorker, bunRestarted
try {
  worker = await startWorker(suiteDir)
  console.log("worker ready")

  const { createV2ServerSetup } = await import(distUrl("v2-server.js"))
  const mock = makeMockV2Host()

  // seed the session BEFORE any events (pre-existing content)
  mock.store.sessions.set(mock.SID, { ...mock.sessionInfo(), metadata: {} })
  mock.store.messages.set(mock.SID, [mock.userMessage(), mock.assistantMessage("initial partial")])

  // script: created -> (dormant) -> flag via metadata (store mutated, then
  // event) -> step runs -> text grows -> step ends -> delete
  const flagMetadata = { openshare: { enabled: true } }
  mock.script(200, mock.event("session.created"))
  mock.script(600, mock.event("session.metadata.updated", { metadata: flagMetadata }))
  mock.script(900, async () => {
    mock.store.sessions.get(mock.SID).metadata = { ...flagMetadata }
    return mock.event("session.metadata.updated", { metadata: flagMetadata })
  })
  mock.script(400, async () => {
    // compaction lands mid-stream: native v2 compaction message + event
    mock.store.messages.get(mock.SID).push(mock.compactionMessage())
    return mock.event("session.compaction.ended", { summary: "v2 mock checkpoint: the session was compacted" })
  })
  mock.script(400, mock.event("session.step.started"))
  mock.script(600, async () => {
    mock.store.messages.set(mock.SID, [mock.userMessage(), mock.assistantMessage("grown text"), mock.compactionMessage()])
    return mock.event("session.text.ended")
  })
  mock.script(600, mock.event("session.step.ended"))
  // NOTE: no scripted session.deleted — the test body emits it live at the
  // very end (after the rev-stability and spool assertions)

  const dispose = await createV2ServerSetup()(mock.context)

  // dormancy: no share, no binding write before the flag
  await sleepAsync(900)
  check("V1: dormant before the flag event (no binding write)", mock.store.updates.length === 0, JSON.stringify(mock.store.updates))

  // flag -> share + backfill with converted items
  const bindingUpdate = await waitFor(() => mock.store.updates.find((u) => bindingUrlOf(u.metadata?.openshare)), "V1: binding written into session metadata")
  const shareId = bindingUrlOf(bindingUpdate.metadata.openshare).split("/").pop()

  const body = await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) throw new Error(`${r.status}`)
    const parsed = await r.json()
    const types = (parsed.data ?? []).map((i) => i.type)
    const hasContent = (parsed.data ?? []).some((i) => i.type === "message" && Array.isArray(i.data?.content))
    return hasContent && types.includes("message") && types.includes("session") ? parsed : undefined
  }, "V1: backfilled share with v2 messages")

  const items = body.data
  const messages = items.filter((i) => i.type === "message")
  check("V1: envelope version is v2", body.v === 2, JSON.stringify({ v: body.v }))
  // user text passes through verbatim (the old converter emitted
  // parts:[] — v2 prompts were invisible on shares)
  check("V1: user message text passed through", messages.some((m) => m.data?.type === "user" && m.data?.text === "v2 mock prompt"), JSON.stringify(messages.map((m) => m.data?.type)))
  check("V1: assistant message passed through", messages.some((m) => m.data?.type === "assistant" && m.data?.model?.providerID === "mockv2"))
  const assistant = messages.find((m) => m.data?.type === "assistant")
  const contentText = (assistant?.data?.content ?? []).find((c) => c?.type === "text")
  const contentTool = (assistant?.data?.content ?? []).find((c) => c?.type === "tool")
  check("V1: assistant content embedded", contentText?.text === "initial partial", JSON.stringify(contentText))
  check("V1: tool content embedded with state", contentTool?.name === "read" && contentTool?.state?.status === "completed", JSON.stringify(contentTool?.state))
  // live compaction: the compaction.ended event triggers a re-sync that
  // must carry the native compaction message (refresh lands after the
  // flag-time backfill)
  const compactionArrived = await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) return false
    const parsed = await r.json()
    return (parsed.data ?? []).some((m) => m.type === "message" && m.data?.type === "compaction" && m.data?.status === "completed" && String(m.data?.summary ?? "").includes("v2 mock checkpoint")) ? parsed : false
  }, "V1: compaction message passed through")
  check("V1: compaction message passed through", !!compactionArrived, "no compaction message on the share")
  check("V1: model item present (session model fallback)", items.some((i) => i.type === "model"))
  // Wave 3 data-inventory split: the session item never carries the
  // machine-local directory (the mock session HAS one), and the public
  // /data envelope exposes no machine path at all - pmeta stays in the
  // private block, which an ungated share never serves
  {
    const sess = items.find((i) => i.type === "session" && i.data?.id === mock.SID)
    check("V4: session item carries no directory", sess && !("directory" in (sess.data ?? {})), JSON.stringify(sess?.data ?? null).slice(0, 160))
    const flatAll = JSON.stringify(body)
    check("V4a public envelope leaks no machine path", !flatAll.includes("/mock/project") && !flatAll.includes('"pmeta"'), flatAll.slice(0, 200))
  }

  // live content: grown text lands via the debounced re-sync
  await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) return false
    const parsed = await r.json()
    return (parsed.data ?? []).some((m) => m.type === "message" && (m.data?.content ?? []).some((c) => c?.type === "text" && c?.text === "grown text"))
  }, "V2: streamed text lands in the share")

  // spool lifecycle (1/2): while the session is live the per-server spool
  // pair exists (meta written after the handshake, queue after flushes)
  {
    const spoolFiles = readdirSync(process.env.OPENSHARE_SPOOL_DIR).filter((f) => f.startsWith(mock.SID))
    check("V2: spool files exist while live", spoolFiles.length > 0, JSON.stringify(spoolFiles))
  }

  // enqueue dedupe: repeated refreshes with an UNCHANGED store must not
  // bump the share rev. The v2 adapter re-feeds the whole transcript on
  // every refresh; without the engine-side content dedupe each one
  // re-emitted it — rev churn, storage rewrites, every viewer refolding.
  // (Settle first: a brand-new read-tool message earns ONE deterministic
  // re-enqueue when the lineStart stamp lands after its first flush —
  // bounded, once-ever, not churn.)
  await sleepAsync(1000)
  const revAfterGrow = (await (await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)).json()).rev
  mock.emit(mock.event("session.metadata.updated", { metadata: { openshare: { enabled: true } } }))
  mock.emit(mock.event("session.metadata.updated", { metadata: { openshare: { enabled: true } } }))
  await sleepAsync(1600) // past the 400ms refresh debounce + flush
  const revAfterRefresh = (await (await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)).json()).rev
  check("V2: unchanged refresh does not bump rev (enqueue dedupe)", revAfterRefresh === revAfterGrow, `${revAfterGrow} -> ${revAfterRefresh}`)

  // and the dedupe must not block REAL content: grow once more
  mock.store.messages.set(mock.SID, [mock.userMessage(), mock.assistantMessage("grown twice"), mock.compactionMessage()])
  mock.emit(mock.event("session.text.ended"))
  await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) return false
    const parsed = await r.json()
    return (parsed.data ?? []).some((m) => m.type === "message" && (m.data?.content ?? []).some((c) => c?.type === "text" && c?.text === "grown twice"))
  }, "V2: real change still lands through the dedupe")
  const revAfterChange = (await (await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)).json()).rev
  check("V2: real change bumps rev", revAfterChange > revAfterGrow, `${revAfterGrow} -> ${revAfterChange}`)

  // Wave 3 engine-level: secret-bearing content on an UNGATED share - the
  // redaction pass at enqueue must strip the token before any transport
  mock.store.messages.get(mock.SID).push(mock.assistantMessage("rotated to ghp_" + "z".repeat(36) + " ok"))
  mock.emit(mock.event("session.text.ended"))
  const redactedOk = await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) return false
    const parsed = await r.json()
    const flat = JSON.stringify(parsed.data ?? [])
    return flat.includes("[redacted:gh-token]") && !flat.includes("ghp_zzz") ? parsed : false
  }, "V3: redaction marker lands, token never does")
  check("V3: ungated share redacts tokens at enqueue", !!redactedOk, "token leaked or marker missing")

  // inbox queue semantics: the host persists the queued prompt's message
  // row mid-turn; the share must NOT surface it until delivered.
  {
    mock.store.messages.get(mock.SID).push(mock.queuedUserMessage(mock.MSG_USER2, "queued prompt", mock.T_USER2))
    mock.emit(mock.event("session.inbox.enqueued", { inboxID: mock.MSG_USER2, item: { delivery: "queue" } }))
    mock.emit(mock.event("session.text.ended")) // mid-turn refresh runs with U2 in the store
    await sleepAsync(1500) // past the refresh debounce + flush
    const dataMid = await (await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)).json()
    const u2Early = (dataMid.data ?? []).some((m) => m.type === "message" && m.data?.id === mock.MSG_USER2)
    check("V2: queued prompt held off the share", !u2Early, "the queued user message surfaced before delivery")

    // delivered: the turn starts — the prompt appears
    mock.emit(mock.event("session.inbox.delivered", { inboxID: mock.MSG_USER2 }))
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      if (!r.ok) return false
      const parsed = await r.json()
      return (parsed.data ?? []).some((m) => m.type === "message" && m.data?.id === mock.MSG_USER2)
    }, "V2: delivered prompt appears on the share")

    // cancelled: a queued-then-cancelled prompt must NEVER surface
    mock.store.messages.get(mock.SID).push(mock.queuedUserMessage(mock.MSG_USER3, "cancelled prompt", Date.now()))
    mock.emit(mock.event("session.inbox.enqueued", { inboxID: mock.MSG_USER3, item: { delivery: "queue" } }))
    mock.emit(mock.event("session.text.ended"))
    await sleepAsync(1200)
    mock.emit(mock.event("session.inbox.cancelled", { inboxID: mock.MSG_USER3 }))
    mock.emit(mock.event("session.text.ended"))
    await sleepAsync(1500)
    const dataEnd = await (await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)).json()
    const u3Seen = (dataEnd.data ?? []).some((m) => m.type === "message" && m.data?.id === mock.MSG_USER3)
    check("V2: cancelled queued prompt never surfaces", !u3Seen, "the cancelled prompt leaked to the share")
  }

  // idle -> completed
  await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    if (!r.ok) return false
    return (await r.json()).status === "completed"
  }, "V2: step end -> completed status")

  // delete -> share gone (live-emitted, after all mid-flight assertions)
  mock.emit(mock.event("session.deleted"))
  await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
    return r.status === 404 || r.status === 410
  }, "V3: share deleted after session.deleted")

  // spool lifecycle (2/2): session delete clears the spool pair (plus the
  // legacy single-server files) — nothing may replay a dead session
  await sleepAsync(300)
  {
    const spoolFiles = readdirSync(process.env.OPENSHARE_SPOOL_DIR).filter((f) => f.startsWith(mock.SID))
    check("V2: spool cleared on session delete", spoolFiles.length === 0, JSON.stringify(spoolFiles))
  }

  await dispose?.()

  // --- multi-remote engine-edge: two remotes on the scripted bus -----------
  // fanout-tests drives the same engine through REAL opencode serves;
  // this lane adds the cases a real turn cannot cheaply hit: a full
  // outage of ONE remote mid-session (spool accumulates, restart with
  // the same db must replay and converge) and an opt-out delivered as a
  // metadata EVENT (the v2 adapter's retirement path - the e2e suite
  // drives it through the host's metadata PATCH).
  // Engine fact this section is shaped around: the FIRST binding write
  // is immediate, later ones are 30s-debounced - so share discovery
  // reads the ADMIN lists (content is live within seconds), and only
  // the opt-out mutation waits on the settled binding.
  const B2_PORT = WORKER_PORT + 10
  const B2_URL = `http://127.0.0.1:${B2_PORT}`
  bunWorker = await startBunServer(suiteDir, { port: B2_PORT, name: "v2fan", createToken: CREATE_TOKEN })
  const adminShares = async (base) =>
    ((await (await httpGet(`${base}/api/admin/shares`, { headers: { authorization: `Bearer ${CREATE_TOKEN}` } })).json()) ?? { shares: [] }).shares
  const mock2 = makeMockV2Host()
  mock2.context.options = {
    servers: {
      [WORKER_URL]: { token: CREATE_TOKEN, active: true },
      [B2_URL]: { token: CREATE_TOKEN, active: true },
    },
  }
  mock2.store.sessions.set(mock2.SID, { ...mock2.sessionInfo(), metadata: {} })
  mock2.store.messages.set(mock2.SID, [mock2.userMessage(), mock2.assistantMessage("multi initial")])
  mock2.script(200, mock2.event("session.created"))
  mock2.script(400, async () => {
    const flag = { openshare: { enabled: true } }
    mock2.store.sessions.get(mock2.SID).metadata = { ...flag }
    return mock2.event("session.metadata.updated", { metadata: flag })
  })
  const dispose2 = await createV2ServerSetup()(mock2.context)

  // M1: both remotes create and carry identical content
  const pair = await waitFor(async () => {
    const s1 = (await adminShares(WORKER_URL)).filter((s) => s.sessionID === mock2.SID)
    const s2 = (await adminShares(B2_URL)).filter((s) => s.sessionID === mock2.SID)
    return s1.length === 1 && s2.length === 1 ? [s1[0].id, s2[0].id] : undefined
  }, "M1: one share per remote for the session", 45000)
  const [shareW1, shareB2] = pair
  const bothBodies = await waitFor(async () => {
    const r1 = await httpGet(`${WORKER_URL}/api/share/${shareW1}/data`)
    const r2 = await httpGet(`${B2_URL}/api/share/${shareB2}/data`)
    if (!r1.ok || !r2.ok) return false
    const p1 = await r1.json()
    const p2 = await r2.json()
    const text = (p) => (p.data ?? []).some((m) => m.type === "message" && (m.data?.content ?? []).some((c) => c?.type === "text" && c?.text === "multi initial"))
    return text(p1) && text(p2) ? [p1, p2] : false
  }, "M1: content on both remotes")
  check("M1: two-remote create parity (scripted bus)", JSON.stringify(bothBodies[0].data.map((i) => i.type)) === JSON.stringify(bothBodies[1].data.map((i) => i.type)))

  // M2: one remote goes DOWN mid-session; the survivor keeps receiving,
  // the dead remote's spool accumulates; restart on the same db replays
  // and converges - no loss, no dupe churn
  bunWorker.kill()
  killPortOwners(B2_PORT)
  mock2.store.messages.set(mock2.SID, [mock2.userMessage(), mock2.assistantMessage("outage growth")])
  mock2.emit(mock2.event("session.text.ended"))
  await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareW1}/data`)
    if (!r.ok) return false
    const p = await r.json()
    return (p.data ?? []).some((m) => m.type === "message" && (m.data?.content ?? []).some((c) => c?.type === "text" && c?.text === "outage growth"))
  }, "M2: survivor received the change while the other remote was down")
  bunRestarted = await startBunServer(suiteDir, { port: B2_PORT, name: "v2fan", createToken: CREATE_TOKEN, keepDb: true })
  const caughtUp = await waitFor(async () => {
    const r = await httpGet(`${B2_URL}/api/share/${shareB2}/data`)
    if (!r.ok) return false
    const p = await r.json()
    return (p.data ?? []).some((m) => m.type === "message" && (m.data?.content ?? []).some((c) => c?.type === "text" && c?.text === "outage growth")) ? p : false
  }, "M2: restarted remote caught up", 60000)
  // the replay's tail can still be landing after the content check above
  // (session item, request items): B2 settles BEFORE the opt-out, or a
  // late pre-opt-out frame reads as a post-opt-out write
  const revB2AtOptOut = await waitFor(async () => {
    const a = (await (await httpGet(`${B2_URL}/api/share/${shareB2}/data`)).json()).rev
    await sleepAsync(700)
    return (await (await httpGet(`${B2_URL}/api/share/${shareB2}/data`)).json()).rev === a ? a : false
  }, "M2: restarted remote settled", 20000)
  const w1Now = await (await httpGet(`${WORKER_URL}/api/share/${shareW1}/data`)).json()
  check("M2: outage spool replays on reconnect (parity, no dupe churn)",
    JSON.stringify(caughtUp.data.map((i) => i.type)) === JSON.stringify(w1Now.data.map((i) => i.type)),
    `${caughtUp.data.length} vs ${w1Now.data.length}`)

  // M3: per-remote opt-out through a metadata EVENT (the v2 adapter's
  // retirement path). Needs the settled two-server binding - the
  // debounced write lands within ~30s of the second remote's init-ok,
  // which the M1/M2 phases above comfortably cover.
  const bind2 = await waitFor(() => {
    const b = mock2.store.sessions.get(mock2.SID)?.metadata?.openshare
    return bindingUrlOf(b?.servers?.[WORKER_URL]) && bindingUrlOf(b?.servers?.[B2_URL]) ? b : undefined
  }, "M3 precondition: settled binding carries both remotes", 45000)
  const currentBinding = JSON.parse(JSON.stringify(bind2))
  currentBinding.servers[B2_URL] = { ...currentBinding.servers[B2_URL], optedOut: true }
  mock2.store.sessions.get(mock2.SID).metadata = { openshare: currentBinding }
  mock2.emit(mock2.event("session.metadata.updated", { metadata: { openshare: currentBinding } }))
  mock2.store.messages.set(mock2.SID, [mock2.userMessage(), mock2.assistantMessage("post opt-out growth")])
  mock2.emit(mock2.event("session.text.ended"))
  await waitFor(async () => {
    const r = await httpGet(`${WORKER_URL}/api/share/${shareW1}/data`)
    if (!r.ok) return false
    const p = await r.json()
    return (p.data ?? []).some((m) => m.type === "message" && (m.data?.content ?? []).some((c) => c?.type === "text" && c?.text === "post opt-out growth"))
  }, "M3: survivor still receives content")
  await sleepAsync(1500) // grace: with a 200ms debounce a broken retirement would have synced by now
  const b2After = await (await httpGet(`${B2_URL}/api/share/${shareB2}/data`)).json()
  const b2HasPost = JSON.stringify(b2After).includes("post opt-out growth")
  check("M3: opted-out remote gets nothing more (share stays as-is)", !b2HasPost && b2After.rev === revB2AtOptOut, `rev ${revB2AtOptOut} -> ${b2After.rev}`)
  if (b2HasPost || b2After.rev !== revB2AtOptOut) console.log("    bun tail:", String(bunWorker?.output?.() ?? "").split("\n").filter((l) => /sync|init|attach|POST|rev/.test(l)).slice(-12).join("\n"))

  await dispose2?.()

  // M4: task-call <-> child-prompt stamps through the real engine. Two
  // calls into ONE child (v2 shapes: call 1's prompt arrives behind the
  // subagent preamble, call 2's verbatim) plus one UNLINKED auto-continue
  // between them - the stamps must pair each call to its own prompt and
  // leave the continue unclaimed.
  const mock3 = makeMockV2Host()
  const CHILD = "ses_v2mock_child1"
  const PREAMBLE = "You are a subagent spawned by another session.\n"
  const CALL1_PROMPT = "review the config and report mistakes"
  const CALL2_PROMPT = "now verify the build outputs\nline two of the brief"
  mock3.context.options = { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } } }
  mock3.store.sessions.set(mock3.SID, { ...mock3.sessionInfo(), metadata: {} })
  mock3.store.sessions.set(CHILD, {
    ...mock3.sessionInfo(),
    id: CHILD,
    title: "subagent child",
    agent: "explore",
    parentID: mock3.SID,
  })
  const tCall1 = Date.now() - 50000
  const tP1 = tCall1 + 400
  const tCont = tCall1 + 5000
  const tCall2 = tCall1 + 9000
  const tP2 = tCall2 + 300
  mock3.store.messages.set(mock3.SID, [
    mock3.userMessage(),
    {
      ...mock3.assistantMessage("spawned agents"),
      time: { created: tCall1 },
      content: [
        { type: "text", text: "spawned agents" },
        {
          type: "tool",
          id: "tool_task_1",
          name: "task",
          state: { status: "completed", input: { prompt: CALL1_PROMPT, description: "first" }, metadata: { sessionID: CHILD } },
          time: { created: tCall1, completed: tCall1 + 2000 },
        },
        {
          type: "tool",
          id: "tool_task_2",
          name: "task",
          state: { status: "completed", input: { prompt: CALL2_PROMPT, description: "second" }, metadata: { sessionID: CHILD } },
          time: { created: tCall2, completed: tCall2 + 2000 },
        },
      ],
    },
  ])
  mock3.store.messages.set(CHILD, [
    { id: "msg_child_p1", type: "user", time: { created: tP1 }, text: PREAMBLE + CALL1_PROMPT },
    { id: "msg_child_cont", type: "user", time: { created: tCont }, text: "continue: summarize findings so far" },
    { id: "msg_child_p2", type: "user", time: { created: tP2 }, text: CALL2_PROMPT },
  ])
  // a session this parent did NOT start through a task call: the Magic
  // Context dreamer's sessions carry the same parentID and must stay off
  // the share (95 of 104 "subagents" on one real share were these)
  const DREAM = "ses_v2mock_dream1"
  mock3.store.sessions.set(DREAM, {
    ...mock3.sessionInfo(),
    id: DREAM,
    title: "magic-context-dream-map-memories",
    parentID: mock3.SID,
  })
  mock3.store.messages.set(DREAM, [
    { id: "msg_dream_1", type: "user", time: { created: tCall1 + 1000 }, text: "map these memories" },
    { id: "msg_dream_2", type: "assistant", time: { created: tCall1 + 1500 }, text: "<mappings/>" },
  ])
  mock3.script(200, mock3.event("session.created"))
  // the child's messages ride its own content events in a real v2 host -
  // one synthetic nudge makes the adapter refresh(CHILD) and pull the list
  mock3.script(300, { ...mock3.event("session.created"), data: { ...mock3.event("session.created").data, sessionID: CHILD } })
  // the dream session announces itself the same way a real child does
  mock3.script(320, { ...mock3.event("session.created"), data: { ...mock3.event("session.created").data, sessionID: DREAM } })
  mock3.script(340, { ...mock3.event("session.message.updated"), data: { ...mock3.event("session.message.updated").data, sessionID: DREAM } })
  mock3.script(400, async () => {
    const flag = { openshare: { enabled: true } }
    mock3.store.sessions.get(mock3.SID).metadata = { ...flag }
    return mock3.event("session.metadata.updated", { metadata: flag })
  })
  mock3.script(600, { ...mock3.event("session.message.updated"), data: { ...mock3.event("session.message.updated").data, sessionID: CHILD } })
  const dispose3 = await createV2ServerSetup()(mock3.context)
  const stamped = await waitFor(async () => {
    const list = (await adminShares(WORKER_URL)).filter((s) => s.sessionID === mock3.SID)
    if (list.length !== 1) return false
    const p = await (await httpGet(`${WORKER_URL}/api/share/${list[0].id}/data`)).json()
    const findTool = (id) =>
      (p.data ?? []).flatMap((m) => (m.type === "message" && m.sessionID === mock3.SID ? m.data?.content ?? [] : [])).find((c) => c?.type === "tool" && c.id === id)
    const t1 = findTool("tool_task_1")
    const t2 = findTool("tool_task_2")
    if (!t1?.state?.metadata?.promptID || !t2?.state?.metadata?.promptID) return false
    const childMsg = (id) => (p.data ?? []).find((m) => m.type === "message" && m.sessionID === CHILD && m.data?.id === id)?.data
    return { t1, t2, p1: childMsg("msg_child_p1"), cont: childMsg("msg_child_cont"), p2: childMsg("msg_child_p2") }
  }, "M4: stamps land in the share data", 45000)
  check("M4: each call pairs its own prompt (preamble tolerated, verbatim exact)",
    stamped.t1.state.metadata.promptID === "msg_child_p1" && stamped.t2.state.metadata.promptID === "msg_child_p2",
    `${stamped.t1.state.metadata.promptID} / ${stamped.t2.state.metadata.promptID}`)
  check("M4: child prompts carry the back-link, the unlinked continue stays unclaimed",
    stamped.p1?.metadata?.toolCallID === "tool_task_1" && stamped.p1?.metadata?.toolSessionID === mock3.SID
      && stamped.p2?.metadata?.toolCallID === "tool_task_2"
      && stamped.cont?.metadata?.toolCallID === undefined,
    `${stamped.p1?.metadata?.toolCallID ?? "-"} / ${stamped.p2?.metadata?.toolCallID ?? "-"} / cont=${stamped.cont?.metadata?.toolCallID ?? "-"}`)
  // the task-named child is on the share in full (confirmation loaded it
  // from the host); the parentID-only session is absent, item and messages
  const shareBody = await (await httpGet(`${WORKER_URL}/api/share/${(await adminShares(WORKER_URL)).find((s) => s.sessionID === mock3.SID).id}/data`)).json()
  const childSessions = (shareBody.data ?? []).filter((i) => i.type === "session" && i.data?.parentID === mock3.SID).map((i) => i.data.id)
  const dreamItems = (shareBody.data ?? []).filter((i) => (i.sessionID ?? i.data?.sessionID) === DREAM || i.data?.id === DREAM)
  check("M4: a parentID-only session (no task call) stays off the share",
    childSessions.includes(CHILD) && !childSessions.includes(DREAM) && dreamItems.length === 0,
    `children on share: ${JSON.stringify(childSessions)}; dream items: ${dreamItems.length}`)
  await dispose3?.()

  // M5: the same rule in ALL-mode (the single-file v2 build: every session
  // is shared, no TUI). M4 runs manual mode, where unknown sids are simply
  // dropped - in all-mode a parentID-only session slipped in through its
  // first MESSAGE event: session.created was dropped, but message.updated
  // optimistically created a standalone share for the dreamer.
  const mock4 = makeMockV2Host()
  const DREAM2 = "ses_v2mock_dream_all"
  // urlFile "none" (URL_FILE_NONE): this engine runs in the SUITE process,
  // so the default URL file would land in the repo's working directory
  mock4.context.options = { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, shareMode: "all", urlFile: "none" }
  // created after the engine's boot, so all-mode shares the parent (a
  // pre-existing session is retired there unless flagged)
  const born = Date.now() + 60000
  mock4.store.sessions.set(mock4.SID, { ...mock4.sessionInfo(), metadata: {}, time: { created: born } })
  mock4.store.sessions.set(DREAM2, { ...mock4.sessionInfo(), id: DREAM2, title: "dreamer session", parentID: mock4.SID, time: { created: born } })
  mock4.store.messages.set(mock4.SID, [mock4.userMessage(), mock4.assistantMessage("parent work")])
  mock4.store.messages.set(DREAM2, [{ id: "msg_dream_all_1", type: "user", time: { created: born + 1000 }, text: "map these memories" }])
  mock4.script(200, mock4.event("session.created"))
  // the dreamer's message event FIRST (the order that exposed the hole),
  // then its session event, then another message
  mock4.script(300, { ...mock4.event("session.message.updated"), data: { ...mock4.event("session.message.updated").data, sessionID: DREAM2 } })
  mock4.script(320, { ...mock4.event("session.created"), data: { ...mock4.event("session.created").data, sessionID: DREAM2 } })
  mock4.script(500, { ...mock4.event("session.message.updated"), data: { ...mock4.event("session.message.updated").data, sessionID: DREAM2 } })
  const dispose4 = await createV2ServerSetup()(mock4.context)
  // all-mode is really active: the parent, born after boot, gets its share
  const parentList = await waitFor(async () => {
    const l = (await adminShares(WORKER_URL)).filter((s) => s.sessionID === mock4.SID)
    return l.length === 1 ? l : false
  }, "M5: all-mode shares the parent", 45000)
  // time for a bogus dreamer share to appear, if the hole were open
  await new Promise((r) => setTimeout(r, 3000))
  const dreamShares = (await adminShares(WORKER_URL)).filter((s) => s.sessionID === DREAM2)
  check("M5 (all-mode): a parentID-only session never gets a share of its own", dreamShares.length === 0,
    `dreamer shares: ${JSON.stringify(dreamShares.map((s) => s.id))}`)
  const parentBody = await (await httpGet(`${WORKER_URL}/api/share/${parentList[0].id}/data`)).json()
  const dreamInParent = (parentBody.data ?? []).filter((i) => (i.sessionID ?? i.data?.sessionID) === DREAM2 || i.data?.id === DREAM2)
  check("M5 (all-mode): its messages never ride the parent's share either", dreamInParent.length === 0, `dream items on the parent share: ${dreamInParent.length}`)
  await dispose4?.()

  // M6: request capture. The v2 host's "context" hook hands the plugin each
  // primary request (prompt, parameters, tools); the engine saves the prompt
  // and the tool set ONCE per change and stamps every assistant message
  // created after a request with what it answered. Messages older than the
  // first captured request stay unstamped.
  const mock6 = makeMockV2Host()
  const hooks6 = new Map()
  mock6.context.session = {
    async hook(name, callback) {
      hooks6.set(name, callback)
      return { dispose: async () => {} }
    },
  }
  mock6.context.options = { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, urlFile: "none" }
  mock6.store.sessions.set(mock6.SID, { ...mock6.sessionInfo(), metadata: {} })
  mock6.store.messages.set(mock6.SID, [mock6.userMessage(), mock6.assistantMessage("old reply")])
  const flag6 = { openshare: { enabled: true } }
  mock6.script(200, mock6.event("session.created"))
  mock6.script(400, async () => {
    mock6.store.sessions.get(mock6.SID).metadata = { ...flag6 }
    return mock6.event("session.metadata.updated", { metadata: flag6 })
  })
  const dispose6 = await createV2ServerSetup()(mock6.context)
  await waitFor(() => mock6.store.updates.find((u) => bindingUrlOf(u.metadata?.openshare)), "M6: share created")
  const first6 = await waitFor(async () => {
    const share = (await adminShares(WORKER_URL)).find((s) => s.sessionID === mock6.SID)
    if (!share) return false
    const r = await httpGet(`${WORKER_URL}/api/share/${share.id}/data`)
    return r.ok ? share : false
  }, "M6: share readable", 45000)
  const fireRequest = async (prompt, tools) => {
    hooks6.get("context")({
      sessionID: mock6.SID,
      model: { providerID: "mockv2", modelID: "v2model", variant: "high" },
      system: prompt.split("\n\n").map((text) => ({ type: "text", text })),
      options: { temperature: 0.7, maxTokens: 8000, reasoningEffort: "high" },
      agent: "build",
      tools,
    })
  }
  const addReply = async (id, text) => {
    mock6.store.messages.get(mock6.SID).push({ id, type: "assistant", agent: "build", model: { providerID: "mockv2", id: "v2model", variant: "high" }, time: { created: Date.now() }, content: [{ type: "text", text }] })
    mock6.emit(mock6.event("session.message.updated"))
  }
  const shareItems6 = async () => {
    const share = (await adminShares(WORKER_URL)).find((s) => s.sessionID === mock6.SID)
    return (await (await httpGet(`${WORKER_URL}/api/share/${share.id}/data`)).json()).data ?? []
  }
  const rules = Array.from({ length: 40 }, (_, i) => `- Rule ${i + 1}: keep the answer short and exact.`).join("\n")
  const PROMPT_A = `You are a coding agent.\n<env>\n  Working directory: /mock/project\n  Today's date: Tue Dec 01 2026\n</env>\n${rules}`
  const PROMPT_A_NEXT_DAY = PROMPT_A.replace("Tue Dec 01 2026", "Wed Dec 02 2026")
  const PROMPT_B = `You are the plan agent. ${"Plan carefully, list every step, verify assumptions, and never edit files. ".repeat(12)}`
  const TOOLS_1 = { bash: { description: "Run a shell command", input: { type: "object", properties: { command: { type: "string" } } } }, read: { description: "Read a file", input: { type: "object", properties: { path: { type: "string" } } } } }
  await fireRequest(PROMPT_A, TOOLS_1)
  await addReply("msg_req_1", "first step")
  const after1 = await waitFor(async () => {
    const items = await shareItems6()
    return items.some((i) => i.type === "message" && i.data?.id === "msg_req_1" && i.data?.metadata?.openshare?.req) ? items : false
  }, "M6: the reply is stamped with its request", 45000)
  const prompts1 = after1.filter((i) => i.type === "system_prompt")
  const tools1 = after1.filter((i) => i.type === "tools")
  const req1 = after1.find((i) => i.type === "message" && i.data?.id === "msg_req_1").data.metadata.openshare.req
  check("M6: the prompt and the tool set are saved once, keyed by content",
    prompts1.length === 1 && prompts1[0].data.text === PROMPT_A && tools1.length === 1 && tools1[0].data.tools.length === 2 && tools1[0].data.source === "request",
    JSON.stringify({ prompts: prompts1.length, tools: tools1.length, source: tools1[0]?.data.source }))
  check("M6: the stamp names both items and carries the parameters",
    req1.prompt === prompts1[0].data.id && req1.tools === tools1[0].data.id && req1.params?.temperature === 0.7 && req1.params?.reasoningEffort === "high",
    JSON.stringify(req1))
  check("M6: a reply older than capture stays unstamped", !after1.find((i) => i.type === "message" && i.data?.id === mock6.MSG_ASSISTANT).data?.metadata?.openshare)
  // the next day's prompt differs only in the date line: no new item, the
  // new reply reuses the saved one
  await fireRequest(PROMPT_A_NEXT_DAY, TOOLS_1)
  await addReply("msg_req_2", "second step")
  const after2 = await waitFor(async () => {
    const items = await shareItems6()
    return items.some((i) => i.type === "message" && i.data?.id === "msg_req_2" && i.data?.metadata?.openshare?.req) ? items : false
  }, "M6: the second reply is stamped", 45000)
  const req2 = after2.find((i) => i.type === "message" && i.data?.id === "msg_req_2").data.metadata.openshare.req
  check("M6: date-only drift reuses the saved prompt", after2.filter((i) => i.type === "system_prompt").length === 1 && req2.prompt === req1.prompt,
    JSON.stringify({ prompts: after2.filter((i) => i.type === "system_prompt").length, same: req2.prompt === req1.prompt }))
  // a different agent's prompt is a real change: a second item
  await fireRequest(PROMPT_B, TOOLS_1)
  await addReply("msg_req_3", "plan step")
  const after3 = await waitFor(async () => {
    const items = await shareItems6()
    return items.some((i) => i.type === "message" && i.data?.id === "msg_req_3" && i.data?.metadata?.openshare?.req) ? items : false
  }, "M6: the third reply is stamped", 45000)
  const prompts3 = after3.filter((i) => i.type === "system_prompt")
  const req3 = after3.find((i) => i.type === "message" && i.data?.id === "msg_req_3").data.metadata.openshare.req
  check("M6: a real prompt change saves a new item and the reply points at it",
    prompts3.length === 2 && prompts3.some((p) => p.data.text === PROMPT_B) && req3.prompt !== req1.prompt && req3.tools === req1.tools,
    JSON.stringify({ prompts: prompts3.length, reusedTools: req3.tools === req1.tools }))
  check("M6: items are keyed per session", prompts3.every((p) => p.sessionID === mock6.SID) && after3.filter((i) => i.type === "tools").every((t) => t.sessionID === mock6.SID))

  // pairing is "newest request at or before the reply": request B was
  // noted a second after replies 1-2 were created, inside the 2 s pair
  // slack. Re-feeding reply 2 (a content update) must keep ITS request
  const list6 = mock6.store.messages.get(mock6.SID)
  const idx2 = list6.findIndex((m) => m.id === "msg_req_2")
  list6[idx2] = { ...list6[idx2], content: [{ type: "text", text: "second step, revised" }] }
  mock6.emit(mock6.event("session.message.updated"))
  const stampOf = (items, id) => items.find((i) => i.type === "message" && i.data?.id === id)?.data?.metadata?.openshare?.req
  const after2b = await waitFor(async () => {
    const items = await shareItems6()
    return items.find((i) => i.type === "message" && i.data?.id === "msg_req_2")?.data?.content?.[0]?.text === "second step, revised" ? items : false
  }, "M6: the revised reply lands", 45000)
  check("M6: a later request never claims an earlier reply", stampOf(after2b, "msg_req_2")?.prompt === req1.prompt && stampOf(after2b, "msg_req_3")?.prompt === req3.prompt,
    JSON.stringify({ reply2: stampOf(after2b, "msg_req_2")?.prompt === req1.prompt, reply3: stampOf(after2b, "msg_req_3")?.prompt === req3.prompt }))
  // a short prompt is a real request: a one-line agent prompt is legal,
  // and the host's own title and compaction requests never reach this hook
  const SHORT_PROMPT = "You are a titling assistant. Reply with a title only."
  await fireRequest(SHORT_PROMPT, TOOLS_1)
  await addReply("msg_req_small", "a title")
  const afterSmall = await waitFor(async () => {
    const items = await shareItems6()
    return items.some((i) => i.type === "message" && i.data?.id === "msg_req_small" && i.data?.metadata?.openshare?.req) ? items : false
  }, "M6: the reply to the short prompt lands stamped", 45000)
  const shortItem = afterSmall.find((i) => i.type === "system_prompt" && i.data.text === SHORT_PROMPT)
  check("M6: a short prompt is captured like any other and its reply names it",
    !!shortItem && afterSmall.filter((i) => i.type === "system_prompt").length === 3 && stampOf(afterSmall, "msg_req_small")?.prompt === shortItem?.data.id,
    `prompts: ${afterSmall.filter((i) => i.type === "system_prompt").length} names itself: ${stampOf(afterSmall, "msg_req_small")?.prompt === shortItem?.data.id}`)

  // M6b: unsharing keeps the captured requests. Sharing the session again
  // (same host process) creates a NEW share whose re-backfilled replies
  // keep their stamps, so every saved version those stamps name is
  // re-delivered with them
  mock6.store.sessions.get(mock6.SID).metadata = {}
  mock6.emit(mock6.event("session.metadata.updated", { metadata: {} }))
  await waitFor(async () => !(await adminShares(WORKER_URL)).some((s) => s.sessionID === mock6.SID), "M6b: share removed on unshare", 45000)
  mock6.store.sessions.get(mock6.SID).metadata = { ...flag6 }
  mock6.emit(mock6.event("session.metadata.updated", { metadata: flag6 }))
  const reshard = await waitFor(async () => {
    const share = (await adminShares(WORKER_URL)).find((s) => s.sessionID === mock6.SID)
    if (!share) return false
    const items = (await (await httpGet(`${WORKER_URL}/api/share/${share.id}/data`)).json()).data ?? []
    return items.some((i) => i.type === "message" && i.data?.id === "msg_req_3" && i.data?.metadata?.openshare?.req) ? { share, items } : false
  }, "M6b: the re-share re-stamps the replies", 45000)
  const promptsB = reshard.items.filter((i) => i.type === "system_prompt")
  const stampedB = reshard.items.filter((i) => i.type === "message" && i.data?.metadata?.openshare?.req)
  check("M6b: a re-share re-delivers every saved prompt and tool set the stamps name",
    reshard.share.id !== first6.id && promptsB.length === 3 && promptsB.some((p) => p.data.text === PROMPT_A) && promptsB.some((p) => p.data.text === PROMPT_B) && promptsB.some((p) => p.data.text === SHORT_PROMPT) &&
      reshard.items.some((i) => i.type === "tools") && stampedB.length === 4 && stampedB.every((m) => promptsB.some((p) => p.data.id === m.data.metadata.openshare.req.prompt)),
    JSON.stringify({ prompts: promptsB.length, stamped: stampedB.length }))

  // M7: live turns read the host's newest page, not the transcript. A
  // watched session's stream deltas reach the viewer as hints without any
  // host read; the content events around them refresh the newest page
  // only; the turn's end walks the transcript once and lands the whole text.
  {
    const share7 = (await adminShares(WORKER_URL)).find((s) => s.sessionID === mock6.SID)
    const MSG_STREAM = "msg_stream_7"
    const streamMsg = (text) => ({ id: MSG_STREAM, type: "assistant", agent: "build", model: { providerID: "mockv2", id: "v2model" }, time: { created: Date.now() }, content: [{ type: "text", text }] })
    mock6.store.messages.get(mock6.SID).push(streamMsg(""))
    mock6.emit(mock6.event("session.message.updated"))
    await waitFor(async () => {
      const items = await shareItems6()
      return items.some((i) => i.type === "message" && i.data?.id === MSG_STREAM) ? items : false
    }, "M7: the streaming message is on the share", 45000)
    const viewer7 = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${share7.id}/ws?paged=1`)
    const hints7 = []
    viewer7.onmessage = (m) => {
      const f = JSON.parse(m.data)
      if (f.op === "hint") hints7.push(f)
    }
    await new Promise((resolve, reject) => {
      viewer7.onopen = resolve
      viewer7.onerror = () => reject(new Error("M7 viewer ws failed"))
      setTimeout(() => reject(new Error("M7 viewer open timeout")), 8000)
    })
    await sleepAsync(600) // the join flush lands and is acked
    const callsBefore = mock6.store.listCalls.length
    const streamStart = mock6.store.listCalls.length
    mock6.emit(mock6.event("session.step.started"))
    await sleepAsync(700) // the busy refresh (newest page) lands before the deltas
    // a secret split across two deltas must never show in part
    const deltas = ["Hello ", "from ", "the ", "stream. ", "key AKIA", "ABCDEFGHIJKLMNOP ", "done"]
    for (const delta of deltas) {
      mock6.emit(mock6.event("session.text.delta", { assistantMessageID: MSG_STREAM, ordinal: 0, delta }))
      if (delta === "the ") mock6.emit(mock6.event("session.message.updated")) // a content event mid-turn: newest page only
      await sleepAsync(120)
    }
    const hintedText = () => hints7.flatMap((h) => h.e ?? []).map((e) => (e.a?.t ?? e.p?.p?.text ?? (e.i?.data?.content ?? []).map((c) => c?.text ?? "").join("") ?? "")).join("")
    await waitFor(async () => (hintedText().includes("from the stream.") ? hints7 : false), "M7: the deltas reach the viewer as hints", 15000)
    check("M7: stream deltas reach a watched viewer as hints without a host read", hintedText().includes("from the stream.") && !JSON.stringify(hints7).includes("AKIA"), JSON.stringify(hints7.map((h) => h.e.map((e) => Object.keys(e).join("")))))
    check("M7: hints extend the persisted rev", hints7.length >= 2 && hints7.every((h) => typeof h.rev === "number"), `${hints7.length} hints, revs ${[...new Set(hints7.map((h) => h.rev))].join(",")}`)
    // the content events during the turn refreshed the newest page only
    await sleepAsync(700)
    const turnCalls = mock6.store.listCalls.slice(streamStart)
    check("M7: mid-turn refreshes read the newest page only", turnCalls.length >= 1 && turnCalls.every((c) => c.order === "desc" && c.limit === 50), JSON.stringify(turnCalls))
    // turn end: one full walk lands the whole text, secret redacted
    mock6.store.messages.get(mock6.SID).pop()
    mock6.store.messages.get(mock6.SID).push(streamMsg("Hello from the stream. key AKIAABCDEFGHIJKLMNOP done"))
    mock6.emit(mock6.event("session.step.ended"))
    const landed = await waitFor(async () => {
      const items = await shareItems6()
      const msg = items.find((i) => i.type === "message" && i.data?.id === MSG_STREAM)
      return msg?.data?.content?.[0]?.text?.includes("done") ? items : false
    }, "M7: the turn-end refresh lands the whole text", 45000)
    const text7 = landed.find((i) => i.type === "message" && i.data?.id === MSG_STREAM).data.content[0].text
    check("M7: the turn end walks the transcript once and lands the redacted text", mock6.store.listCalls.slice(callsBefore).some((c) => c.order !== "desc") && text7.includes("redacted") && !text7.includes("AKIA"), JSON.stringify(text7))
    viewer7.close()
    await sleepAsync(300)
  }

  // M8: the engine publishes the TUI's sync state next to its spool (the
  // chip's live channel): a viewer attaching flips the share to watched
  // with the live interval, the operator numbers ride the admin token's
  // acks into the file, and an idle share's file is not rewritten.
  {
    const file8 = join(process.env.OPENSHARE_SPOOL_DIR, `${mock6.SID}.sync-state.json`)
    const read8 = () => {
      try {
        return JSON.parse(readFileSync(file8, "utf8"))
      } catch {
        return undefined
      }
    }
    const st8 = await waitFor(() => { const s = read8(); return s?.servers?.length ? s : false }, "M8: the sync state file exists", 30000)
    check("M8: the state names the session, its server and a live socket", st8.sessionID === mock6.SID && st8.servers[0].url === WORKER_URL && st8.servers[0].socket === "ws", JSON.stringify(st8).slice(0, 200))
    // operator numbers come from the worker's governor; Bun has none
    check(
      "M8: operator numbers reach the file through the admin token (worker) or stay absent (Bun)",
      (process.env.OPENSHARE_MATRIX_BACKEND ?? process.env.OPENSHARE_BACKEND) === "bun"
        ? st8.servers[0].gov === null
        : st8.servers[0].gov?.budget > 0 && typeof st8.servers[0].gov.rows === "number" && typeof st8.servers[0].gov.fair === "number",
      JSON.stringify(st8.servers[0].gov),
    )
    check("M8: with no viewer the share is unwatched and unstretched", st8.servers[0].watched === false && st8.servers[0].pace === 1 && st8.servers[0].intervalMs === 200, JSON.stringify(st8.servers[0]))
    const share8 = (await adminShares(WORKER_URL)).find((s) => s.sessionID === mock6.SID)
    const viewer8 = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${share8.id}/ws?paged=1`)
    await new Promise((resolve, reject) => {
      viewer8.onopen = resolve
      viewer8.onerror = () => reject(new Error("M8 viewer ws failed"))
      setTimeout(() => reject(new Error("M8 viewer open timeout")), 8000)
    })
    const watched8 = await waitFor(() => { const s = read8(); return s?.servers[0]?.watched === true ? s : false }, "M8: a viewer makes the share watched", 15000)
    check("M8: a viewer attaching flips the state to watched with hints on and a live interval", watched8.servers[0].viewers >= 1 && watched8.servers[0].hintMs > 0 && watched8.servers[0].intervalMs > 0, JSON.stringify(watched8.servers[0]))
    await sleepAsync(1800) // the join flush lands and is acked; then nothing moves
    const idle8 = statSync(file8).mtimeMs
    await sleepAsync(1800)
    check("M8: an idle share's file is not rewritten", statSync(file8).mtimeMs === idle8, `${idle8} -> ${statSync(file8).mtimeMs}`)
    viewer8.close()
    await sleepAsync(300)
  }

  // M9: v1 request capture through the real v1 hooks. The host prepares a
  // request as system hook -> parameters hook -> headers hook -> post. The
  // record is built from what the host POSTS (tools and parameters exactly
  // as sent), the title and compaction requests are never recorded and
  // their parked prompts never reach a real request, and a request the
  // plugin never sees posted falls back to the hooks and the registry.
  // The stamps survive a plugin restart: the host re-sends old messages
  // without plugin metadata and they keep what they were stamped with.
  {
    const { createEngine } = await import(distUrl("core.js"))
    const { WIRE_HEADER } = await import(distUrl("wire-capture.js"))
    const SID9 = "ses_v1req_0001"
    // one model object per provider/model, as the host caches them (the
    // hooks get the model record: `id` is the model id; messages name it
    // `modelID`)
    const MODEL = { providerID: "mockv1", id: "v1model" }
    const TITLE_MODEL = { providerID: "mockv1", id: "small" }
    const MODEL_MSG = { providerID: "mockv1", modelID: "v1model" }
    const TITLE_PROMPT = "You are a title generator. Reply with a short title only."
    const COMPACTION_PROMPT = "You are a compaction assistant. Summarize the conversation so far."
    const MAIN_PROMPT = `You are a coding agent.\n<env>\n  Working directory: /mock/project\n</env>\n${rules}`
    // a different agent's prompt: a real change (one more rule would read
    // as drift and reuse the saved prompt)
    const MAIN_PROMPT_2 = `You are a planning agent. ${"List every step, verify assumptions, and never edit a file. ".repeat(12)}`
    const TOOLS9 = [
      { name: "bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" } } } },
      { name: "exa_web_search", description: "Search the web", input_schema: { type: "object", properties: { query: { type: "string" } } } },
    ]
    const now9 = Date.now()
    const store9 = { sessions: new Map(), messages: new Map(), updates: [] }
    const info9 = { id: SID9, slug: "v1-req", projectID: "global", directory: "/mock/project", title: "v1 request capture", agent: "build", model: MODEL, version: "1.19.6", time: { created: now9 - 60000, updated: now9 }, metadata: {} }
    store9.sessions.set(SID9, info9)
    const pair9 = (id, role, text, t) => ({
      info: { id, sessionID: SID9, role, ...(role === "assistant" ? { agent: "build", mode: "build", model: MODEL_MSG } : {}), time: { created: t, completed: t + 100 } },
      parts: [{ id: `prt_${id}`, messageID: id, sessionID: SID9, type: "text", text }],
    })
    store9.messages.set(SID9, [pair9("msg_u0", "user", "old prompt", now9 - 50000), pair9("msg_a0", "assistant", "old reply", now9 - 49000)])
    const client9 = {
      session: {
        async get({ path }) {
          const s = store9.sessions.get(path.id)
          if (!s) throw new Error("not found")
          return { ...s, metadata: { ...(s.metadata ?? {}) } }
        },
        async update(input) {
          store9.updates.push(input)
          const s = store9.sessions.get(input?.path?.id ?? input?.sessionID)
          const metadata = input?.body?.metadata ?? input?.metadata
          if (s && metadata) s.metadata = { ...(s.metadata ?? {}), ...metadata }
          return undefined
        },
        async list() {
          return [...store9.sessions.values()]
        },
        // v1: a bare page, oldest first
        async messages({ path }) {
          return store9.messages.get(path.id) ?? []
        },
        async diff() {
          return { files: [] }
        },
        async status() {
          return []
        },
      },
      tool: {
        async list() {
          return [{ id: "bash", description: "Run a command", parameters: { type: "object" } }, { id: "invalid", description: "", parameters: {} }]
        },
      },
      app: {
        async agents() {
          return [{ name: "build", prompt: "You are build." }, { name: "title", prompt: TITLE_PROMPT, hidden: true }, { name: "compaction", prompt: COMPACTION_PROMPT, hidden: true }]
        },
      },
    }
    const realFetch = globalThis.fetch
    const posted = []
    // the provider endpoint: everything else keeps the real network
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.startsWith("https://provider.test/")) return realFetch(input, init)
      posted.push({ url, headers: init?.headers, body: init?.body })
      return new Response("{}", { headers: { "content-type": "application/json" } })
    }
    const pluginDir = fileURLToPath(new URL("../dist/", import.meta.url))
    const engineOpts = { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, urlFile: "none" }
    let engine9 = createEngine({ client: client9, pluginDir, options: engineOpts })
    const ev = (type, properties = {}) => ({ event: { type, properties: { sessionID: SID9, ...properties } } })
    const shareItems9 = async () => {
      const share = (await adminShares(WORKER_URL)).find((s) => s.sessionID === SID9)
      if (!share) return []
      const r = await httpGet(`${WORKER_URL}/api/share/${share.id}/data`)
      return r.ok ? ((await r.json()).data ?? []) : []
    }
    const msg9 = (items, id) => items.find((i) => i.type === "message" && i.data?.id === id)?.data
    const req9 = (items, id) => msg9(items, id)?.metadata?.openshare?.req
    const addReply9 = async (id, text) => {
      const m = pair9(id, "assistant", text, Date.now())
      store9.messages.get(SID9).push(m)
      await engine9.hooks.event(ev("message.updated", { info: m.info }))
      await engine9.hooks.event(ev("message.part.updated", { part: m.parts[0] }))
    }
    const hookOut = { temperature: 0.7, topP: undefined, topK: undefined, maxOutputTokens: 8000, options: { thinking: { type: "enabled" } } }
    /** one prepared request: prompt hook, parameters hook, headers hook, post */
    const request9 = async (agent, model, prompt, body) => {
      const H = engine9.hooks
      const message = { id: "msg_u1" }
      await H["experimental.chat.system.transform"]({ sessionID: SID9, model }, { system: [prompt] })
      await H["chat.params"]({ sessionID: SID9, agent, model, message }, hookOut)
      const marked = {}
      await H["chat.headers"]({ sessionID: SID9, model, message }, { headers: marked })
      if (body) await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: { "content-type": "application/json", ...marked }, body: JSON.stringify(body) })
      return marked
    }
    try {
      await engine9.hooks.event(ev("session.created", { info: store9.sessions.get(SID9) }))
      const beforeFlag9 = await shareItems9()
      check("M9: the session is dormant before its share flag", beforeFlag9.length === 0 && store9.updates.length === 0)
      store9.sessions.set(SID9, { ...info9, metadata: { openshare: { enabled: true } } })
      await engine9.hooks.event(ev("session.updated", { info: store9.sessions.get(SID9) }))
      await waitFor(async () => (await shareItems9()).some((i) => i.type === "message" && i.data?.id === "msg_a0"), "M9: the session is shared and backfilled", 45000)

      // The TUI marks an opt-out in the host's metadata; its event can
      // arrive after a binding write the engine already queued (every ack
      // schedules one). The write must keep the marker: dropping it kept
      // the remote syncing to a server the user had left.
      await addReply9("msg_opt_probe", "probe")
      await waitFor(async () => (await shareItems9()).some((i) => i.type === "message" && i.data?.id === "msg_opt_probe"), "M9: a synced write lands (and schedules a binding write)", 45000)
      const withOut = JSON.parse(JSON.stringify(store9.sessions.get(SID9).metadata))
      withOut.openshare.servers[WORKER_URL] = { ...withOut.openshare.servers[WORKER_URL], optedOut: true }
      store9.sessions.get(SID9).metadata = withOut
      await sleepAsync(2000)
      const hostEntry9 = () => store9.sessions.get(SID9).metadata?.openshare?.servers?.[WORKER_URL]
      check("M9: a queued binding write keeps an opt-out the host recorded, with the page's id and secret", hostEntry9()?.optedOut === true && hostEntry9()?.id === withOut.openshare.servers[WORKER_URL].id && hostEntry9()?.secret === withOut.openshare.servers[WORKER_URL].secret, JSON.stringify({ ...hostEntry9(), secret: hostEntry9()?.secret ? "(kept)" : undefined }))
      const back = JSON.parse(JSON.stringify(withOut))
      delete back.openshare.servers[WORKER_URL].optedOut
      store9.sessions.get(SID9).metadata = back

      // the title fork parks its prompt between the main request's prompt
      // hook and its parameters hook, and with ANOTHER model. As on the
      // real host, the assistant message EXISTS before its request is
      // prepared (the record lands moments after the message)
      const H = engine9.hooks
      const message = { id: "msg_u1" }
      await addReply9("msg_a1", "step one")
      await H["experimental.chat.system.transform"]({ sessionID: SID9, model: MODEL }, { system: [MAIN_PROMPT] })
      await H["experimental.chat.system.transform"]({ sessionID: SID9, model: TITLE_MODEL }, { system: [TITLE_PROMPT] })
      await H["chat.params"]({ sessionID: SID9, agent: "build", model: MODEL, message }, hookOut)
      const marked = {}
      await H["chat.headers"]({ sessionID: SID9, model: MODEL, message }, { headers: marked })
      check("M9: the headers hook marks the request for the observer", typeof marked[WIRE_HEADER] === "string", JSON.stringify(marked))
      const BODY1 = { model: "v1model", max_tokens: 8000, temperature: 0.7, system: [{ type: "text", text: MAIN_PROMPT }], tools: TOOLS9, messages: [{ role: "user", content: "go" }] }
      await globalThis.fetch("https://provider.test/v1/messages", { method: "POST", headers: { "content-type": "application/json", ...marked }, body: JSON.stringify(BODY1) })
      const titleMarked = {}
      await H["chat.params"]({ sessionID: SID9, agent: "title", model: TITLE_MODEL, message }, hookOut)
      await H["chat.headers"]({ sessionID: SID9, model: TITLE_MODEL, message }, { headers: titleMarked })
      check("M9: the title request is never marked, and the marker never reaches the provider", Object.keys(titleMarked).length === 0 && posted.length === 1 && !JSON.stringify(posted[0].headers).toLowerCase().includes("openshare"), JSON.stringify({ titleMarked, posted: posted.map((p) => p.headers) }))
      const items1 = await waitFor(async () => {
        const items = await shareItems9()
        return req9(items, "msg_a1")?.tools && req9(items, "msg_a1")?.prompt ? items : false
      }, "M9: the reply is stamped from the posted request", 45000)
      const prompts1 = items1.filter((i) => i.type === "system_prompt")
      const tools1 = items1.filter((i) => i.type === "tools")
      const req1 = req9(items1, "msg_a1")
      check("M9: the saved prompt is the posted one; the title's prompt never became an item", prompts1.length === 1 && prompts1[0].data.text === MAIN_PROMPT && req1.prompt === prompts1[0].data.id, JSON.stringify(prompts1.map((p) => p.data.text.slice(0, 40))))
      check("M9: the tool list is the posted one, raw and normalized, never the registry",
        tools1.length === 1 && tools1[0].data.source === "request" && tools1[0].data.format === "anthropic" && JSON.stringify(tools1[0].data.raw) === JSON.stringify(TOOLS9) && tools1[0].data.tools.map((t) => t.name).join(",") === "bash,exa_web_search" && req1.tools === tools1[0].data.id,
        JSON.stringify(tools1[0]?.data).slice(0, 300))
      check("M9: the stamp's parameters are the posted ones", JSON.stringify(req1.params) === JSON.stringify({ model: "v1model", max_tokens: 8000, temperature: 0.7 }), JSON.stringify(req1.params))
      check("M9: the reply older than capture stays unstamped", !msg9(items1, "msg_a0")?.metadata?.openshare)

      // a compaction request on the SAME model object, right before the
      // next real request: recorded nowhere, joined with nothing
      await addReply9("msg_a2", "step two")
      await H["experimental.chat.system.transform"]({ sessionID: SID9, model: MODEL }, { system: [COMPACTION_PROMPT] })
      await H["chat.params"]({ sessionID: SID9, agent: "compaction", model: MODEL, message }, hookOut)
      const marked2 = await request9("build", MODEL, MAIN_PROMPT_2, { ...BODY1, system: MAIN_PROMPT_2 })
      check("M9: the request after a compaction is marked like any other", typeof marked2[WIRE_HEADER] === "string")
      const items2 = await waitFor(async () => {
        const items = await shareItems9()
        const item = items.find((i) => i.type === "system_prompt" && i.data.text === MAIN_PROMPT_2)
        return item && req9(items, "msg_a2")?.prompt === item.data.id ? items : false
      }, "M9: the reply after the compaction names its own request", 45000)
      const prompts2 = items2.filter((i) => i.type === "system_prompt")
      check("M9: the compaction's prompt is neither saved nor joined to the request after it", prompts2.length === 2 && !prompts2.some((p) => p.data.text === COMPACTION_PROMPT) && req9(items2, "msg_a2")?.tools === req1.tools, JSON.stringify(prompts2.map((p) => p.data.text.slice(0, 40))))

      // a provider with its own fetch: the post is never seen, and the
      // record is finished from the hooks alone after its grace
      await addReply9("msg_a3", "step three")
      await request9("build", MODEL, MAIN_PROMPT_2, null)
      const items3 = await waitFor(async () => {
        const items = await shareItems9()
        const item = items.find((i) => i.type === "tools" && i.data.source === "registry")
        return item && req9(items, "msg_a3")?.tools === item.data.id ? items : false
      }, "M9: an unobserved request falls back to the registry", 45000)
      const registry = items3.find((i) => i.type === "tools" && i.data.source === "registry")
      check("M9: the fallback names the registry without the host's placeholder tool, and the hook parameters", JSON.stringify(registry.data.tools.map((t) => t.name)) === '["bash"]' && req9(items3, "msg_a3")?.params?.maxOutputTokens === 8000 && req9(items3, "msg_a3")?.params?.temperature === 0.7, JSON.stringify(registry.data.tools.map((t) => t.name)))
      check("M9: the earlier stamps are unchanged by the later requests", JSON.stringify(req9(items3, "msg_a1")) === JSON.stringify(req1) && req9(items3, "msg_a2")?.prompt === req9(items2, "msg_a2")?.prompt)

      // the restart: a new engine, the same host, every message re-sent
      // without plugin metadata. The store is written with the frame that
      // carries the stamps, not after a debounce: the share shows all
      // three and the file already holds them (read at once, no waiting)
      const durableFile = join(process.env.OPENSHARE_SPOOL_DIR, `requests-${SID9}.json`)
      const stampBefore = Object.fromEntries(["msg_a1", "msg_a2", "msg_a3"].map((id) => [id, JSON.stringify(req9(items3, id))]))
      const onDisk = (() => {
        try {
          return JSON.parse(readFileSync(durableFile, "utf8"))
        } catch {
          return null
        }
      })()
      check("M9: the stamp file holds every stamp as soon as the share shows it",
        !!onDisk && ["msg_a1", "msg_a2", "msg_a3"].every((id) => JSON.stringify(onDisk.stamps?.[id]) === stampBefore[id]),
        onDisk
          ? ["msg_a1", "msg_a2", "msg_a3"]
              .filter((id) => JSON.stringify(onDisk.stamps?.[id]) !== stampBefore[id])
              .map((id) => `${id}: disk ${JSON.stringify(onDisk.stamps?.[id])} / share ${stampBefore[id]}`)
              .join(" | ") || "same"
          : `no stamp file at ${durableFile}`)
      const countBefore = { prompts: items3.filter((i) => i.type === "system_prompt").length, tools: items3.filter((i) => i.type === "tools").length }
      await engine9.hooks.dispose()
      await sleepAsync(500)
      engine9 = createEngine({ client: client9, pluginDir, options: engineOpts })
      await engine9.hooks.event(ev("session.created", { info: store9.sessions.get(SID9) }))
      await engine9.hooks.event(ev("session.updated", { info: store9.sessions.get(SID9) }))
      const items4 = await waitFor(async () => {
        const items = await shareItems9()
        return ["msg_a1", "msg_a2", "msg_a3"].every((id) => req9(items, id)) ? items : false
      }, "M9: the restarted plugin stamps the re-sent messages", 45000)
      check("M9: a plugin restart keeps every stamp, item and count",
        ["msg_a1", "msg_a2", "msg_a3"].every((id) => JSON.stringify(req9(items4, id)) === stampBefore[id]) && items4.filter((i) => i.type === "system_prompt").length === countBefore.prompts && items4.filter((i) => i.type === "tools").length === countBefore.tools,
        JSON.stringify({ stamps: ["msg_a1", "msg_a2", "msg_a3"].map((id) => JSON.stringify(req9(items4, id)) === stampBefore[id]), prompts: items4.filter((i) => i.type === "system_prompt").length, tools: items4.filter((i) => i.type === "tools").length }))
      check("M9: the restart stamps no message that never had a stamp", !msg9(items4, "msg_a0")?.metadata?.openshare)

      // a read result too large for the item cap: the picture travels as
      // its own item ahead of the message, and the message keeps a
      // reference the viewer resolves by hash
      const PIC_RAW = Buffer.alloc(1_150_000, 65)
      const PIC_HASH = createHash("sha256").update(PIC_RAW).digest("hex")
      const picMsg = { info: { id: "msg_a_pic", sessionID: SID9, role: "assistant", agent: "build", mode: "build", model: MODEL, time: { created: Date.now(), completed: Date.now() + 100 } }, parts: [{ id: "prt_a_pic", messageID: "msg_a_pic", sessionID: SID9, type: "tool", callID: "c_pic", name: "read", state: { status: "completed", input: { filePath: "/repo/big.png" }, output: "Image read successfully", attachments: [{ type: "file", mime: "image/png", url: `data:image/png;base64,${PIC_RAW.toString("base64")}`, filename: "big.png" }] }, time: { start: 1, end: 2 } }] }
      store9.messages.get(SID9).push(picMsg)
      await engine9.hooks.event(ev("message.updated", { info: picMsg.info }))
      await engine9.hooks.event(ev("message.part.updated", { part: picMsg.parts[0] }))
      const picItems = await waitFor(async () => {
        const items = await shareItems9()
        return msg9(items, "msg_a_pic")?.content?.[0]?.state?.attachments?.[0]?.url === `media:${PIC_HASH}` ? items : false
      }, "M9: an oversized read result lands with a reference in place of its picture", 45000)
      const page9 = await (await httpGet(`${WORKER_URL}/api/share/${(await adminShares(WORKER_URL)).find((s) => s.sessionID === SID9).id}/data`)).text()
      const picRes = await fetch(`${WORKER_URL}/api/share/${(await adminShares(WORKER_URL)).find((s) => s.sessionID === SID9).id}/attachment/${PIC_HASH}`)
      const picBytes = Buffer.from(await picRes.arrayBuffer())
      const picAtt = msg9(picItems, "msg_a_pic")?.content?.[0]?.state?.attachments?.[0]
      check("M9: the picture never rides a page, and its reference resolves to the exact bytes",
        !page9.includes(PIC_RAW.toString("base64").slice(0, 200)) && picRes.status === 200 && picBytes.equals(PIC_RAW) && picAtt?.name === "big.png" && picAtt?.mime === "image/png",
        `${picRes.status}, ${picBytes.length} bytes, page carries payload: ${page9.includes(PIC_RAW.toString("base64").slice(0, 200))}, attachment: ${JSON.stringify(picAtt)}`)
      const share9b = (await adminShares(WORKER_URL)).find((s) => s.sessionID === SID9)
      const hello9 = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${share9b.id}/ws?role=plugin`)
        const timer = setTimeout(() => {
          ws.close()
          resolve(null)
        }, 8000)
        ws.onmessage = (m) => {
          clearTimeout(timer)
          const f = JSON.parse(m.data)
          ws.close()
          resolve(f)
        }
        ws.onerror = () => {
          clearTimeout(timer)
          resolve(null)
        }
        ws.onopen = () => ws.send(JSON.stringify({ op: "init", attach: { id: share9b.id, secret: String(store9.sessions.get(SID9)?.metadata?.openshare?.servers?.[WORKER_URL]?.secret ?? "") } }))
      })
      check("M9: the handshake lists the picture the share holds, so a replay never sends it again", hello9?.caps?.atts === true && hello9?.atts?.some(([h]) => h === PIC_HASH), JSON.stringify({ caps: hello9?.caps, atts: hello9?.atts?.length, error: hello9?.error }))

      // the session's deletion takes the stamp file with it
      const share9 = (await adminShares(WORKER_URL)).find((s) => s.sessionID === SID9)
      const secret9 = store9.sessions.get(SID9)?.metadata?.openshare?.servers?.[WORKER_URL]?.secret
      await engine9.hooks.event(ev("session.deleted"))
      await waitFor(() => !existsSync(durableFile), "M9: the stamp file goes with the session", 15000)
      check("M9: deleting the session removes its stamp file", !existsSync(durableFile))
      // a plugin attaching to a share the server no longer holds gets its
      // answer and can recreate: never a thrown handshake that times out
      if (share9?.id && secret9) {
        const gone = await new Promise((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${share9.id}/ws?role=plugin`)
          const timer = setTimeout(() => {
            ws.close()
            resolve(undefined)
          }, 8000)
          ws.onmessage = (m) => {
            clearTimeout(timer)
            const frame = JSON.parse(m.data)
            ws.close()
            resolve(frame)
          }
          ws.onerror = () => {
            clearTimeout(timer)
            resolve(undefined)
          }
          ws.onopen = () => ws.send(JSON.stringify({ op: "init", attach: { id: share9.id, secret: String(secret9) } }))
        })
        await waitFor(async () => ((await adminShares(WORKER_URL)).some((s) => s.id === share9.id) ? false : true), "M9: the removed share leaves the listings", 15000)
        check("M9: attaching to a removed share is answered, not thrown", gone?.op === "init" && gone.ok === false && /not found/.test(String(gone.error)), JSON.stringify(gone))
      } else {
        check("M9: attaching to a removed share is answered, not thrown", false, "no share id or secret to attach with")
      }
    } finally {
      try {
        await engine9.hooks.dispose()
      } catch {}
      globalThis.fetch = realFetch
    }

  {
    // M10: share -> unshare -> share again, back to back. The removal of an
    // unshare waits in the engine's queue; a share flag that returns
    // before it runs must start a new share (it used to be answered
    // "already sharing" and then removed from under the user), and a
    // recovery file that names a share the server no longer holds must
    // never make the plugin attach to that share again and again
    const { createEngine } = await import(distUrl("core.js"))
    const SID10 = "ses_reshare_0001"
    const MODEL10 = { providerID: "mockv1", modelID: "v1model" }
    const now10 = Date.now()
    const sess10 = { id: SID10, slug: "reshare", projectID: "global", directory: "/mock/project", title: "re-share", agent: "build", model: MODEL10, version: "1.19.6", time: { created: now10 - 60000, updated: now10 }, metadata: {} }
    const pair10 = (id, role, text, t) => ({ info: { id, sessionID: SID10, role, ...(role === "assistant" ? { agent: "build", mode: "build", model: MODEL10 } : {}), time: { created: t, completed: t + 100 } }, parts: [{ id: `prt_${id}`, messageID: id, sessionID: SID10, type: "text", text }] })
    const msgs10 = [pair10("msg_r_user", "user", "hello", now10 - 5000), pair10("msg_r_as", "assistant", "hi there", now10 - 4000)]
    const client10 = {
      session: {
        async get() {
          return { ...sess10, metadata: { ...(sess10.metadata ?? {}) } }
        },
        async update(input) {
          const metadata = input?.body?.metadata ?? input?.metadata
          if (metadata) sess10.metadata = { ...(sess10.metadata ?? {}), ...metadata }
          return undefined
        },
        async list() {
          return [{ ...sess10 }]
        },
        async messages() {
          return msgs10
        },
        async diff() {
          return { files: [] }
        },
        async status() {
          return []
        },
      },
      tool: { async list() { return [] } },
      app: { async agents() { return [] } },
    }
    const pluginDir10 = fileURLToPath(new URL("../dist/", import.meta.url))
    // shareMode pinned: the flag drives sharing in manual mode only (in all
    // mode a session that carries a binding keeps its page), and the
    // default follows a tui.json the suite process must not depend on
    const engine10 = createEngine({ client: client10, pluginDir: pluginDir10, options: { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, shareMode: "manual", urlFile: "none" } })
    const ev10 = (info, type = "session.updated") => ({ event: { type, properties: { sessionID: SID10, info } } })
    const setMeta10 = (metadata) => {
      sess10.metadata = metadata
      return engine10.hooks.event(ev10({ ...sess10 }))
    }
    const binding10 = () => sess10.metadata?.openshare?.servers?.[WORKER_URL]
    const shared10 = async (id) => {
      const r = await httpGet(`${WORKER_URL}/api/share/${id}/data`)
      if (!r.ok) return false
      const items = (await r.json()).data ?? []
      return items.some((i) => i.type === "message" && i.data?.id === "msg_r_as")
    }
    const waitShared10 = (notId) =>
      waitFor(async () => {
        const id = binding10()?.id
        return id && id !== notId && (await shared10(id)) ? id : false
      }, `M10: shared (${notId ? "a new share" : "first share"})`, 45000)
    const DEAD10 = `d3ad${"0".repeat(28)}`
    const metaFile10 = join(process.env.OPENSHARE_SPOOL_DIR, `${SID10}.${h8(WORKER_URL)}.meta.json`)
    try {
      await engine10.hooks.event(ev10({ ...sess10 }, "session.created"))
      await setMeta10({ openshare: { enabled: true } })
      const first10 = await waitShared10()
      // the flag goes and comes back with nothing between: the removal is
      // still waiting in the engine's queue when the flag returns
      await Promise.all([setMeta10({}), setMeta10({ openshare: { enabled: true } })])
      const second10 = await waitShared10(first10)
      check("M10: a share flag that returns before the queued unshare ran starts a NEW share with the content", !!first10 && !!second10 && second10 !== first10, `${first10} -> ${second10}`)
      await waitFor(async () => !((await httpGet(`${WORKER_URL}/api/share/${first10}/data`)).ok), "M10: the first share is removed", 20000)
      check("M10: ...and the share it left behind is removed", true)
      // a recovery file that names a share the server no longer holds
      await setMeta10({})
      await waitFor(() => !binding10(), "M10: binding cleared", 20000)
      await sleepAsync(1500) // the removal's delayed socket close
      writeFileSync(metaFile10, JSON.stringify({ shareId: DEAD10, secret: "gone", ackedRev: 3, sid: SID10, url: WORKER_URL }))
      await setMeta10({ openshare: { enabled: true } })
      const third10 = await waitShared10()
      check("M10: a recovery file for a dead share is dropped: a fresh share is created instead of attaching to the dead one forever", !!third10 && third10 !== DEAD10 && third10 !== first10 && third10 !== second10, `${third10}`)
      check("M10: the dead share's recovery file does not come back", !existsSync(metaFile10) || !readFileSync(metaFile10, "utf8").includes(DEAD10))
    } finally {
      try {
        await engine10.hooks.dispose()
      } catch {}
    }
  }
  }
  {
    // M11: a subagent's idle while someone watches is not the turn's end.
    // The first child to finish ran the ROOT's settle path: one completed
    // delay later the share said `completed` while the root and its
    // siblings were still working, and every running card read as
    // interrupted until some session's next step
    const { createEngine } = await import(distUrl("core.js"))
    const ROOT11 = "ses_turn_root_001"
    const KID11 = "ses_turn_kid_001"
    const MODEL11 = { providerID: "mockv1", modelID: "v1model" }
    const now11 = Date.now()
    const sess11 = (id, extra) => ({ id, projectID: "global", directory: "/mock/project", title: id, agent: "build", model: MODEL11, version: "1.19.6", time: { created: now11 - 60000, updated: now11 }, metadata: {}, ...extra })
    const sessR = sess11(ROOT11, {})
    const sessC = sess11(KID11, { parentID: ROOT11 })
    const u11 = { info: { id: "msg_t_user", sessionID: ROOT11, role: "user", time: { created: now11 - 5000, completed: now11 - 5000 } }, parts: [{ id: "prt_t_user", messageID: "msg_t_user", sessionID: ROOT11, type: "text", text: "run two subagents" }] }
    const a11 = {
      info: { id: "msg_t_as", sessionID: ROOT11, role: "assistant", agent: "build", mode: "build", model: MODEL11, time: { created: now11 - 4500 } },
      parts: [{ id: "prt_t_task", messageID: "msg_t_as", sessionID: ROOT11, type: "tool", callID: "call_t_1", tool: "task", state: { status: "running", input: { prompt: "child one" }, time: { start: now11 - 4000 }, metadata: { sessionId: KID11, parentSessionId: ROOT11 } } }],
    }
    const k11 = { info: { id: "msg_k_as", sessionID: KID11, role: "assistant", agent: "explore", model: MODEL11, time: { created: now11 - 3000 } }, parts: [{ id: "prt_k_as", messageID: "msg_k_as", sessionID: KID11, type: "text", text: "child working" }] }
    const client11 = {
      session: {
        async get({ path }) {
          const s = path.id === KID11 ? sessC : sessR
          return { ...s, metadata: { ...(s.metadata ?? {}) } }
        },
        async update(input) {
          const metadata = input?.body?.metadata ?? input?.metadata
          if (metadata) sessR.metadata = { ...(sessR.metadata ?? {}), ...metadata }
          return undefined
        },
        async list() {
          return [sessR, sessC]
        },
        async messages({ path }) {
          return path.id === KID11 ? [k11] : [u11, a11]
        },
        async diff() {
          return { files: [] }
        },
        async status() {
          return []
        },
      },
      tool: { async list() { return [] } },
      app: { async agents() { return [] } },
    }
    const engine11 = createEngine({ client: client11, pluginDir: fileURLToPath(new URL("../dist/", import.meta.url)), options: { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, shareMode: "manual", urlFile: "none" } })
    const status11 = (sessionID, type) => engine11.hooks.event({ event: { type: "session.status", properties: { sessionID, status: { type } } } })
    const kidMsg11 = (done) =>
      engine11.hooks.event({ event: { type: "message.updated", properties: { sessionID: KID11, info: { id: "msg_k_as", sessionID: KID11, role: "assistant", agent: "explore", model: MODEL11, time: { created: now11 - 3000, ...(done ? { completed: now11 } : {}) } } } } })
    const kidText11 = (text) => engine11.hooks.event({ event: { type: "message.part.updated", properties: { sessionID: KID11, part: { id: "prt_k_as", messageID: "msg_k_as", sessionID: KID11, type: "text", text } } } })
    const state11 = () => {
      try {
        return JSON.parse(readFileSync(join(process.env.OPENSHARE_SPOOL_DIR, `${ROOT11}.sync-state.json`), "utf8"))
      } catch {
        return undefined
      }
    }
    const envelope11 = async (id) => (await httpGet(`${WORKER_URL}/api/share/${id}/data`)).json()
    let viewer11
    try {
      await engine11.hooks.event({ event: { type: "session.created", properties: { sessionID: ROOT11, info: sessR } } })
      sessR.metadata = { openshare: { enabled: true } }
      await engine11.hooks.event({ event: { type: "session.updated", properties: { sessionID: ROOT11, info: sessR } } })
      const id11 = await waitFor(async () => {
        const id = sessR.metadata?.openshare?.servers?.[WORKER_URL]?.id
        return id && ((await envelope11(id)).data ?? []).some((i) => i.type === "message" && i.data?.id === "msg_t_as") ? id : undefined
      }, "M11: the share carries the root's messages", 45000)
      await status11(ROOT11, "busy")
      viewer11 = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${id11}/ws?paged=1`)
      await waitFor(() => state11()?.servers?.[0]?.watched === true, "M11: the plugin sees a viewer", 15000)
      // the working set rides the frames: the root's turn opening (its
      // status frame), then the child's own message
      await waitFor(async () => (await envelope11(id11)).busy?.[ROOT11] === 1 || undefined, "M11: the share carries the root as working", 15000)
      await status11(KID11, "busy")
      await kidText11("child working, step two")
      await waitFor(async () => ((await envelope11(id11)).busy?.[KID11] === 1 ? true : undefined), "M11: the share carries the subagent as working", 15000)
      check("M11: the working set names the root and its running subagent", true)
      const kidState11 = await waitFor(() => (state11()?.servers?.[0]?.working === 1 ? state11() : undefined), "M11: the chip's state names the running subagent", 15000).catch(() => undefined)
      check("M11: the chip's state names the running subagent", kidState11?.servers?.[0]?.busy === true && kidState11?.servers?.[0]?.working === 1, JSON.stringify(kidState11?.servers?.[0] ?? state11()?.servers?.[0]))
      await kidMsg11(true)
      await status11(KID11, "idle")
      await waitFor(async () => { const b = (await envelope11(id11)).busy; return b && !b[KID11] && b[ROOT11] === 1 ? true : undefined }, "M11: the finished subagent leaves the working set, the root stays", 15000)
      check("M11: the finished subagent leaves the working set and the root stays in it", true)
      await sleepAsync(1200) // four completed delays (300 ms in this suite)
      const mid11 = await envelope11(id11)
      check("M11: a subagent's idle while watched does not complete the share", mid11.status === "live", `status=${mid11.status}`)
      await status11(ROOT11, "idle")
      await waitFor(async () => ((await envelope11(id11)).status === "completed" ? true : undefined), "M11: the root's idle completes it", 15000)
      check("M11: the root's own idle still completes the share", true)
      check("M11: a settled share carries an empty working set", Object.keys((await envelope11(id11)).busy ?? { x: 1 }).length === 0, JSON.stringify((await envelope11(id11)).busy))
      check("M11: the chip's state says the share is idle and nothing runs", state11()?.servers?.[0]?.busy === false && state11()?.servers?.[0]?.working === 0, JSON.stringify(state11()?.servers?.[0]))
      // M13: past the turn a subagent's status is not the root's. A child
      // going busy used to run the root's whole busy branch: the settled
      // share flipped back to live, and read as working with nobody working
      await status11(KID11, "busy")
      await sleepAsync(900) // three completed delays
      const after13 = await envelope11(id11)
      check("M13: a subagent's busy after the turn leaves the settled share settled", after13.status === "completed", `status=${after13.status}`)
      check("M13: ...and puts no one into the working set", !after13.busy?.[ROOT11] && !after13.busy?.[KID11], JSON.stringify(after13.busy))
      // M14: a subagent starting or stopping with no content of its own is
      // a frame by itself (the working set used to ride only frames that
      // carried items, so a finished subagent stayed working until some
      // unrelated message landed)
      await status11(ROOT11, "busy")
      await waitFor(async () => ((await envelope11(id11)).busy?.[ROOT11] === 1 ? true : undefined), "M14: the root works again", 15000)
      const rev14 = (await envelope11(id11)).rev
      await status11(KID11, "busy")
      const started14 = await waitFor(async () => ((await envelope11(id11)).busy?.[KID11] === 1 ? true : undefined), "M14: a subagent starting work reaches the share with no content of its own", 15000).then(() => true, () => false)
      check("M14: a subagent starting work reaches the share with no content of its own", started14, JSON.stringify((await envelope11(id11)).busy))
      await status11(KID11, "idle")
      const stopped14 = await waitFor(async () => { const b = (await envelope11(id11)).busy; return b && !b[KID11] && b[ROOT11] === 1 ? true : undefined }, "M14: a subagent stopping reaches it too", 15000).then(() => true, () => false)
      check("M14: a subagent stopping reaches it too, the root still working", stopped14, JSON.stringify((await envelope11(id11)).busy))
      check("M14: a working-set-only frame moves no rev", (await envelope11(id11)).rev === rev14, `${rev14} -> ${(await envelope11(id11)).rev}`)
    } finally {
      try {
        viewer11?.close()
      } catch {}
      try {
        await engine11.hooks.dispose()
      } catch {}
    }
  }
  {
    // M12: a fork inherits the source session's metadata, the share
    // binding included (opencode's fork clones it, and so does another
    // tool's reconstruction). The fork is not the source's share: the
    // engine used to activate it on that binding and stream its copy of
    // the history into the source's share
    const { createEngine } = await import(distUrl("core.js"))
    const SRC12 = "ses_fork_src_001"
    const FORK12 = "ses_fork_copy_001"
    const MODEL12 = { providerID: "mockv1", modelID: "v1model" }
    const now12 = Date.now()
    const sess12 = (id) => ({ id, projectID: "global", directory: "/mock/project", title: id, agent: "build", model: MODEL12, version: "1.19.6", time: { created: now12 - 60000, updated: now12 }, metadata: {} })
    const rec12 = new Map([
      [SRC12, sess12(SRC12)],
      [FORK12, sess12(FORK12)],
    ])
    const pair12 = (sid, role) => {
      const id = `msg_${sid}_${role}`
      return { info: { id, sessionID: sid, role, ...(role === "assistant" ? { agent: "build", mode: "build", model: MODEL12 } : {}), time: { created: now12 - 5000, completed: now12 - 4900 } }, parts: [{ id: `prt_${id}`, messageID: id, sessionID: sid, type: "text", text: `${role} of ${sid}` }] }
    }
    const client12 = {
      session: {
        async get({ path }) {
          const s = rec12.get(path.id)
          if (!s) throw new Error("not found")
          return { ...s, metadata: { ...(s.metadata ?? {}) } }
        },
        // host parity: an update REPLACES the metadata
        async update(input) {
          const s = rec12.get(input.path.id)
          if (input?.body?.metadata && s) s.metadata = { ...input.body.metadata }
          return undefined
        },
        async list() {
          return [...rec12.values()]
        },
        async messages({ path }) {
          return [pair12(path.id, "user"), pair12(path.id, "assistant")]
        },
        async diff() {
          return { files: [] }
        },
        async status() {
          return []
        },
      },
      tool: { async list() { return [] } },
      app: { async agents() { return [] } },
    }
    const engine12 = createEngine({ client: client12, pluginDir: fileURLToPath(new URL("../dist/", import.meta.url)), options: { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, shareMode: "manual", urlFile: "none" } })
    const ev12 = (type, info) => engine12.hooks.event({ event: { type, properties: { sessionID: info.id, info } } })
    try {
      const src12 = rec12.get(SRC12)
      await ev12("session.created", { ...src12 })
      src12.metadata = { openshare: { enabled: true } }
      await ev12("session.updated", { ...src12 })
      const binding12 = await waitFor(() => (bindingUrlOf(src12.metadata?.openshare) ? src12.metadata.openshare : undefined), "M12: the source session is shared", 45000)
      check("M12: a binding the engine writes names its own session as owner", binding12?.owner === SRC12, JSON.stringify(binding12))
      const share12 = binding12?.servers?.[WORKER_URL]?.id
      // the fork: a new session whose metadata is the source's, as
      // opencode's fork leaves it (session.fork clones the metadata)
      const fork12 = rec12.get(FORK12)
      fork12.metadata = structuredClone(src12.metadata)
      await ev12("session.created", { ...fork12 })
      await waitFor(() => (fork12.metadata?.openshare === undefined ? true : undefined), "M12: the inherited binding comes off the fork", 15000)
      check("M12: the inherited binding comes off the fork", true)
      await sleepAsync(1200)
      const inShare12 = ((await httpGet(`${WORKER_URL}/api/share/${share12}/data`)).ok ? ((await (await httpGet(`${WORKER_URL}/api/share/${share12}/data`)).json()).data ?? []) : []).map((i) => i.data?.id)
      check("M12: the fork's copy of the history never reaches the source's share", !inShare12.some((id) => String(id).includes(FORK12)), JSON.stringify(inShare12))
      check("M12: ...and the source's own history still is there", inShare12.includes(`msg_${SRC12}_user`), JSON.stringify(inShare12))
    } finally {
      try {
        await engine12.hooks.dispose()
      } catch {}
    }
  }
  {
    // M15: a fork whose FIRST event is a message (no session event before
    // it, the all-mode path) must not attach to the source's share on the
    // binding it cloned: the connect reads the binding before the strip lands
    const { createEngine } = await import(distUrl("core.js"))
    const SRC15 = "ses_allsrc_0001"
    const FORK15 = "ses_allcopy_0001"
    const MODEL15 = { providerID: "mockv1", modelID: "v1model" }
    const now15 = Date.now()
    // created after the engine booted: all-mode shares a session from its
    // first event only when the session did not predate the plugin
    const sess15 = (id) => ({ id, projectID: "global", directory: "/mock/project", title: id, agent: "build", model: MODEL15, version: "1.19.6", time: { created: now15 + 5000, updated: now15 + 5000 }, metadata: {} })
    const rec15 = new Map([
      [SRC15, sess15(SRC15)],
      [FORK15, sess15(FORK15)],
    ])
    const msg15 = (sid, role) => {
      const id = `msg_${sid}_${role}`
      return { info: { id, sessionID: sid, role, ...(role === "assistant" ? { agent: "build", mode: "build", model: MODEL15 } : {}), time: { created: now15 - 5000, completed: now15 - 4900 } }, parts: [{ id: `prt_${id}`, messageID: id, sessionID: sid, type: "text", text: `${role} of ${sid}` }] }
    }
    const client15 = {
      session: {
        async get({ path }) {
          const s = rec15.get(path.id)
          if (!s) throw new Error("not found")
          return { ...s, metadata: { ...(s.metadata ?? {}) } }
        },
        // host parity: an update REPLACES the metadata
        async update(input) {
          const s = rec15.get(input.path.id)
          if (input?.body?.metadata && s) s.metadata = { ...input.body.metadata }
          return undefined
        },
        async list() {
          return [...rec15.values()]
        },
        async messages({ path }) {
          return [msg15(path.id, "user"), msg15(path.id, "assistant")]
        },
        async diff() {
          return { files: [] }
        },
        async status() {
          return {}
        },
      },
      tool: { async list() { return [] } },
      app: { async agents() { return [] } },
    }
    const engine15 = createEngine({ client: client15, pluginDir: fileURLToPath(new URL("../dist/", import.meta.url)), options: { servers: { [WORKER_URL]: { token: CREATE_TOKEN, active: true } }, shareMode: "all", urlFile: "none" } })
    const ev15 = (type, properties) => engine15.hooks.event({ event: { type, properties } })
    try {
      // the source shares itself from its first message (all-mode)
      const srcMsg15 = msg15(SRC15, "user")
      await ev15("message.updated", { sessionID: SRC15, info: srcMsg15.info })
      const binding15 = await waitFor(() => (bindingUrlOf(rec15.get(SRC15).metadata?.openshare) ? rec15.get(SRC15).metadata.openshare : undefined), "M15: the source session is shared", 45000)
      check("M15: the source session shares itself from its first message", !!binding15, JSON.stringify(binding15))
      const share15 = binding15?.servers?.[WORKER_URL]?.id
      // the fork: metadata cloned from the source, and its first event is a
      // message (what another tool's reconstruction looks like to the engine)
      const fork15 = rec15.get(FORK15)
      fork15.metadata = structuredClone(rec15.get(SRC15).metadata)
      const forkMsg15 = msg15(FORK15, "user")
      await ev15("message.updated", { sessionID: FORK15, info: forkMsg15.info })
      await ev15("message.updated", { sessionID: FORK15, info: msg15(FORK15, "assistant").info })
      await sleepAsync(1500)
      // (the strip and the fork's own share race here; what must never
      // happen is the fork keeping the source's record)
      const held15 = fork15.metadata?.openshare
      check("M15: a fork that starts with a message never keeps the source's record", held15?.owner !== SRC15 && held15?.servers?.[WORKER_URL]?.id !== share15, JSON.stringify(held15))
      await sleepAsync(1500)
      const inShare15 = ((await httpGet(`${WORKER_URL}/api/share/${share15}/data`)).ok ? ((await (await httpGet(`${WORKER_URL}/api/share/${share15}/data`)).json()).data ?? []) : []).map((i) => i.data?.id)
      check("M15: the fork's copy of the history never reaches the source's share", !inShare15.some((id) => String(id).includes(FORK15)), JSON.stringify(inShare15))
      // a fork is a session of its own: all-mode shares it as one, under
      // its own name, never on the source's binding
      const own15 = await waitFor(() => (bindingUrlOf(fork15.metadata?.openshare) ? fork15.metadata.openshare : undefined), "M15: the fork shares as its own session", 45000).catch(() => undefined)
      check("M15: the fork shares as its own session, on a binding that names itself", own15?.owner === FORK15 && own15?.servers?.[WORKER_URL]?.id !== share15, JSON.stringify(own15))
    } finally {
      try {
        await engine15.hooks.dispose()
      } catch {}
    }
  }  check("no timer was ever armed with a negative delay", negativeTimers.length === 0, negativeTimers[0])
  await dispose6?.()
} catch (error) {
  console.error("SUITE ERROR:", error.message)
  failures.push(`suite-error: ${error.message}`)
  console.error(`--- engine trace, last ${Math.min(engineLines.length, 200)} of ${engineLines.length} lines ---\n${engineLines.slice(-200).join("\n")}\n---`)
  // the worker's own account of a failed run (errors it swallowed answer
  // the plugin as "internal")
  try {
    const out = String(worker?.output?.() ?? "").split("\n")
    const hits = out.flatMap((line, i) => (/ERROR|plugin-frame|Uncaught/.test(line) ? out.slice(i, i + 8) : []))
    console.error([...new Set(hits)].slice(0, 40).join("\n") || out.slice(-10).join("\n"))
  } catch {}
} finally {
  try {
    worker?.kill()
  } catch {}
  try { bunWorker?.kill?.() } catch {}
  try { bunRestarted?.kill?.() } catch {}
  killPortOwners(WORKER_PORT + 10)
  if (!process.env.OPENSHARE_TEST_WORKER_URL) killWranglerSuites() // matrix reuse: don't kill the shared worker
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
