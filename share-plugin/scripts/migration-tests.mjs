// Layout migration, end to end on the real runtime: a share written by
// the PREVIOUS worker (the per-message layout, checked out from git) is
// read by the current worker unchanged, moves to the content row on its
// first write, and reads identically afterwards.
//
//   node scripts/migration-tests.mjs   (wrangler only; skipped on a shallow checkout)
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { CREATE_TOKEN, WORKER_PORT, killWranglerSuites, startWorker, waitFor } from "./suite-lib.mjs"

// the last commit that wrote the per-message layout
const PREV = "1968643"
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const PREV_FILE = join(ROOT, "share-worker", "worker.prev-layout.tmp.js")

let passed = 0
let failed = 0
const failures = []
const ok = (name, cond, detail = "") => {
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
  const r = await fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  let json = null
  try { json = await r.json() } catch {}
  return { status: r.status, json }
}

const R = "ses_mig_root"
const C = "ses_mig_child"
const msg = (sid, i, text = "the quick brown fox jumps over the lazy dog ".repeat(4)) => ({ type: "message", sessionID: sid, data: { id: `msg_mig_${sid}_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i }, content: [{ type: "text", text: `${text}#${i}` }] } })
const N_ROOT = 420
const N_CHILD = 60

/** Everything a reader can see of the share, by the paged protocol. */
async function snapshot(W, id, token) {
  const first = await req(W, "GET", `/api/share/${id}/data?paged=1&budget=bulk`, { token, timeoutMs: 60000 })
  const out = { status: first.json?.status, rev: first.json?.rev, skeleton: first.json?.index?.skeleton ?? [], tuples: {}, bodies: {} }
  const walk = async (sid, cursor) => {
    let c = cursor
    let guard = 0
    while (c !== null && c !== undefined && guard++ < 200) {
      const q = sid ? `session=${encodeURIComponent(sid)}&budget=bulk&cursor=${encodeURIComponent(c)}` : `budget=bulk&cursor=${encodeURIComponent(c)}`
      const p = await req(W, "GET", `/api/share/${id}/data?paged=1&${q}`, { token, timeoutMs: 60000 })
      for (const it of p.json?.data ?? []) out.bodies[it.data?.id ?? ""] = JSON.stringify(it)
      c = p.json?.cursor
    }
    return c
  }
  for (const it of first.json?.data ?? []) out.bodies[it.data?.id ?? ""] = JSON.stringify(it)
  for (const [sid, tuples] of Object.entries(first.json?.index?.messages ?? {})) out.tuples[sid] = JSON.stringify(tuples)
  ok("the root walk ends", (await walk(null, first.json?.cursor)) === null)
  for (const sid of Object.keys(out.tuples)) {
    if (sid === R) continue
    const p = await req(W, "GET", `/api/share/${id}/data?paged=1&session=${encodeURIComponent(sid)}&budget=bulk`, { token, timeoutMs: 60000 })
    for (const it of p.json?.data ?? []) out.bodies[it.data?.id ?? ""] = JSON.stringify(it)
    await walk(sid, p.json?.cursor)
  }
  return out
}

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-migration-"))
let worker
let prevAvailable = true
let source = ""
try {
  try {
    source = execFileSync("git", ["show", `${PREV}:share-worker/worker.js`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 })
  } catch {
    prevAvailable = false
  }
  if (!prevAvailable || !source.includes("i:message/")) {
    ok("M0 previous-layout source is not available (shallow checkout): migration suite skipped", true)
  } else {
    writeFileSync(PREV_FILE, source)
    const suffix = "mig"
    // 1. the previous worker writes the share
    worker = await startWorker(suiteDir, { port: WORKER_PORT, configSuffix: suffix, main: PREV_FILE })
    const W = worker.url
    const c = await req(W, "POST", "/api/share/00", { token: CREATE_TOKEN, body: { sessionID: R } })
    const ID = c.json?.id ?? ""
    const S = c.json?.secret ?? ""
    const sync = (data, extra = {}) => req(W, "POST", `/api/share/${ID}/sync`, { body: { secret: S, data, ...extra }, timeoutMs: 60000 })
    const root = Array.from({ length: N_ROOT }, (_, i) => msg(R, i + 1))
    const child = Array.from({ length: N_CHILD }, (_, i) => msg(C, i + 1))
    const sessionItem = { type: "session", sessionID: C, data: { id: C, title: "child", parentID: R, time: { created: 1 } } }
    const part = { type: "part", sessionID: R, data: { id: "prt_mig_1", messageID: root[0].data.id, type: "text", text: "legacy part" } }
    const chunks = [root.slice(0, 200), [...root.slice(200), sessionItem], child]
    for (const [i, ch] of chunks.entries()) {
      const a = await sync(ch, i === 0 ? { status: "live" } : {})
      if (a.status !== 200) throw new Error(`prev sync ${i} failed: ${a.status} ${JSON.stringify(a.json).slice(0, 200)}`)
    }
    const dead = root[5]
    await sync([{ ...dead, del: true }])
    await sync([], { status: "completed" })
    await sync([part])
    const before = await snapshot(W, ID, CREATE_TOKEN)
    // two more old shares, for the first sync that lands nothing new: a
    // byte-identical replay (every plugin re-attach) and a status-only
    // frame with an unchanged status
    const mkOld = async (tag, n, status) => {
      const sid = `ses_mig_${tag}`
      const c = await req(W, "POST", "/api/share/00", { token: CREATE_TOKEN, body: { sessionID: sid } })
      const items = Array.from({ length: n }, (_, i) => msg(sid, i + 1))
      const s = await req(W, "POST", `/api/share/${c.json.id}/sync`, { body: { secret: c.json.secret, data: items }, timeoutMs: 60000 })
      const st = await req(W, "POST", `/api/share/${c.json.id}/sync`, { body: { secret: c.json.secret, data: [], status }, timeoutMs: 60000 })
      if (s.status !== 200 || st.status !== 200) throw new Error(`prev share ${tag} failed: ${s.status} ${st.status}`)
      return { sid, id: c.json.id, secret: c.json.secret, items, status, snap: await snapshot(W, c.json.id, CREATE_TOKEN) }
    }
    const OLD_B = await mkOld("replay", 50, "completed")
    const OLD_C = await mkOld("status", 20, "completed")
    ok("M1 the previous layout wrote the share (two sessions, one delete, a part)", Object.keys(before.tuples).length === 2 && before.tuples[R].includes("msg_mig_ses_mig_root_1") && !before.tuples[R].includes(`"${dead.data.id}"`) && before.status === "completed", `${Object.keys(before.tuples).length} sessions, rev ${before.rev}`)
    worker.kill()
    await waitFor(async () => false, "settle", 1500).catch(() => {})
    killWranglerSuites(WORKER_PORT)

    // 2. the current worker reads it UNCHANGED (no write yet: the old
    // read path serves it; nothing migrates on a read)
    worker = await startWorker(suiteDir, { port: WORKER_PORT, configSuffix: suffix })
    const W2 = worker.url
    const untouched = await snapshot(W2, ID, CREATE_TOKEN)
    ok("M2 the current worker reads the old layout as it was", JSON.stringify(untouched) === JSON.stringify(before), `rev ${untouched.rev} vs ${before.rev}, bodies ${Object.keys(untouched.bodies).length} vs ${Object.keys(before.bodies).length}`)
    const whole = await req(W2, "GET", `/api/share/${ID}/data`, { token: CREATE_TOKEN, timeoutMs: 60000 })
    ok("M2b the whole-share render works on the old layout too", whole.status === 200 && (whole.json?.data ?? []).filter((i) => i.type === "message").length === N_ROOT + N_CHILD - 1, `${whole.status} ${(whole.json?.data ?? []).length} items`)

    // 3. the first write moves it
    const fresh = msg(R, 5000, "written after the migration ")
    const t0 = Date.now()
    const mig = await req(W2, "POST", `/api/share/${ID}/sync`, { token: CREATE_TOKEN, body: { data: [fresh], status: "live" }, timeoutMs: 120000 })
    const ms = Date.now() - t0
    ok("M3 the migrating sync is acked", mig.status === 200 && mig.json?.ok === true && mig.json?.rev === before.rev + 1, `${mig.status} ${JSON.stringify(mig.json).slice(0, 160)}`)
    console.log(`    (migration of ${N_ROOT + N_CHILD} messages: ${ms} ms, ${mig.json?.gov?.rows ?? "?"} rows on the day's count)`)
    const after = await snapshot(W2, ID, CREATE_TOKEN)
    ok("M3b every tuple survived in order", JSON.stringify(Object.keys(after.tuples).sort()) === JSON.stringify(Object.keys(before.tuples).sort()) && JSON.parse(after.tuples[C]).length === N_CHILD && JSON.parse(after.tuples[R]).length === N_ROOT - 1 + 1, `${Object.entries(after.tuples).map(([s, t]) => `${s}:${JSON.parse(t).length}`).join(" ")}`)
    let kept = 0
    let lost = 0
    for (const [id, body] of Object.entries(before.bodies)) (after.bodies[id] === body ? kept++ : lost++)
    ok("M3c every body survived byte for byte", lost === 0 && kept === Object.keys(before.bodies).length, `${kept} kept, ${lost} differ`)
    ok("M3d the new message is there and the deleted one stayed dead", after.bodies[fresh.data.id]?.includes("written after the migration") === true && !after.bodies[dead.data.id] && after.status === "live")
    const since = await req(W2, "GET", `/api/share/${ID}/data?since=${before.rev}`, { token: CREATE_TOKEN, timeoutMs: 60000 })
    ok("M3e a viewer catching up across the migration sees the new message", (since.json?.data ?? []).some((i) => i.data?.id === fresh.data.id), `${(since.json?.data ?? []).length} items since ${before.rev}`)
    const oldSince = await req(W2, "GET", `/api/share/${ID}/data?since=0`, { token: CREATE_TOKEN, timeoutMs: 60000 })
    const deltaIds = new Set((oldSince.json?.data ?? []).map((i) => i.data?.id))
    ok("M3f a delta from rev 0 carries the old delete marker and the part", (oldSince.json?.data ?? []).some((i) => i.del && i.data?.id === dead.data.id) && deltaIds.has("prt_mig_1"), `${(oldSince.json?.data ?? []).length} items`)
    // 4. a replay of everything is a no-op
    const replay = await req(W2, "POST", `/api/share/${ID}/sync`, { token: CREATE_TOKEN, body: { data: [...root.filter((m) => m !== dead), ...child, sessionItem, part, fresh], status: "live" }, timeoutMs: 120000 })
    ok("M4 a replay of the whole share after the migration writes nothing", replay.json?.noop === true && replay.json?.rev === after.rev, JSON.stringify(replay.json?.gov))
    const meta = await req(W2, "GET", `/api/share/${ID}/meta?root=1`, { token: CREATE_TOKEN })
    ok("M5 meta reports the content row's status and rev", meta.json?.status === "live" && meta.json?.rev === after.rev && typeof meta.json?.lastActive === "number", `${meta.json?.status} rev ${meta.json?.rev}`)
    await req(W2, "DELETE", `/api/share/${ID}`, { token: CREATE_TOKEN })
    // 5. the first sync lands nothing new: the migration must still leave
    // a whole share behind (the content row is what later reads use)
    const bAck = await req(W2, "POST", `/api/share/${OLD_B.id}/sync`, { token: CREATE_TOKEN, body: { data: OLD_B.items, status: OLD_B.status }, timeoutMs: 120000 })
    ok("M6 a byte-identical replay as the first sync is acked", bAck.status === 200 && bAck.json?.ok === true && bAck.json?.rev === OLD_B.snap.rev, `${bAck.status} ${JSON.stringify(bAck.json).slice(0, 160)}`)
    const bAfter = await snapshot(W2, OLD_B.id, CREATE_TOKEN)
    ok("M6 the share is whole afterwards (every tuple and body, same rev and status)", JSON.stringify(bAfter) === JSON.stringify(OLD_B.snap), `rev ${bAfter.rev} vs ${OLD_B.snap.rev}, bodies ${Object.keys(bAfter.bodies).length} vs ${Object.keys(OLD_B.snap.bodies).length}`)
    const bAgain = await req(W2, "POST", `/api/share/${OLD_B.id}/sync`, { token: CREATE_TOKEN, body: { data: OLD_B.items, status: OLD_B.status }, timeoutMs: 120000 })
    ok("M6 the next identical replay is a clean no-op", bAgain.json?.noop === true && bAgain.json?.rev === OLD_B.snap.rev, JSON.stringify(bAgain.json?.gov))
    const cAck = await req(W2, "POST", `/api/share/${OLD_C.id}/sync`, { token: CREATE_TOKEN, body: { data: [], status: OLD_C.status }, timeoutMs: 120000 })
    ok("M7 an unchanged status-only frame as the first sync is acked", cAck.status === 200 && cAck.json?.ok === true && cAck.json?.rev === OLD_C.snap.rev, `${cAck.status} ${JSON.stringify(cAck.json).slice(0, 160)}`)
    const cAfter = await snapshot(W2, OLD_C.id, CREATE_TOKEN)
    ok("M7 the share is whole afterwards", JSON.stringify(cAfter) === JSON.stringify(OLD_C.snap), `rev ${cAfter.rev} vs ${OLD_C.snap.rev}, bodies ${Object.keys(cAfter.bodies).length} vs ${Object.keys(OLD_C.snap.bodies).length}`)
    await req(W2, "DELETE", `/api/share/${OLD_B.id}`, { token: CREATE_TOKEN })
    await req(W2, "DELETE", `/api/share/${OLD_C.id}`, { token: CREATE_TOKEN })
  }
} catch (e) {
  failed++
  failures.push(`suite crashed: ${e?.stack || e}`)
  console.log(`CRASH ${e?.stack || e}`)
  const tail = worker?.output?.() ?? ""
  if (tail) console.log(`--- backend tail ---\n${tail.slice(-3000)}`)
} finally {
  try { worker?.kill() } catch {}
  await waitFor(async () => false, "settle", 1000).catch(() => {})
  killWranglerSuites(WORKER_PORT)
  if (existsSync(PREV_FILE)) unlinkSync(PREV_FILE)
  try { rmSync(suiteDir, { recursive: true, force: true }) } catch {}
}

console.log(`\n[migration] ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log("failures:")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
