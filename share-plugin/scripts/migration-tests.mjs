// Layout migration, end to end on the real runtime: a share written by
// the PREVIOUS worker (the per-message layout, checked out from git) is
// read by the current worker unchanged, moves to the content row on its
// first write, and reads identically afterwards. Then the same for the
// row format before the compressed blocks: a share the object-row worker
// wrote is read unchanged, converted when the plugin attaches (or inside
// its first write), and written into like any other.
//
//   node scripts/migration-tests.mjs   (wrangler only; skipped on a shallow checkout)
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname, basename } from "node:path"
import { fileURLToPath } from "node:url"
import { CREATE_TOKEN, WORKER_PORT, killWranglerSuites, startWorker, waitFor } from "./suite-lib.mjs"

// the last commit that wrote the per-message layout
const PREV = "1968643"
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const PREV_FILE = join(ROOT, "share-worker", "worker.prev-layout.tmp.js")
// the last commit that wrote layout 3 with object rows
const PREV_FMT = "14c07d4"
const PREV_FMT_FILE = join(ROOT, "share-worker", "worker.prev-format.tmp.js")
const PREV_FMT_STORE = join(ROOT, "share-worker", "store.prev-format.tmp.mjs")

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

/** A plugin's handshake on one worker: the init frame it answers with. */
const pluginInit = (base, sh) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}/api/share/${sh.id}/ws?role=plugin&token=${encodeURIComponent(CREATE_TOKEN)}`)
    const timer = setTimeout(() => {
      try { ws.close() } catch {}
      reject(new Error("attach timeout"))
    }, 30000)
    ws.onopen = () => ws.send(JSON.stringify({ op: "init", attach: { id: sh.id, secret: sh.secret } }))
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error("ws error"))
    }
    ws.onmessage = (m) => {
      const f = JSON.parse(m.data)
      if (f.op !== "init") return
      clearTimeout(timer)
      try { ws.close() } catch {}
      resolve(f)
    }
  })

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
  // ---- the row format before the blocks -----------------------------------
  // Layout 3 as the worker wrote it until the block format (window bodies
  // as objects, frozen rows as {items, h}): the current worker reads it
  // unchanged, converts it when the plugin attaches, and writes into it.
  let prevFmt = true
  let srcFmt = ""
  let storeFmt = ""
  try {
    srcFmt = execFileSync("git", ["show", `${PREV_FMT}:share-worker/worker.js`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 })
    storeFmt = execFileSync("git", ["show", `${PREV_FMT}:share-worker/store.mjs`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 })
  } catch {
    prevFmt = false
  }
  if (!prevFmt || !srcFmt.includes('from "./store.mjs"')) {
    ok("R0 the previous row format's source is not available (shallow checkout): conversion suite skipped", true)
  } else {
    worker.kill()
    await waitFor(async () => false, "settle", 1500).catch(() => {})
    killWranglerSuites(WORKER_PORT)
    writeFileSync(PREV_FMT_STORE, storeFmt)
    writeFileSync(PREV_FMT_FILE, srcFmt.replace('from "./store.mjs"', `from "./${basename(PREV_FMT_STORE)}"`))
    const suffix = "fmt"
    // 1. the previous format's worker writes two shares
    worker = await startWorker(suiteDir, { port: WORKER_PORT, configSuffix: suffix, main: PREV_FMT_FILE })
    const W = worker.url
    const mkFmt = async (sid) => {
      const c = await req(W, "POST", "/api/share/00", { token: CREATE_TOKEN, body: { sessionID: sid } })
      return { id: c.json.id, secret: c.json.secret }
    }
    // the root token, so every ack carries the day's row count
    const syncFmt = (sh, data, extra = {}) => req(W, "POST", `/api/share/${sh.id}/sync`, { token: CREATE_TOKEN, body: { secret: sh.secret, data, ...extra }, timeoutMs: 60000 })
    const FR = "ses_fmt_root"
    const FC = "ses_fmt_child"
    const fmsg = (sid, i, text = "the quick brown fox jumps over the lazy dog ") => ({ type: "message", sessionID: sid, data: { id: `msg_fmt_${sid}_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i }, content: [{ type: "text", text: `${text.repeat(3)}#${i}` }] } })
    const F1 = await mkFmt(FR)
    const rootF = Array.from({ length: 300 }, (_, i) => fmsg(FR, i + 1))
    const childF = Array.from({ length: 40 }, (_, i) => fmsg(FC, i + 1))
    const childItem = { type: "session", sessionID: FC, data: { id: FC, title: "child", parentID: FR } }
    const chunksF = [rootF.slice(0, 100), rootF.slice(100, 200), [...rootF.slice(200), childItem, ...childF]]
    for (const [i, ch] of chunksF.entries()) {
      const a = await syncFmt(F1, ch, i === 0 ? { status: "live" } : i === chunksF.length - 1 ? { seal: true } : {})
      if (a.status !== 200) throw new Error(`prev-format sync ${i} failed: ${a.status} ${JSON.stringify(a.json).slice(0, 200)}`)
    }
    await syncFmt(F1, [{ ...rootF[6], del: true }])
    await syncFmt(F1, [fmsg(FR, 301), fmsg(FR, 302)])
    await syncFmt(F1, [], { status: "completed" })
    const F2 = await mkFmt("ses_fmt_sealed")
    const sealedF = Array.from({ length: 120 }, (_, i) => fmsg("ses_fmt_sealed", i + 1))
    const s2 = await syncFmt(F2, sealedF, { seal: true, status: "completed" })
    if (s2.status !== 200) throw new Error(`prev-format share 2 failed: ${s2.status}`)
    const F3 = await mkFmt("ses_fmt_late")
    const s3 = await syncFmt(F3, Array.from({ length: 60 }, (_, i) => fmsg("ses_fmt_late", i + 1)), { seal: true, status: "completed" })
    if (s3.status !== 200) throw new Error(`prev-format share 3 failed: ${s3.status}`)
    // a share holding a session Magic Context started under the shared
    // one, as plugins before the task-named-children rule synced them
    const MR = "ses_fmt_mc_root"
    const MX = "ses_fmt_mc_dream"
    const dreamItem = { type: "session", sessionID: MX, data: { id: MX, parentID: MR, title: "magic-context-dream-verify", agent: "dreamer-memory-mapper" } }
    const F4 = await mkFmt(MR)
    const s4 = await syncFmt(F4, [...Array.from({ length: 6 }, (_, i) => fmsg(MR, i + 1)), { type: "session", sessionID: MR, data: { id: MR, title: "root" } }, dreamItem, { type: "model", sessionID: MX, data: { id: "m" } }, ...Array.from({ length: 12 }, (_, i) => fmsg(MX, i + 1))], { seal: true, status: "completed" })
    if (s4.status !== 200) throw new Error(`prev-format share 4 failed: ${s4.status}`)
    // the share must never be attached to by the time it converts, so its
    // day count is read through the previous worker's own handshake
    const rowsF3 = (await pluginInit(W, F3)).gov?.rows
    if (typeof rowsF3 !== "number") throw new Error("the previous format's handshake carries no row count")
    const before1 = await snapshot(W, F1.id, CREATE_TOKEN)
    const before2 = await snapshot(W, F2.id, CREATE_TOKEN)
    const before3 = await snapshot(W, F3.id, CREATE_TOKEN)
    const before4 = await snapshot(W, F4.id, CREATE_TOKEN)
    ok("R8 the previous worker stored the external session like any other", Object.keys(before4.tuples).sort().join() === [MX, MR].sort().join() && JSON.parse(before4.tuples[MX]).length === 12 && Object.keys(before4.bodies).length === 18 && before4.skeleton.some((i) => i.sessionID === MX), `${Object.keys(before4.bodies).length} bodies`)
    ok("R1 the previous row format wrote the shares (frozen rows, a sealed delete, an open window)", Object.keys(before1.tuples).length === 2 && JSON.parse(before1.tuples[FR]).length === 301 && before1.status === "completed" && JSON.parse(before2.tuples["ses_fmt_sealed"]).length === 120, `${Object.keys(before1.bodies).length} + ${Object.keys(before2.bodies).length} bodies`)
    worker.kill()
    await waitFor(async () => false, "settle", 1500).catch(() => {})
    killWranglerSuites(WORKER_PORT)

    // 2. the current worker reads them as they are
    worker = await startWorker(suiteDir, { port: WORKER_PORT, configSuffix: suffix })
    const W2f = worker.url
    ok("R2 the current worker reads the previous row format unchanged", JSON.stringify(await snapshot(W2f, F1.id, CREATE_TOKEN)) === JSON.stringify(before1) && JSON.stringify(await snapshot(W2f, F2.id, CREATE_TOKEN)) === JSON.stringify(before2) && JSON.stringify(await snapshot(W2f, F3.id, CREATE_TOKEN)) === JSON.stringify(before3), `rev ${(await req(W2f, "GET", `/api/share/${F1.id}/meta?root=1`, { token: CREATE_TOKEN })).json?.rev} vs ${before1.rev}`)

    /** A plugin's attach. The handshake answers before the conversion
     *  runs, so a status-only frame sent behind it is the first thing
     *  answered after: its ack carries the day's row count. */
    const attach = (sh, status) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${W2f}/api/share/${sh.id}/ws?role=plugin&token=${encodeURIComponent(CREATE_TOKEN)}`)
        let init
        const timer = setTimeout(() => {
          try { ws.close() } catch {}
          reject(new Error("attach timeout"))
        }, 90000)
        ws.onopen = () => ws.send(JSON.stringify({ op: "init", attach: { id: sh.id, secret: sh.secret } }))
        ws.onerror = () => {
          clearTimeout(timer)
          reject(new Error("ws error"))
        }
        ws.onmessage = (m) => {
          const f = JSON.parse(m.data)
          if (f.op === "init") {
            if (f.ok !== true) {
              clearTimeout(timer)
              try { ws.close() } catch {}
              reject(new Error(`attach refused: ${f.error}`))
              return
            }
            init = f
            ws.send(JSON.stringify({ op: "sync", seq: 1, items: [], status }))
          } else if (f.op === "ack") {
            clearTimeout(timer)
            try { ws.close() } catch {}
            resolve({ init, ack: f })
          } else if (f.op === "nack" || f.op === "error") {
            clearTimeout(timer)
            try { ws.close() } catch {}
            reject(new Error(`frame refused: ${JSON.stringify(f).slice(0, 200)}`))
          }
        }
      })

    // 3. the plugin's attach converts the rows
    const t0 = Date.now()
    const a1 = await attach(F1, "completed")
    const ms1 = Date.now() - t0
    const rows1 = a1.ack.gov?.rows - a1.init.gov?.rows
    ok("R3 a plugin's attach converts the share's rows: the first frame behind the handshake sees them counted and lands nothing itself", a1.ack.ok === true && a1.ack.noop === true && a1.ack.rev === before1.rev && rows1 === 3, `${rows1} rows (2 frozen rows and the content row), ack ${JSON.stringify(a1.ack).slice(0, 160)}`)
    console.log(`    (row-format conversion of ${Object.keys(before1.bodies).length} messages on attach: ${ms1} ms including the handshake, ${rows1} rows)`)
    ok("R3 every tuple and body read the same before and after the conversion", JSON.stringify(await snapshot(W2f, F1.id, CREATE_TOKEN)) === JSON.stringify(before1))
    const a2 = await attach(F1, "completed")
    ok("R4 a second attach on a converted share writes nothing", a2.ack.gov?.rows === a1.ack.gov?.rows && a2.ack.noop === true, `${a2.ack.gov?.rows - a1.ack.gov?.rows} rows`)
    const a3 = await attach(F2, "completed")
    ok("R4 a share with no open window converts on attach too", a3.ack.gov?.rows - a3.init.gov?.rows === 2 && JSON.stringify(await snapshot(W2f, F2.id, CREATE_TOKEN)) === JSON.stringify(before2), `${a3.ack.gov?.rows - a3.init.gov?.rows} rows`)
    // 4. writes into a converted share
    const changedF = fmsg(FR, 20, "changed after the conversion ")
    const newF = [fmsg(FR, 303), fmsg(FR, 304)]
    const w = await req(W2f, "POST", `/api/share/${F1.id}/sync`, { token: CREATE_TOKEN, body: { data: [changedF, { ...rootF[28], del: true }, ...newF], status: "live", seal: true }, timeoutMs: 60000 })
    const after = await snapshot(W2f, F1.id, CREATE_TOKEN)
    ok("R5 a converted share takes a change, a delete and new messages", w.status === 200 && w.json?.rev === before1.rev + 1 && after.bodies[changedF.data.id]?.includes("changed after the conversion") && !after.bodies[rootF[6].data.id] && !after.bodies[rootF[28].data.id] && after.bodies[newF[0].data.id] && JSON.parse(after.tuples[FR]).length === 302 && Object.keys(after.bodies).length === Object.keys(before1.bodies).length + 1, `${w.status} rev ${w.json?.rev}, ${Object.keys(after.bodies).length} bodies`)
    const since = await req(W2f, "GET", `/api/share/${F1.id}/data?since=${before1.rev}`, { token: CREATE_TOKEN, timeoutMs: 60000 })
    const sinceIds = (since.json?.data ?? []).map((i) => [i.data?.id, !!i.del])
    ok("R5 a viewer catching up sees the change, the tombstone and the new messages, once each", sinceIds.length === 4 && sinceIds.some(([id, del]) => id === rootF[28].data.id && del) && sinceIds.some(([id, del]) => id === changedF.data.id && !del) && sinceIds.some(([id]) => id === newF[1].data.id), sinceIds.map(([id, del]) => `${del ? "-" : ""}${id}`).join(","))
    const replay = await req(W2f, "POST", `/api/share/${F1.id}/sync`, { token: CREATE_TOKEN, body: { data: [...rootF.filter((m) => m !== rootF[6] && m !== rootF[28] && m !== rootF[19]), childItem, ...childF, changedF, fmsg(FR, 301), fmsg(FR, 302), ...newF], status: "live" }, timeoutMs: 120000 })
    ok("R6 a replay of the whole converted share writes nothing", replay.json?.noop === true && replay.json?.rev === after.rev, JSON.stringify(replay.json?.gov))
    await req(W2f, "DELETE", `/api/share/${F1.id}`, { token: CREATE_TOKEN })
    // 5. a share the plugin never attached to converts inside its first write
    const late3 = fmsg("ses_fmt_late", 61)
    const lw3 = await req(W2f, "POST", `/api/share/${F3.id}/sync`, { token: CREATE_TOKEN, body: { data: [late3], status: "completed" }, timeoutMs: 60000 })
    const lateSnap = await snapshot(W2f, F3.id, CREATE_TOKEN)
    ok("R7 a share the plugin never attached to converts inside its first write: one row per old frozen row, beside the write's own", lw3.status === 200 && lw3.json?.rev === before3.rev + 1 && lw3.json?.gov?.rows - rowsF3 === 2 && lateSnap.bodies[late3.data.id] && Object.keys(lateSnap.bodies).length === 61, `${lw3.json?.gov?.rows - rowsF3} rows`)
    const again3 = await req(W2f, "POST", `/api/share/${F3.id}/sync`, { token: CREATE_TOKEN, body: { data: [late3], status: "completed" }, timeoutMs: 60000 })
    ok("R7 and the replay after it writes nothing", again3.json?.noop === true && again3.json?.gov?.rows === lw3.json?.gov?.rows)
    // 6. the attach drops the session another tool started under the
    // shared one, with everything of it
    const t4 = Date.now()
    const a4 = await attach(F4, "completed")
    const rows4 = a4.ack.gov?.rows - a4.init.gov?.rows
    const after4 = await snapshot(W2f, F4.id, CREATE_TOKEN)
    ok("R8 a plugin's attach drops it whole (frozen row, bucket, session and model items, its summary) and converts what stays: no rev moved", Object.keys(after4.tuples).join() === MR && JSON.parse(after4.tuples[MR]).length === 6 && Object.keys(after4.bodies).length === 6 && !after4.skeleton.some((i) => i.sessionID === MX) && after4.rev === before4.rev && after4.status === before4.status && rows4 === 7, `${rows4} rows in ${Date.now() - t4} ms, ${Object.keys(after4.bodies).length} bodies, ack ${JSON.stringify(a4.ack).slice(0, 140)}`)
    const a4b = await attach(F4, "completed")
    ok("R8 a second attach writes nothing", a4b.ack.gov?.rows === a4.ack.gov?.rows && a4b.ack.noop === true, `${a4b.ack.gov?.rows - a4.ack.gov?.rows} rows`)
    const replay4 = await req(W2f, "POST", `/api/share/${F4.id}/sync`, { token: CREATE_TOKEN, body: { data: [fmsg(MX, 1), dreamItem], status: "completed" }, timeoutMs: 60000 })
    ok("R8 a replay of the dropped session lands nothing and costs no row", replay4.json?.ok === true && replay4.json?.noop === true && replay4.json?.rev === before4.rev && replay4.json?.gov?.rows === a4b.ack.gov?.rows && Object.keys((await snapshot(W2f, F4.id, CREATE_TOKEN)).bodies).length === 6, JSON.stringify(replay4.json).slice(0, 160))
    const meta4 = await req(W2f, "GET", `/api/share/${F4.id}/meta?root=1`, { token: CREATE_TOKEN })
    ok("R8 its summary is gone from the meta surface and the root's stays", !!meta4.json?.summaries && !meta4.json.summaries[MX] && !!meta4.json.summaries[MR], Object.keys(meta4.json?.summaries ?? {}).join(","))
    await req(W2f, "DELETE", `/api/share/${F4.id}`, { token: CREATE_TOKEN })
    await req(W2f, "DELETE", `/api/share/${F2.id}`, { token: CREATE_TOKEN })
    await req(W2f, "DELETE", `/api/share/${F3.id}`, { token: CREATE_TOKEN })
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
  if (existsSync(PREV_FMT_FILE)) unlinkSync(PREV_FMT_FILE)
  if (existsSync(PREV_FMT_STORE)) unlinkSync(PREV_FMT_STORE)
  try { rmSync(suiteDir, { recursive: true, force: true }) } catch {}
}

console.log(`\n[migration] ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log("failures:")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
