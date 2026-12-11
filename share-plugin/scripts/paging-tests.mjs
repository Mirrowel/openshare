// Paged-read suite: the long-session read protocol against the real
// backend - page budgets, the cursor walk, seek and forward pages, the
// per-session index, an unknown session, previews, tombstones through
// `since`, the boot-index tuple cap, the unpaged single-response ceiling.
// Pure HTTP; wrangler dev (default) or the portable Bun server
// (OPENSHARE_BACKEND=bun / argv "bun") for parity.
//
// Run: npm run test:paging  (own worker: it seeds ~2 MB, plus a 28,000
// message share for the cap and, on wrangler, a 9 MB share for the ceiling)

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pageBudget } from "../../tools/share-index.mjs"
import {
  CREATE_TOKEN,
  WORKER_PORT,
  killPortOwners,
  killWranglerSuites,
  startBunServer,
  startWorker,
  waitFor,
} from "./suite-lib.mjs"

const BACKEND = process.env.OPENSHARE_BACKEND === "bun" || process.argv.includes("bun") ? "bun" : "wrangler"
// a short attachment grace for P25's sweep: the defaults are an hour and
// five minutes, which no suite waits out
const ATT_GC = { ATTACHMENT_GC_GRACE_MS: "2000", ATTACHMENT_GC_EVERY_MS: "1000" }
const startBackend = (dir) => (BACKEND === "bun" ? startBunServer(dir, { port: WORKER_PORT, vars: ATT_GC }) : startWorker(dir, { vars: ATT_GC }))

const SUITE = BACKEND === "bun" ? "paging(bun)" : "paging"
let passed = 0
let failed = 0
const failures = []

function ok(name, cond, detail = "") {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    failures.push(`${name}${detail ? ` - ${detail}` : ""}`)
    console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ""}`)
  }
}

async function req(url, method, path, { token, body, timeoutMs = 30000 } = {}) {
  const headers = { "content-type": "application/json" }
  if (token) headers.authorization = `Bearer ${token}`
  const r = await fetch(url + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  let json = null
  try { json = await r.json() } catch {}
  return { status: r.status, json }
}

const CREATE = "/api/share/00" // hex-suffix route; bare /api/share 404s
const ROOT = "ses_paging_root"
const CHILD = "ses_paging_child"
const ROOT_MSGS = 400
const CHILD_MSGS = 12
// ~4.5 KB per body: 400 messages is ~1.8 MB, past every budget so each
// named budget binds on its own page
const BODY = "the paged reader walks an ordered index and fetches bodies per page ".repeat(56)

const idOf = (i) => `msg_pg_${String(i).padStart(4, "0")}`
const rootIds = Array.from({ length: ROOT_MSGS }, (_, i) => idOf(i))

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-paging-"))
let worker

try {
  console.log(`[${SUITE}] starting ${BACKEND} backend:`)
  worker = await startBackend(suiteDir)
  const W = worker.url

  // ---- P1 seed: a root with 400 messages and a child with 12 ------------
  const created = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: ROOT } })
  ok("P1 share created", created.json?.ok === true && typeof created.json?.secret === "string", JSON.stringify(created.json).slice(0, 160))
  const ID = created.json?.id ?? ""
  const SECRET = created.json?.secret ?? ""
  const items = [{ type: "session", sessionID: ROOT, data: { id: ROOT, title: "paging", time: { created: 0 } } }, { type: "session", sessionID: CHILD, data: { id: CHILD, title: "child", parentID: ROOT, time: { created: 0 } } }]
  for (let i = 0; i < ROOT_MSGS; i++) {
    const user = i % 2 === 0
    // one assistant message spawns the child: its index tuple must carry
    // the call as `[partID, childID]`, the link a child deleted on the
    // client still has (its own prompts cannot be stamped)
    const spawn = i === 7 ? [{ type: "tool", id: "prt_pg_spawn", name: "subagent", state: { status: "completed", input: {}, output: "", metadata: { sessionID: CHILD } } }] : []
    items.push({ type: "message", sessionID: ROOT, data: user ? { id: idOf(i), type: "user", time: { created: i + 1 }, text: `  Prompt ${i}: ${BODY}  ` } : { id: idOf(i), type: "assistant", time: { created: i + 1 }, content: [{ type: "text", text: `Answer ${i}: ${BODY}` }, ...spawn] } })
  }
  for (let i = 0; i < CHILD_MSGS; i++) items.push({ type: "message", sessionID: CHILD, data: { id: `msg_pg_child_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i + 1 }, ...(i % 2 ? { content: [{ type: "text", text: `child answer ${i}` }] } : { text: `child prompt ${i}` }) } })
  // 90 items a request: well inside the plugin's frame budget (500 items, 2 MB)
  let syncRev = 0
  let syncFail = 0
  for (let i = 0; i < items.length; i += 90) {
    const r = await req(W, "POST", `/api/share/${ID}/sync`, { body: { secret: SECRET, data: items.slice(i, i + 90), status: "live" } })
    if (r.json?.ok !== true) syncFail++
    else syncRev = r.json.rev
  }
  ok("P1 seeded through chunked syncs", syncFail === 0 && syncRev > 0, `${syncFail} failed chunks, rev ${syncRev}`)

  const page = async (query) => {
    const r = await req(W, "GET", `/api/share/${ID}/data?paged=1${query}`)
    return { status: r.status, json: r.json, bytes: JSON.stringify(r.json?.data ?? []).length }
  }
  const first = await page("&budget=first")
  const idx = first.json?.index?.messages ?? {}
  ok("P2 first page answers the paged envelope with every session's index", first.status === 200 && Array.isArray(idx[ROOT]) && idx[ROOT].length === ROOT_MSGS && Array.isArray(idx[CHILD]) && idx[CHILD].length === CHILD_MSGS && Array.isArray(first.json?.index?.skeleton) && first.json.total === ROOT_MSGS, `${first.status} root=${idx[ROOT]?.length} child=${idx[CHILD]?.length} total=${first.json?.total}`)
  const slack = 8192
  ok("P2 the first budget binds: about one screen, not the whole share", first.json.data.length > 0 && first.json.data.length < ROOT_MSGS / 2 && first.bytes <= pageBudget("first").bytes + slack, `${first.json.data?.length} items, ${first.bytes} bytes`)
  ok("P2 the first page is the newest: it ends with the last message", first.json.data?.at(-1)?.data?.id === idOf(ROOT_MSGS - 1) && typeof first.json.cursor === "number" && first.json.cursor > 0, `last=${first.json.data?.at(-1)?.data?.id} cursor=${first.json.cursor}`)

  // ---- P3 named budgets: each page stays inside its own -----------------
  const chunk = await page("&budget=chunk")
  const bulk = await page("")
  ok("P3 chunk and bulk pages stay inside their budgets and grow with them", chunk.bytes <= pageBudget("chunk").bytes + slack && bulk.bytes <= pageBudget().bytes + slack && chunk.bytes > first.bytes && bulk.bytes > chunk.bytes, `first=${first.bytes} chunk=${chunk.bytes} bulk=${bulk.bytes}`)

  // ---- P4 the cursor walk: every message exactly once -------------------
  const seen = new Set()
  let dups = 0
  let cursor = first.json.cursor
  let pages = 1
  let oversized = 0
  let ordered = true
  const take = (list) => {
    let prev = -1
    for (const it of list) {
      const id = it.data?.id
      if (!rootIds.includes(id)) continue
      if (seen.has(id)) dups++
      seen.add(id)
      const n = Number(id.slice(7))
      if (n < prev) ordered = false
      prev = n
    }
  }
  take(first.json.data)
  while (cursor !== null && pages < 60) {
    const p = await page(`&budget=chunk&cursor=${cursor}`)
    if (p.status !== 200) break
    if (p.bytes > pageBudget("chunk").bytes + slack) oversized++
    take(p.json.data)
    cursor = p.json.cursor
    pages++
  }
  ok("P4 the walk reaches every root message exactly once", seen.size === ROOT_MSGS && dups === 0, `${seen.size}/${ROOT_MSGS} seen, ${dups} duplicates over ${pages} pages`)
  ok("P4 every walk page honors the chunk budget; pages run oldest to newest", oversized === 0 && ordered, `${oversized} oversized pages, ordered=${ordered}`)

  // ---- P5 seek and forward pages -----------------------------------------
  const at = 200
  const seek = await page(`&budget=chunk&at=${at}`)
  const seekIds = (seek.json.data ?? []).map((it) => it.data?.id).filter((id) => rootIds.includes(id))
  ok("P5 a seek page ends exactly at the target position", seek.status === 200 && seekIds.length > 0 && seekIds.at(-1) === idOf(at - 1) && seekIds.every((id, i, a) => i === 0 || Number(id.slice(7)) === Number(a[i - 1].slice(7)) + 1) && seek.json.data?.at(-1)?.data?.id === idOf(at - 1), `last=${seekIds.at(-1)} n=${seekIds.length}`)
  const fwd = await page(`&budget=chunk&dir=after&cursor=${at}`)
  const fwdIds = (fwd.json.data ?? []).map((it) => it.data?.id).filter((id) => rootIds.includes(id))
  ok("P5 a forward page starts right after the cursor", fwd.status === 200 && fwdIds[0] === idOf(at) && fwdIds.every((id, i, a) => i === 0 || Number(id.slice(7)) === Number(a[i - 1].slice(7)) + 1), `first=${fwdIds[0]} n=${fwdIds.length}`)

  // ---- P6 another session's first page carries only its own index -------
  const child = await page(`&budget=first&session=${CHILD}`)
  const childKeys = Object.keys(child.json?.index?.messages ?? {})
  ok("P6 a named session's first page carries its own index only", child.status === 200 && childKeys.length === 1 && childKeys[0] === CHILD && child.json.total === CHILD_MSGS && (child.json.data ?? []).every((it) => it.sessionID === CHILD || it.data?.sessionID === CHILD) && child.json.data?.at(-1)?.data?.id === `msg_pg_child_${CHILD_MSGS - 1}`, `keys=${childKeys.join(",")} total=${child.json?.total}`)
  ok("P6 the child's page ends exhausted (all 12 fit one page)", child.json.cursor === null && child.json.data?.length === CHILD_MSGS, `cursor=${child.json.cursor} n=${child.json.data?.length}`)

  // ---- P7 an unknown session is an empty page, not an error --------------
  const UNKNOWN = "ses_paging_unknown"
  const unknown = await page(`&session=${UNKNOWN}`)
  ok("P7 an unknown session answers an empty page with an empty index of its own", unknown.status === 200 && Array.isArray(unknown.json?.data) && unknown.json.data.length === 0 && unknown.json.cursor === null && JSON.stringify(unknown.json?.index?.messages?.[UNKNOWN]) === "[]", `${unknown.status} ${JSON.stringify(unknown.json).slice(0, 160)}`)
  const still = await page("&budget=first")
  ok("P7 the unknown session left the share's index intact", still.json?.index?.messages?.[ROOT]?.length === ROOT_MSGS && still.json?.index?.messages?.[CHILD]?.length === CHILD_MSGS, `${still.json?.index?.messages?.[ROOT]?.length}`)

  // ---- P8 previews ride the index for user messages ---------------------
  const t0 = idx[ROOT][0]
  ok("P8 a user tuple carries a collapsed 120-character preview; an assistant tuple stays 5-slot", Array.isArray(t0) && t0.length === 6 && t0[5] === `Prompt 0: ${BODY}`.slice(0, 120).replace(/\s+/g, " ").trim().slice(0, 120) && idx[ROOT][1].length === 5, JSON.stringify(t0?.slice(0, 6)).slice(0, 200))
  // the spawning call: `[partID, childID]` at slot 6, after a null
  // placeholder, on the one assistant message that spawns the child
  const spawnTuple = idx[ROOT].find((t) => t[0] === idOf(7))
  ok("P8 a message that spawns a child carries the call as [partID, childID] in its tuple", Array.isArray(spawnTuple) && spawnTuple.length === 7 && spawnTuple[5] === null && JSON.stringify(spawnTuple[6]) === JSON.stringify([["prt_pg_spawn", CHILD]]), JSON.stringify(spawnTuple))
  ok("P8 an assistant message without spawning calls has no task slot", idx[ROOT].filter((t) => t[3] === "assistant" && t[0] !== idOf(7)).every((t) => t[6] == null), `${idx[ROOT].filter((t) => t[3] === "assistant" && t[0] !== idOf(7)).length} assistant tuples`)

  // ---- P9 a tombstone reaches delta readers without an index ------------
  const victim = idOf(6)
  const tb = await req(W, "POST", `/api/share/${ID}/sync`, { body: { secret: SECRET, status: "live", data: [{ type: "message", del: true, sessionID: ROOT, data: { id: victim } }] } })
  const delta = await req(W, "GET", `/api/share/${ID}/data?paged=1&since=${syncRev}`)
  const deltaIds = (delta.json?.data ?? []).map((it) => `${it.del ? "!" : ""}${it.data?.id}`)
  ok("P9 a since-read after a tombstone carries it and no index", tb.json?.ok === true && delta.status === 200 && deltaIds.includes(`!${victim}`) && delta.json?.index === undefined, `${delta.status} ${deltaIds.join(",")}`)
  const after = await page("&budget=first")
  ok("P9 the index no longer lists the deleted message", after.json?.index?.messages?.[ROOT]?.length === ROOT_MSGS - 1 && !(after.json?.index?.messages?.[ROOT] ?? []).some((t) => t[0] === victim), `${after.json?.index?.messages?.[ROOT]?.length}`)

  // ---- P10 the TTL runs from the last write -----------------------------
  // the sweep prunes on lastActive + ttl; the reported expiry must say
  // the same, or the console and the CLI show a date that never moves
  const meta1 = (await req(W, "GET", `/api/share/${ID}/meta`, { token: CREATE_TOKEN })).json?.expiresAt ?? 0
  await new Promise((r) => setTimeout(r, 1100))
  await req(W, "POST", `/api/share/${ID}/sync`, { body: { secret: SECRET, status: "live", data: [{ type: "message", sessionID: ROOT, data: { id: "msg_pg_ttl", type: "assistant", time: { created: ROOT_MSGS + 2 }, content: [{ type: "text", text: "still here" }] } }] } })
  const meta2 = (await req(W, "GET", `/api/share/${ID}/meta`, { token: CREATE_TOKEN })).json?.expiresAt ?? 0
  ok("P10 a write moves the reported expiry (TTL from the last write, not from creation)", meta1 > Date.now() && meta2 - meta1 >= 1000, `${meta1} -> ${meta2}`)

  // ---- P12 the boot index is capped; a capped-out session still pages --
  // The first frame carries every session's index only up to a tuple cap
  // (INDEX_TUPLE_CAP, whole sessions). The shown session's index is
  // included whole and uncapped, then the skeleton's sessions in order,
  // whole each, breaking after the one that crosses the cap: 10,000 +
  // 6,000 + 6,000 = 22,000 tuples, the third session left out. An uncapped
  // index (28,000) fails the exact count.
  const R2 = "ses_pg_cap_root"
  const CAP = [["ses_pg_cap_a", 6000], ["ses_pg_cap_b", 6000], ["ses_pg_cap_c", 6000]]
  const capItems = [{ type: "session", sessionID: R2, data: { id: R2, title: "cap", time: { created: 0 } } }]
  for (const [sid, n] of CAP) {
    capItems.push({ type: "session", sessionID: sid, data: { id: sid, title: sid, parentID: R2, time: { created: 0 } } })
    for (let i = 0; i < n; i++) capItems.push({ type: "message", sessionID: sid, data: { id: `msg_cap_${sid.slice(-6)}_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i + 1 }, ...(i % 2 ? { content: [{ type: "text", text: "a" }] } : { text: `cap ${i}` }) } })
  }
  for (let i = 0; i < 10000; i++) capItems.push({ type: "message", sessionID: R2, data: { id: `msg_cap_root_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i + 1 }, ...(i % 2 ? { content: [{ type: "text", text: "r" }] } : { text: `root ${i}` }) } })
  const createdCap = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R2 } })
  const IDC = createdCap.json?.id ?? ""
  const SECRETC = createdCap.json?.secret ?? ""
  let capFail = 0
  for (let i = 0; i < capItems.length; i += 200) {
    const r = await req(W, "POST", `/api/share/${IDC}/sync`, { body: { secret: SECRETC, data: capItems.slice(i, i + 200), status: "live" } })
    if (r.json?.ok !== true) capFail++
  }
  ok("P12 capped share seeded (28,000 messages over 4 sessions)", createdCap.json?.ok === true && capFail === 0, `${capFail} failed chunks`)
  const bootCap = await req(W, "GET", `/api/share/${IDC}/data?paged=1&budget=first`, { timeoutMs: 60000 })
  const idxCap = bootCap.json?.index?.messages ?? {}
  const tuples = Object.values(idxCap).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0)
  const leftOut = CAP.filter(([sid]) => idxCap[sid] === undefined).map(([sid]) => sid)
  const wholeOnly = Object.entries(idxCap).every(([sid, l]) => l.length === (sid === R2 ? 10000 : CAP.find(([s]) => s === sid)?.[1]))
  ok("P12 the boot index stops at the tuple cap, whole sessions only", idxCap[R2]?.length === 10000 && tuples === 10000 + 6000 + 6000 && wholeOnly && leftOut.length === 1, `tuples=${tuples} sessions=${Object.keys(idxCap).length} leftOut=${leftOut.join(",")}`)
  for (const sid of leftOut) {
    const own = await req(W, "GET", `/api/share/${IDC}/data?paged=1&budget=first&session=${sid}`, { timeoutMs: 60000 })
    ok(`P12 a session the cap left out (${sid.slice(-6)}) answers its own first page with its full index`, own.status === 200 && own.json?.index?.messages?.[sid]?.length === CAP.find(([s]) => s === sid)[1] && own.json.total === CAP.find(([s]) => s === sid)[1] && (own.json.data ?? []).length > 0, `${own.status} idx=${own.json?.index?.messages?.[sid]?.length} total=${own.json?.total}`)
  }
  await req(W, "DELETE", `/api/share/${IDC}`, { body: { secret: SECRETC } })

  // ---- P13 the unpaged single-response ceiling (worker: 8 MB) -----------
  // A share too big to render in one response answers 413 unpaged and a
  // normal first page when paged. Bun's ceiling is 25 MB: not seeded here.
  if (BACKEND === "wrangler") {
    const R3 = "ses_pg_big_root"
    const BIG = "x".repeat(45_000)
    // every other message carries the big body: 400 messages = 200 x 45 KB
    // = 9 MB, past the worker's 8 MB single-response ceiling
    const N3 = 400
    const createdBig = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R3 } })
    const IDB = createdBig.json?.id ?? ""
    const SECRETB = createdBig.json?.secret ?? ""
    const bigItems = [{ type: "session", sessionID: R3, data: { id: R3, title: "big", time: { created: 0 } } }]
    for (let i = 0; i < N3; i++) bigItems.push({ type: "message", sessionID: R3, data: { id: `msg_pg_big_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i + 1 }, ...(i % 2 ? { content: [{ type: "text", text: BIG }] } : { text: `big ${i}` }) } })
    let bigFail = 0
    for (let i = 0; i < bigItems.length; i += 60) {
      const r = await req(W, "POST", `/api/share/${IDB}/sync`, { body: { secret: SECRETB, data: bigItems.slice(i, i + 60), status: "live" }, timeoutMs: 60000 })
      if (r.json?.ok !== true) bigFail++
    }
    ok("P13 a share over the single-response ceiling is seeded (9 MB)", createdBig.json?.ok === true && bigFail === 0, `${bigFail} failed chunks`)
    const whole = await req(W, "GET", `/api/share/${IDB}/data`, { timeoutMs: 60000 })
    const paged = await req(W, "GET", `/api/share/${IDB}/data?paged=1&budget=first`, { timeoutMs: 60000 })
    ok("P13 the unpaged read is refused with 413, the paged first page answers", whole.status === 413 && paged.status === 200 && (paged.json?.data ?? []).length > 0 && typeof paged.json?.cursor === "number", `unpaged=${whole.status} paged=${paged.status} items=${paged.json?.data?.length}`)
    await req(W, "DELETE", `/api/share/${IDB}`, { body: { secret: SECRETB } })
  } else console.log("  ..  P13 skipped on Bun (its single-response ceiling is 25 MB)")

  // ---- P14 request-capture items: skeleton, path rewriting, tombstone ----
  // The plugin saves a session's system prompts and tool sets as their own
  // keyed items; every reader needs them whole (the skeleton), the prompt's
  // machine paths rewrite like tool paths, and a version tombstone removes
  // exactly that version.
  {
    const R4 = "ses_pg_req_root"
    const created4 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R4 } })
    const IDR = created4.json?.id ?? ""
    const SECRETR = created4.json?.secret ?? ""
    const PROMPT = "You are a coding agent.\n<env>\n  Working directory: /mock/project\n  Home: /home/mockuser\n  Today's date: Tue Dec 01 2026\n</env>\nAlso see /mock/projects/other and /home/mockuser2/x, which are NOT this folder.\nRules follow."
    const syncR = (data) => req(W, "POST", `/api/share/${IDR}/sync`, { body: { secret: SECRETR, data, status: "live" } })
    const seed = await syncR([
      { type: "session", sessionID: R4, data: { id: R4, title: "req", time: { created: 0 } } },
      { type: "pmeta", sessionID: R4, data: { directory: "/mock/project", home: "/home/mockuser" } },
      { type: "system_prompt", sessionID: R4, data: { id: "aaaaaaaaaaaa", text: PROMPT, created: 1 } },
      { type: "system_prompt", sessionID: R4, data: { id: "bbbbbbbbbbbb", text: "another prompt ".repeat(60), created: 2 } },
      { type: "tools", sessionID: R4, data: { id: "cccccccccccc", tools: [{ name: "bash", description: "Run a shell command in /mock/project", input: { type: "object" } }], count: 1, created: 3, source: "request" } },
      { type: "message", sessionID: R4, data: { id: "msg_pg_req_1", type: "assistant", time: { created: 4 }, content: [{ type: "text", text: "reply" }], metadata: { openshare: { req: { prompt: "aaaaaaaaaaaa", tools: "cccccccccccc", params: { temperature: 0.7 } } } } } },
      { type: "message", sessionID: R4, data: { id: "msg_pg_req_2", type: "assistant", time: { created: 5 }, content: [{ type: "tool", id: "prt_pg_req_read", name: "read", state: { status: "completed", input: { path: "/mock/project/src/app.ts" }, output: [{ type: "text", text: "x" }] } }] } },
    ])
    const frame = await req(W, "GET", `/api/share/${IDR}/data?paged=1&budget=first`)
    const skeleton = frame.json?.index?.skeleton ?? []
    const prompts = skeleton.filter((i) => i.type === "system_prompt")
    const toolsItem = skeleton.find((i) => i.type === "tools")
    const stamped = (frame.json?.data ?? []).find((i) => i.type === "message")
    ok("P14 request items ride the skeleton of the paged frame", seed.json?.ok === true && frame.status === 200 && prompts.length === 2 && !!toolsItem && stamped?.data?.metadata?.openshare?.req?.prompt === "aaaaaaaaaaaa", JSON.stringify({ seed: seed.json?.ok, status: frame.status, prompts: prompts.length, tools: !!toolsItem }))
    const text = prompts.find((p) => p.data.id === "aaaaaaaaaaaa")?.data.text ?? ""
    const toolPath = (frame.json?.data ?? []).find((i) => i.data?.id === "msg_pg_req_2")?.data?.content?.[0]?.state?.input?.path
    ok("P14 the prompt's machine paths are rewritten like tool paths", text.includes("Working directory: .") && text.includes("Home: ~") && !text.includes("/mock/project\n") && !text.includes("/home/mockuser\n"), JSON.stringify(text.slice(0, 120)))
    ok("P14 a path is rewritten only at a name boundary", text.includes("/mock/projects/other") && text.includes("/home/mockuser2/x"), JSON.stringify(text.match(/Also see[^\n]*/)?.[0]))
    ok("P14 a pmeta-only share's tool paths are rewritten too (no inline directory)", toolPath === "src/app.ts", JSON.stringify(toolPath))
    // the delta paths apply the same rewrite: an HTTP since catch-up and a
    // reconnect delta frame must not hand back raw absolute paths
    const sinceRev = (seed.json?.rev ?? 1) - 1
    const httpDelta = await req(W, "GET", `/api/share/${IDR}/data?since=${sinceRev}`)
    const httpTool = (httpDelta.json?.data ?? []).find((i) => i.data?.id === "msg_pg_req_2")
    ok("P14 an HTTP since delta rewrites tool paths like the first page", httpDelta.status === 200 && httpTool?.data?.content?.[0]?.state?.input?.path === "src/app.ts", JSON.stringify(httpTool?.data?.content?.[0]?.state?.input))
    const wsDelta = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${IDR}/ws?since=${sinceRev}&delta=1`)
      const timer = setTimeout(() => {
        try { ws.close() } catch {}
        resolve(null)
      }, 8000)
      ws.onmessage = (m) => {
        let frame = null
        try { frame = JSON.parse(m.data) } catch {}
        if (frame?.kind !== "delta") return
        clearTimeout(timer)
        try { ws.close() } catch {}
        resolve(frame)
      }
      ws.onerror = () => {
        clearTimeout(timer)
        resolve(null)
      }
    })
    const wsTool = (wsDelta?.items ?? []).find((i) => i.data?.id === "msg_pg_req_2")
    ok("P14 a reconnect delta frame rewrites tool paths too", wsDelta?.kind === "delta" && wsTool?.data?.content?.[0]?.state?.input?.path === "src/app.ts", JSON.stringify(wsTool?.data?.content?.[0]?.state?.input ?? wsDelta))
    ok("P14 the tool set passes through as given, its description's paths rewritten like the prompt", toolsItem?.data.tools?.[0]?.name === "bash" && toolsItem?.data.tools[0].input?.type === "object" && toolsItem?.data.source === "request" && toolsItem?.data.tools[0].description === "Run a shell command in .", JSON.stringify(toolsItem?.data.tools?.[0]?.description))
    const tomb = await syncR([{ type: "system_prompt", del: true, sessionID: R4, data: { id: "bbbbbbbbbbbb" } }])
    const after = await req(W, "GET", `/api/share/${IDR}/data?paged=1&budget=first`)
    const promptsAfter = (after.json?.index?.skeleton ?? []).filter((i) => i.type === "system_prompt")
    ok("P14 a tombstone removes one version and leaves the rest", tomb.json?.ok === true && promptsAfter.length === 1 && promptsAfter[0].data.id === "aaaaaaaaaaaa", JSON.stringify(promptsAfter.map((p) => p.data.id)))
    await req(W, "DELETE", `/api/share/${IDR}`, { body: { secret: SECRETR } })
  }

  // ---- P15 the index carries exact sizes ---------------------------------
  // The content row's window tuple IS the live index entry: a flush that
  // grows a message shows its exact size at once. (The old per-message
  // layout could only afford exact sizes at a turn boundary.) Bun keeps
  // exact per-message rows too.
  {
    const R5 = "ses_pg_idx"
    const created5 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R5 } })
    const ID5 = created5.json?.id ?? ""
    const S5 = created5.json?.secret ?? ""
    const msg5 = (text, extra = []) => ({ type: "message", sessionID: R5, data: { id: "msg_pg_idx_1", type: "assistant", time: { created: 1 }, content: [{ type: "text", text }, ...extra] } })
    const size5 = async () => ((await req(W, "GET", `/api/share/${ID5}/data?paged=1&budget=first`)).json?.index?.messages?.[R5] ?? []).find((t) => t[0] === "msg_pg_idx_1")?.[2]
    const sync5 = (data, status) => req(W, "POST", `/api/share/${ID5}/sync`, { body: { secret: S5, data, ...(status ? { status } : {}) } })
    await sync5([msg5("a".repeat(1000))], "live")
    const b0 = await size5()
    ok("P15 a new message lands its exact size", b0 === JSON.stringify(msg5("a".repeat(1000))).length, `${b0}`)
    const grown = msg5("a".repeat(3000))
    await sync5([grown])
    const b1 = await size5()
    ok("P15 a growth lands its exact size at once", b1 === JSON.stringify(grown).length, `${b0} -> ${b1}`)
    await sync5([grown], "completed")
    ok("P15 a status frame leaves the exact size", (await size5()) === JSON.stringify(grown).length)
    const tooled = msg5("a".repeat(3000), [{ type: "tool", id: "prt_pg_idx", name: "read", state: { status: "completed", input: {}, content: [] } }])
    await sync5([tooled])
    const b3 = await size5()
    ok("P15 a structural change lands at once", b3 === JSON.stringify(tooled).length, `${b3} vs ${JSON.stringify(tooled).length}`)
    await req(W, "DELETE", `/api/share/${ID5}`, { body: { secret: S5 } })
  }

  // ---- P16 a sync costs one row ------------------------------------------
  // On the worker every persisted sync is ONE row: the content row,
  // whatever the frame changed (a message, a status, both). Bun keeps
  // SQLite rows and has no quota to save, so the row assertions are the
  // worker's alone (a root token reads the day's count off every ack).
  {
    const R6 = "ses_pg_onerow"
    const created6 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R6 } })
    const ID6 = created6.json?.id ?? ""
    const S6 = created6.json?.secret ?? ""
    const msg6 = (text) => ({ type: "message", sessionID: R6, data: { id: "msg_pg_onerow_1", type: "assistant", time: { created: 1 }, content: [{ type: "text", text }] } })
    const size6 = async () => ((await req(W, "GET", `/api/share/${ID6}/data?paged=1&budget=first`)).json?.index?.messages?.[R6] ?? []).find((t) => t[0] === "msg_pg_onerow_1")?.[2]
    const sync6 = (text, extra = {}) => req(W, "POST", `/api/share/${ID6}/sync`, { token: CREATE_TOKEN, body: { data: [msg6(text)], ...extra } })
    const rowsOf = (r) => r.json?.gov?.rows
    const wrangler = BACKEND === "wrangler"
    const a = await sync6("a".repeat(1000), { status: "live" })
    ok("P16 a first sync is one row", !wrangler || rowsOf(a) === 1, `${rowsOf(a)}`)
    const b = await sync6("a".repeat(3000))
    ok("P16 a growth sync is one row, exact size at once", (!wrangler || rowsOf(b) === 2) && (await size6()) === JSON.stringify(msg6("a".repeat(3000))).length, `${rowsOf(b)}`)
    const c = await sync6("a".repeat(5000), { status: "live" })
    ok("P16 a growth with an unchanged status is one row", (!wrangler || rowsOf(c) === 3) && (await size6()) === JSON.stringify(msg6("a".repeat(5000))).length, `${rowsOf(c)}`)
    const d = await sync6("a".repeat(7000), { status: "live" })
    ok("P16 the next growth is one row", (!wrangler || rowsOf(d) === 4) && (await size6()) === JSON.stringify(msg6("a".repeat(7000))).length, `${rowsOf(d)}`)
    const e = await sync6("a".repeat(9000), { status: "completed" })
    ok("P16 a status change rides the same row", (!wrangler || rowsOf(e) === 5) && (await size6()) === JSON.stringify(msg6("a".repeat(9000))).length && e.json?.status === "completed", `${rowsOf(e)}`)
    await req(W, "DELETE", `/api/share/${ID6}`, { body: { secret: S6 } })
  }

  // ---- P17 an identical re-sync writes nothing --------------------------
  // Every plugin activation backfills the whole session and a lost ack
  // replays its chunk: an item the share already holds byte for byte
  // must cost no row, no rev and no broadcast. A deleted message id is
  // final, so a stale replay stays dead. Rows are the worker's bill.
  {
    const R7 = "ses_pg_noop"
    const created7 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R7 } })
    const ID7 = created7.json?.id ?? ""
    const S7 = created7.json?.secret ?? ""
    const msg7 = (i, text) => ({ type: "message", sessionID: R7, data: { id: `msg_pg_noop_${i}`, type: "assistant", time: { created: i }, content: [{ type: "text", text }] } })
    const sync7 = (data, extra = {}) => req(W, "POST", `/api/share/${ID7}/sync`, { token: CREATE_TOKEN, body: { data, ...extra } })
    const rows7 = (r) => r.json?.gov?.rows
    const wrangler = BACKEND === "wrangler"
    const a = await sync7([msg7(1, "x"), msg7(2, "y")], { status: "live" })
    ok("P17 a first write is one row", !wrangler || rows7(a) === 1, `${rows7(a)}`)
    const b = await sync7([msg7(1, "x"), msg7(2, "y")])
    ok("P17 an identical re-sync is a no-op (no rev, no row)", b.json?.noop === true && b.json?.rev === a.json?.rev && (!wrangler || rows7(b) === rows7(a)), `${JSON.stringify(b.json)}`)
    const c = await sync7([msg7(1, "x"), msg7(2, "z")])
    ok("P17 one changed item among identical ones costs one row", c.json?.rev === a.json?.rev + 1 && (!wrangler || rows7(c) === rows7(a) + 1), `${JSON.stringify(c.json?.gov)} rev ${c.json?.rev}`)
    const sess = (updated) => ({ type: "session", sessionID: R7, data: { id: R7, title: "t", time: { created: 1, updated } } })
    const d = await sync7([sess(1)])
    ok("P17 a session item lands once (its own row, the control row's summary, the content row)", d.json?.rev === c.json?.rev + 1 && (!wrangler || rows7(d) === rows7(c) + 3), `${JSON.stringify(d.json?.gov)}`)
    const e = await sync7([sess(2)])
    ok("P17 a session item whose time.updated alone moved is a no-op", e.json?.noop === true && e.json?.rev === d.json?.rev, `${JSON.stringify(e.json)}`)
    const f = await sync7([], { status: "live" })
    ok("P17 an unchanged status frame is a no-op", f.json?.noop === true && f.json?.rev === d.json?.rev, `${JSON.stringify(f.json)}`)
    const g = await sync7([{ ...msg7(2, "z"), del: true }])
    ok("P17 a delete lands on the content row alone", g.json?.rev === d.json?.rev + 1 && (!wrangler || rows7(g) === rows7(d) + 1), `${JSON.stringify(g.json?.gov)}`)
    const h = await sync7([msg7(2, "z")])
    ok("P17 a stale replay of the deleted message stays dead", h.json?.noop === true && h.json?.rev === g.json?.rev, `${JSON.stringify(h.json)}`)
    const i2 = await sync7([{ ...msg7(2, "z"), del: true }])
    ok("P17 the same tombstone again is a no-op", i2.json?.noop === true && i2.json?.rev === g.json?.rev, `${JSON.stringify(i2.json)}`)
    const page = await req(W, "GET", `/api/share/${ID7}/data?paged=1&budget=first`)
    const ids = (page.json?.index?.messages?.[R7] ?? []).map((t) => t[0])
    ok("P17 the index keeps the live message and drops the deleted one", ids.includes("msg_pg_noop_1") && !ids.includes("msg_pg_noop_2"), `${ids}`)
    const since = await req(W, "GET", `/api/share/${ID7}/data?since=${g.json.rev - 1}`)
    const tombs = (since.json?.data ?? []).filter((i) => i.del).map((i) => i.data?.id)
    ok("P17 a catch-up since before the delete carries the tombstone", tombs.includes("msg_pg_noop_2"), `${JSON.stringify(tombs)}`)
    await req(W, "DELETE", `/api/share/${ID7}`, { body: { secret: S7 } })
  }

  // ---- P19 ids are plain-object keys on the content row --------------
  // A message or session id that collides with Object.prototype
  // (constructor, toString, __proto__) would be read as something it is
  // not. opencode mints ids with a prefix; anything else is refused.
  {
    const R8 = "ses_pg_ids"
    const created8 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R8 } })
    const ID8 = created8.json?.id ?? ""
    const S8 = created8.json?.secret ?? ""
    const sync8 = (data, extra = {}) => req(W, "POST", `/api/share/${ID8}/sync`, { body: { secret: S8, data, ...extra } })
    const bad1 = await sync8([{ type: "message", sessionID: R8, data: { id: "constructor", type: "user", time: { created: 1 }, text: "x" } }])
    ok("P19 a message id named like an Object.prototype member is refused", bad1.status === 400, String(bad1.status))
    const bad2 = await sync8([{ type: "session", sessionID: "__proto__", data: { id: "__proto__", title: "t" } }])
    ok("P19 a session id named like one is refused", bad2.status === 400, String(bad2.status))
    const badCreate = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "toString" } })
    ok("P19 a share cannot be created for such a session", badCreate.json?.ok !== true, JSON.stringify(badCreate.json))
    const good = await sync8([{ type: "message", sessionID: R8, data: { id: "msg_pg_ids_1", type: "user", time: { created: 1 }, text: "fine" } }])
    ok("P19 the share still takes a normal frame afterwards", good.status === 200 && good.json?.ok === true, `${good.status}`)
    await req(W, "DELETE", `/api/share/${ID8}`, { body: { secret: S8 } })
  }

  // ---- P20 the read side refuses the same names ---------------------------
  // A session name is a key of plain-object maps on the content row: one
  // that collides with Object.prototype used to answer 500. It is a read
  // parameter anyone can send.
  {
    const R9 = "ses_pg_read"
    const created9 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R9 } })
    const ID9 = created9.json?.id ?? ""
    const S9 = created9.json?.secret ?? ""
    await req(W, "POST", `/api/share/${ID9}/sync`, { body: { secret: S9, data: [{ type: "message", sessionID: R9, data: { id: "msg_pg_read_1", type: "user", time: { created: 1 }, text: "x" } }] } })
    const bad = await req(W, "GET", `/api/share/${ID9}/data?paged=1&session=constructor`)
    ok("P20 a prototype-named session on a paged read is refused, not a crash", bad.status === 400, `${bad.status} ${JSON.stringify(bad.json).slice(0, 100)}`)
    const still = await req(W, "GET", `/api/share/${ID9}/data?paged=1&budget=first`)
    ok("P20 the share still reads", still.status === 200 && (still.json?.index?.messages?.[R9] ?? []).length === 1, `${still.status}`)
    // a delete that names no session can only be placed for a message the
    // window knows (the plugin always names it)
    // (the worker alone: its content row is keyed by plain objects, the
    // Bun server's tables are not)
    const bare = BACKEND === "bun" ? { status: 400 } : await req(W, "POST", `/api/share/${ID9}/sync`, { body: { secret: S9, data: [{ type: "message", data: { id: "msg_never_seen" }, del: true }] } })
    ok("P21 a session-less delete of a message the share never saw is refused", bare.status === 400, `${bare.status} ${JSON.stringify(bare.json ?? {}).slice(0, 100)}`)
    const named = await req(W, "POST", `/api/share/${ID9}/sync`, { body: { secret: S9, data: [{ type: "message", sessionID: R9, data: { id: "msg_pg_read_1" }, del: true }] } })
    ok("P21 the same delete with its session lands", named.status === 200 && named.json?.rev > 0, `${named.status}`)
    await req(W, "DELETE", `/api/share/${ID9}`, { body: { secret: S9 } })
  }

  // ---- P18 HTTP syncs through the frame chain ---------------------------
  // Socket frames already run through the object's chain; an HTTP sync
  // called apply beside it. The interleaving itself is timing-dependent
  // (it needs a non-storage await inside apply), so this case does not
  // force it: it pins that the serialized path lands parallel syncs
  // without deadlocking and without losing a rev or an index entry.
  {
    const R8 = "ses_pg_race"
    const created8 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R8 } })
    const ID8 = created8.json?.id ?? ""
    const S8 = created8.json?.secret ?? ""
    const msg8 = (i) => ({ type: "message", sessionID: R8, data: { id: `msg_pg_race_${i}`, type: "assistant", time: { created: i }, content: [{ type: "text", text: "r".repeat(3000) + i }] } })
    const acks = await Promise.all(Array.from({ length: 6 }, (_, i) => req(W, "POST", `/api/share/${ID8}/sync`, { token: CREATE_TOKEN, body: { data: [msg8(i)] } })))
    const page = await req(W, "GET", `/api/share/${ID8}/data?paged=1&budget=first`)
    const ids = (page.json?.index?.messages?.[R8] ?? []).map((t) => t[0])
    ok("P18 six parallel HTTP syncs each land their rev", acks.every((a) => a.json?.ok) && new Set(acks.map((a) => a.json.rev)).size === 6 && page.json?.rev === 6, `${acks.map((a) => a.json?.rev).join(",")} page rev ${page.json?.rev}`)
    ok("P18 every message is indexed exactly once", ids.length === 6 && new Set(ids).size === 6, `${ids}`)
    await req(W, "DELETE", `/api/share/${ID8}`, { body: { secret: S8 } })
  }

  // ---- P22 the chunk that ends a session backfill seals ------------------
  // The plugin marks the last chunk of a backfill `seal`: the server then
  // moves its write window into frozen rows at once, so the content row a
  // share rests on is small. That costs one frozen row and one bucket; a
  // replay that lands nothing seals nothing. Rows are the worker's bill.
  {
    const R10 = "ses_pg_seal"
    const created10 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R10 } })
    const ID10 = created10.json?.id ?? ""
    const S10 = created10.json?.secret ?? ""
    const msg10 = (i) => ({ type: "message", sessionID: R10, data: { id: `msg_pg_seal_${i}`, type: "assistant", time: { created: i }, content: [{ type: "text", text: "s".repeat(2000) + i }] } })
    const sync10 = (data, extra = {}) => req(W, "POST", `/api/share/${ID10}/sync`, { token: CREATE_TOKEN, body: { data, ...extra } })
    const wrangler = BACKEND === "wrangler"
    const a = await sync10([msg10(1), msg10(2)], { status: "live" })
    const b = await sync10([msg10(3)], { seal: true })
    ok("P22 a sealing chunk lands, and costs one frozen row and its bucket over a plain sync", b.json?.ok === true && b.json?.rev === a.json?.rev + 1 && (!wrangler || b.json?.gov?.rows - a.json?.gov?.rows === 3), `${JSON.stringify(b.json?.gov)} after ${JSON.stringify(a.json?.gov)}`)
    const c = await sync10([msg10(3)], { seal: true })
    ok("P22 a replayed sealing chunk that lands nothing is a no-op", c.json?.noop === true && c.json?.rev === b.json?.rev && (!wrangler || c.json?.gov?.rows === b.json?.gov?.rows), JSON.stringify(c.json))
    const page = await req(W, "GET", `/api/share/${ID10}/data?paged=1&budget=first`)
    const ids = (page.json?.index?.messages?.[R10] ?? []).map((t) => t[0])
    ok("P22 every message reads the same after the seal", page.json?.rev === b.json?.rev && ids.join() === "msg_pg_seal_1,msg_pg_seal_2,msg_pg_seal_3" && (page.json?.data ?? []).length === 3, `${ids}`)
    await req(W, "DELETE", `/api/share/${ID10}`, { body: { secret: S10 } })
  }

  // ---- P23 a refusal the request's own shape causes is final -------------
  // It says so (`fatal`, with a reason): the plugin sets such a frame
  // aside instead of replaying it forever. Standing refusals (paused,
  // quota, gone) keep their own handling and are never final.
  {
    const R11 = "ses_pg_fatal"
    const created11 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R11 } })
    const ID11 = created11.json?.id ?? ""
    const S11 = created11.json?.secret ?? ""
    const bad = await req(W, "POST", `/api/share/${ID11}/sync`, { body: { secret: S11, data: [{ type: "message", sessionID: R11, data: { id: "constructor", type: "user", time: { created: 1 }, text: "x" } }] } })
    ok("P23 a frame that can never land is refused as final, with a reason", bad.status === 400 && bad.json?.fatal === true && bad.json?.reason === "bad_frame", `${bad.status} ${JSON.stringify(bad.json)}`)
    const tooBig = await req(W, "POST", `/api/share/${ID11}/sync`, { body: { secret: S11, data: [{ type: "message", sessionID: R11, data: { id: "msg_pg_huge", type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "h".repeat(8_100_000) }] } }] } })
    ok("P23 a body past the request cap is refused as final too", tooBig.status === 413 && tooBig.json?.fatal === true && tooBig.json?.reason === "too_large", `${tooBig.status} ${JSON.stringify(tooBig.json)}`)
    await req(W, "DELETE", `/api/share/${ID11}`, { body: { secret: S11 } })
    const R12 = "ses_pg_standing"
    const created12 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R12, paused: true } })
    const standing = await req(W, "POST", `/api/share/${created12.json?.id}/sync`, { body: { secret: created12.json?.secret, data: [{ type: "message", sessionID: R12, data: { id: "msg_pg_standing_1", type: "user", time: { created: 1 }, text: "x" } }] } })
    ok("P23 a standing refusal (a paused share) is never final", standing.status === 423 && standing.json?.fatal === undefined, `${standing.status} ${JSON.stringify(standing.json)}`)
    await req(W, "DELETE", `/api/share/${created12.json?.id}`, { body: { secret: created12.json?.secret } })
  }

  // ---- P24 bounded transactions ------------------------------------------
  // The object dies near 128 MB of writes in one commit, so one
  // transaction rewrites at most BLOCK_BUDGET (16) frozen rows and the
  // rest runs on in steps of the same size. Twenty rows to rewrite is
  // the frame's transaction (16) plus one step (4). The bill proves both
  // the bound and that no step runs empty: 20 new rows + 20 deleted keys
  // + one bucket per transaction + one content row per transaction
  // = 40 + 2 + 2.
  {
    const R13 = "ses_pg_steps"
    const created13 = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: R13 } })
    const ID13 = created13.json?.id ?? ""
    const S13 = created13.json?.secret ?? ""
    const msg13 = (i) => ({ type: "message", sessionID: R13, data: { id: `msg_pg_step_${i}`, type: "assistant", time: { created: i }, content: [{ type: "text", text: "t".repeat(2000) + i }] } })
    const sync13 = (data, extra = {}) => req(W, "POST", `/api/share/${ID13}/sync`, { token: CREATE_TOKEN, body: { data, ...extra } })
    const wrangler = BACKEND === "wrangler"
    // twenty frozen rows of two messages: one sealing sync each
    for (let i = 0; i < 20; i++) await sync13([msg13(i * 2 + 1), msg13(i * 2 + 2)], { seal: true })
    const base = await sync13([], { status: "live" })
    const oneGone = Array.from({ length: 20 }, (_, k) => ({ ...msg13(k * 2 + 1), del: true }))
    const d = await sync13(oneGone)
    const page = await req(W, "GET", `/api/share/${ID13}/data?paged=1&budget=first`)
    const left = (page.json?.index?.messages?.[R13] ?? []).map((t) => t[0])
    const everyOther = Array.from({ length: 20 }, (_, k) => `msg_pg_step_${k * 2 + 2}`).join()
    ok("P24 a frame deleting from 20 frozen rows lands whole, in two bounded transactions, billing no empty step", d.json?.ok === true && d.json?.rev === base.json?.rev + 1 && left.join() === everyOther && (page.json?.data ?? []).length === 20 && (!wrangler || d.json?.gov?.rows - base.json?.gov?.rows === 44), `rows +${d.json?.gov?.rows - base.json?.gov?.rows}, ${left.length} left, ${JSON.stringify(d.json?.gov)}`)
    const e = await sync13(oneGone)
    ok("P24 replaying those deletes writes nothing", e.json?.noop === true && (!wrangler || e.json?.gov?.rows === d.json?.gov?.rows), JSON.stringify(e.json))
    await req(W, "DELETE", `/api/share/${ID13}`, { body: { secret: S13 } })
  }

  // ---- P25 attachments: payloads moved out of an oversized message --------
  {
    const SID25 = "ses_paging_att"
    const c = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: SID25 } })
    const AID = c.json?.id ?? ""
    const AS = c.json?.secret ?? ""
    ok("P25 a share for a session with attachments is created", c.json?.ok === true && typeof AS === "string", JSON.stringify(c.json).slice(0, 120))
    const { createHash } = await import("node:crypto")
    const picture = (tag) => Buffer.from(`${tag}:` + "PNGDATA".repeat(16_000)).toString("base64") // ~86 KB, with a PNG signature
    const pngOf = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`${tag}:` + "PNGDATA".repeat(16_000))]).toString("base64")
    const sha = (data) => createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")
    const attOf = (data, mime, name) => {
      const hash = sha(data)
      return { type: "attachment", sessionID: SID25, data: { id: `att_${hash}`, hash, mime, name, bytes: Buffer.from(data, "base64").length, data } }
    }
    const atts = ["shot-a", "shot-b", "shot-c"].map((t) => attOf(pngOf(t), "image/png", `${t}.png`))
    const files = atts.map((a) => ({ mime: "image/png", source: { type: "inline" }, uri: `media:${a.data.hash}`, name: a.data.name, bytes: a.data.bytes }))
    const post = (data) => req(W, "POST", `/api/share/${AID}/sync`, { body: { secret: AS, data } })
    const r1 = await post([...atts, { type: "message", sessionID: SID25, data: { id: "msg_att_1", type: "user", time: { created: 1 }, text: "three screenshots", files } }])
    ok("P25 a frame carrying payloads ahead of their message lands", r1.status === 200 && r1.json?.ok === true && r1.json.rev > 0, JSON.stringify(r1.json).slice(0, 200))
    const url = `${W}/api/share/${AID}/attachment/${atts[1].data.hash}`
    const got = await fetch(url)
    const body = Buffer.from(await got.arrayBuffer())
    ok("P25 a reference resolves to exactly the bytes it names, as a picture", got.status === 200 && got.headers.get("content-type") === "image/png" && body.equals(Buffer.from(pngOf("shot-b"), "base64")) && got.headers.get("etag") === `"${atts[1].data.hash}"` && got.headers.get("x-content-type-options") === "nosniff" && /max-age=300/.test(got.headers.get("cache-control") ?? ""), `${got.status} ${got.headers.get("content-type")} ${body.length} bytes`)
    const again = await fetch(url, { headers: { "if-none-match": `"${atts[1].data.hash}"` } })
    ok("P25 a cached picture revalidates without its bytes", again.status === 304, String(again.status))
    ok("P25 an unknown hash is a 404, a malformed one too", (await fetch(`${W}/api/share/${AID}/attachment/${"0".repeat(64)}`)).status === 404 && (await fetch(`${W}/api/share/${AID}/attachment/not-a-hash`)).status === 404)
    const whole = await req(W, "GET", `/api/share/${AID}/data`)
    const shown = whole.json?.data?.find((i) => i.data?.id === "msg_att_1")
    ok("P25 no read ever carries the payload itself: the page keeps the reference", whole.status === 200 && !JSON.stringify(whole.json).includes("PNGDATA") && shown?.data.files[0].uri === `media:${atts[0].data.hash}` && shown?.data.files[0].name === "shot-a.png", JSON.stringify(shown?.data.files))
    const replay = await post(atts)
    ok("P25 a replayed payload stores nothing", replay.json?.noop === true && replay.json.rev === r1.json.rev, JSON.stringify(replay.json).slice(0, 160))
    const bad = await post([{ type: "attachment", sessionID: SID25, data: { id: "x", hash: "zz", mime: "a/b", data: "!!!" } }])
    ok("P25 a malformed payload is refused", bad.status === 400, String(bad.status))
    // a payload is content-addressed: bytes that do not hash to the name
    // they travel under can never be served right, so the frame is final
    const forgedHash = sha(pngOf("forged")).slice(0, 62) + "00"
    const refused = await post([{ type: "attachment", sessionID: SID25, data: { id: `att_${forgedHash}`, hash: forgedHash, mime: "image/png", data: pngOf("forged") } }, { type: "message", sessionID: SID25, data: { id: "msg_att_never", type: "user", time: { created: 99 }, text: "rides with a forged payload" } }])
    ok("P26 a payload that does not hash to its name refuses its frame as final, message and all", refused.status === 400 && refused.json?.fatal === true && refused.json?.reason === "bad_frame" && (await post([])).json?.rev === r1.json.rev, `${refused.status} ${JSON.stringify(refused.json).slice(0, 160)}`)
    ok("P26 nothing of it is stored", (await fetch(`${W}/api/share/${AID}/attachment/${forgedHash}`)).status === 404 && !(await (await fetch(`${W}/api/share/${AID}/data?paged=1&budget=bulk`)).json()).data.some((i) => i.data?.id === "msg_att_never"))
    // a payload is served by what its bytes are, never by the mime it claims
    const sneaky = attOf(pngOf("labelled"), "text/html", "page.html")
    const script = attOf(Buffer.from("<html><script>alert(1)</script>").toString("base64"), "image/png", "trap.png")
    const notes = attOf(Buffer.from("hello world\nsecond line").toString("base64"), "text/csv", "notes.csv")
    await post([sneaky, script, notes])
    const served = await Promise.all([sneaky, script, notes].map((a) => fetch(`${W}/api/share/${AID}/attachment/${a.data.hash}`).then(async (r) => [r.status, r.headers.get("content-type"), r.headers.get("content-disposition"), Buffer.from(await r.arrayBuffer()).toString("utf8").slice(0, 12)])))
    ok("P25 a payload is typed by its bytes: a picture labelled HTML still serves as a picture", served[0][0] === 200 && served[0][1] === "image/png", JSON.stringify(served[0]))
    ok("P25 anything that is neither a picture nor plain text is a download, never a page", served[1][0] === 200 && served[1][1] === "application/octet-stream" && /attachment/.test(served[1][2] ?? ""), JSON.stringify(served[1]))
    ok("P25 text serves as plain text whatever its file calls itself", served[2][0] === 200 && served[2][1] === "text/plain; charset=utf-8" && served[2][3] === "hello world\n", JSON.stringify(served[2]))
    // the plugin's handshake names the capability and lists what the share holds
    const hello = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${WORKER_PORT}/api/share/${AID}/ws?role=plugin`)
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
      ws.onopen = () => ws.send(JSON.stringify({ op: "init", attach: { id: AID, secret: AS } }))
    })
    ok("P25 a plugin's handshake says the server resolves references and lists the payloads it holds", hello?.ok === true && hello.caps?.atts === true && Array.isArray(hello.atts) && [...atts, sneaky, script, notes].every((a) => hello.atts.some(([h]) => h === a.data.hash)), JSON.stringify({ caps: hello?.caps, atts: hello?.atts?.length, error: hello?.error }))
    // the sweep: a payload nothing shows goes, once it is older than the
    // grace, on a later write; a young one waits for its message
    const late = attOf(pngOf("late"), "image/png", "late.png")
    await new Promise((r) => setTimeout(r, 2600))
    const sweptEarly = await post([late, { type: "message", sessionID: SID25, data: { id: "msg_att_2", type: "user", time: { created: 2 }, text: "a write that removes nothing" } }])
    const young = await fetch(`${W}/api/share/${AID}/attachment/${late.data.hash}`)
    const old = await fetch(`${W}/api/share/${AID}/attachment/${sneaky.data.hash}`)
    ok("P25 a payload nothing shows is swept by a later write; a young one waits for its message", young.status === 200 && old.status === 404, `young ${young.status}, old ${old.status}`)
    const shownStill = await fetch(`${W}/api/share/${AID}/attachment/${atts[0].data.hash}`)
    ok("P25 the sweep never touches what a message still shows", shownStill.status === 200, String(shownStill.status))
    const sweptMid = await req(W, "POST", `/api/share/${AID}/sync`, { body: { secret: AS, data: [{ type: "message", sessionID: SID25, del: true, data: { id: "msg_att_1" } }, { type: "message", sessionID: SID25, del: true, data: { id: "msg_att_2" } }] } })
    await new Promise((r) => setTimeout(r, 2600))
    const lastAck = await post([{ type: "message", sessionID: SID25, data: { id: "msg_att_3", type: "user", time: { created: 3 }, text: "the write that sweeps" } }])
    const afterSweep = await Promise.all([...atts, late].map((a) => fetch(`${W}/api/share/${AID}/attachment/${a.data.hash}`).then((r) => r.status)))
    ok("P25 once their message is gone the pictures go too", afterSweep.every((s) => s === 404), afterSweep.join(","))
    const sweptNames = [sweptEarly, sweptMid, lastAck].flatMap((r) => (Array.isArray(r.json?.attsGone) ? r.json.attsGone : []))
    ok("P25 the ack of each sweeping write names the payloads the server dropped (the plugin may send them again)", lastAck.json?.attsGone?.includes(late.data.hash) && sweptNames.sort().join() === [...atts, sneaky, script, notes, late].map((a) => a.data.hash).sort().join(), JSON.stringify({ early: sweptEarly.json?.attsGone?.length, mid: sweptMid.json?.attsGone?.length, last: lastAck.json?.attsGone?.length, want: 7 }))
    const health = await (await fetch(`${W}/health`)).json()
    ok("P25 the server's health says it resolves references (a plugin learns it before its handshake)", health.caps?.atts === true, JSON.stringify(health.caps))
    await req(W, "DELETE", `/api/share/${AID}`, { body: { secret: AS } })
  }

  // ---- P27 sessions another tool started under the shared one ---------
  // A plugin older than the task-named-children rule still syncs Magic
  // Context's dreamer and historian sessions. The server takes none of
  // them: not from a frame, not from what an earlier frame stored.
  {
    const SID = "ses_paging_prune"
    const NAMED = "ses_paging_kid"
    const EXT = "ses_paging_mc_dream"
    const LATE = "ses_paging_mc_late"
    const ORPHAN = "ses_paging_orphan"
    const c = await req(W, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: SID } })
    const PID = c.json?.id ?? ""
    const PS = c.json?.secret ?? ""
    ok("P27 a share is created", c.json?.ok === true && typeof PS === "string", JSON.stringify(c.json).slice(0, 120))
    const post = (data) => req(W, "POST", `/api/share/${PID}/sync`, { body: { secret: PS, data } })
    const user = (sid, i) => ({ type: "message", sessionID: sid, data: { id: `msg_${sid}_${i}`, type: "user", time: { created: i }, text: `prompt ${i} of ${sid.slice(-8)}` } })
    const sk = (type, sid, data) => ({ type, sessionID: sid, data })
    const call = { type: "tool", id: "call_p27", name: "task", state: { status: "completed", input: { agent: "explore" }, metadata: { sessionID: NAMED } } }
    const first = await post([
      sk("session", SID, { id: SID, title: "root", agent: "build", time: { created: 0 } }),
      { type: "message", sessionID: SID, data: { id: "msg_root_1", type: "assistant", time: { created: 1 }, content: [call] } },
      sk("session", NAMED, { id: NAMED, parentID: SID, title: "Audit A", agent: "explore", time: { created: 2 } }),
      sk("model", NAMED, { id: "m" }),
      user(NAMED, 1),
      sk("session", EXT, { id: EXT, parentID: SID, title: "magic-context-dream-verify", agent: "dreamer-memory-mapper", time: { created: 3 } }),
      sk("model", EXT, { id: "m" }),
      sk("session_diff", EXT, {}),
      { type: "pmeta", sessionID: EXT, data: { id: EXT, dir: "/dream" } },
      user(EXT, 1),
      user(EXT, 2),
      sk("session", ORPHAN, { id: ORPHAN, parentID: SID, title: "Audit quota price math E", agent: "explore", time: { created: 4 } }),
      user(ORPHAN, 1),
    ])
    ok("P27 a frame that introduces the external session lands", first.status === 200 && first.json?.ok === true && first.json.rev > 0, JSON.stringify(first.json).slice(0, 160))
    const pageOf = async (sid) => fetch(`${W}/api/share/${PID}/data?paged=1&session=${sid}&budget=bulk`).then((r) => r.json())
    const boot = await fetch(`${W}/api/share/${PID}/data?paged=1&budget=bulk`).then((r) => r.json())
    const extPage = await pageOf(EXT)
    const inIndex = Object.keys(boot.index?.messages ?? {})
    ok("P27 and the server kept none of it: no page, no index, no session, model or diff item", extPage.total === 0 && (extPage.data ?? []).length === 0 && !inIndex.includes(EXT) && !(boot.index?.skeleton ?? []).some((i) => i.sessionID === EXT), JSON.stringify({ total: extPage.total, sessions: inIndex.length }))
    const meta = await req(W, "GET", `/api/share/${PID}/meta`, { token: CREATE_TOKEN })
    ok("P27 its summary and its private facts never reach the meta surface, the others' do", meta.json?.summaries && !meta.json.summaries[EXT] && meta.json.summaries[NAMED]?.title === "Audit A" && meta.json.summaries[ORPHAN] && !(meta.json.private && meta.json.private[EXT]), JSON.stringify(Object.keys(meta.json?.summaries ?? {})).slice(0, 160))
    const replay = await post([user(EXT, 1), user(EXT, 2), sk("session", EXT, { id: EXT, parentID: SID, title: "magic-context-dream-curate", agent: "dreamer" })])
    ok("P27 a replay of it lands nothing, moves no rev and is answered as a frame that landed nothing (never a probe: its chunk is retired)", replay.json?.probe !== true && replay.json?.noop === true && replay.json?.rev === first.json.rev && (await pageOf(EXT)).total === 0, JSON.stringify(replay.json).slice(0, 160))
    // a payload sent for a session the same frame introduces goes with it
    const hash = (await import("node:crypto")).createHash("sha256").update(Buffer.from("P27 picture for a dropped session")).digest("hex")
    const withPayload = await post([{ type: "attachment", sessionID: EXT, data: { id: `att_${hash}`, hash, mime: "text/plain", name: "notes.txt", bytes: 33, data: Buffer.from("P27 picture for a dropped session").toString("base64") } }, user(EXT, 3)])
    const payload = await fetch(`${W}/api/share/${PID}/attachment/${hash}`)
    ok("P27 a payload sent for the dropped session is not stored", withPayload.status === 200 && payload.status === 404, `${withPayload.status}, payload ${payload.status}`)
    // a task call and the child it spawned in ONE frame, the child of the
    // tool's kind (the model asked for its historian agent): a real
    // subagent, kept
    const BYCALL = "ses_paging_mc_by_call"
    const call2 = { type: "tool", id: "call_p27_b", name: "task", state: { status: "completed", input: { agent: "historian" }, metadata: { sessionID: BYCALL } } }
    const sameFrame = await post([{ type: "message", sessionID: SID, data: { id: "msg_root_2", type: "assistant", time: { created: 9 }, content: [call2] } }, sk("session", BYCALL, { id: BYCALL, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 10 } }), user(BYCALL, 1)])
    const bootSame = await fetch(`${W}/api/share/${PID}/data?paged=1&budget=bulk`).then((r) => r.json())
    ok("P27 a task call and the child it spawned, of the tool's kind, in one frame: the child is kept", sameFrame.json?.ok === true && (await pageOf(BYCALL)).total === 1 && Object.keys(bootSame.index?.messages ?? {}).includes(BYCALL) && (bootSame.index?.skeleton ?? []).some((i) => i.sessionID === BYCALL), JSON.stringify({ total: (await pageOf(BYCALL)).total, ack: sameFrame.json }).slice(0, 160))
    // a session stored before its record looked external (stored by an
    // older rule, or renamed since): the record that names the tool takes
    // everything of it back out
    const stored = await post([sk("session", LATE, { id: LATE, parentID: SID, title: "Dream verify", agent: "explore", time: { created: 5 } }), sk("model", LATE, { id: "m" }), user(LATE, 1), user(LATE, 2)])
    ok("P27 a session whose record does not name the tool is stored like any other", stored.json?.ok === true && (await pageOf(LATE)).total === 2, JSON.stringify(stored.json).slice(0, 120))
    const renamed = await post([sk("session", LATE, { id: LATE, parentID: SID, title: "magic-context-dream-verify-broad", agent: "dreamer-memory-mapper", time: { created: 5 } })])
    const latePage = await pageOf(LATE)
    const boot2 = await fetch(`${W}/api/share/${PID}/data?paged=1&budget=bulk`).then((r) => r.json())
    ok("P27 its record naming the tool takes the stored session out whole: messages, index, session and model items", renamed.json?.ok === true && latePage.total === 0 && !Object.keys(boot2.index?.messages ?? {}).includes(LATE) && !(boot2.index?.skeleton ?? []).some((i) => i.sessionID === LATE), JSON.stringify({ total: latePage.total, ack: renamed.json }).slice(0, 160))
    const meta2 = await req(W, "GET", `/api/share/${PID}/meta`, { token: CREATE_TOKEN })
    ok("P27 its summary goes with it", meta2.json?.summaries && !meta2.json.summaries[LATE] && meta2.json.summaries[NAMED]?.title === "Audit A", "")
    const lateReplay = await post([user(LATE, 3)])
    ok("P27 and a later message of it lands nothing either", lateReplay.json?.probe !== true && lateReplay.json?.noop === true && (await pageOf(LATE)).total === 0, JSON.stringify(lateReplay.json).slice(0, 120))
    // the record of a real subagent arriving one frame BEFORE the call
    // that spawned it (a plugin flushing between the two): dropped, and
    // taken back by the call, so the next backfill lands it again
    const FIRST = "ses_paging_mc_first"
    const early = await post([sk("session", FIRST, { id: FIRST, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 11 } })])
    const bootEarly = await fetch(`${W}/api/share/${PID}/data?paged=1&budget=bulk`).then((r) => r.json())
    ok("P27 a kind record with no call anywhere is dropped, call or not yet", early.json?.ok === true && (await pageOf(FIRST)).total === 0 && !(bootEarly.index?.skeleton ?? []).some((i) => i.sessionID === FIRST) && (bootEarly.index?.skeleton ?? []).some((i) => i.sessionID === BYCALL), JSON.stringify({ total: (await pageOf(FIRST)).total }))
    const call3 = { type: "tool", id: "call_p27_c", name: "task", state: { status: "completed", input: { agent: "historian" }, metadata: { sessionID: FIRST } } }
    const lateCall = await post([{ type: "message", sessionID: SID, data: { id: "msg_root_3", type: "assistant", time: { created: 12 }, content: [call3] } }, sk("session", FIRST, { id: FIRST, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 11 } }), user(FIRST, 1)])
    ok("P27 the call that names it takes it back: the session lands again like any subagent", lateCall.json?.ok === true && (await pageOf(FIRST)).total === 1, JSON.stringify(lateCall.json).slice(0, 140))
    // a share older than the call stamp: the child's prompt carries the
    // plugin's back-link stamp instead, the viewer's own fallback
    const OLDBACK = "ses_paging_mc_backlink"
    const prompt = user(OLDBACK, 1)
    const stamped = await post([sk("session", OLDBACK, { id: OLDBACK, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 13 } }), { ...prompt, data: { ...prompt.data, metadata: { toolCallID: "call_p27_old" } } }])
    ok("P27 a kind record whose prompt carries the back-link stamp is a subagent too", stamped.json?.ok === true && (await pageOf(OLDBACK)).total === 1, JSON.stringify(stamped.json).slice(0, 140))
    // one payload shown by a kept message and by a message of the dropped
    // session, its item for the dropped session last in the frame: the
    // kept message keeps it
    const hash2 = (await import("node:crypto")).createHash("sha256").update("P27 shared payload").digest("hex")
    const b642 = Buffer.from("P27 shared payload").toString("base64")
    const attFor = (sid) => ({ type: "attachment", sessionID: sid, data: { id: `att_${hash2}`, hash: hash2, mime: "text/plain", name: "shared.txt", bytes: 17, data: b642 } })
    const file2 = { mime: "text/plain", source: { type: "inline" }, uri: `media:${hash2}`, name: "shared.txt", bytes: 17 }
    const keptMsg = { type: "message", sessionID: SID, data: { id: "msg_root_shared", type: "user", time: { created: 20 }, text: "a kept message", files: [file2] } }
    // ...introduced by this very frame, so the decision is the frame's own
    const NEW = "ses_paging_mc_new"
    const droppedMsg = { ...user(NEW, 9), data: { ...user(NEW, 9).data, files: [file2] } }
    const both = await post([attFor(SID), keptMsg, sk("session", NEW, { id: NEW, parentID: SID, title: "magic-context-dream-verify", agent: "dreamer" }), droppedMsg, attFor(NEW)])
    const sharedPayload = await fetch(`${W}/api/share/${PID}/attachment/${hash2}`)
    ok("P27 a payload a kept message of the frame shows stays, whatever else the frame dropped", both.json?.ok === true && sharedPayload.status === 200 && (await sharedPayload.text()) === "P27 shared payload" && (await pageOf(NEW)).total === 0, `${both.status}, payload ${sharedPayload.status}`)
    // the session a call took back keeps taking its messages on later frames
    const afterTake = await post([user(FIRST, 2)])
    ok("P27 a taken-back session is remembered as a subagent from then on", afterTake.json?.ok === true && afterTake.json?.noop !== true && (await pageOf(FIRST)).total === 2, JSON.stringify(afterTake.json).slice(0, 140))
    // a call of a session that is not the parent takes nothing back
    const strayCall = { type: "tool", id: "call_p27_stray", name: "task", state: { status: "completed", metadata: { sessionID: EXT } } }
    const stray = await post([{ type: "message", sessionID: ORPHAN, data: { id: "msg_orphan_call", type: "assistant", time: { created: 21 }, content: [strayCall] } }, user(EXT, 5)])
    ok("P27 a call of another session does not take a dropped one back", stray.json?.ok === true && (await pageOf(EXT)).total === 0, JSON.stringify(stray.json).slice(0, 140))
    // ...a prompt of its own with the back-link stamp does
    const BACK2 = "ses_paging_mc_back2"
    const alone = await post([sk("session", BACK2, { id: BACK2, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 22 } })])
    const latePrompt = user(BACK2, 1)
    const stampedMsg = { ...latePrompt, data: { ...latePrompt.data, metadata: { toolCallID: "call_p27_late" } } }
    const stampAlone = await post([stampedMsg])
    ok("P27 a stamped prompt alone, with no record to say whose child it is, takes nothing back", alone.json?.ok === true && stampAlone.json?.probe !== true && stampAlone.json?.noop === true && (await pageOf(BACK2)).total === 0, JSON.stringify(stampAlone.json).slice(0, 200))
    const stampedLater = await post([sk("session", BACK2, { id: BACK2, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 22 } }), stampedMsg])
    const back2 = await pageOf(BACK2)
    ok("P27 a stamped prompt takes its session back once the frame says whose child it is", stampedLater.json?.noop !== true && back2.total === 1, JSON.stringify({ ack: stampedLater.json, page: back2.total }).slice(0, 300))
    // a dropped session takes the children of the tool's kind with it,
    // and only those: a subagent of another kind under it stays
    const X2 = "ses_paging_mc_parent"
    const K2 = "ses_paging_kid_of_dream"
    const nest = await post([sk("session", X2, { id: X2, parentID: SID, title: "magic-context-dream-verify", agent: "dreamer", time: { created: 30 } }), sk("session", X2 + "b", { id: X2 + "b", parentID: X2, title: "magic-context-compartment", agent: "historian", time: { created: 31 } }), sk("session", K2, { id: K2, parentID: X2, title: "Audit under a dream", agent: "explore", time: { created: 32 } }), user(X2, 1), user(X2 + "b", 1), user(K2, 1)])
    ok("P27 a dropped session takes its kind children with it, never a subagent of another kind under it", nest.json?.ok === true && (await pageOf(X2)).total === 0 && (await pageOf(X2 + "b")).total === 0 && (await pageOf(K2)).total === 1, JSON.stringify({ parent: (await pageOf(X2)).total, kindChild: (await pageOf(X2 + "b")).total, other: (await pageOf(K2)).total }))
    // a frame that speaks of a dropped session (its record, its private
    // facts) leaves nothing of it on the meta surface
    const revBefore = (await fetch(`${W}/api/share/${PID}/data?paged=1&budget=bulk`).then((r) => r.json())).rev
    const spoken = await post([sk("session", EXT, { id: EXT, parentID: SID, title: "magic-context-dream-curate", agent: "dreamer" }), { type: "pmeta", sessionID: EXT, data: { id: EXT, dir: "/dream/again" } }])
    const meta3 = await req(W, "GET", `/api/share/${PID}/meta`, { token: CREATE_TOKEN })
    ok("P27 a frame that speaks of a dropped session leaves no summary or private fact of it behind, and moves no rev", spoken.json?.probe !== true && spoken.json?.noop === true && spoken.json?.rev === revBefore && !!meta3.json?.summaries && !meta3.json.summaries[EXT] && !(meta3.json.private && meta3.json.private[EXT]) && meta3.json.summaries[NAMED]?.title === "Audit A", JSON.stringify(Object.keys(meta3.json?.summaries ?? {})))
    // the record in a frame after the call: the call is stored by then
    const REC = "ses_paging_mc_rec"
    const recAlone = await post([sk("session", REC, { id: REC, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 33 } })])
    const callOnly = await post([{ type: "message", sessionID: SID, data: { id: "msg_root_5", type: "assistant", time: { created: 34 }, content: [{ type: "tool", id: "call_p27_rec", name: "task", state: { status: "completed", metadata: { sessionID: REC } } }] } }])
    const recLater = await post([sk("session", REC, { id: REC, parentID: SID, title: "magic-context-compartment", agent: "historian", time: { created: 33 } }), user(REC, 1)])
    ok("P27 a record arriving after the call that spawned it comes back by that stored call", recAlone.json?.ok === true && callOnly.json?.ok === true && recLater.json?.noop !== true && (await pageOf(REC)).total === 1, JSON.stringify({ later: recLater.json, total: (await pageOf(REC)).total, rootCalls: (await fetch(`${W}/api/share/${PID}/data?paged=1&budget=bulk`).then((r) => r.json())).index?.messages?.[SID]?.map((x) => x[6] ?? null) }).slice(0, 520))
    const namedPage = await pageOf(NAMED)
    const rootPage = await pageOf(SID)
    ok("P27 the task call's child, the unnamed explore child and the root are untouched", namedPage.total === 1 && rootPage.total === 5 && (await pageOf(ORPHAN)).total === 2 && boot2.index?.messages?.[NAMED]?.length === 1 && boot2.index?.messages?.[ORPHAN]?.length === 1 && boot2.index?.messages?.[SID]?.[0]?.[6]?.[0]?.[1] === NAMED, JSON.stringify({ named: namedPage.total, root: rootPage.total, call: boot2.index?.messages?.[SID]?.[0]?.[6] }))
    await req(W, "DELETE", `/api/share/${PID}`, { body: { secret: PS } })
  }

  // ---- P28 what a page read, on the wire (worker) ------------------------
  // A paged /data answer says what it read (Server-Timing), so a slow page
  // can be explained from outside: the storage layout, the rows the page
  // opened, and on a FIRST page what the boot frame carried. The Bun
  // server sends no such header.
  if (BACKEND === "wrangler") {
    const head = async (query) => {
      const r = await fetch(`${W}/api/share/${ID}/data?${query}`, { signal: AbortSignal.timeout(30000) })
      await r.text()
      return { status: r.status, timing: r.headers.get("server-timing") ?? "" }
    }
    const first = await head("paged=1&budget=first")
    // the answer reached the client through the outer worker: its
    // forwarding is what carries the header
    ok("P28 a paged answer describes what it read", first.status === 200 && /(?:^|, )page;desc="layout=content frozenRows=\d+ oldRows=\d+ readKB=\d+ windowBodies=\d+ keyRows=\d+ indexRebuilt=\d+"/.test(first.timing), first.timing)
    ok("P28 a first page also describes the boot frame", /(?:^|, )boot;desc="skeleton=\d+ sessions=\d+ tuples=\d+"/.test(first.timing), first.timing)
    // a seek page carries no index, so it names no boot counts
    const seek = await head("paged=1&at=1")
    ok("P28 a page that is not a first page carries no boot counts", seek.status === 200 && /page;desc=/.test(seek.timing) && !/boot;desc=/.test(seek.timing), seek.timing)
  } else console.log("  ..  P28 skipped on Bun (it sends no Server-Timing)")

  // ---- P11 cleanup ------------------------------------------------------
  const del = await req(W, "DELETE", `/api/share/${ID}`, { body: { secret: SECRET } })
  ok("P11 share deleted", del.json?.ok === true || del.status === 200)
} catch (e) {
  failed++
  failures.push(`suite crashed: ${e?.stack || e}`)
  console.log(`CRASH ${e?.stack || e}`)
  const tail = worker?.output?.() ?? ""
  if (tail) console.log(`--- backend tail ---\n${tail.slice(-3000)}`)
} finally {
  try { worker?.kill() } catch {}
  await waitFor(async () => false, "settle", 1000).catch(() => {})
  if (BACKEND === "wrangler") killWranglerSuites(WORKER_PORT)
  else killPortOwners(WORKER_PORT)
  try { rmSync(suiteDir, { recursive: true, force: true }) } catch {}
}

console.log(`\n[${SUITE}] ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log("failures:")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
