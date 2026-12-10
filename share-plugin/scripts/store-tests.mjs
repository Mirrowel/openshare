// Layout-3 store: one hot row per share, frozen rows, index buckets.
// Pure, against an in-memory store whose transaction rolls back on a
// throw (the contract the worker's storage.transaction() gives):
//    node scripts/store-tests.mjs
import { serialize } from "node:v8"
import { createHash } from "node:crypto"
import { applyMessages, sealIfNeeded, drainDeferred, sessionIndex, bodiesFor, deltaSince, fullMessages, migrateLegacy, newLive, forkLive, hashJson, windowBytes, messageBytes, storedBytes, countingIo, segKey, ixKey, newIndexCache, newBudget, BLOCK_BUDGET, INDEX_CACHE_SESSIONS, INDEX_CACHE_TUPLES, WIN_BYTES, WIN_ITEMS, BLOCK_BYTES, ROW_MAX, ROW_FORMAT, IX_TUPLES, BUCKET_BYTES, LIVE_MAX_BYTES, convertRows, pruneSessions, takeBackSessions, rowEntries, mediaRefsOf, readAttix, BadAttachment, storeAttachments, gcAttachments, readAttachment, referencedHashes, ATT_BIN_BYTES } from "../../share-worker/store.mjs"
import { pageBefore, pageKeys, indexKey as oldIndexKey, tupleOf, isExternalSession, namedChildren, PRUNE_VERSION, INDEX_SCHEMA } from "../../tools/share-index.mjs"
import { unpackBlock } from "../../tools/block-codec.mjs"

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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
/** Bytes that do not compress (a seeded generator, so runs repeat). */
const noiseBytes = (n, seed) => {
  let x = (seed >>> 0) || 1
  const b = Buffer.alloc(n)
  for (let i = 0; i < n; i++) {
    x = (x * 1664525 + 1013904223) >>> 0
    b[i] = x >>> 24
  }
  return b
}
/** The messages a frozen row holds, whatever its format. */
const rowIds = (row) => (Array.isArray(row?.blk) ? row.blk.flatMap((b) => b.ids ?? []) : Object.keys(row?.items ?? {}))
const frozenRows = (s) => [...s.map.entries()].filter(([k]) => k.startsWith("m:")).map(([, row]) => row)
/** Whether any frozen row still holds a body. */
const bodyLeft = (s, id) => frozenRows(s).some((row) => rowIds(row).includes(id))
/** Transcript-like text: words drawn from one shared vocabulary, so it
 *  compresses like real messages, to about a fifth (a repeated letter
 *  compresses to nothing and would never fill the window; a vocabulary
 *  per message compresses to a half). `seed` picks the word sequence. */
const PROSE_WORDS = (() => {
  let x = 12345
  const words = []
  for (let i = 0; i < 2000; i++) {
    x = (x * 1664525 + 1013904223) >>> 0
    words.push(((x * 2654435761) >>> 0).toString(36).padEnd(6, "q").slice(0, 6))
  }
  return words
})()
const prose = (seed, chars) => {
  let x = (seed >>> 0) || 1
  let out = ""
  while (out.length < chars) {
    x = (x * 1664525 + 1013904223) >>> 0
    out += PROSE_WORDS[x % PROSE_WORDS.length] + " "
  }
  return out.slice(0, chars)
}

/** In-memory store with 128-key pages and a rollback-on-throw transaction. */
class Fake {
  constructor() {
    this.map = new Map()
    this.ops = 0
    this.failAt = 0
    this.rowReads = 0 // frozen rows (`m:` keys) read, inside transactions too
  }
  clone() {
    const f = new Fake()
    for (const [k, v] of this.map) f.map.set(k, structuredClone(v))
    return f
  }
  _write(kind, key) {
    this.ops++
    if (this.failAt === this.ops) throw new Error(`injected failure at ${kind} ${key}`)
  }
  async get(q) {
    if (Array.isArray(q)) {
      // the store's bulk-get cap: one call carries at most 128 keys
      if (q.length > 128) throw new Error("Maximum number of keys is 128")
      const out = new Map()
      for (const k of q) {
        if (String(k).startsWith("m:")) this.rowReads++
        if (this.map.has(k)) out.set(k, structuredClone(this.map.get(k)))
      }
      return out
    }
    if (String(q).startsWith("m:")) this.rowReads++
    return this.map.has(q) ? structuredClone(this.map.get(q)) : undefined
  }
  async put(k, v) {
    this._write("put", k)
    this.map.set(k, structuredClone(v))
  }
  async delete(keys) {
    const list = Array.isArray(keys) ? keys : [keys]
    // the store's bulk-delete cap: one call carries at most 128 keys
    if (list.length > 128) throw new Error("Maximum number of keys is 128")
    for (const k of list) {
      this._write("delete", k)
      this.map.delete(k)
    }
  }
  // the real store's list: limit + startAfter pages (cursor on the
  // older KV API), at most 128 keys a page, never more than exist
  async list({ prefix, cursor, startAfter, limit }) {
    const all = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort()
    let start = cursor ? all.indexOf(cursor) + 1 : 0
    if (startAfter !== undefined) start = all.findIndex((k) => k > startAfter)
    if (start < 0) start = all.length
    const pageKeys = all.slice(start, start + Math.min(limit ?? 128, 128))
    const out = new Map()
    for (const k of pageKeys) out.set(k, structuredClone(this.map.get(k)))
    const complete = start + 128 >= all.length
    out.listComplete = complete
    out.list_complete = complete
    out.cursor = complete ? undefined : pageKeys[pageKeys.length - 1]
    return out
  }
  async transaction(fn) {
    const pending = new Map()
    const gone = new Set()
    const tx = {
      get: async (q) => {
        if (Array.isArray(q)) {
          // the real bulk get lists the keys that exist only
          const out = new Map()
          for (const k of q) {
            if (String(k).startsWith("m:")) this.rowReads++
            if (gone.has(k)) continue
            if (!pending.has(k) && !this.map.has(k)) continue
            out.set(k, structuredClone(pending.has(k) ? pending.get(k) : this.map.get(k)))
          }
          return out
        }
        if (String(q).startsWith("m:")) this.rowReads++
        if (gone.has(q)) return undefined
        return structuredClone(pending.has(q) ? pending.get(q) : this.map.get(q))
      },
      put: async (k, v) => {
        this._write("put", k)
        pending.set(k, structuredClone(v))
        gone.delete(k)
      },
      delete: async (keys) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          this._write("delete", k)
          pending.delete(k)
          gone.add(k)
        }
      },
      list: async (o) => {
        const view = new Fake()
        for (const [k, v] of this.map) if (!gone.has(k)) view.map.set(k, v)
        for (const [k, v] of pending) view.map.set(k, v)
        return view.list(o)
      },
    }
    const r = await fn(tx)
    for (const k of gone) this.map.delete(k)
    for (const [k, v] of pending) this.map.set(k, v)
    return r
  }
}

const msg = (sid, i, text = "hello world") => ({ type: "message", sessionID: sid, data: { id: `msg_${sid}_${i}`, type: i % 2 ? "assistant" : "user", time: { created: i }, content: [{ type: "text", text: `${text} ${i}` }] } })
const del = (sid, i) => ({ type: "message", sessionID: sid, data: { id: `msg_${sid}_${i}` }, del: true })
/** Row-counting io that also counts the frozen rows (`m:` keys) one
 * transaction writes. */
const ioOf = (s) => {
  const io = countingIo(s)
  io.blockPuts = 0
  const put = io.put
  io.put = async (k, v) => {
    if (String(k).startsWith("m:")) io.blockPuts++
    return put(k, v)
  }
  return io
}

/** One sync, as the worker runs it: the frame's transaction (deletes an
 * earlier step left behind first, then the frame, then the seal), then
 * bounded steps until nothing is deferred. `budget` is one transaction's
 * block budget; `blockPuts` reports the frozen rows each transaction
 * wrote; `steps: false` stops after the frame's transaction, as an
 * object's death between steps would. */
async function sync(storage, live0, items, rev, { force = false, budget = newBudget(), steps = true } = {}) {
  const blockPuts = []
  let live = live0
  let out
  // a forced seal that ran out of budget is owed to the steps (the
  // window may be small enough that an unforced seal would leave it), or
  // by the content row when the object died before the steps ran
  let owed = false
  let owedLanded = false
  let deferred = await storage.transaction(async (tx) => {
    const io = ioOf(tx)
    const work = forkLive(live)
    const b = { ...budget }
    const drained = await drainDeferred(tx, work, io, b)
    // one op per id, last arrival wins (the worker collapses a frame the
    // same way before the store sees it)
    const ops = new Map()
    for (const it of items) {
      const json = JSON.stringify(it)
      ops.set(it.data.id, { sid: it.sessionID, id: it.data.id, item: it, del: !!it.del, json, h: await hashJson(json) })
    }
    const r = await applyMessages(tx, work, [...ops.values()], rev, io, b)
    const owedSeal = work.sealOwed === true
    owed = owedSeal || force
    // an empty forced frame is the tests' "seal now": the worker seals a
    // marked frame only when it landed something (the plugin never marks
    // a frame without items)
    const sealNow = owedSeal || (force && (items.length === 0 || r.changed.length > 0 || drained > 0))
    const sealed = await sealIfNeeded(tx, work, io, sealNow, b)
    if (sealNow) work.sealOwed = b.deferred
    owedLanded = owedSeal && work.sealOwed === false
    if (work.gc.length) {
      await io.delete(work.gc)
      work.gc = []
    }
    const landed = r.changed.length > 0 || r.rows + sealed > 0 || drained > 0 || owedLanded
    if (landed) await io.put("live", work)
    live = landed ? work : live
    out = { ...r, sealed, rows: io.rows }
    blockPuts.push(io.blockPuts)
    return b.deferred
  })
  while (deferred && steps) {
    deferred = await storage.transaction(async (tx) => {
      const io = ioOf(tx)
      const work = forkLive(live)
      const b = { ...budget }
      await drainDeferred(tx, work, io, b)
      if (!b.deferred) await sealIfNeeded(tx, work, io, owed, b)
      if (owed) work.sealOwed = b.deferred
      if (work.gc.length) {
        await io.delete(work.gc)
        work.gc = []
      }
      await io.put("live", work)
      live = work
      blockPuts.push(io.blockPuts)
      return b.deferred
    })
  }
  return { ...out, live, blockPuts }
}

/** One message op as the worker hands it to the store. */
const opOf = async (it) => {
  const json = JSON.stringify(it)
  return { sid: it.sessionID, id: it.data.id, item: it, del: !!it.del, json, h: await hashJson(json) }
}
/** The store calls of one transaction, run directly (for orders the
 * worker never produces): fold, seal, garbage, content row. */
const direct = async (s, live, ops, rev, { seal = false, budget = newBudget() } = {}) =>
  s.transaction(async (tx) => {
    const io = ioOf(tx)
    const work = forkLive(live)
    await applyMessages(tx, work, ops, rev, io, budget)
    await sealIfNeeded(tx, work, io, seal, budget)
    if (work.gc.length) {
      await io.delete(work.gc)
      work.gc = []
    }
    await io.put("live", work)
    return work
  })

const R = "ses_root"
const rowsOfLive = (live, sid) => live.rows[sid]
{
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const items = [msg(R, 1), msg(R, 2), msg(R, 3)]
  const a = await sync(s, live, items, 1)
  live = a.live
  ok("S1 a first frame lands in the window with one hot-row write", Object.keys(live.win).length === 3 && a.rows === 1 && same(s.map.get("live"), live), `${Object.keys(live.win).length} items, ${a.rows} rows`)
  const idx = await sessionIndex(s, live, R)
  ok("S1 the index lists every message in display order", same(idx.tuples.map((t) => t[0]), items.map((i) => i.data.id)), JSON.stringify(idx.tuples.map((t) => t[0])))
  const bodies = await bodiesFor(s, live, R, idx.tuples, idx)
  ok("S1 bodies read from the window", bodies.items.length === 3 && bodies.missing === 0 && bodies.items[1].data.id === "msg_ses_root_2")
  ok("S1 a delta from rev 0 carries the frame", (await deltaSince(s, live, 0)).length === 3)
  const b = await sync(s, live, items, 2)
  ok("S2 an identical frame changes nothing and writes nothing", b.changed.length === 0 && b.rows === 0, `${b.changed.length} changed, ${b.rows} rows`)
  const grown = msg(R, 2, "grown text ".repeat(50))
  const c = await sync(s, live, [grown], 3)
  live = c.live
  const idx3 = await sessionIndex(s, live, R)
  ok("S3 a changed message replaces its tuple", c.changed.length === 1 && idx3.tuples.length === 3 && idx3.tuples.find((t) => t[0] === "msg_ses_root_2")[2] === JSON.stringify(grown).length)
  const before = idx3.tuples
  const d = await sync(s, live, [], 4, { force: true })
  live = d.live
  const idx4 = await sessionIndex(s, live, R)
  ok("S4 a seal empties the window and writes one frozen row and one bucket", Object.keys(live.win).length === 0 && d.rows === 3 && s.map.has(segKey(R, 1)) && s.map.has(ixKey(R, 0)), `${d.rows} rows`)
  ok("S4 the seal leaves the index and the page walk untouched", same(before, idx4.tuples) && same(pageBefore(idx3.tuples, null, { items: 400, bytes: 1e9 }).tuples.map((t) => t[0]), pageBefore(idx4.tuples, null, { items: 400, bytes: 1e9 }).tuples.map((t) => t[0])))
  const b4 = await bodiesFor(s, live, R, idx4.tuples, idx4)
  ok("S4 bodies now read from the frozen row", b4.items.length === 3 && b4.missing === 0 && b4.items[1].data.content[0].text === grown.data.content[0].text)
  ok("S4 nothing is left to collect", live.gc.length === 0 && messageBytes(live) === items.map((i) => JSON.stringify(i).length).reduce((x, y, j) => x + (j === 1 ? 0 : y), 0) + JSON.stringify(grown).length)
  const e = await sync(s, live, [items[0], items[2], grown], 5)
  ok("S5 an identical frame after the seal changes nothing (hash in the frozen row)", e.changed.length === 0 && e.rows === 0, `${e.changed.length} changed, ${e.rows} rows`)
  const again = msg(R, 3, "changed after sealing ".repeat(20))
  const f = await sync(s, live, [again], 6)
  live = f.live
  const idx6 = await sessionIndex(s, live, R)
  ok("S6 a changed sealed message appears exactly once, from the window", idx6.tuples.length === 3 && idx6.loc.get("msg_ses_root_3") === -1 && (await bodiesFor(s, live, R, idx6.tuples, idx6)).items[2].data.content[0].text === again.data.content[0].text)
  const g = await sync(s, live, [], 7, { force: true })
  live = g.live
  const idx7 = await sessionIndex(s, live, R)
  ok("S6 the seal rewrites the row under a new number and collects the old one", !s.map.has(segKey(R, 1)) && s.map.has(segKey(R, 2)) && idx7.loc.get("msg_ses_root_3") === 2 && idx7.tuples.length === 3, `loc ${idx7.loc.get("msg_ses_root_3")}`)
  const row = s.map.get(segKey(R, 2))
  ok("S6 no second copy: one frozen row holds each message once", rowIds(row).length === 3 && frozenRows(s).length === 1 && idx7.hashes.get("msg_ses_root_3") === (await hashJson(JSON.stringify(again))))
  const h = await sync(s, live, [del(R, 2)], 8)
  live = h.live
  const idx8 = await sessionIndex(s, live, R)
  const bucket = s.map.get(ixKey(R, 0))
  ok("S7 a delete removes the body at once (copy-on-write) and leaves a marker", !s.map.has(segKey(R, 2)) && s.map.has(segKey(R, 3)) && !rowIds(s.map.get(segKey(R, 3))).includes("msg_ses_root_2") && bucket.d.msg_ses_root_2?.r === 8 && idx8.tuples.length === 2, JSON.stringify([...s.map.keys()]))
  ok("S7 a delta since before the delete carries the tombstone", (await deltaSince(s, live, 7)).some((i) => i.del && i.data.id === "msg_ses_root_2"))
  const i2 = await sync(s, live, [msg(R, 2)], 9)
  ok("S7 a stale replay of the deleted message stays dead", i2.changed.length === 0 && !(await sessionIndex(s, live, R)).tuples.some((t) => t[0] === "msg_ses_root_2"))
  const j = await sync(s, live, [del(R, 1), del(R, 3)], 10)
  live = j.live
  ok("S8 deleting the last messages drops their rows and leaves only buckets", ![...s.map.keys()].some((k) => k.startsWith("m:")) && live.rows[R].length === 0 && live.gc.length === 0)
  ok("S8 every delete marker survives with its rev", same(Object.entries(s.map.get(ixKey(R, 0)).d).map(([id]) => id).sort(), ["msg_ses_root_1", "msg_ses_root_2", "msg_ses_root_3"]))
}

{
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const a = await sync(s, live, [msg(R, 1), msg(R, 2)], 1)
  live = a.live
  const b = await sync(s, live, [del(R, 1)], 2)
  live = b.live
  ok("S9 a window delete leaves no body behind", !live.win.msg_ses_root_1 && live.winDel.msg_ses_root_1?.r === 2 && (await sessionIndex(s, live, R)).tuples.length === 1)
  const c = await sync(s, live, [], 3, { force: true })
  live = c.live
  ok("S9 the seal folds the marker into a bucket", !live.winDel.msg_ses_root_1 && s.map.get(ixKey(R, 0)).d.msg_ses_root_1?.r === 2 && s.map.has(segKey(R, 1)))
  const d = await sync(s, live, [del(R, 99)], 4)
  live = d.live
  ok("S10 deleting an unknown message writes a marker only", d.changed.length === 1 && d.rows === 1 && live.winDel.msg_ses_root_99?.r === 4, `${d.rows} rows`)
}

{
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const n = IX_TUPLES * 2 + 5
  const all = Array.from({ length: n }, (_, i) => msg(R, i + 1, "x"))
  const a = await sync(s, live, all, 1, { force: true })
  live = a.live
  const idx = await sessionIndex(s, live, R)
  ok("S11 a long session splits into bounded buckets", live.ix[R] === 3 && idx.tuples.length === n && s.map.get(ixKey(R, 0)).t.length === IX_TUPLES && s.map.get(ixKey(R, 2)).t.length === 5, `${live.ix[R]} buckets`)
  ok("S11 the bucket split keeps display order", idx.tuples.every((t, i) => i === 0 || idx.tuples[i - 1][1] < t[1]))
  const last = pageBefore(idx.tuples, null, { items: 10, bytes: 1e9 })
  const bodies = await bodiesFor(s, live, R, last.tuples, idx)
  ok("S11 a page at the end reads its bodies", bodies.items.length === 10 && bodies.missing === 0 && bodies.items.at(-1).data.id === `msg_ses_root_${n}`)
}

{
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  let rev = 0
  let maxLive = 0
  for (let f = 0; f < 24; f++) {
    const items = Array.from({ length: 500 }, (_, i) => msg(R, f * 500 + i + 1, "y".repeat(80)))
    const r = await sync(s, live, items, ++rev)
    live = r.live
    maxLive = Math.max(maxLive, serialize(live).length)
  }
  const idx = await sessionIndex(s, live, R)
  ok("S12 12,000 tiny messages in one session: the hot row stays small and the index whole", idx.tuples.length === 12_000 && maxLive < LIVE_MAX_BYTES && live.ix[R] === Math.ceil(12_000 / IX_TUPLES), `max live ${maxLive} B, ${live.ix[R]} buckets, window ${windowBytes(live)} B`)
  ok("S12 the window seals on its message count: two rows hold the 10,000 sealed, 2,000 stay open", live.rows[R].length === 2 && Object.keys(live.win).length === 2000 && frozenRows(s).every((row) => rowIds(row).length === WIN_ITEMS), `${live.rows[R].length} rows of ${frozenRows(s).map((row) => rowIds(row).length).join("/")}, ${Object.keys(live.win).length} open`)
  const got = await fullMessages(s, live)
  ok("S12 a whole render reads every message once", got.items.length === 12_000 && got.missing === 0 && new Set(got.items.map((i) => i.data.id)).size === 12_000)
}

{
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  let rev = 0
  let seals = 0
  let prevRows = 0
  let maxLive = 0
  let frames = 0
  for (; frames < 400 && seals < 3; frames++) {
    const r = await sync(s, live, Array.from({ length: 60 }, (_, i) => msg(R, frames * 60 + i + 1, prose(frames * 60 + i + 1, 6000))), ++rev)
    live = r.live
    maxLive = Math.max(maxLive, serialize(live).length)
    const nRows = (live.rows[R] ?? []).length
    if (nRows > prevRows) {
      seals++
      prevRows = nRows
    }
  }
  ok("S13 the content row stays under its bound while the window fills with blocks", maxLive < LIVE_MAX_BYTES && maxLive > WIN_BYTES / 2, `max live ${maxLive} B`)
  ok("S13 the window seals itself past WIN_BYTES and never stays past it", seals === 3 && windowBytes(live) <= WIN_BYTES, `${seals} seals in ${frames} frames, window ${windowBytes(live)} B`)
  const idx = await sessionIndex(s, live, R)
  ok("S13 the index is whole across self-seals", idx.tuples.length === frames * 60 && (await fullMessages(s, live)).items.length === frames * 60)
  ok("S13 each seal is one frozen row of blocks, none past the row limit", live.rows[R].length === 3 && frozenRows(s).every((row) => row.blk.length >= 10 && row.blk.every((b) => b.plain <= BLOCK_BYTES) && row.bytes <= WIN_BYTES + 400_000 && row.bytes < ROW_MAX), `${frozenRows(s).map((row) => row.blk.length + " blocks, " + row.plain + " plain, " + row.bytes + " B").join(" | ")}`)
}

{
  const s = new Fake()
  const C = "ses_child_a"
  const rootTuples = [1, 2, 3].map((i) => [msg(R, i).data.id, i, JSON.stringify(msg(R, i)).length, i % 2 ? "assistant" : "user", 0])
  // old layout: message rows, a delete marker, index rows for one session, parts, the marker
  for (const i of [1, 2, 3]) await s.put("i:message/" + msg(R, i).data.id, { r: i, i: msg(R, i) })
  await s.put("i:message/msg_ses_root_0", { d: 1, r: 9, i: del(R, 0) })
  for (const i of [1, 2]) await s.put("i:message/" + msg(C, i).data.id, { r: 20 + i, i: msg(C, i) })
  await s.put(oldIndexKey(R), rootTuples)
  await s.put("idxbuilt", INDEX_SCHEMA)
  await s.put("i:part/msg_ses_root_1/prt_1", { r: 1, i: { type: "part", data: { id: "prt_1", messageID: "msg_ses_root_1" } } })
  await s.put("i:session/" + R, { r: 1, i: { type: "session", sessionID: R, data: { id: R, title: "t" } } })
  const io = ioOf(s)
  const { live, rows } = await migrateLegacy(s, { sessionID: R }, { rev: 30, status: "live", lastActive: 1, pluginSeen: 1 }, io)
  ok("S14 migration writes the frozen rows and buckets and deletes the old rows (the caller writes the hot row)", live.layout === 3 && rows === 4 && !s.map.has("i:message/msg_ses_root_1") && !s.map.has(oldIndexKey(R)) && !s.map.has("idxbuilt") && !s.map.has("items"), `${rows} rows`)
  ok("S14 parts and skeleton rows survive the migration untouched", s.map.has("i:part/msg_ses_root_1/prt_1") && s.map.has("i:session/" + R))
  const idx = await sessionIndex(s, live, R)
  ok("S14 the old index row is the new index", same(idx.tuples, rootTuples) && idx.tuples.length === 3)
  const bodies = await bodiesFor(s, live, R, idx.tuples, idx)
  ok("S14 bodies read back in display order", bodies.missing === 0 && same(bodies.items.map((i) => i.data.id), ["msg_ses_root_1", "msg_ses_root_2", "msg_ses_root_3"]))
  ok("S14 a session without an old index row is indexed from its rows", (await sessionIndex(s, live, C)).tuples.length === 2)
  ok("S14 delete markers keep their revs", s.map.get(ixKey(R, 0)).d.msg_ses_root_0?.r === 9)
  const delta = await deltaSince(s, live, 0)
  ok("S14 a delta since before the migration still sees every write and the delete", delta.length === 6 && delta.filter((i) => i.del).length === 1)
  ok("S14 item revs survive, so `since` keeps working", s.map.get(segKey(R, 1)).rmax === 3 && s.map.get(segKey(C, 1)).rmax === 22)
  const re = await sync(s, live, [msg(R, 2)], 31)
  ok("S14 an identical frame after the migration changes nothing", re.changed.length === 0 && re.rows === 0)
}

{
  const s = new Fake()
  const blob = {}
  for (const i of [1, 2]) blob["message/" + msg(R, i).data.id] = { r: i, i: msg(R, i) }
  await s.put("items", blob)
  const io = ioOf(s)
  const { live } = await migrateLegacy(s, { sessionID: R }, { rev: 2, status: "live" }, io)
  ok("S15 the single-blob layout migrates too", live.layout === 3 && !s.map.has("items") && (await fullMessages(s, live)).items.length === 2)
}

{
  // crash matrix: a failure at every write of a sealing sync rolls the
  // share back to its previous state, and the replay converges on the
  // same result as an uninterrupted run
  const seed = async () => {
    const s = new Fake()
    let live = newLive({ rev: 0, status: "live" })
    const a = await sync(s, live, Array.from({ length: 30 }, (_, i) => msg(R, i + 1)), 1)
    return { s, live: a.live }
  }
  const frame = () => [...Array.from({ length: 20 }, (_, i) => msg(R, 31 + i, "q".repeat(4000))), msg(R, 5, "changed"), del(R, 7)]
  const good = await seed()
  const base = good.s.ops
  await sync(good.s, good.live, frame(), 2, { force: true })
  const total = good.s.ops
  // the content row's epoch is minted per share creation (it keys the
  // readers' index cache): not part of what a replay converges on
  const stateOf = (store) => [...store.map.entries()].sort().map(([k, v]) => [k, k === "live" && v ? { ...v, epoch: "" } : v])
  const finalState = stateOf(good.s)
  let rolled = 0
  let converged = 0
  let dirty = 0
  for (let at = base + 1; at <= total; at++) {
    const { s, live } = await seed()
    const before = s.clone()
    s.failAt = at
    let threw = false
    try {
      await sync(s, live, frame(), 2, { force: true })
    } catch {
      threw = true
    }
    if (!threw) continue
    rolled++
    if (!same(stateOf(s), stateOf(before))) dirty++
    s.failAt = 0
    await sync(s, live, frame(), 2, { force: true })
    if (same(stateOf(s), finalState)) converged++
  }
  ok("S16 every injected failure rolls the share back", rolled >= 3 && dirty === 0, `${rolled - dirty}/${rolled} of ${total - base} writes`)
  ok("S16 the replay after each failure converges on the uninterrupted result", converged === rolled, `${converged}/${rolled}`)
}

{
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1)], 1, { force: true })).live
  const idx = await sessionIndex(s, live, R)
  await s.delete(segKey(R, 1))
  const bodies = await bodiesFor(s, live, R, idx.tuples, idx)
  ok("S18 a body missing under the reader is counted, never skipped silently", bodies.missing === 1 && bodies.items.length === 0)
}


// ---- second round: every class the review found ----------------------------
{
  // a deleted id stays dead once its marker is sealed: a replay after the
  // seal must not resurrect it
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2)], 1, { force: true })).live
  live = (await sync(s, live, [del(R, 1)], 2, { force: true })).live
  ok("S19 the sealed delete left its marker on a bucket and none pending", !live.winDel.msg_ses_root_1 && s.map.get(ixKey(R, 0)).d.msg_ses_root_1?.r === 2)
  const replay = await sync(s, live, [msg(R, 1)], 3)
  live = replay.live
  ok("S19 a replay of a message deleted and sealed stays dead (no window entry, no write)", replay.changed.length === 0 && replay.rows === 0 && !(await sessionIndex(s, live, R)).tuples.some((t) => t[0] === "msg_ses_root_1") && !(await fullMessages(s, live)).items.some((i) => i.data.id === "msg_ses_root_1"), JSON.stringify([...s.map.keys()]))
}

{
  // a message changed after it was sealed sits in the window AND in its
  // frozen row: deleting it must remove both, or the next seal brings the
  // sealed copy back
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2), msg(R, 3)], 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 2, "changed ".repeat(30))], 2)).live
  const idx2 = await sessionIndex(s, live, R)
  ok("S20 setup: a changed sealed message is in the window and still named by a bucket", !!live.win.msg_ses_root_2 && idx2.buckets.some((b) => "msg_ses_root_2" in b.l))
  live = (await sync(s, live, [del(R, 2)], 3)).live
  const whole = await fullMessages(s, live)
  ok("S20 deleting it removes the frozen copy at once and leaves no body in a whole render", !bodyLeft(s, "msg_ses_root_2") && !whole.items.some((i) => i.data.id === "msg_ses_root_2") && whole.missing === 0)
  live = (await sync(s, live, [], 4, { force: true })).live
  const idx4 = await sessionIndex(s, live, R)
  const page = await bodiesFor(s, live, R, idx4.tuples, idx4)
  ok("S20 after the seal it is still gone (no ghost tuple, no ghost body)", !idx4.tuples.some((t) => t[0] === "msg_ses_root_2") && !page.items.some((i) => i.data.id === "msg_ses_root_2") && page.missing === 0 && s.map.get(ixKey(R, 0)).d.msg_ses_root_2?.r === 3)
  const again = await sync(s, live, [msg(R, 2, "changed ".repeat(30))], 5)
  ok("S20 a replay of it after that seal stays dead", again.changed.length === 0 && !(await sessionIndex(s, again.live, R)).tuples.some((t) => t[0] === "msg_ses_root_2"))
}

{
  // whole renders: the window wins over a frozen copy; a pending delete hides
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2)], 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 1, "newer body"), del(R, 2)], 2)).live
  const whole = await fullMessages(s, live)
  ok("S21 a whole render shows a changed sealed message once, as changed", whole.items.filter((i) => i.data.id === "msg_ses_root_1").length === 1 && whole.items.find((i) => i.data.id === "msg_ses_root_1").data.content[0].text.startsWith("newer body"))
  ok("S21 a whole render hides a pending delete", !whole.items.some((i) => i.data.id === "msg_ses_root_2"))
}

{
  // a reconnect delta after a seal that rewrote a row must carry the change
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2), msg(R, 3)], 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 2, "changed at rev 2 ")], 2, { force: true })).live
  const d = await deltaSince(s, live, 1)
  ok("S22 a delta since before the change carries the changed body after the seal", d.length === 1 && d[0].data.id === "msg_ses_root_2" && d[0].data.content[0].text.startsWith("changed at rev 2") && live.rows[R][0][1] === 2, `${JSON.stringify(live.rows)} ${d.map((i) => i.data.id).join(",")}`)
  const none = await deltaSince(s, live, 2)
  ok("S22 a delta since the change is empty", none.length === 0)
}

{
  // migration membership: a row the old index never listed still migrates;
  // an index built under an older shape is rebuilt from the rows
  const s = new Fake()
  for (const i of [1, 2, 3]) await s.put("i:message/" + msg(R, i).data.id, { r: i, i: msg(R, i) })
  await s.put(oldIndexKey(R), [[msg(R, 1).data.id, 1, 10, "user", 0]])
  await s.put("idxbuilt", 2)
  const { live } = await migrateLegacy(s, { sessionID: R }, { rev: 9, status: "live" }, ioOf(s))
  const idx = await sessionIndex(s, live, R)
  ok("S23 a message row the old index never listed migrates and is indexed", idx.tuples.length === 3 && (await bodiesFor(s, live, R, idx.tuples, idx)).items.length === 3, `${idx.tuples.length}`)
  const s2 = new Fake()
  for (const i of [3, 1, 2]) await s2.put("i:message/" + msg(R, i).data.id, { r: i, i: msg(R, i) })
  await s2.put(oldIndexKey(R), [[msg(R, 1).data.id, 1, 10]])
  await s2.put("idxbuilt", 1)
  const m2 = await migrateLegacy(s2, { sessionID: R }, { rev: 9, status: "live" }, ioOf(s2))
  const idx2 = await sessionIndex(s2, m2.live, R)
  ok("S23 an index under an older shape is rebuilt from the rows in display order", idx2.tuples.length === 3 && idx2.tuples.every((t, i) => t[1] === i + 1) && idx2.tuples.every((t) => t.length >= 5))
}

{
  // an index stored before the usage slot existed (marked with the shape
  // before it) is rebuilt on first read, and the rebuilt tuples say what
  // each assistant reply was captured and used; a reply that was neither
  // captured nor completed adds nothing
  const s = new Fake()
  const base = msg(R, 1).data
  const captured = { ...msg(R, 1), data: { ...base, time: { created: 1, completed: 1500 }, tokens: { input: 20, output: 3 }, cost: 0.0005, metadata: { openshare: { req: { prompt: "p1", tools: "t1", params: {} } } } } }
  await s.put("i:message/" + captured.data.id, { r: 1, i: captured })
  await s.put("i:message/" + msg(R, 3).data.id, { r: 3, i: msg(R, 3) })
  await s.put("i:message/" + msg(R, 2).data.id, { r: 2, i: msg(R, 2) })
  await s.put(oldIndexKey(R), [[captured.data.id, 1, 10, "assistant", 0], [msg(R, 2).data.id, 2, 10, "user", 0], [msg(R, 3).data.id, 3, 10, "assistant", 0]])
  await s.put("idxbuilt", INDEX_SCHEMA - 1)
  const { live } = await migrateLegacy(s, { sessionID: R }, { rev: 9, status: "live" }, ioOf(s))
  const idx = await sessionIndex(s, live, R)
  ok("S44 an index from before the usage slot is rebuilt with it", idx.tuples.length === 3 && same(idx.tuples[0].slice(5), [null, null, [1, 1499, 20, 3, null, null, null, 0.0005]]) && idx.tuples[1][3] === "user" && idx.tuples[1][5] === "hello world 2" && idx.tuples[2].length === 5, JSON.stringify(idx.tuples))
}

{
  // the delta budget: a delta that would read more than the ceiling is
  // refused (null) instead of materializing
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, Array.from({ length: 40 }, (_, i) => msg(R, i + 1, "z".repeat(1000))), 1, { force: true })).live
  const total = messageBytes(live)
  ok("S24 a delta within the budget is served", (await deltaSince(s, live, 0, total + 1000))?.length === 40)
  ok("S24 a delta past the budget is refused", (await deltaSince(s, live, 0, Math.floor(total / 2))) === null)
}

{
  // a delta one rev after a seal that rewrote a big row: the row straddles
  // the rev (most of it written before it, one message at the seal), so
  // the ceiling is measured on the blocks written past the rev, not on
  // the whole row
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, Array.from({ length: 300 }, (_, i) => msg(R, i + 1, "q".repeat(2000))), 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 150, "changed at rev 2 " + "w".repeat(2000))], 2, { force: true })).live
  const entry = live.rows[R][0]
  ok("S24b the rewritten row is listed with its oldest and newest rev", live.rows[R].length === 1 && entry[1] === 2 && entry[4] === 1 && entry[3] > 500_000, `${JSON.stringify(entry)}`)
  const one = await deltaSince(s, live, 1, 400_000)
  ok("S24b a delta since the rev before the change is served under a ceiling below the row's size, carrying the one change", one?.length === 1 && one[0].data.id === "msg_ses_root_150" && one[0].data.content[0].text.startsWith("changed at rev 2"), `${one?.length} items`)
  const all = await deltaSince(s, live, 0, 1_000_000)
  ok("S24b a delta from the start still carries every message, 300 in all", all?.length === 300 && all.filter((i) => i.data.id === "msg_ses_root_150").length === 1, `${all?.length} items`)
  ok("S24b and one from the start under that ceiling is refused, and one since the change is empty", (await deltaSince(s, live, 0, 400_000)) === null && (await deltaSince(s, live, 2, 400_000))?.length === 0)
}

{
  // one sync, one frozen row, many deletes: the row is rewritten once
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const all = Array.from({ length: 300 }, (_, i) => msg(R, i + 1))
  live = (await sync(s, live, all, 1, { force: true })).live
  const io = countingIo(s)
  const work = forkLive(live)
  const ops = all.slice(0, 250).map((m) => ({ sid: R, id: m.data.id, item: { ...m, del: true }, del: true, json: JSON.stringify(m), h: "" }))
  const r = await applyMessages(s, work, ops, 2, io)
  ok("S25 deleting 250 messages of one frozen row costs one row rewrite and one bucket", r.changed.length === 250 && io.rows === 2 && work.gc.length === 1 && work.rows[R].length === 1, `${io.rows} rows, gc ${work.gc.length}`)
  const idx = await sessionIndex(s, work, R)
  ok("S25 the 50 survivors are still there", idx.tuples.length === 50 && (await bodiesFor(s, work, R, idx.tuples, idx)).items.length === 50)
}

{
  // delete markers do not grow the hot row without bound: they count
  // toward the seal, and buckets split on markers too
  const s = new Fake()
  const live = newLive({ rev: 0, status: "live" })
  const io = countingIo(s)
  const work = forkLive(live)
  const ops = Array.from({ length: 5000 }, (_, i) => {
    const item = { type: "message", sessionID: R, data: { id: `msg_gone_${i}` }, del: true }
    return { sid: R, id: item.data.id, item, del: true, json: JSON.stringify(item), h: "" }
  })
  const before = windowBytes(live)
  await applyMessages(s, work, ops, 1, io)
  ok("S26 pending delete markers count toward the window's size (the seal bound)", windowBytes(work) > before + 200_000)
  await sealIfNeeded(s, work, io, true)
  ok("S26 the seal folds them into buckets that split on markers, leaving none pending", Object.keys(work.winDel).length === 0 && work.ix[R] === 2 && Object.keys(s.map.get(ixKey(R, 0)).d).length === IX_TUPLES && Object.keys(s.map.get(ixKey(R, 1)).d).length === 1000)
}

{
  // a delete that names no session still finds a message that lives in
  // another session's window
  const C = "ses_other"
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(C, 1)], 1)).live
  live = (await sync(s, live, [{ type: "message", data: { id: `msg_${C}_1` }, del: true }], 2)).live
  const idx = await sessionIndex(s, live, C)
  ok("S27 a delete without a session removes the message from the session it lives in", idx.tuples.length === 0 && live.winDel[`msg_${C}_1`]?.sid === C && idx.dead.has(`msg_${C}_1`), JSON.stringify(idx.tuples))
}

{
  // the blob era: non-message entries keep their rows, bodies get the
  // share's current rev so `since` still reaches them
  const s = new Fake()
  const blob = { "message/msg_b1": msg(R, 1), "message/msg_b2": msg(R, 2), "session/ses_root": { type: "session", sessionID: R, data: { id: R, title: "t" } }, "model/ses_root": { type: "model", sessionID: R, data: { id: "m" } } }
  await s.put("items", blob)
  const { live } = await migrateLegacy(s, { sessionID: R }, { rev: 7, status: "live" }, ioOf(s))
  ok("S28 a blob share's non-message entries keep a row each", s.map.get("i:session/ses_root")?.data?.title === "t" && s.map.get("i:model/ses_root")?.data?.id === "m" && !s.map.has("items"))
  const d = await deltaSince(s, live, 6)
  ok("S28 blob bodies carry the share's rev, so a delta since before the migration reaches them", d.length === 2 && (await fullMessages(s, live)).items.length === 2)
}

{
  // both orders of a delete and an upsert of one id in one frame: the last
  // arrival wins and only the survivor is heard about
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const up = msg(R, 1)
  const dead = { ...up, del: true }
  const a = await sync(s, live, [dead, up], 1)
  ok("S29 [tombstone K, upsert K] leaves K live", a.changed.length === 1 && !a.changed[0].del && (await sessionIndex(s, a.live, R)).tuples.length === 1)
  const b = await sync(s, a.live, [up, dead], 2)
  ok("S29 [upsert K, tombstone K] leaves K dead", b.changed.length === 1 && b.changed[0].del && (await sessionIndex(s, b.live, R)).tuples.length === 0)
}

{
  // one big sync seals into ONE frozen row made of blocks
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const big = Array.from({ length: 600 }, (_, i) => msg(R, i + 1, prose(i + 1, 6000)))
  const plain = big.reduce((n, m) => n + JSON.stringify(m).length, 0)
  live = (await sync(s, live, big, 1, { force: true })).live
  const idx = await sessionIndex(s, live, R)
  const page = await bodiesFor(s, live, R, idx.tuples, idx)
  const row = frozenRows(s)[0]
  ok("S30 one sync of 600 x 6 KB messages seals into one frozen row of blocks and reads back whole", live.rows[R].length === 1 && row.plain === plain && live.rows[R][0][3] === plain && row.blk.length >= Math.floor(plain / BLOCK_BYTES) && row.blk.every((b) => b.plain <= BLOCK_BYTES) && row.bytes < ROW_MAX && idx.tuples.length === 600 && page.items.length === 600 && page.missing === 0, `${live.rows[R].length} row, ${row?.blk.length} blocks, ${row?.plain} plain, ${row?.bytes} B`)
}


{
  // the store lists in bounded pages (limit + startAfter); the fake honors
  // them, so a migration of more keys than one page walks them all
  const R9 = "ses_scan"
  const s = new Fake()
  const n = 300
  for (let i = 1; i <= n; i++) await s.put("i:message/msg_scan_" + i, { r: i, i: { type: "message", sessionID: R9, data: { id: "msg_scan_" + i, type: i % 2 ? "assistant" : "user", time: { created: i }, content: [{ type: "text", text: "t" + i }] } } })
  const { live } = await migrateLegacy(s, { sessionID: R9 }, { rev: n, status: "live" }, ioOf(s))
  const idx = await sessionIndex(s, live, R9)
  const bodies = await bodiesFor(s, live, R9, idx.tuples, idx)
  ok("S31 a migration of 300 rows (three pages) keeps every message, in order, and leaves no old row", idx.tuples.length === n && idx.tuples.every((t, i) => t[1] === i + 1) && bodies.items.length === n && bodies.missing === 0 && ![...s.map.keys()].some((k) => k.startsWith("i:message/")), `${idx.tuples.length} tuples, ${bodies.items.length} bodies`)
  const s129 = new Fake()
  for (let i = 1; i <= 129; i++) await s129.put("i:message/msg_scan_" + i, { r: i, i: { type: "message", sessionID: R9, data: { id: "msg_scan_" + i, type: "user", time: { created: i }, content: [] } } })
  const m129 = await migrateLegacy(s129, { sessionID: R9 }, { rev: 129, status: "live" }, ioOf(s129))
  ok("S31 one key past a page is not lost or repeated", (await sessionIndex(s129, m129.live, R9)).tuples.length === 129)
}

{
  // a delta never shows a frozen copy after the newer window body
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2)], 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 1, "newer")], 2)).live
  const d = await deltaSince(s, live, 0)
  const first = d.filter((i) => i.data.id === "msg_ses_root_1")
  ok("S32 a delta carries a changed sealed message once, as changed", d.length === 2 && first.length === 1 && first[0].data.content[0].text.startsWith("newer"))
}

{
  // a tombstone of a session that has no frozen row still reaches a
  // viewer that reconnects after the seal
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1)], 1)).live
  live = (await sync(s, live, [del(R, 1)], 2, { force: true })).live
  const d = await deltaSince(s, live, 1)
  ok("S33 a sealed tombstone of a session without rows is still delivered", d.some((i) => i.del && i.data.id === "msg_ses_root_1") && !(rowsOfLive(live, R) ?? []).length, JSON.stringify(d))
}

{
  // a row rewritten without its newest message reports the newest it keeps
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2)], 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 2, "grown")], 2, { force: true })).live
  live = (await sync(s, live, [del(R, 2)], 3)).live
  ok("S34 the rewritten row's newest rev is the one it still holds", live.rows[R].length === 1 && live.rows[R][0][1] === 1, JSON.stringify(live.rows))
  const d34 = await deltaSince(s, live, 1)
  ok("S34 a delta since that rev reads no row: only the pending tombstone", d34.length === 1 && d34[0].del === true)
}

{
  // migration edge cases from corrupt indexes: a listed id with no row
  // becomes a delete marker; a tuple filed under the wrong session is
  // dropped (the body migrates under its own session)
  const C = "ses_other"
  const s = new Fake()
  await s.put("i:message/" + msg(R, 1).data.id, { r: 1, i: msg(R, 1) })
  await s.put("i:message/" + msg(C, 1).data.id, { r: 2, i: msg(C, 1) })
  await s.put(oldIndexKey(R), [[msg(R, 1).data.id, 1, 10, "user", 0], [msg(C, 1).data.id, 2, 10, "assistant", 0], ["msg_ghost", 3, 10, "user", 0]])
  await s.put("idxbuilt", INDEX_SCHEMA)
  const { live } = await migrateLegacy(s, { sessionID: R }, { rev: 9, status: "live" }, ioOf(s))
  const r = await sessionIndex(s, live, R)
  const c = await sessionIndex(s, live, C)
  ok("S35 a listed id without a row is a delete marker, and a wrong-session tuple is dropped", r.tuples.length === 1 && r.tuples[0][0] === msg(R, 1).data.id && r.dead.get("msg_ghost") === 9 && c.tuples.length === 1 && c.tuples[0][0] === msg(C, 1).data.id, `${JSON.stringify(r.tuples)} ${JSON.stringify(c.tuples)} ghost=${r.dead.get("msg_ghost")}`)
  ok("S35 each body lives once", (await fullMessages(s, live)).items.length === 2)
}

{
  // readers' index cache: a copy is reused only against the row state it
  // was built from, and never handed to a writer
  const C = "ses_child"
  const s = new Fake()
  const cache = newIndexCache()
  const shape = (x) => JSON.stringify([x.tuples, [...x.loc], [...x.dead]])
  let mismatches = 0
  let reads = 0
  const read = async (sid) => {
    const got = await sessionIndex(s, live, sid, cache)
    reads++
    if (shape(got) !== shape(await sessionIndex(s, live, sid))) mismatches++
    return got
  }
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2), msg(C, 1), msg(C, 2)], 1)).live
  ok("S36 a row carries an epoch and its counters start at zero", typeof live.epoch === "string" && live.epoch.length >= 16 && same(live.sv, { [R]: 1, [C]: 1 }) && live.wd === 0, JSON.stringify([live.sv, live.wd]))
  const child0 = await read(C)
  await read(R)
  ok("S36 a first read caches one entry per session", cache.entries.size === 2, String(cache.entries.size))
  live = (await sync(s, live, [msg(R, 2, "changed")], 2)).live
  await read(R)
  ok("S36 a sync on one session leaves the other session's copy valid", (await sessionIndex(s, live, C, cache)) === child0, "the child's copy was rebuilt")
  live = (await sync(s, live, [del(R, 1)], 3)).live
  await read(R)
  ok("S36 a pending delete bumps the delete counter", live.wd === 1 && live.sv[R] === 3, JSON.stringify([live.sv, live.wd]))
  live = (await sync(s, live, [], 4, { force: true })).live
  const sealedR = await read(R)
  await read(C)
  ok("S36 a seal invalidates every session it sealed", same(live.sv, { [R]: 4, [C]: 2 }) && Object.keys(live.win).length === 0, JSON.stringify(live.sv))
  // a hit reads nothing from storage: the store answers only misses
  const realGet = s.get.bind(s)
  let hitReads = 0
  s.get = async (...a) => {
    hitReads++
    return realGet(...a)
  }
  await read(R)
  await read(C)
  s.get = realGet
  ok("S36 a hit reads no bucket from storage", hitReads === 2, `${hitReads} storage reads for two cached reads and two fresh builds`)
  ok("S36 a cached copy carries frozen tuples and no buckets", Object.isFrozen(sealedR.tuples) && sealedR.buckets === undefined && (() => { try { sealedR.tuples.push([1]); return false } catch { return true } })())
  // a content row written before the cache existed (no epoch) is never cached
  const plain = { ...live, epoch: undefined }
  const before = cache.entries.size
  const uncached = await sessionIndex(s, plain, R, cache)
  ok("S36 a row without an epoch reads fresh and caches nothing", cache.entries.size === before && uncached.buckets !== undefined && shape(uncached) === shape(await sessionIndex(s, plain, R)))
  // a share created again under the same session ids (a new epoch) never
  // reuses the old share's copies
  const s2 = new Fake()
  let live2 = newLive({ rev: 0, status: "live" })
  live2 = (await sync(s2, live2, [msg(R, 9), msg(R, 8)], 1)).live
  const other = await sessionIndex(s2, live2, R, cache)
  ok("S36 a new content row under the same session id never hits an old copy", live2.epoch !== live.epoch && same(other.tuples.map((t) => t[0]), ["msg_ses_root_8", "msg_ses_root_9"]) && cache.entries.size === before + 1)
  // the bound: past INDEX_CACHE_SESSIONS sessions everything is dropped
  for (let i = 0; i <= INDEX_CACHE_SESSIONS; i++) await sessionIndex(s, live, `ses_fill_${i}`, cache)
  ok("S36 the cache drops everything past its session bound", cache.entries.size < 10 && cache.tuples === 0, `${cache.entries.size} entries, ${cache.tuples} tuples`)
  // and past INDEX_CACHE_TUPLES tuples in all: a window listing more than
  // the bound (the row is data, the store never has to write it first)
  const wide = { ...live, sv: { ...live.sv }, winTuples: { [R]: Array.from({ length: INDEX_CACHE_TUPLES + 1 }, (_, i) => [`msg_wide_${i}`, i + 1, 10, "user", 0]) } }
  const wideCache = newIndexCache()
  const wideIdx = await sessionIndex(s, wide, R, wideCache)
  ok("S36 the cache drops everything past its tuple bound", wideIdx.tuples.length >= INDEX_CACHE_TUPLES + 1 && wideCache.entries.size === 0 && wideCache.tuples === 0, `${wideCache.entries.size} entries, ${wideCache.tuples} tuples`)
  // a rebuild replaces its own count and never drives the counter below zero
  const clampCache = newIndexCache()
  await sessionIndex(s, live, R, clampCache)
  clampCache.tuples = 0 // the drift the clamp guards against (concurrent clears)
  live.sv[R]++
  const reclamped = await sessionIndex(s, live, R, clampCache)
  ok("S36 a rebuild recounts its tuples from zero at the lowest", clampCache.tuples === reclamped.tuples.length && clampCache.entries.size === 1, `${clampCache.tuples} tuples for ${reclamped.tuples.length}`)
  ok("S36 every cached read equalled a fresh build", mismatches === 0, `${mismatches}/${reads} reads differ`)
}

// ---- bounded steps --------------------------------------------------------
// A transaction holds the whole object and the object dies near 128 MB of
// writes in one commit, so a frame may rewrite at most its block budget
// of frozen rows per transaction; the rest is finished by later steps.

/** `n` frozen rows of one session, `perRow` sealed messages each (a
 * forced seal per row). */
async function rowsEach(n, perRow) {
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  for (let r = 0; r < n; r++) {
    live = (await sync(s, live, Array.from({ length: perRow }, (_, j) => msg(R, r * perRow + j + 1, "x".repeat(400))), r + 1, { force: true })).live
  }
  return { s, live }
}
const oneRowEach = (n) => rowsEach(n, 1)
const ids = async (s, live) => (await fullMessages(s, live)).items.map((i) => i.data.id).sort()
const waiting = (live) => Object.values(live.winDel).filter((m) => m.n !== undefined).length
const two = () => ({ left: 2, deferred: false })

{
  // five rows of two: deleting one message per row rewrites every row
  const { s, live: sealed } = await rowsEach(5, 2)
  const victims = [1, 3, 5, 7, 9]
  const survivors = ["msg_ses_root_2", "msg_ses_root_4", "msg_ses_root_6", "msg_ses_root_8", "msg_ses_root_10"].sort()
  const tombstones = victims.map((i) => del(R, i))
  const a = await sync(s, sealed, tombstones, 100, { budget: two(), steps: false })
  ok("B1 the frame's transaction rewrites only what its block budget allows", same(a.blockPuts, [2]) && waiting(a.live) === 3, `${a.blockPuts} rewrites, ${waiting(a.live)} deferred`)
  ok("B1 between steps every deleted message is already gone for readers", same(await ids(s, a.live), survivors) && (await deltaSince(s, a.live, 99)).filter((i) => i.del).length === 5)
  const b = await sync(s, a.live, [msg(R, 20)], 101, { budget: two() })
  ok("B1 the next write finishes what a dead step left, within its budget", same(b.blockPuts, [2, 1]) && waiting(b.live) === 0 && same(await ids(s, b.live), [...survivors, "msg_ses_root_20"].sort()), `${b.blockPuts}`)
  ok("B1 a replay of the tombstones after the steps changes nothing", (await sync(s, b.live, tombstones, 102)).rows === 0)
}
{
  const { s, live: sealed } = await rowsEach(5, 2)
  const victims = [1, 3, 5, 7, 9]
  const a = await sync(s, sealed, victims.map((i) => del(R, i)), 100, { budget: two() })
  ok("B1 run to the end, every transaction stays within the budget", same(a.blockPuts, [2, 2, 1]), `${a.blockPuts}`)
  const rows = [...s.map.entries()].filter(([k]) => k.startsWith("m:"))
  ok("B1 run to the end, no deleted body survives in any row and nothing waits", waiting(a.live) === 0 && a.live.gc.length === 0 && rows.length === 5 && !rows.some(([, row]) => victims.some((i) => rowIds(row).includes(`msg_${R}_${i}`))), `${rows.length} rows`)
}
{
  const N = 40
  const { s, live: sealed } = await rowsEach(N, 2)
  const victims = Array.from({ length: N }, (_, i) => i * 2 + 1)
  const a = await sync(s, sealed, victims.map((i) => del(R, i)), 100)
  ok("B1 at the shipped budget, 40 rows delete in transactions of at most BLOCK_BUDGET rewrites", a.blockPuts.every((n) => n <= BLOCK_BUDGET) && same(a.blockPuts, [16, 16, 8]) && (await ids(s, a.live)).length === N && ![...s.map.values()].some((v) => v?.blk && victims.some((i) => rowIds(v).includes(`msg_${R}_${i}`))), `${a.blockPuts}`)
}
{
  const { s, live: sealed } = await oneRowEach(9)
  const items = [1, 3, 5, 7, 9].map((i) => msg(R, i, `changed ${i}`))
  const a = await sync(s, sealed, items, 100, { force: true, budget: two(), steps: false })
  ok("B2 a forced seal rewrites only what the budget allows and leaves the rest in the window", same(a.blockPuts, [2]) && Object.keys(a.live.win).length === 3, `${a.blockPuts}, ${Object.keys(a.live.win).length} waiting`)
  const idx = await sessionIndex(s, a.live, R)
  const bodies = await bodiesFor(s, a.live, R, idx.tuples, idx)
  ok("B2 between steps readers see every changed message as changed", bodies.missing === 0 && bodies.items.filter((i) => i.data.content[0].text.startsWith("changed")).length === 5 && idx.tuples.length === 9)
  const b = await sync(s, a.live, [], 101, { force: true, budget: two() })
  ok("B2 a later seal finishes the waiting rows within the budget", same(b.blockPuts, [2, 1]) && Object.keys(b.live.win).length === 0, `${b.blockPuts}`)
  ok("B2 once every row is rewritten, a replay of the changes is a no-op", (await sync(s, b.live, items, 102)).rows === 0)
  const { s: s2, live: sealed2 } = await oneRowEach(9)
  const c = await sync(s2, sealed2, items, 100, { force: true, budget: two() })
  ok("B2 run to the end, the steps finish the forced seal", same(c.blockPuts, [2, 2, 1]) && Object.keys(c.live.win).length === 0 && (await sync(s2, c.live, items, 101)).rows === 0, `${c.blockPuts}, ${Object.keys(c.live.win).length} in the window`)
}
{
  // two rows of two messages: what a delete waiting for its row means
  // for the next rewrite of that row
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2)], 1, { force: true })).live
  live = (await sync(s, live, [msg(R, 3), msg(R, 4)], 2, { force: true })).live
  const none = () => ({ left: 0, deferred: false })
  live = (await sync(s, live, [del(R, 1)], 3, { budget: none(), steps: false })).live
  ok("B3 a delete with no budget left waits for its row", waiting(live) === 1 && rowIds(s.map.get(segKey(R, 1))).includes("msg_ses_root_1") && same(await ids(s, live), ["msg_ses_root_2", "msg_ses_root_3", "msg_ses_root_4"]))
  live = await direct(s, live, [await opOf(msg(R, 2, "changed 2"))], 4, { seal: true })
  ok("B3 a seal that rewrites the row takes the waiting delete with it", waiting(live) === 0 && live.winDel.msg_ses_root_1?.n === undefined && !bodyLeft(s, "msg_ses_root_1") && same(await ids(s, live), ["msg_ses_root_2", "msg_ses_root_3", "msg_ses_root_4"]) && (await fullMessages(s, live)).items.find((i) => i.data.id === "msg_ses_root_2").data.content[0].text === "changed 2 2")
  live = (await sync(s, live, [del(R, 3)], 5, { budget: none(), steps: false })).live
  live = await direct(s, live, [await opOf(del(R, 4))], 6)
  ok("B4 an immediate rewrite of the row takes the waiting delete with it", waiting(live) === 0 && same(await ids(s, live), ["msg_ses_root_2"]) && ![...s.map.keys()].some((k) => k === segKey(R, 2)))
  ok("B4 the markers of both deletes outlive their rows", (await deltaSince(s, live, 4)).filter((i) => i.del).map((i) => i.data.id).sort().join() === "msg_ses_root_3,msg_ses_root_4")
}

{
  // the content hash rides in the bucket locator: a re-sent sealed message
  // is compared against the locator and reads no frozen row (a bulk
  // re-stamp or a plugin restart used to load one row per message)
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1), msg(R, 2)], 1, { force: true })).live
  const idx = await sessionIndex(s, live, R)
  const id1 = msg(R, 1).data.id
  const bucket = idx.buckets.find((b) => id1 in b.l)
  const expected = [idx.loc.get(id1), await hashJson(JSON.stringify(msg(R, 1)))]
  ok("S37 a sealed message's locator carries its row and its content hash", same(bucket.l[id1], expected), JSON.stringify(bucket.l[id1]))
  const before = s.rowReads
  const replay = await sync(s, live, [msg(R, 1), msg(R, 2)], 2)
  ok("S37 a replayed sealed message reads no frozen row and changes nothing", s.rowReads === before && replay.changed.length === 0 && replay.live === live, `${s.rowReads - before} row reads, ${replay.changed.length} changed`)
  const changed = await sync(s, replay.live, [msg(R, 1, "changed")], 2)
  ok("S37 a changed sealed message still lands in the window, reading no row", s.rowReads === before && changed.changed.length === 1 && !!changed.live.win[id1], `${s.rowReads - before} row reads`)
  const sealed = await sync(s, changed.live, [msg(R, 3)], 3, { force: true })
  const after = await sessionIndex(s, sealed.live, R)
  const afterLoc = after.buckets.find((b) => id1 in b.l).l[id1]
  ok("S37 a rewritten row's locator follows it with the new hash", same(afterLoc, [after.loc.get(id1), await hashJson(JSON.stringify(msg(R, 1, "changed")))]), JSON.stringify(afterLoc))
  const gone = await sync(s, sealed.live, [del(R, 2)], 4)
  const last = await sessionIndex(s, gone.live, R)
  const lastLoc = last.buckets.find((b) => id1 in b.l).l[id1]
  ok("S37 a row rewritten without one of its messages keeps the hash of the other", same(lastLoc, [last.loc.get(id1), await hashJson(JSON.stringify(msg(R, 1, "changed")))]) && last.loc.get(msg(R, 2).data.id) === undefined, JSON.stringify(lastLoc))
  // a bucket written before the hash rode along holds the bare row
  // number: that comparison reads the row, and the replay is still nothing
  const old = new Fake()
  let oldLive = (await sync(old, newLive({ rev: 0, status: "live" }), [msg(R, 1)], 1, { force: true })).live
  for (const [k, v] of old.map) {
    if (!String(k).startsWith("ix:")) continue
    for (const id of Object.keys(v.l)) v.l[id] = Array.isArray(v.l[id]) ? v.l[id][0] : v.l[id]
  }
  const oldBefore = old.rowReads
  const oldReplay = await sync(old, oldLive, [msg(R, 1)], 2)
  ok("S37 a locator from before the hash reads its row once for the comparison, and the replay is still nothing", old.rowReads - oldBefore === 1 && oldReplay.changed.length === 0, `${old.rowReads - oldBefore} row reads, ${oldReplay.changed.length} changed`)
}

{
  // a forced seal that ran out of budget is a debt on the content row:
  // when the object dies before the steps run, the replay lands nothing
  // new, and only the debt can finish the seal
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  for (let i = 1; i <= 20; i++) live = (await sync(s, live, [msg(R, i)], i, { force: true })).live
  const again = Array.from({ length: 20 }, (_, k) => msg(R, k + 1, "changed"))
  const dead = await sync(s, live, again, 21, { force: true, budget: { left: 16, deferred: false }, steps: false })
  ok("S38 a forced seal out of budget leaves its debt on the content row with the rows it could not take", dead.live.sealOwed === true && Object.keys(dead.live.win).length === 4 && dead.blockPuts[0] === 16, `${Object.keys(dead.live.win).length} left in the window, ${dead.blockPuts} rows written`)
  const replay = await sync(s, dead.live, again, 21, { force: true })
  const whole = await fullMessages(s, replay.live)
  ok("S38 the replay after the death finishes the owed seal without new content", replay.live.sealOwed === false && Object.keys(replay.live.win).length === 0 && replay.blockPuts.join() === "4" && whole.missing === 0 && whole.items.every((i) => i.data.id !== "x" && (i.data.id !== msg(R, 3).data.id || JSON.stringify(i).includes("changed"))), `${replay.blockPuts} rows written, ${Object.keys(replay.live.win).length} left`)
  const after = await sync(s, replay.live, [], 22)
  ok("S38 the debt is spent: a later write seals nothing and the flag stays clear", after.live.sealOwed === false && after.blockPuts.join() === "0", `${after.blockPuts} rows written`)
}

{
  // a bucket is bounded by bytes as well as by count: a tuple carrying
  // many task calls is kilobytes, and four thousand of them would not fit
  // the row a storage read has to hold
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const heavy = (i) => ({ type: "message", sessionID: R, data: { id: `msg_${R}_${i}`, type: "assistant", time: { created: i }, content: Array.from({ length: 40 }, (_, k) => ({ type: "tool", id: `prt_${i}_${k}`, state: { metadata: { sessionID: "ses_child" } } })) } })
  live = (await sync(s, live, Array.from({ length: 1500 }, (_, i) => heavy(i + 1)), 1, { force: true })).live
  const idx = await sessionIndex(s, live, R)
  const sizes = idx.buckets.map((b) => JSON.stringify(b).length)
  const stored = await sessionIndex(s, live, R)
  ok("S39 a session of task-heavy tuples splits its index by bytes before the count cap", idx.buckets.length >= 2 && idx.buckets.every((b) => b.t.length < IX_TUPLES) && Math.max(...sizes) <= BUCKET_BYTES + 5000, `${idx.buckets.length} buckets of ${sizes.map((n) => Math.round(n / 1000) + " KB").join(", ")}`)
  ok("S39 every tuple sits in exactly one bucket, and nothing but tuples, locators and markers is stored", idx.buckets.reduce((n, b) => n + b.t.length, 0) === 1500 && idx.buckets.every((b) => same(Object.keys(b).sort(), ["d", "dmax", "l", "t"])) && idx.buckets.every((b, i) => b.t === stored.buckets[i].t || same(b, stored.buckets[i])))
}

{
  // one transaction's budget is shared by the rows a frame's deletes
  // rewrite and the rows its seal rewrites: neither half takes the other's
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  for (let i = 1; i <= 30; i++) live = (await sync(s, live, [msg(R, i)], i, { force: true })).live
  const mixed = [...Array.from({ length: 10 }, (_, k) => del(R, k + 1)), ...Array.from({ length: 10 }, (_, k) => msg(R, 11 + k, "changed"))]
  const r = await sync(s, live, mixed, 31, { force: true })
  ok("S40 ten deletes and ten changed sealed rows in one frame: the frame rewrites BLOCK_BUDGET rows in all, one step the rest", same(r.blockPuts, [BLOCK_BUDGET - 10, 10 - (BLOCK_BUDGET - 10)]) && Object.keys(r.live.win).length === 0 && r.live.sealOwed === false, `${r.blockPuts.join("+")} rows written`)
  ok("S40 every remaining message reads its new body", same(await ids(s, r.live), [...Array.from({ length: 20 }, (_, k) => `msg_${R}_${11 + k}`)].sort()) && (await fullMessages(s, r.live)).items.filter((i) => i.data.id === msg(R, 11).data.id)[0]?.data.content[0].text.includes("changed"))
}

{
  // a debt with nothing left to seal is cleared by a write that lands, once
  const s = new Fake()
  let live = (await sync(s, newLive({ rev: 0, status: "live" }), [msg(R, 1)], 1, { force: true })).live
  live = forkLive(live)
  live.sealOwed = true
  await s.put("live", live)
  const before = s.ops
  const cleared = await sync(s, live, [], 2)
  ok("S41 a debt with nothing left to seal is cleared by one write that lands", cleared.live.sealOwed === false && s.ops - before === 1, `${s.ops - before} writes`)
  const idle = await sync(s, cleared.live, [], 3)
  ok("S41 and nothing is written after it", s.ops - before === 1 && idle.live === cleared.live, `${s.ops - before} writes in all`)
}

{
  // attachments: bytes packed end to end into rows, located by a row of
  // their own, swept only on a complete scan of every reference
  const s = new Fake()
  const io = countingIo(s)
  // four distinct 750-byte payloads under their real hashes (a payload
  // is stored only once its bytes hashed to its name); picture-like
  // bytes, so they do not compress and the row holds them as they are
  const payload = (n) => {
    const raw = noiseBytes(750, n * 7919 + 13)
    const hash = createHash("sha256").update(raw).digest("hex")
    return { type: "attachment", sessionID: R, data: { id: `att_${hash}`, hash, mime: "image/png", name: `p${n}.png`, bytes: 750, data: raw.toString("base64") } }
  }
  const payloads = Object.fromEntries([1, 2, 3, 4].map((n) => [n, payload(n)]))
  const H = (n) => payloads[n]?.data.hash ?? String(n).padStart(64, "0")
  const asSent = (n) => Buffer.from(payloads[n].data.data, "base64")
  const frame = (ns) => new Map(ns.map((n) => [H(n), payloads[n]]))
  const attix = async () => readAttix(s)
  const T0 = 1_000_000
  const live = newLive({ rev: 0, status: "live" })
  const before = s.ops
  const stored = await storeAttachments(s, live, frame([1, 2, 3]), io, T0)
  const ix1 = await attix()
  ok("S42 one frame's payloads pack into one row and one index row", stored === 3 && s.ops - before === 2 && ix1.open === 1 && Object.keys(ix1.at).length === 3 && s.map.get("a:1").buf.length === 2250 && live.attBytes === 3 * 814, `${stored} stored, ${s.ops - before} writes, ${s.map.get("a:1").buf.length} bytes`)
  const got = await readAttachment(s, H(2))
  ok("S42 a hash reads back its payload, as the bytes the plugin sent", got.bytes.length === 750 && Buffer.from(got.bytes).equals(asSent(2)) && got.m === "image/png" && got.name === "p2.png" && got.w === T0 && (await readAttachment(s, H(99))) === null)
  const mid = s.ops
  ok("S42 a replay stores nothing", (await storeAttachments(s, live, frame([1, 2, 3]), io, T0 + 1)) === 0 && s.ops === mid, `${s.ops - mid} writes`)
  ok("S42 the next frame's payloads pack into the row still open", (await storeAttachments(s, live, frame([4]), io, T0 + 2)) === 1 && s.ops - mid === 2 && s.map.get("a:1").buf.length === 3000 && (await attix()).next === 2 && (await attix()).open === 1, `${s.ops - mid} writes, ${s.map.get("a:1").buf.length} bytes`)
  // a payload too large for the room left in the open row opens the next
  // one: bytes that do not compress, so the row budget is what stops it
  const noise = noiseBytes(ATT_BIN_BYTES - 2000, 987654321)
  const big = { type: "attachment", data: { hash: "", mime: "application/octet-stream", data: Buffer.from(noise).toString("base64") } }
  big.data.hash = createHash("sha256").update(noise).digest("hex")
  ok("S42 a payload with too little room left opens the next row and leaves the open one closed", (await storeAttachments(s, live, new Map([[big.data.hash, big]]), io, T0 + 3)) === 1 && s.map.get("a:2").buf.length === noise.length && s.map.get("a:1").buf.length === 3000 && (await attix()).open === 2 && (await attix()).next === 3, `${s.map.get("a:2").buf.length} bytes in a:2`)
  const bigBack = await readAttachment(s, big.data.hash)
  ok("S42 the large payload reads back byte for byte", bigBack.bytes.length === noise.length && Buffer.from(bigBack.bytes).equals(Buffer.from(noise)))
  // the message that shows two of them lands and seals into a frozen row
  const shown = { type: "message", sessionID: R, data: { id: "msg_att_1", type: "user", time: { created: 5 }, text: "shots", files: [{ mime: "image/png", uri: `media:${H(2)}` }, { mime: "image/png", uri: `media:${H(4)}` }] } }
  const sealedLive = forkLive((await sync(s, forkLive(live), [shown], 1, { force: true })).live)
  ok("S42 the sealed message's references sit on the content row for the sweep", Object.keys(sealedLive.win).length === 0 && same(sealedLive.mrefs.msg_att_1, [H(2), H(4)]))
  const g0 = s.ops
  ok("S42 a young payload is never swept", (await gcAttachments(s, sealedLive, io, { now: T0 + 1000, grace: 3_600_000 })) === 0 && s.ops === g0 && Object.keys((await attix()).at).length === 5)
  const rowsRead = s.rowReads
  const sweptHashes = []
  const swept = await gcAttachments(s, sealedLive, io, { now: T0 + 2 * 3_600_000, grace: 3_600_000, gone: sweptHashes })
  const ix2 = await attix()
  ok("S42 past the grace the payloads no message shows are swept, each row rewritten once, and the ack is told which", swept === 2 && same(Object.keys(ix2.at).sort(), [H(2), H(4)].sort()) && !s.map.has("a:2") && (await readAttachment(s, H(3))) === null && sweptHashes.sort().join() === [H(1), H(3), big.data.hash].sort().join(), `${swept} rows, left: ${Object.keys(ix2.at).length}, gone: ${sweptHashes.length}`)
  ok("S42 a swept payload leaves no dead bytes: the survivor behind it moves up", s.map.get("a:1").buf.length === 1500 && ix2.at[H(2)][1] === 0 && ix2.at[H(4)][1] === 750 && sealedLive.attBytes === 2 * 814, `${s.map.get("a:1").buf.length} bytes, offsets ${ix2.at[H(2)][1]} and ${ix2.at[H(4)][1]}`)
  ok("S42 the sweep read no body (the references were on the content row), and the shown pictures stay", s.rowReads === rowsRead && (await readAttachment(s, H(2)))?.bytes.length === 750 && Buffer.from((await readAttachment(s, H(4))).bytes).equals(asSent(4)))
  const g1 = s.ops
  ok("S42 scans are throttled", (await gcAttachments(s, sealedLive, io, { now: T0 + 2 * 3_600_000 + 1000, grace: 3_600_000, every: 300_000 })) === 0 && s.ops === g1)
  ok("S42 a frame that removed nothing sweeps only for the daily sweep", (await gcAttachments(s, sealedLive, io, { now: T0 + 2 * 3_600_000 + 300_000, grace: 3_600_000, every: 300_000, sweepOnly: true, sweep: 86_400_000 })) === 0)
  // the last pictures go with their message
  const gone = forkLive((await sync(s, sealedLive, [{ type: "message", sessionID: R, del: true, data: { id: "msg_att_1" } }], 2, {})).live)
  const last = await gcAttachments(s, gone, io, { now: T0 + 10 * 3_600_000, grace: 3_600_000, every: 300_000 })
  ok("S42 a deleted message's pictures are swept and their row removed", last === 1 && Object.keys((await attix()).at).length === 0 && !s.map.has("a:1"), `${last} rows`)
  ok("S42 a share without attachments scans nothing", (await gcAttachments(s, gone, io, { now: T0 + 20 * 3_600_000 })) === 0)
  // the reference scan the sweep and the snapshot share: every hash a
  // message mentions, once, wherever it sits in the item
  const refs = [...referencedHashes([shown, shown, { type: "message", data: { files: [{ uri: `media:${H(7)}` }] } }, `media:${H(8)}`])].sort().join()
  ok("S42 the reference scan lists every hash the items mention, once", refs === [H(2), H(4), H(7), H(8)].sort().join() && referencedHashes([undefined, null]).size === 0, refs)
}

{
  // what a payload costs on disk, and what never lands
  const s = new Fake()
  const io = countingIo(s)
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const textRaw = Buffer.from("a line of text\n".repeat(20_000))
  const picRaw = noiseBytes(750, 4242)
  const TEXT = sha(textRaw)
  const PIC = sha(picRaw)
  const text = { type: "attachment", data: { hash: TEXT, mime: "text/plain", data: textRaw.toString("base64") } }
  const pic = { type: "attachment", data: { hash: PIC, mime: "image/png", data: picRaw.toString("base64") } }
  const stored = await storeAttachments(s, newLive({ rev: 0, status: "live" }), new Map([[TEXT, text], [PIC, pic]]), io)
  const ix = await readAttix(s)
  ok("S43 a text payload is stored compressed, a picture as its bytes", stored === 2 && ix.at[TEXT][3] === 1 && ix.at[TEXT][2] < 30_000 && ix.at[PIC][3] === 0 && ix.at[PIC][2] === 750, `text ${ix.at[TEXT][2]} of ${textRaw.length} bytes, picture ${ix.at[PIC][2]} bytes`)
  ok("S43 both read back as sent", Buffer.from((await readAttachment(s, TEXT)).bytes).equals(textRaw) && (await readAttachment(s, PIC)).bytes.length === 750)
  const FORGED = "0".repeat(63) + "9"
  const forged = { type: "attachment", data: { hash: FORGED, mime: "image/png", data: "A".repeat(1000) } }
  let refused = null
  const before = s.ops
  try {
    await storeAttachments(s, newLive({ rev: 0, status: "live" }), new Map([[FORGED, forged]]), io)
  } catch (e) {
    refused = e
  }
  ok("S43 a payload whose bytes do not hash to its name is refused and stores nothing", refused instanceof BadAttachment && s.ops === before && (await readAttix(s)).at[FORGED] === undefined, String(refused?.message))
  // the first attachment format (base64 text, indexed on the content
  // row) moves into byte rows by the conversion, in place: nothing waits
  // for the plugin to send its payloads again
  const s2 = new Fake()
  const io2 = countingIo(s2)
  const old = newLive({ rev: 0, status: "live" })
  delete old.fmt
  old.attAt = { [TEXT]: [1, 7] }
  old.attBins = { next: 2, open: 1, openBytes: 10 }
  const FORGED2 = "0".repeat(63) + "7"
  await s2.put("a:1", { n: 1, att: { [TEXT]: { m: "text/plain", name: "notes.txt", b: textRaw.length, w: 5, d: textRaw.toString("base64") }, [FORGED2]: { m: "image/png", w: 5, d: "A".repeat(1000) } } })
  const moved = await s2.transaction(async (tx) => {
    const io3 = ioOf(tx)
    const work = forkLive(old)
    const rows = await convertRows(tx, work, io3)
    await io3.put("live", work)
    return { rows, work }
  })
  const movedIx = await readAttix(s2)
  const movedEntry = await readAttachment(s2, TEXT)
  ok("S43 a share still holding first-format payloads gets them as bytes, in place, under the name and time it knew", !s2.map.has("a:1") && movedIx.at[TEXT] !== undefined && s2.map.get("a:2") !== undefined && movedEntry.bytes.equals(textRaw) && movedEntry.m === "text/plain" && movedEntry.name === "notes.txt" && movedEntry.w === 7 && moved.work.attAt === undefined && moved.work.attBins === undefined && moved.work.attBytes === movedIx.total && moved.work.fmt === ROW_FORMAT, `${moved.rows} rows`)
  ok("S43 three rows: the old one deleted, the byte row, the index; a payload that fails its hash again is left out, and no new row takes an old number", moved.rows === 3 && movedIx.at[FORGED2] === undefined && movedIx.next === 3 && movedIx.open === 2, `${moved.rows} rows, next ${movedIx.next}`)
  const thirdRaw = noiseBytes(750, 777)
  const THIRD = sha(thirdRaw)
  const third = { type: "attachment", data: { hash: THIRD, mime: "image/png", data: thirdRaw.toString("base64") } }
  const again = await storeAttachments(s2, moved.work, new Map([[THIRD, third]]), io2)
  ok("S43 and a new payload then packs into the row still open behind the converted one", again === 1 && s2.map.get("a:2").buf.length === movedIx.at[TEXT][2] + 750 && movedIx.next === 3, `${again} stored`)
}

// ---- block format ----------------------------------------------------------
// Bodies live in compressed blocks: a window tail closes into blocks past
// BLOCK_BYTES, a seal carries the blocks over as they are, and a change or
// a delete compresses again the one block it touches.

const zOf = (b) => Buffer.from(b.z).toString("base64")
const winBodies = async (s, live, sid) => {
  const idx = await sessionIndex(s, live, sid)
  return bodiesFor(s, live, sid, idx.tuples, idx)
}
const byId = (items) => Object.fromEntries(items.map((i) => [i.data.id, JSON.stringify(i)]).sort(([a], [b]) => (a < b ? -1 : 1)))
/** every window entry that sits in a closed block points at its own message */
const placed = (s, live, sid) => {
  const o = live.open[sid]
  const at = Object.entries(live.win).filter(([id, w]) => Array.isArray(w.at) && live.winMeta[id][0] === sid)
  return { count: at.length, ok: at.every(([id, w]) => unpackBlock(o.blk[w.at[0]])[w.at[1]][0] === id) }
}

{
  // a small sync stays plain text on the content row
  const s = new Fake()
  const live = (await sync(s, newLive({ rev: 0, status: "live" }), [msg(R, 1), msg(R, 2)], 1)).live
  ok("K1 a small sync keeps its messages as tail text: no block is compressed", live.open[R].blk.length === 0 && Object.keys(live.open[R].tail).length === 2 && Object.values(live.win).every((w) => w.at === 0) && windowBytes(live) < 1000, `window ${windowBytes(live)} B`)
  const forked = forkLive(live)
  forked.win.msg_ses_root_1.at = [9, 9]
  forked.open[R].tail.msg_ses_root_2.s = "x"
  ok("K1 a working copy owns its window entries and its open row (a rolled-back frame cannot move the cached row's)", live.win.msg_ses_root_1.at === 0 && live.open[R].tail.msg_ses_root_2.s === JSON.stringify(msg(R, 2)) && forked.open[R].blk !== live.open[R].blk)
}

{
  // a tail past BLOCK_BYTES closes into blocks on the content row
  const s = new Fake()
  const big = Array.from({ length: 60 }, (_, i) => msg(R, i + 1, prose(i + 1, 6000)))
  const live = (await sync(s, newLive({ rev: 0, status: "live" }), big, 1)).live
  const o = live.open[R]
  const plain = big.reduce((n, m) => n + JSON.stringify(m).length, 0)
  ok("K2 a sync past the block size closes its tail into blocks, none past BLOCK_BYTES of text", Object.keys(o.tail).length === 0 && o.blk.length >= Math.floor(plain / BLOCK_BYTES) && o.blk.every((b) => b.plain <= BLOCK_BYTES) && o.plain === plain && frozenRows(s).length === 0, `${o.blk.length} blocks, ${o.plain} plain`)
  const p = placed(s, live, R)
  ok("K2 the window names each message's block and place", p.count === 60 && p.ok, `${p.count} placed, ${p.ok}`)
  const got = await winBodies(s, live, R)
  ok("K2 every message reads back from the window's blocks, in order", got.missing === 0 && same(got.items.map((i) => i.data.id), big.map((m) => m.data.id)) && got.items[59].data.content[0].text === big[59].data.content[0].text)
  ok("K2 the content row carries compressed bytes: the window is a fraction of its text", windowBytes(live) < plain / 2 && windowBytes(live) > o.blk.reduce((n, b) => n + b.z.length, 0), `window ${windowBytes(live)} B for ${plain} plain`)
  const again = await sync(s, live, big, 2)
  ok("K2 a replay while the window is in blocks changes nothing, reads no row and writes nothing", again.changed.length === 0 && again.rows === 0 && again.live === live)
  const d = await deltaSince(s, live, 0)
  ok("K2 a delta from before the window reads its blocks", d.length === 60 && same(byId(d), byId(big)))
}

{
  // a message changing again after its block closed
  const s = new Fake()
  const big = Array.from({ length: 60 }, (_, i) => msg(R, i + 1, prose(i + 1, 6000)))
  let live = (await sync(s, newLive({ rev: 0, status: "live" }), big, 1)).live
  const blockOf = live.win.msg_ses_root_30.at[0]
  const before = live.open[R].blk.map(zOf)
  const changed = msg(R, 30, prose(30, 6000) + " changed")
  live = (await sync(s, live, [changed], 2)).live
  const o = live.open[R]
  const after = o.blk.map(zOf)
  const moved = after.map((z, i) => z !== before[i])
  ok("K3 the change replaces the message: its block is the only one compressed again, and the new body joins the tail", after.length === before.length && moved.filter(Boolean).length === 1 && moved.indexOf(true) === blockOf && live.win.msg_ses_root_30.at === 0 && o.tail.msg_ses_root_30.s === JSON.stringify(changed), `${after.length} blocks, ${moved.filter(Boolean).length} rewritten`)
  const p = placed(s, live, R)
  ok("K3 the message is out of its block, and every other one still points at itself", p.count === 59 && p.ok, `${p.count} placed, ${p.ok}`)
  const got = await winBodies(s, live, R)
  ok("K3 readers see the new body and all the others, once each", got.missing === 0 && got.items.length === 60 && got.items.find((i) => i.data.id === "msg_ses_root_30").data.content[0].text.includes(" changed") && same(got.items.map((i) => i.data.id), big.map((m) => m.data.id)))
}

{
  // a delete takes a message out of its closed block; the seal then
  // carries the blocks over untouched
  const s = new Fake()
  const big = Array.from({ length: 60 }, (_, i) => msg(R, i + 1, prose(i + 1, 6000)))
  let live = (await sync(s, newLive({ rev: 0, status: "live" }), big, 1)).live
  const before = live.open[R].blk.map(zOf)
  live = (await sync(s, live, [del(R, 30)], 2)).live
  const o = live.open[R]
  const after = o.blk.map(zOf)
  const moved = after.map((z, i) => z !== before[i])
  ok("K4 a delete takes the message out of its block: that block alone is compressed again", !live.win.msg_ses_root_30 && live.winDel.msg_ses_root_30?.r === 2 && moved.filter(Boolean).length === 1 && Object.keys(o.tail).length === 0, `${moved.filter(Boolean).length} blocks rewritten`)
  const p = placed(s, live, R)
  ok("K4 every other message still points at itself", p.count === 59 && p.ok, `${p.count} placed, ${p.ok}`)
  const got = await winBodies(s, live, R)
  ok("K4 readers no longer see it", got.missing === 0 && got.items.length === 59)
  ok("K4 a delta since the delete carries the tombstone", (await deltaSince(s, live, 1)).some((i) => i.del && i.data.id === "msg_ses_root_30"))
  live = (await sync(s, live, [], 3, { force: true })).live
  const row = frozenRows(s)[0]
  ok("K4 the seal turns the open row into one frozen row carrying the very same blocks", frozenRows(s).length === 1 && same(row.blk.map(zOf), after) && rowIds(row).length === 59 && row.plain === o.plain && Object.keys(live.win).length === 0, `${row.blk.length} blocks`)
  ok("K4 the share's stored size is its frozen rows and its open rows", storedBytes(live) === row.bytes && storedBytes({ ...live, open: { [R]: { bytes: 1234 } } }) === row.bytes + 1234 && storedBytes({ ...live, attBytes: 500 }) === row.bytes + 500, `${storedBytes(live)} B`)
}

{
  // a frozen row of blocks: a delete, then a change, each rewrite the one
  // block they touch and carry every other over byte for byte
  const s = new Fake()
  const big = Array.from({ length: 120 }, (_, i) => msg(R, i + 1, prose(i + 1, 6000)))
  let live = (await sync(s, newLive({ rev: 0, status: "live" }), big, 1, { force: true })).live
  const row0 = s.map.get(segKey(R, live.rows[R][0][0]))
  const z0 = row0.blk.map(zOf)
  live = (await sync(s, live, [del(R, 90)], 2)).live
  const row1 = s.map.get(segKey(R, live.rows[R][0][0]))
  const z1 = row1.blk.map(zOf)
  const d1 = z1.map((z, i) => z !== z0[i])
  ok("K5 a delete from a frozen row rewrites only the block that held the message, under a new row number", row1.blk.length === row0.blk.length && d1.filter(Boolean).length === 1 && row1.blk[d1.indexOf(true)].n === row0.blk[d1.indexOf(true)].n - 1 && row1.n !== row0.n && !s.map.has(segKey(R, row0.n)) && live.gc.length === 0, `${d1.filter(Boolean).length} of ${row1.blk.length} blocks rewritten`)
  ok("K5 the row reports what it holds", rowIds(row1).length === 119 && live.rows[R][0][3] === row0.plain - JSON.stringify(big[89]).length && row1.rmax === 1, `${rowIds(row1).length} messages, plain ${row1.plain}`)
  const sealed = (await sync(s, live, [msg(R, 10, "rewritten body")], 3)).live
  ok("K5 a changed sealed message lands in the window first, reading no row", !!sealed.win.msg_ses_root_10 && sealed.open[R].tail.msg_ses_root_10 !== undefined)
  live = (await sync(s, sealed, [], 4, { force: true })).live
  const row2 = s.map.get(segKey(R, live.rows[R][0][0]))
  const z2 = row2.blk.map(zOf)
  const d2 = z2.map((z, i) => z !== z1[i])
  const idx = await sessionIndex(s, live, R)
  ok("K5 its row then rewrites with only its block compressed again, and the locator carries the new hash", row2.blk.length === row1.blk.length && d2.filter(Boolean).length === 1 && d2.indexOf(true) !== d1.indexOf(true) && row2.rmax === 3 && same(idx.buckets[0].l.msg_ses_root_10, [row2.n, await hashJson(JSON.stringify(msg(R, 10, "rewritten body")))]) && Object.keys(live.win).length === 0, `${d2.filter(Boolean).length} blocks rewritten`)
  const got = await winBodies(s, live, R)
  ok("K5 every remaining message reads, the changed one as changed", got.missing === 0 && got.items.length === 119 && got.items.find((i) => i.data.id === "msg_ses_root_10").data.content[0].text.startsWith("rewritten body") && rowIds(row2).length === 119)
  const d = await deltaSince(s, live, 1)
  ok("K5 a delta since before both changes carries the tombstone and the new body, nothing else", d.length === 2 && d.some((i) => i.del && i.data.id === "msg_ses_root_90") && d.some((i) => i.data.id === "msg_ses_root_10" && i.data.content[0].text.startsWith("rewritten body")), d.map((i) => i.data.id).join(","))
  const replay = await sync(s, live, [msg(R, 10, "rewritten body"), del(R, 90)], 5)
  ok("K5 a replay of both after the seal writes nothing", replay.changed.length === 0 && replay.rows === 0)
}

{
  // a message past the block size gets a block of its own
  const s = new Fake()
  const huge = msg(R, 2, prose(2, 500_000))
  const items = [msg(R, 1), huge, msg(R, 3)]
  let live = (await sync(s, newLive({ rev: 0, status: "live" }), items, 1)).live
  ok("K7 a message past the block size gets a block of its own, between its neighbors", live.open[R].blk.length === 3 && live.open[R].blk.every((b) => b.n === 1) && live.open[R].blk[1].plain === JSON.stringify(huge).length && live.win.msg_ses_root_1.at[0] === 0 && live.win[huge.data.id].at[0] === 1 && live.win.msg_ses_root_3.at[0] === 2 && Object.keys(live.open[R].tail).length === 0, live.open[R].blk.map((b) => b.n).join("/"))
  live = (await sync(s, live, [], 2, { force: true })).live
  const got = await winBodies(s, live, R)
  ok("K7 it seals and reads back whole", frozenRows(s).length === 1 && got.missing === 0 && got.items.length === 3 && got.items[1].data.content[0].text === huge.data.content[0].text && messageBytes(live) === items.reduce((n, m) => n + JSON.stringify(m).length, 0))
}

// ---- conversion from the object rows ---------------------------------------
// A share written before the block format (window bodies as objects,
// frozen rows as {items, h}) reads as it is until `convertRows` rewrites
// it in place: same keys, same revs, no bucket written.

/** three 300-byte payloads under their real hashes, for the references
 *  the fixture's messages carry */
const OLD_ATTS = [1, 2, 3].map((tag) => {
  const raw = noiseBytes(300, tag * 7919 + 13)
  return { tag, hash: createHash("sha256").update(raw).digest("hex"), raw }
})
const hashOf = (tag) => OLD_ATTS[tag - 1].hash
/** A share as the worker wrote it before the block format: two frozen
 *  rows, a window of two, a media reference in a sealed message and in a
 *  window one. */
async function oldFormatShare() {
  const s = new Fake()
  const live = newLive({ rev: 0, status: "live" })
  for (const k of ["open", "mrefs", "mrefsBuilt", "fmt"]) delete live[k]
  const withRef = (m, n) => ({ ...m, data: { ...m.data, files: [{ mime: "image/png", uri: `media:${hashOf(n)}` }] } })
  const rowA = [msg(R, 1), msg(R, 2), withRef(msg(R, 3), 1)]
  const rowB = [msg(R, 4), msg(R, 5)]
  const w = [msg(R, 6), withRef(msg(R, 7), 2)]
  const tuples = []
  const l = {}
  const rowsList = []
  for (const [n, items] of [[1, rowA], [2, rowB]]) {
    const itemsObj = {}
    const h = {}
    for (const m of items) {
      const json = JSON.stringify(m)
      itemsObj[m.data.id] = { r: 1, i: m }
      h[m.data.id] = await hashJson(json)
      tuples.push(tupleOf(m, json.length))
      l[m.data.id] = [n, h[m.data.id]]
    }
    await s.put(segKey(R, n), { n, rmax: 1, items: itemsObj, h })
    rowsList.push([n, 1, JSON.stringify(itemsObj).length])
  }
  await s.put(ixKey(R, 0), { t: tuples, l, d: {}, dmax: 0 })
  const winTuples = []
  for (const m of w) {
    const json = JSON.stringify(m)
    live.win[m.data.id] = { r: 2, i: m }
    live.winMeta[m.data.id] = [R, await hashJson(json)]
    winTuples.push(tupleOf(m, json.length))
  }
  Object.assign(live, { rev: 2, rows: { [R]: rowsList }, nextRow: { [R]: 2 }, ix: { [R]: 1 }, ixD: { [R]: [0] }, winTuples: { [R]: winTuples } })
  await s.put("live", live)
  return { s, live, all: [...rowA, ...rowB, ...w] }
}
const convert = async (s, live0, budget = newBudget()) =>
  s.transaction(async (tx) => {
    const io = ioOf(tx)
    const work = forkLive(live0)
    const rows = await convertRows(tx, work, io, budget)
    await io.put("live", work)
    return { live: work, rows, deferred: budget.deferred, writes: io.rows }
  })

{
  const { s, live, all } = await oldFormatShare()
  const bucketBefore = structuredClone(s.map.get(ixKey(R, 0)))
  const before = await fullMessages(s, live)
  ok("C1 an object-row share reads as it is: every body, a page, and deltas by rev", before.missing === 0 && same(byId(before.items), byId(all)) && (await winBodies(s, live, R)).items.length === 7 && (await deltaSince(s, live, 0)).length === 7 && (await deltaSince(s, live, 1)).length === 2 && live.fmt === undefined, `${before.items.length} bodies`)
  const c = await convert(s, live)
  const rowA = s.map.get(segKey(R, 1))
  ok("C2 conversion rewrites each old row in place and nothing else: no bucket, the same keys and revs", c.rows === 2 && c.writes === 3 && !c.deferred && c.live.fmt === ROW_FORMAT && same([...s.map.keys()].sort(), ["ix:ses_root:0", "live", "m:ses_root:1", "m:ses_root:2"]) && same(s.map.get(ixKey(R, 0)), bucketBefore) && rowA.rmax === 1 && c.live.rev === 2 && c.live.nextRow[R] === 2, `${c.rows} rows, ${c.writes} writes`)
  ok("C2 the rows are blocks now, listed with their plain size", Array.isArray(rowA.blk) && rowA.h === undefined && rowIds(rowA).length === 3 && same(c.live.rows[R].map((e) => e.length), [5, 5]) && c.live.rows[R][0][3] === all.slice(0, 3).reduce((n, m) => n + JSON.stringify(m).length, 0) && rowA.bytes < rowA.plain, `${rowA.bytes} B for ${rowA.plain} plain`)
  ok("C2 the window's bodies moved onto the open tail as text", c.live.open[R].blk.length === 0 && same(Object.keys(c.live.open[R].tail).sort(), ["msg_ses_root_6", "msg_ses_root_7"]) && c.live.open[R].tail.msg_ses_root_6.s === JSON.stringify(all[5]) && c.live.win.msg_ses_root_6.at === 0 && c.live.win.msg_ses_root_6.r === 2 && c.live.win.msg_ses_root_7.i === undefined)
  const after = await fullMessages(s, c.live)
  ok("C2 every body reads the same before and after, and so does a page and a delta", after.missing === 0 && same(byId(after.items), byId(before.items)) && (await winBodies(s, c.live, R)).items.length === 7 && (await deltaSince(s, c.live, 1)).length === 2 && (await deltaSince(s, c.live, 0)).length === 7)
  ok("C2 the media references of every message are on the content row now", c.live.mrefsBuilt === true && same(c.live.mrefs.msg_ses_root_3, [hashOf(1)]) && same(c.live.mrefs.msg_ses_root_7, [hashOf(2)]) && Object.keys(c.live.mrefs).length === 2)
  const replay = await sync(s, c.live, all, 3)
  ok("C3 a replay of the whole share after the conversion is a no-op", replay.changed.length === 0 && replay.rows === 0 && replay.live === c.live, `${replay.changed.length} changed, ${replay.rows} rows`)}

{
  // after a conversion the rows take changes, deletes and seals like any other
  const { s, live, all } = await oldFormatShare()
  let cur = (await convert(s, live)).live
  const sealed = (await sync(s, cur, [msg(R, 2, "changed after conversion"), del(R, 1)], 3, { force: true })).live
  const got = await fullMessages(s, sealed)
  ok("C4 a converted row takes a change and a delete in one seal", got.missing === 0 && got.items.length === 6 && got.items.find((i) => i.data.id === "msg_ses_root_2").data.content[0].text.startsWith("changed after conversion") && !got.items.some((i) => i.data.id === "msg_ses_root_1") && frozenRows(s).length === 3 && frozenRows(s).every((row) => Array.isArray(row.blk)) && Object.keys(sealed.win).length === 0, `${got.items.length} bodies, ${frozenRows(s).length} rows`)
  const d = await deltaSince(s, sealed, 2)
  ok("C4 the delta carries the change and the delete; the window that sealed with them is older than the rev asked for", d.length === 2 && d.some((i) => i.del && i.data.id === "msg_ses_root_1") && d.some((i) => i.data.id === "msg_ses_root_2" && i.data.content[0].text.startsWith("changed after conversion")), d.map((i) => i.data.id).join(","))
}

{
  // a conversion is bounded like every step: rows per transaction, and a
  // share half converted still reads whole
  const { s, live } = await oldFormatShare()
  const first = await convert(s, live, { left: 1, deferred: false })
  ok("C5 one row per step while the budget lasts: the debt stays on the content row", first.rows === 1 && first.deferred === true && first.live.fmt === undefined && Array.isArray(s.map.get(segKey(R, 1)).blk) && !Array.isArray(s.map.get(segKey(R, 2)).blk) && Object.keys(first.live.win.msg_ses_root_6).sort().join() === "at,r", `${first.rows} rows, fmt ${first.live.fmt}`)
  const mid = await fullMessages(s, first.live)
  ok("C5 a half-converted share reads whole, from both formats", mid.missing === 0 && mid.items.length === 7 && (await winBodies(s, first.live, R)).items.length === 7)
  const second = await convert(s, first.live, { left: 1, deferred: false })
  ok("C5 the next step finishes it", second.rows === 1 && second.deferred === false && second.live.fmt === ROW_FORMAT && Array.isArray(s.map.get(segKey(R, 2)).blk))
  const idle = await convert(s, second.live)
  ok("C5 a converted share converts nothing again", idle.rows === 0 && idle.writes === 1, `${idle.rows} rows, ${idle.writes} writes`)
}

{
  // the first write on an old share converts inside its own transaction
  const { s, live, all } = await oldFormatShare()
  const out = await s.transaction(async (tx) => {
    const io = ioOf(tx)
    const work = forkLive(live)
    const budget = newBudget()
    const converted = await convertRows(tx, work, io, budget)
    const item = msg(R, 8)
    const json = JSON.stringify(item)
    const r = await applyMessages(tx, work, [{ sid: R, id: item.data.id, item, del: false, json, h: await hashJson(json) }], 3, io, budget)
    await sealIfNeeded(tx, work, io, false, budget)
    await io.put("live", work)
    return { work, converted, changed: r.changed.length, writes: io.rows }
  })
  const got = await fullMessages(s, out.work)
  ok("C6 a frame on an old share lands together with its conversion, in one transaction", out.converted === 2 && out.changed === 1 && out.writes === 3 && out.work.fmt === ROW_FORMAT && got.missing === 0 && got.items.length === 8 && out.work.rev === 2, `${out.converted} rows converted, ${out.writes} writes in all`)
  ok("C6 the frame's own write counted toward nothing it did not do: the new message sits on the tail", out.work.open[R].tail.msg_ses_root_8 !== undefined && Object.keys(out.work.open[R].tail).length === 3)
}

{
  // the attachment sweep on a share not converted yet: no reference table,
  // so the bodies are read once for it
  const { s, live } = await oldFormatShare()
  const io = countingIo(s)
  const item = (a) => ({ type: "attachment", sessionID: R, data: { id: `att_${a.hash}`, hash: a.hash, mime: "image/png", data: a.raw.toString("base64") } })
  const stored = await storeAttachments(s, live, new Map(OLD_ATTS.map((a) => [a.hash, item(a)])), io, 0)
  const rowsRead = s.rowReads
  const gone = []
  const swept = await gcAttachments(s, live, io, { now: 7_200_000, grace: 3_600_000, gone })
  const ix = await readAttix(s)
  ok("C7 the sweep of a share from before the format reads its bodies and keeps what they show", stored === 3 && swept === 1 && same(gone, [hashOf(3)]) && same(Object.keys(ix.at).sort(), [hashOf(1), hashOf(2)].sort()) && s.map.get("a:1").buf.length === 600 && live.mrefsBuilt === undefined, `gone ${gone.length}, ${s.rowReads - rowsRead} row reads`)
  ok("C7 it read the two frozen rows for it, and nothing else", s.rowReads - rowsRead === 2)
}

{
  // a message that changed since its row was written sits in the window
  // and in the old row: what it shows now is the window's body, and that
  // is the body whose pictures the sweep must keep
  const { s, live } = await oldFormatShare()
  const io = countingIo(s)
  const m3 = msg(R, 3)
  const newer = { ...m3, data: { ...m3.data, files: [{ mime: "image/png", uri: `media:${hashOf(3)}` }] } }
  const newerJson = JSON.stringify(newer)
  live.win[m3.data.id] = { r: 3, i: newer }
  live.winMeta[m3.data.id] = [R, await hashJson(newerJson)]
  live.winTuples[R].push(tupleOf(newer, newerJson.length))
  await s.put("live", live)
  const item = (a) => ({ type: "attachment", sessionID: R, data: { id: `att_${a.hash}`, hash: a.hash, mime: "image/png", data: a.raw.toString("base64") } })
  await storeAttachments(s, live, new Map(OLD_ATTS.map((a) => [a.hash, item(a)])), io, 0)
  const c = await convert(s, live)
  ok("C8 after the conversion a changed message references what its window body shows, not what its frozen copy did", same(c.live.mrefs.msg_ses_root_3, [hashOf(3)]) && same(Object.values(c.live.mrefs).flat().sort(), [hashOf(2), hashOf(3)].sort()), JSON.stringify(c.live.mrefs))
  const gone = []
  const swept = await gcAttachments(s, c.live, io, { now: 7_200_000, grace: 3_600_000, gone })
  ok("C8 the sweep then takes the picture the old body showed and keeps the one the message shows now", gone.length === 1 && gone[0] !== hashOf(3) && gone[0] === hashOf(1) && (await readAttachment(s, hashOf(3))) !== null && (await readAttachment(s, hashOf(2))) !== null && swept === 1, `gone ${gone.length}`)
}

// ---- sessions another tool started under the shared one -------------------
// The rule (share-index.mjs): a parent, no task call naming it, and one
// of Magic Context's kinds. Everything else stays, named or not.
{
  const named = new Set(["ses_named"])
  const rec = (parentID, title, agent) => ({ id: "ses_x", parentID, title, agent })
  ok("E1 the rule needs a parent, no naming call, and the tool's title or one of its agent names", isExternalSession(rec(R, "magic-context-dream-verify", "dreamer-memory-mapper"), named) && isExternalSession(rec(R, "untitled", "historian"), named) && isExternalSession(rec(R, "untitled", "dreamer-retrospective"), named) && isExternalSession(rec(R, "untitled", "smart-note-compiler"), named) && isExternalSession(rec(R, "magic-context-anything-new", "whatever"), named))
  ok("E1 a task call's child, a session without a parent, and any other child stay", !isExternalSession({ ...rec(R, "magic-context-dream-verify", "dreamer"), id: "ses_named" }, named) && !isExternalSession(rec(undefined, "magic-context-dream-x", "dreamer"), named) && !isExternalSession(rec(null, "magic-context-dream-x", "dreamer"), named) && !isExternalSession(rec(R, "Audit quota price math E", "explore"), named) && !isExternalSession(rec(R, "Audit", "general"), named) && !isExternalSession(undefined, named) && !isExternalSession({ id: "ses_x" }, named))
  ok("E1 a task call's child is found in its parent's tuples", namedChildren([["m", 1, 5, "assistant", 1, null, [["call_1", "ses_named"], ["call_2", "ses_other"]]], ["u", 0, 5, "user", 0, "p"]]).has("ses_named") && namedChildren([["m", 1, 5, "assistant", 1]]).size === 0)
}

{
  // one pass: a named child, a Magic Context child and an unnamed explore
  // child (one a reverted turn left behind) sit on one share
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const A = "ses_kid_named"
  const X = "ses_mc_dream"
  const O = "ses_orphan"
  const T = "ses_mc_toplevel"
  const call = { type: "tool", id: "call_1", name: "task", state: { status: "completed", input: { agent: "explore" }, metadata: { sessionID: A } } }
  const rootMsg = { ...msg(R, 1), data: { ...msg(R, 1).data, type: "assistant", content: [call] } }
  live = (await sync(s, live, [rootMsg, msg(A, 1), msg(A, 2), msg(X, 1), msg(X, 2), msg(X, 3), msg(O, 1), msg(T, 1)], 1, { force: true })).live
  const skRow = (type, sid, data) => ({ r: 1, i: { type, sessionID: sid, data } })
  await s.put("i:session/" + R, skRow("session", R, { id: R, title: "root", agent: "build" }))
  await s.put("i:session/" + A, skRow("session", A, { id: A, parentID: R, title: "Audit A", agent: "explore" }))
  await s.put("i:model/" + A, skRow("model", A, { id: "m" }))
  await s.put("i:session/" + X, skRow("session", X, { id: X, parentID: R, title: "magic-context-dream-verify", agent: "dreamer-memory-mapper" }))
  await s.put("i:model/" + X, skRow("model", X, { id: "m" }))
  await s.put("i:session_diff/" + X, skRow("session_diff", X, {}))
  await s.put("i:tools/" + X + "/abc", skRow("tools", X, { id: "abc" }))
  await s.put("i:session/" + O, skRow("session", O, { id: O, parentID: R, title: "Audit quota price math E", agent: "explore" }))
  await s.put("i:session/" + T, skRow("session", T, { id: T, title: "magic-context-dream-x", agent: "dreamer" }))
  await s.put("meta", { sessionID: R, secret: "s", summaries: { [R]: { title: "root" }, [A]: { title: "Audit A" }, [X]: { title: "magic-context-dream-verify" } }, private: { [A]: { dir: "/a" }, [X]: { dir: "/x" } } })
  const before = (await sessionIndex(s, live, X)).tuples.length
  const io = ioOf(s)
  const work = forkLive(live)
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, io, newBudget()))
  ok("E2 one pass drops the Magic Context child alone and marks the share", r.dropped.length === 1 && r.dropped[0] === X && r.marked === true && work.pruned === PRUNE_VERSION, `${JSON.stringify(r)}`)
  ok("E2 its frozen row, bucket, session, model, diff and tools rows are deleted, and the control row lost its entries", before === 3 && r.rows === 7 && ![segKey(X, 1), ixKey(X, 0), "i:session/" + X, "i:model/" + X, "i:session_diff/" + X, "i:tools/" + X + "/abc"].some((k) => s.map.has(k)), `${r.rows} rows`)
  ok("E2 nothing of it stays on the content row", work.rows[X] === undefined && work.ix[X] === undefined && work.open?.[X] === undefined && Object.keys(work.winTuples).every((sid) => sid !== X) && Object.values(work.winMeta).every((m) => m[0] !== X) && work.dropped[X] === 1 && work.epoch !== live.epoch)
  ok("E2 no read finds it any more: its page is empty, a delta and a whole render hold none of it, and the share is smaller", (await sessionIndex(s, work, X)).tuples.length === 0 && !(await deltaSince(s, work, 0)).some((i) => i.sessionID === X) && !(await fullMessages(s, work)).items.some((i) => i.sessionID === X) && (await fullMessages(s, work)).items.length === 5 && storedBytes(work) < storedBytes(live), `${(await fullMessages(s, work)).items.length} messages left`)
  const meta = s.map.get("meta")
  ok("E2 the control row keeps every other session's summary and facts", meta.summaries[X] === undefined && meta.private[X] === undefined && Object.keys(meta.summaries).sort().join() === [R, A].sort().join() && meta.private[A]?.dir === "/a" && meta.secret === "s")
  const a = await sessionIndex(s, work, A)
  const rootIdx = await sessionIndex(s, work, R)
  ok("E2 the named child is whole: 2 messages behind its session item", a.tuples.length === 2 && (await bodiesFor(s, work, A, a.tuples, a)).items.length === 2 && s.map.has("i:session/" + A) && s.map.has("i:model/" + A))
  ok("E2 the unnamed explore child stays too: the rule is the tool's kind, not the missing link", (await sessionIndex(s, work, O)).tuples.length === 1 && s.map.has("i:session/" + O) && work.dropped[O] === undefined)
  ok("E2 the tool's own name without a parent is a session of its own right", (await sessionIndex(s, work, T)).tuples.length === 1 && s.map.has("i:session/" + T) && work.dropped[T] === undefined)
  ok("E2 the root keeps its message and the call that names the child", rootIdx.tuples.length === 1 && rootIdx.tuples[0][6]?.[0]?.[1] === A && s.map.has("i:session/" + R))
  const io2 = ioOf(s)
  const again = await s.transaction(async (tx) => pruneSessions(tx, forkLive(work), io2, newBudget()))
  ok("E2 a second pass writes nothing", again.rows === 0 && again.dropped.length === 0 && again.marked === false && io2.rows === 0)
}

{
  // the attach pass leaves no trace on a share with nothing to drop: the
  // next write marks it, riding on a row it writes anyway
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1)], 1, { force: true })).live
  await s.put("i:session/" + R, { r: 1, i: { type: "session", sessionID: R, data: { id: R, title: "root" } } })
  const ops = s.ops
  const io = ioOf(s)
  const work = forkLive(live)
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, io, newBudget(), { mark: false }))
  ok("E3 an attach pass with nothing to drop writes nothing and marks nothing", r.rows === 0 && r.marked === false && work.pruned === undefined && s.ops === ops)
  const r2 = await s.transaction(async (tx) => pruneSessions(tx, forkLive(live), io, newBudget()))
  ok("E3 a write's pass marks it and writes nothing itself", r2.marked === true && r2.rows === 0 && forkLive(live).pruned === undefined)
}

{
  // the frame's own session record: a plugin older than the rule sends
  // the external session again, session item and messages in one frame
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  live = (await sync(s, live, [msg(R, 1)], 1, { force: true })).live
  await s.put("i:session/" + R, { r: 1, i: { type: "session", sessionID: R, data: { id: R, title: "root" } } })
  const X = "ses_mc_dream"
  const dream = { id: X, parentID: R, title: "magic-context-dream-curate", agent: "dreamer" }
  const io = ioOf(s)
  const work = forkLive(live)
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, io, newBudget(), { pending: [dream] }))
  ok("E3b the frame's external session record is dropped at once: nothing to delete, remembered, the share marked", r.dropped.join() === X && r.rows === 0 && r.marked === true && work.dropped[X] === 1 && work.pruned === PRUNE_VERSION)
  const io2 = ioOf(s)
  const work2 = forkLive(work)
  const again = await s.transaction(async (tx) => pruneSessions(tx, work2, io2, newBudget(), { pending: [dream, { ...dream, id: "ses_mc_dream_2" }] }))
  ok("E3b on a marked share the frame's record still counts: the known one is left alone, a new one is dropped, no row written", again.dropped.join() === "ses_mc_dream_2" && again.rows === 0 && again.marked === false && work2.dropped[X] === 1)
  const io3 = ioOf(s)
  const work3 = forkLive(work2)
  const none = await s.transaction(async (tx) => pruneSessions(tx, work3, io3, newBudget(), { pending: [{ id: "ses_real", parentID: R, title: "Audit quota", agent: "explore" }, dream] }))
  ok("E3b a task call's child in a frame is never touched, and a frame without an external record costs nothing", none.dropped.length === 0 && io3.rows === 0 && work3.dropped.ses_real === undefined)
  // the named check reads the parent's index: a call naming a session of the tool's kind keeps it
  const call = { type: "tool", id: "call_9", name: "task", state: { status: "completed", metadata: { sessionID: "ses_mc_named" } } }
  const s2 = new Fake()
  let live2 = newLive({ rev: 0, status: "live" })
  live2 = (await sync(s2, live2, [{ ...msg(R, 1), data: { ...msg(R, 1).data, type: "assistant", content: [call] } }], 1, { force: true })).live
  const work4 = forkLive(live2)
  const r4 = await s2.transaction(async (tx) => pruneSessions(tx, work4, ioOf(s2), newBudget(), { pending: [{ ...dream, id: "ses_mc_named" }] }))
  ok("E3b ...and a session a call names is kept whatever its title", r4.dropped.length === 0 && r4.marked === true)
  // a Magic Context session shared on purpose is the share's own session
  const s3 = new Fake()
  let live3 = newLive({ rev: 0, status: "live", sessionID: X })
  live3 = (await sync(s3, live3, [msg(X, 1)], 1, { force: true })).live
  await s3.put("i:session/" + X, { r: 1, i: { type: "session", sessionID: X, data: { ...dream } } })
  const work5 = forkLive(live3)
  const r5 = await s3.transaction(async (tx) => pruneSessions(tx, work5, ioOf(s3), newBudget(), { root: X }))
  ok("E3b the share's own session is never a candidate, whatever its title", r5.dropped.length === 0 && r5.rows === 0 && work5.dropped === undefined && r5.marked === true)
  // a task call and the child it spawned arrive in ONE frame, and the
  // child is of the tool's kind (the model asked for the historian
  // agent): the call is not stored yet when the prune runs, so the
  // frame's own calls are handed in; without them the child is lost
  const K = "ses_mc_by_call"
  const kindRecord = { id: K, parentID: R, title: "magic-context-compartment", agent: "historian" }
  const s4 = new Fake()
  const w6 = forkLive(newLive({ rev: 0, status: "live", sessionID: R }))
  const lost = await s4.transaction(async (tx) => pruneSessions(tx, w6, ioOf(s4), newBudget(), { pending: [kindRecord], root: R }))
  ok("E3c handed the frame's records alone, the prune cannot know a call of the same frame names the child (what the caller must pass)", lost.dropped.join() === K && w6.dropped[K] === 1)
  const w7 = forkLive(newLive({ rev: 0, status: "live", sessionID: R }))
  const kept = await s4.transaction(async (tx) => pruneSessions(tx, w7, ioOf(s4), newBudget(), { pending: [kindRecord], root: R, named: new Map([[R, new Set([K])]]) }))
  ok("E3c with the frame's calls the child is kept and the share is marked", kept.dropped.length === 0 && kept.rows === 0 && kept.marked === true && w7.dropped === undefined)
  // on a marked share a record that survives costs no deferred step
  const b7 = newBudget()
  await s4.transaction(async (tx) => pruneSessions(tx, forkLive(w7), ioOf(s4), b7, { pending: [kindRecord], root: R, named: new Map([[R, new Set([K])]]) }))
  ok("E3c a surviving record on a marked share leaves nothing deferred", b7.deferred === false)
  // the frame's calls count for their own session only: a call made in
  // one session does not vouch for a child of another
  const w8 = forkLive(newLive({ rev: 0, status: "live", sessionID: R }))
  const other = await s4.transaction(async (tx) => pruneSessions(tx, w8, ioOf(s4), newBudget(), { pending: [kindRecord], root: R, named: new Map([["ses_someone_else", new Set([K])]]) }))
  ok("E3c a call of another session's message does not vouch for the child", other.dropped.join() === K)
}

{
  // a share older than the call stamp: no index names the child, its
  // first prompt carries the plugin's back-link stamp instead (the
  // viewer's fallback for such shares)
  const s = new Fake()
  const X = "ses_mc_old"
  let live = newLive({ rev: 0, status: "live" })
  const linked = { ...msg(X, 2), data: { ...msg(X, 2).data, metadata: { toolCallID: "call_1" } } }
  live = (await sync(s, live, [msg(X, 1), linked], 1, { force: true })).live
  await s.put("i:session/" + X, { r: 1, i: { type: "session", sessionID: X, data: { id: X, parentID: R, title: "magic-context-compartment", agent: "historian" } } })
  const reads = s.rowReads
  const work = forkLive(live)
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, ioOf(s), newBudget()))
  ok("E3d a session of the tool's kind whose stored first prompt carries the back-link stamp is kept (one frozen row read for it)", r.dropped.length === 0 && r.rows === 0 && work.dropped === undefined && s.rowReads === reads + 1, `${s.rowReads - reads} frozen rows read`)
  const Y = "ses_mc_old_plain"
  const w9 = forkLive(live)
  const plain = await s.transaction(async (tx) => pruneSessions(tx, w9, ioOf(s), newBudget(), { pending: [{ id: Y, parentID: R, title: "magic-context-compartment", agent: "historian" }], linked: new Set([Y]) }))
  ok("E3d ...and one whose prompt the frame itself carries with the stamp is kept too", plain.dropped.length === 0 && plain.marked === true, JSON.stringify(plain))
  const w10 = forkLive(live)
  const none = await s.transaction(async (tx) => pruneSessions(tx, w10, ioOf(s), newBudget(), { pending: [{ id: Y, parentID: R, title: "magic-context-compartment", agent: "historian" }] }))
  ok("E3d without any stamp the same record is dropped", none.dropped.join() === Y)
  // the read is bounded: a stamp beyond the first 64 prompts is not seen
  const s5 = new Fake()
  let live5 = newLive({ rev: 0, status: "live" })
  const L = "ses_mc_long"
  const many = Array.from({ length: 130 }, (_, i) => msg(L, i + 1))
  many[129] = { ...many[129], data: { ...many[129].data, metadata: { toolCallID: "call_late" } } }
  live5 = (await sync(s5, live5, many, 1, { force: true })).live
  await s5.put("i:session/" + L, { r: 1, i: { type: "session", sessionID: L, data: { id: L, parentID: R, title: "magic-context-dream-verify", agent: "dreamer" } } })
  const w11 = forkLive(live5)
  const late = await s5.transaction(async (tx) => pruneSessions(tx, w11, ioOf(s5), newBudget()))
  ok("E3d a stamp on the 65th prompt or later is not looked for (the read stays bounded)", late.dropped.join() === L, JSON.stringify(late))
}

{
  // a dropped session takes the children of the tool's kind with it,
  // whatever it called: a dreamer that itself ran a task call
  const s = new Fake()
  const X = "ses_mc_parent"
  const K = "ses_mc_grandchild"
  const live = forkLive(newLive({ rev: 0, status: "live", sessionID: R }))
  const dream = { id: X, parentID: R, title: "magic-context-dream-verify", agent: "dreamer" }
  const kindChild = { id: K, parentID: X, title: "magic-context-compartment", agent: "historian" }
  const work = forkLive(live)
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, ioOf(s), newBudget(), { pending: [dream, kindChild], root: R, named: new Map([[X, new Set([K])]]) }))
  ok("E3e a dropped session takes its kind children with it, even ones its own task call spawned", r.dropped.sort().join() === [X, K].sort().join() && work.dropped[X] === 1 && work.dropped[K] === 1, JSON.stringify(r))
  const real = { id: K, parentID: X, title: "Audit quota price math", agent: "explore" }
  const work2 = forkLive(live)
  const r2 = await s.transaction(async (tx) => pruneSessions(tx, work2, ioOf(s), newBudget(), { pending: [dream, real], root: R, named: new Map([[X, new Set([K])]]) }))
  ok("E3e a child of another kind is no candidate at all, whatever its parent", r2.dropped.join() === X && work2.dropped[K] === undefined, JSON.stringify(r2))
}

{
  // what takes a remembered session back: a call of its own parent only
  const s = new Fake()
  const K = "ses_mc_taken"
  const live = forkLive(newLive({ rev: 0, status: "live", sessionID: R }))
  live.dropped = { [K]: 1, ses_mc_other: 1 }
  const record = { id: K, parentID: R, title: "magic-context-compartment", agent: "historian" }
  const w1 = forkLive(live)
  const a = await s.transaction(async (tx) => takeBackSessions(tx, w1, new Map([["ses_other_session", new Set([K])]]), new Set(), [record]))
  ok("E3f a call of a session that is not the child's parent takes nothing back", a.length === 0 && w1.dropped[K] === 1)
  const w2 = forkLive(live)
  const b = await s.transaction(async (tx) => takeBackSessions(tx, w2, new Map([[R, new Set([K])]]), new Set(), [record]))
  ok("E3f a call of its parent does, by the frame's record", b.join() === K && w2.dropped[K] === undefined && w2.dropped.ses_mc_other === 1)
  await s.put("i:session/" + K, { r: 1, i: { type: "session", sessionID: K, data: record } })
  const w3 = forkLive(live)
  const c2 = await s.transaction(async (tx) => takeBackSessions(tx, w3, new Map([[R, new Set([K])]]), new Set(), []))
  ok("E3f ...or by the stored record when the frame carries none", c2.join() === K && w3.dropped[K] === undefined)
  const w4 = forkLive(live)
  const d = await s.transaction(async (tx) => takeBackSessions(tx, w4, new Map([["ses_mc_other", new Set([K])]]), new Set(), [record]))
  ok("E3f a call made by a dropped session says nothing", d.length === 0 && w4.dropped[K] === 1)
  const w5 = forkLive(live)
  const e = await s.transaction(async (tx) => takeBackSessions(tx, w5, new Map(), new Set([K, "ses_never_dropped"]), []))
  ok("E3f a prompt of its own with the back-link stamp takes it back", e.join() === K && w5.dropped[K] === undefined)
  // the usual way back: the record arrives in a later frame than the
  // call that stayed behind (stored), or the call is in this one
  const s2 = new Fake()
  let live2 = newLive({ rev: 0, status: "live", sessionID: R })
  const call = { type: "tool", id: "call_1", name: "task", state: { status: "completed", metadata: { sessionID: K } } }
  live2 = (await sync(s2, live2, [{ ...msg(R, 1), data: { ...msg(R, 1).data, type: "assistant", content: [call] } }], 1, { force: true })).live
  live2.dropped = { [K]: 1 }
  const w6 = forkLive(live2)
  const f = await s2.transaction(async (tx) => takeBackSessions(tx, w6, new Map(), new Set(), [record]))
  ok("E3f the record of a remembered session comes back when a stored call of its parent names it", f.join() === K && w6.dropped[K] === undefined)
  const w7 = forkLive(live2)
  live2.dropped = { [K]: 1, [R]: 1 }
  const w7b = forkLive(live2)
  const g = await s2.transaction(async (tx) => takeBackSessions(tx, w7b, new Map([[R, new Set([K])]]), new Set([K]), [record]))
  ok("E3f ...never while its parent is dropped too, call or stamp notwithstanding", g.length === 0 && w7b.dropped[K] === 1)
  void w7
}

{
  // what a dropped session leaves behind beside its rows: the media
  // references of its sealed messages and legacy v1 part rows
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const X = "ses_mc_dream"
  live = (await sync(s, live, [msg(X, 1), msg(X, 2)], 1, { force: true })).live
  live.mrefs = { msg_ses_mc_dream_1: ["a".repeat(64)], msg_ses_root_1: ["b".repeat(64)] }
  live.mrefsBuilt = true
  await s.put("i:part/msg_" + X + "_1/p1", { r: 1, i: { type: "part" } })
  await s.put("i:part/msg_ses_root_1/p1", { r: 1, i: { type: "part" } })
  await s.put("i:session/" + X, { r: 1, i: { type: "session", sessionID: X, data: { id: X, parentID: R, title: "magic-context-dream-verify", agent: "dreamer" } } })
  const work = forkLive(live)
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, ioOf(s), newBudget()))
  ok("E4b its sealed messages' media references go, so their payloads can be swept; every other message's stay", work.mrefs.msg_ses_mc_dream_1 === undefined && same(work.mrefs.msg_ses_root_1, ["b".repeat(64)]) && work.mrefsBuilt === true, JSON.stringify(Object.keys(work.mrefs)))
  ok("E4b and legacy part rows of its messages go with them (the root's stay): frozen row, bucket, session item, part row", !s.map.has("i:part/msg_" + X + "_1/p1") && s.map.has("i:part/msg_ses_root_1/p1") && r.rows === 4, `${r.rows} rows`)
}

{
  // a dropped session leaves unsealed work behind as well: its window
  // entries and open row go with it, and a message of it that also sits
  // in a frozen row is gone from there
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const X = "ses_mc_dream"
  live = (await sync(s, live, [msg(X, 1), msg(X, 2)], 1, { force: true })).live
  live = (await sync(s, live, [msg(X, 2, "changed"), msg(X, 3, prose(7, 300_000))], 2)).live
  ok("E4 before the pass the session has a sealed row and an open row", live.rows[X].length === 1 && live.open[X].bytes > 0 && Object.keys(live.winMeta).length === 2)
  await s.put("i:session/" + X, { r: 1, i: { type: "session", sessionID: X, data: { id: X, parentID: R, title: "magic-context-dream-verify", agent: "dreamer" } } })
  const io = ioOf(s)
  const work = forkLive(live)
  const reads = s.rowReads
  const r = await s.transaction(async (tx) => pruneSessions(tx, work, io, newBudget()))
  ok("E4 the pass deletes without loading a frozen row", s.rowReads === reads && r.rows === 3, `${s.rowReads - reads} frozen rows read, ${r.rows} rows`)
  ok("E4 and leaves neither window entry, open row, hash nor tuple", Object.keys(live.winMeta).length === 2 && Object.keys(work.winMeta).length === 0 && work.open[X] === undefined && work.winTuples[X] === undefined && windowBytes(work) < 200 && !s.map.has(segKey(X, 1)) && !s.map.has(ixKey(X, 0)))
}

{
  // more external sessions than one transaction may drop: bounded steps
  const s = new Fake()
  let live = newLive({ rev: 0, status: "live" })
  const kids = Array.from({ length: BLOCK_BUDGET * 2 + 8 }, (_, i) => `ses_mc_${i}`)
  for (const sid of kids) {
    live = (await sync(s, live, [msg(sid, 1), msg(sid, 2)], 1, { force: true })).live
    await s.put("i:session/" + sid, { r: 1, i: { type: "session", sessionID: sid, data: { id: sid, parentID: R, title: "magic-context-dream-verify", agent: "dreamer" } } })
    await s.put("i:model/" + sid, { r: 1, i: { type: "model", sessionID: sid, data: { id: "m" } } })
  }
  await s.put("i:session/" + R, { r: 1, i: { type: "session", sessionID: R, data: { id: R, title: "root" } } })
  let steps = 0
  let rows = 0
  let more = true
  let last
  while (more && steps < 10) {
    last = await s.transaction(async (tx) => {
      const io = ioOf(tx)
      const work = forkLive(live)
      const b = newBudget()
      const r = await pruneSessions(tx, work, io, b, { mark: steps > 0 })
      if (io.rows) {
        await io.put("live", work)
        live = work
      }
      return { ...r, more: b.deferred }
    })
    rows += last.rows
    steps++
    more = last.more
  }
  ok("E5 every step drops at most a block budget of sessions and the steps finish the rest", steps === 3 && last.more === false && Object.keys(live.dropped).length === kids.length && kids.every((sid) => !s.map.has("i:session/" + sid) && !s.map.has("i:model/" + sid) && !s.map.has(segKey(sid, 1)) && !s.map.has(ixKey(sid, 0))) && s.map.has("i:session/" + R) && live.pruned === PRUNE_VERSION && last.marked === true, `${steps} steps`)
  ok("E5 four rows a session (row, bucket, session, model)", rows === kids.length * 4 && Object.values(live.rows).flat().length === 0, `${rows} rows`)
}

console.log(`\n[store-tests] ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log("failures:")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
