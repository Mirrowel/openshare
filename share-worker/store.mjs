// Message storage, layout 3: one hot row per share, frozen rows, and
// index buckets. A persisted sync costs ONE row whatever it changes.
//
// Rows of a share (Cloudflare bills one row per key written, whatever
// its size; reads are fifty times cheaper than writes):
//
//   live             {rev, status, presence, governor, win, winMeta,
//                     winTuples, winDel, rows, nextRow, gc, ix, ixD,
//                     sv, wd, epoch}
//                     written once per sync, by the frame chain
//                     only, inside the sync's transaction. `sv` counts
//                     each session's index changes and `wd` the pending
//                     delete changes: the readers' index cache is keyed
//                     on them, so a sync invalidates exactly what it
//                     touched
//   m:<sid>:<n>      a frozen row: {n, rmax, items: {id: {r, i}}, h: {id:
//                     hash}}, listed on `live` as [n, rmax, bytes]. Never
//                     mutated once `live` points at it: a
//                     changed or deleted message rewrites its row under a
//                     NEW number (copy-on-write) and the old key is deleted
//                     in the same sync, so no body outlives its message
//   ix:<sid>:<b>     index bucket b of a session: {t: wire tuples, l: {id:
//                     rowNo}, d: {id: {r}} (delete markers, kept for the
//                     share's life), dmax}. At most IX_TUPLES tuples and
//                     IX_TUPLES markers, so no row grows with a long session
//   i:session/...    skeleton items, one key each, unchanged
//
// The window (`win`) holds every message changed since the share's hot
// row last sealed, each id once. When its serialized size passes
// WIN_BYTES the window seals per session: new messages go into fresh
// frozen rows, changed sealed ones rewrite theirs, the buckets are
// rewritten, and the window empties. Readers merge bucket tuples with
// window tuples (the window wins) and subtract deletes, so a seal never
// changes what a reader sees. A delete whose row a step could not
// rewrite yet is a pending marker (`winDel`) still naming that row; the
// message is gone for every reader from the moment the delete landed.
//
// Everything here runs inside the caller's `storage.transaction()`:
// a step either lands whole or not at all, and a replayed frame after a
// lost ack recomputes the same result (identical items are skipped by
// hash, a deleted id is final). A frame may need more than one step when
// it touches more frozen rows than BLOCK_BUDGET: what a step cannot
// finish stays recorded on the content row (a delete as a pending marker
// naming its row, a changed sealed message as a window entry), readers
// see the final state from the first step on, and the caller runs
// `drainDeferred` and `sealIfNeeded` again until nothing is deferred.

import { byCreated, indexApply, tupleOf, INDEX_SCHEMA } from "../tools/share-index.mjs"

export const LAYOUT = 3

/** Serialized window (bodies, hashes, tuples and pending delete markers)
 * that triggers a seal. */
export const WIN_BYTES = 2_000_000
/** A frozen row's body budget; one oversize item gets a row of its own. */
export const SEG_BYTES = 2_000_000
/** Tuples, and separately delete markers, per index bucket. */
export const IX_TUPLES = 4000
/** A bucket is also kept under this serialized size: a tuple carries a
 * prompt preview and a task-call list, so a count alone does not bound
 * the row a storage read has to hold. */
export const BUCKET_BYTES = 1_500_000
/** A working bucket's serialized size: measured once, then kept as tuples
 * and markers are added. It lives beside the bucket (never on it, so it
 * is never written to storage); a reader never calls this. */
const bucketSizes = new WeakMap()
const bucketBytes = (b) => {
  let n = bucketSizes.get(b)
  if (n === undefined) bucketSizes.set(b, (n = JSON.stringify(b).length))
  return n
}
const growBucket = (b, bytes) => bucketSizes.set(b, bucketBytes(b) + bytes)
/** The hot row's window is bounded by WIN_BYTES and its other maps grow
 * per session or per pending change, never per message: the store tests
 * assert a long session keeps it under this bound. */
export const LIVE_MAX_BYTES = 6_000_000

/** Keys per storage call (the store's bulk get and delete cap). */
export const KEY_BATCH = 128

/** Frozen rows one transaction may rewrite or drop from (`applyMessages`,
 * `sealIfNeeded`, `drainDeferred`). A transaction holds the whole object
 * while it runs and the object dies near 128 MB of writes in one commit
 * (measured: 60 rows of 2 MB pass, 70 die), so a frame that touches more
 * rows leaves the rest recorded on the content row and the worker's next
 * step finishes it. */
export const BLOCK_BUDGET = 16

/** A transaction's block budget: `left` rows may still be rewritten,
 * `deferred` is set when work was left for a later step. */
export function newBudget() {
  return { left: BLOCK_BUDGET, deferred: false }
}

/** Readers' parsed-index cache: at most this many sessions, this many
 * tuples in all, before everything is dropped and rebuilt on demand. */
export const INDEX_CACHE_SESSIONS = 4000
export const INDEX_CACHE_TUPLES = 100_000

export const ixKey = (sid, b) => `ix:${sid}:${b}`
export const segKey = (sid, n) => `m:${sid}:${n}`
const LEGACY_MSG = "i:message/"

/** A fresh hot row for a new share (or a migration). `epoch` identifies
 * one share's content row for the readers' index cache: a share removed
 * and created again under the same id gets a new one, so nothing cached
 * for the old row can be reused. */
export function newLive(hot) {
  return {
    v: LAYOUT,
    layout: LAYOUT,
    ...hot,
    win: {},
    winMeta: {},
    winTuples: {},
    winDel: {},
    rows: {},
    nextRow: {},
    gc: [],
    ix: {},
    ixD: {},
    sv: {},
    wd: 0,
    epoch: crypto.randomUUID(),
  }
}

/** A working copy of a hot row: the maps a frame may change are copied
 * (one level), so a rolled-back transaction leaves the instance's cached
 * row untouched. A row written before the cache existed gets its epoch
 * here, so its next real write makes it cacheable. */
export function forkLive(live) {
  return {
    ...live,
    win: { ...live.win },
    winMeta: { ...live.winMeta },
    winTuples: { ...live.winTuples },
    winDel: { ...live.winDel },
    rows: { ...live.rows },
    nextRow: { ...live.nextRow },
    gc: [...live.gc],
    ix: { ...live.ix },
    ixD: { ...live.ixD },
    sv: { ...live.sv },
    epoch: live.epoch ?? crypto.randomUUID(),
  }
}

const versionOf = (live, sid) => (Object.hasOwn(live.sv ?? {}, sid) ? live.sv[sid] : 0)

/** A session's index changed (buckets, window tuples or its pending
 * deletes): every reader's cached copy is keyed on this number. */
const bump = (live, sid) => {
  live.sv ??= {}
  live.sv[sid] = versionOf(live, sid) + 1
}

/** An empty index cache for one ShareDO instance. Entries are keyed by
 * the content row's epoch and hold the per-session version and the
 * pending-delete counter they were built under, so a copy can only be
 * reused against the row state it was built from. */
export function newIndexCache() {
  return { entries: new Map(), tuples: 0 }
}

const encoder = new TextEncoder()

/** Content hash of an item's stored JSON: the first 128 bits of SHA-256,
 * enough that a changed message is never mistaken for the stored one. */
export async function hashJson(json) {
  const buf = await crypto.subtle.digest("SHA-256", encoder.encode(json))
  return [...new Uint8Array(buf).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Multi-key get in store-sized batches. Returns a Map. */
export async function getMany(storage, keys) {
  const out = new Map()
  for (let i = 0; i < keys.length; i += KEY_BATCH) {
    for (const [k, v] of await storage.get(keys.slice(i, i + KEY_BATCH))) out.set(k, v)
  }
  return out
}

/** A row-counting view of a transaction's storage: the governor's count
 * is the writes, whatever their size. Deletes go to the store in batches
 * of KEY_BATCH keys (its bulk-delete cap), counted per key. */
export function countingIo(tx) {
  const io = {
    rows: 0,
    put: async (k, v) => {
      io.rows++
      await tx.put(k, v)
    },
    delete: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys]
      io.rows += list.length
      for (let i = 0; i < list.length; i += KEY_BATCH) await tx.delete(list.slice(i, i + KEY_BATCH))
    },
  }
  return io
}

/** Every row under a prefix, in bounded pages: `onPage(page)` sees one
 * page of entries at a time and the page is released before the next is
 * read, so peak memory is one page whatever the prefix holds. Works on
 * the SQLite-backed store (limit + startAfter) and on the older
 * cursor-paged one. */
export async function scan(storage, prefix, onPage) {
  let after
  for (;;) {
    const page = await storage.list({ prefix, limit: KEY_BATCH, ...(after !== undefined ? { startAfter: after } : {}) })
    if (page.size === 0) return
    onPage(page)
    const complete = page.listComplete ?? page.list_complete
    if (complete === true || page.size < KEY_BATCH) return
    after = [...page.keys()].at(-1)
  }
}

/** Every key under a prefix, in bounded pages. */
export async function listKeys(storage, prefix) {
  const out = []
  await scan(storage, prefix, (page) => {
    for (const k of page.keys()) out.push(k)
  })
  return out
}

const rowItem = (v) => (v && typeof v === "object" && v.i !== undefined && (v.r !== undefined || v.d === 1) ? v.i : v)
const sessionOf = (it) => it?.sessionID ?? it?.data?.sessionID ?? ""
const tomb = (id, sid) => ({ type: "message", sessionID: sid, data: { id }, del: true })
const rmaxOf = (items) => {
  let m = 0
  for (const w of Object.values(items)) if (w.r > m) m = w.r
  return m
}
const rowsOf = (live, sid) => live.rows[sid]
const setRows = (live, sid, list) => {
  live.rows[sid] = list
}
const allocRow = (live, sid) => {
  const n = (live.nextRow[sid] ?? 0) + 1
  live.nextRow[sid] = n
  return n
}
/** Pending deletes whose body still waits in a session's frozen row. */
const pendingOn = (live, sid, n) => Object.keys(live.winDel).filter((id) => live.winDel[id].sid === sid && live.winDel[id].n === n)

/** A bucket's locator for a sealed message is `[frozen row, content
 * hash]`, so a re-sent message is compared without reading its row. Rows
 * written before the hash rode along hold the bare row number. */
const locRow = (v) => (Array.isArray(v) ? v[0] : v)
const locHash = (v) => (Array.isArray(v) ? v[1] : undefined)
const locOf = (n, h) => (h === undefined ? n : [n, h])

/** Rewrite one frozen row without some of its messages: under a new
 * number when anything remains (every id it keeps is repointed), gone
 * when nothing does. The old key goes to the garbage list. A delete that
 * was left waiting for this row leaves with it, so no rewrite ever
 * carries a deleted body forward. Returns the buckets it repointed (the
 * caller marks them dirty). `idx` is the session's working-copy index. */
async function dropFromRow(storage, live, sid, idx, n, ids, io) {
  const row = (await storage.get(segKey(sid, n))) ?? { n, rmax: 0, items: {}, h: {} }
  const gone = new Set(ids)
  for (const id of pendingOn(live, sid, n)) {
    gone.add(id)
    delete live.winDel[id].n
  }
  for (const id of gone) {
    delete row.items[id]
    delete row.h[id]
  }
  const kept = Object.keys(row.items)
  setRows(live, sid, [...(rowsOf(live, sid) ?? [])])
  live.gc.push(segKey(sid, n))
  const touched = new Set()
  if (!kept.length) {
    setRows(live, sid, rowsOf(live, sid).filter((e) => e[0] !== n))
    return touched
  }
  const nn = allocRow(live, sid)
  const bytes = JSON.stringify(row.items).length
  const rmax = rmaxOf(row.items)
  await io.put(segKey(sid, nn), { n: nn, rmax, items: row.items, h: row.h })
  setRows(live, sid, rowsOf(live, sid).map((e) => (e[0] === n ? [nn, rmax, bytes] : e)))
  // the frame's locator cache follows, for the ids the row still holds
  // that are not in the window (a window entry keeps its -1)
  for (const keptId of kept) {
    const b = idx.buckets.find((x) => keptId in x.l)
    if (b) {
      // a bare row number becomes a pair here: the bucket grows by the hash
      if (!Array.isArray(b.l[keptId])) growBucket(b, 80)
      b.l[keptId] = locOf(nn, row.h[keptId])
      touched.add(b)
    }
    if (!live.win[keptId]) idx.loc.set(keptId, nn)
  }
  return touched
}

/** A session's sealed state plus the window on top: `tuples` in display
 * order (wire shape), `loc` the frozen row of every live id (-1 = in the
 * window), `hashes` the stored content hash of a sealed id where its row
 * carries one, `dead` the delete markers, `buckets` the raw rows (working
 * copies: callers may edit them). A deleted id is final: an id with a
 * marker is absent even if some row still lists it.
 *
 * `cache` is for READERS: a copy built from the same content-row state
 * is returned without a storage read (its `tuples` are frozen; it
 * carries no `buckets`). Its `loc`, `hashes` and `dead` maps are shared
 * by every reader of that copy and must stay read-only. Writers pass
 * none and always get working copies. */
export async function sessionIndex(storage, live, sid, cache) {
  const key = live.epoch ? `${live.epoch}|${sid}` : ""
  const hit = key && cache?.entries.get(key)
  if (hit && hit.sv === versionOf(live, sid) && hit.wd === live.wd) return hit.read
  // session-keyed maps are plain objects: only own properties are data
  const own = (m, k) => (Object.hasOwn(m, k) ? m[k] : undefined)
  const n = own(live.ix, sid) ?? 0
  const keys = []
  for (let b = 0; b < n; b++) keys.push(ixKey(sid, b))
  const got = await getMany(storage, keys)
  const buckets = keys.map((k) => got.get(k) ?? { t: [], l: {}, d: {}, dmax: 0 })
  const byId = new Map()
  const loc = new Map()
  const hashes = new Map() // sealed id -> content hash (rows that carry one)
  const dead = new Map()
  for (const b of buckets) for (const [id, m] of Object.entries(b.d)) dead.set(id, m.r)
  for (const b of buckets) {
    for (const t of b.t) if (!dead.has(t[0])) byId.set(t[0], t)
    for (const [id, v] of Object.entries(b.l)) {
      if (dead.has(id)) continue
      loc.set(id, locRow(v))
      if (locHash(v) !== undefined) hashes.set(id, locHash(v))
    }
  }
  for (const t of own(live.winTuples, sid) ?? []) {
    if (dead.has(t[0])) continue
    byId.set(t[0], t)
    loc.set(t[0], -1)
  }
  // a pending delete hides its id everywhere (a delete that named no
  // session is recorded under the share's root)
  for (const [id, m] of Object.entries(live.winDel)) {
    const here = byId.has(id) || loc.has(id)
    if (!here && m.sid !== sid) continue
    byId.delete(id)
    loc.delete(id)
    hashes.delete(id)
    dead.set(id, m.r)
  }
  const tuples = [...byId.values()].sort(byCreated)
  if (!key || !cache) return { tuples, loc, hashes, dead, buckets }
  cache.tuples = Math.max(0, cache.tuples - (hit?.n ?? 0))
  const read = { tuples: Object.freeze([...tuples]), loc, hashes, dead }
  cache.entries.set(key, { sv: versionOf(live, sid), wd: live.wd, n: tuples.length, read })
  cache.tuples += tuples.length
  if (cache.entries.size > INDEX_CACHE_SESSIONS || cache.tuples > INDEX_CACHE_TUPLES) {
    cache.entries.clear()
    cache.tuples = 0
  }
  return read
}

/** The window's serialized size (bodies, hashes, tuples and pending
 * delete markers). */
export function windowBytes(live) {
  return JSON.stringify(live.win).length + JSON.stringify(live.winMeta).length + JSON.stringify(live.winTuples).length + JSON.stringify(live.winDel).length
}

/** Message bytes of the share: sealed plus window (what the
 * single-response ceiling is checked against). */
export function messageBytes(live) {
  let w = 0
  for (const e of Object.values(live.win)) w += JSON.stringify(e.i).length
  return w + frozenBytes(live)
}

/** Bytes the share's frozen rows hold (their bodies as stored). */
export function frozenBytes(live) {
  let s = 0
  for (const list of Object.values(live.rows)) for (const e of list) s += e[2] ?? 0
  return s
}

/**
 * Fold one frame's message ops into a working copy of the hot row.
 *
 * `ops` are collapsed per id (last arrival wins), each `{sid, id, item,
 * del, json}` with `item` already fitted and `json` its stored form.
 * Only a delete of a sealed message writes rows now (its body must not
 * outlive it, and each touched frozen row is rewritten once per frame);
 * everything else lands in the window for the seal. Past the budget's
 * rows a delete still hides its message at once (its bucket marker) and
 * stays on the content row as a pending marker naming the row, for
 * `drainDeferred`. `io` counts rows: `io.put(key, value)`,
 * `io.delete(keys)`. Returns the items a viewer must hear about (changed
 * bodies and tombstones) and the rows written.
 */
export async function applyMessages(storage, live, ops, rev, io, budget = newBudget()) {
  const changed = []
  const idxCache = new Map()
  const dirtyBuckets = new Map() // sid -> Set(bucket)
  const drops = new Map() // frozen row key -> {sid, n, ids: Set}
  const touched = new Set() // sessions whose index this frame changes
  const idxOf = async (sid) => {
    if (!idxCache.has(sid)) idxCache.set(sid, await sessionIndex(storage, live, sid))
    return idxCache.get(sid)
  }
  const mark = (sid, b) => {
    if (!dirtyBuckets.has(sid)) dirtyBuckets.set(sid, new Set())
    dirtyBuckets.get(sid).add(b)
  }
  for (const op of ops) {
    // a delete may arrive without its session: the window knows where the
    // message lives
    const sid = op.del && live.winMeta[op.id] ? live.winMeta[op.id][0] : op.sid
    touched.add(sid)
    const idx = await idxOf(sid)
    if (op.del) {
      if (live.winDel[op.id] || idx.dead.has(op.id)) continue
      // the same id may sit in the window AND in a frozen row (it changed
      // since its row was written): both copies must go, or the next seal
      // would surface the sealed one again
      if (live.win[op.id]) {
        delete live.win[op.id]
        delete live.winMeta[op.id]
        live.winTuples[sid] = (live.winTuples[sid] ?? []).filter((t) => t[0] !== op.id)
      }
      const b = idx.buckets.find((x) => op.id in x.l)
      if (b) {
        const n = locRow(b.l[op.id])
        delete b.l[op.id]
        b.t = b.t.filter((t) => t[0] !== op.id)
        growBucket(b, 48)
        b.d[op.id] = { r: rev }
        b.dmax = Math.max(b.dmax ?? 0, rev)
        mark(sid, b)
        const k = segKey(sid, n)
        let d = drops.get(k)
        // past this step's block budget the body waits: the marker hides
        // the message at once, and a later step rewrites the row
        if (d || drops.size < budget.left) {
          if (!d) drops.set(k, (d = { sid, n, ids: new Set() }))
          d.ids.add(op.id)
        } else {
          live.winDel[op.id] = { r: rev, sid, n }
          live.wd = (live.wd ?? 0) + 1
          budget.deferred = true
        }
      } else {
        live.winDel[op.id] = { r: rev, sid }
        live.wd = (live.wd ?? 0) + 1
      }
      idx.loc.delete(op.id)
      idx.hashes.delete(op.id)
      idx.dead.set(op.id, rev)
      changed.push(op.item)
      continue
    }
    // upsert: a deleted id is final (pending or sealed); an identical
    // body is not a write
    if (live.winDel[op.id] || idx.dead.has(op.id)) continue
    if (live.winMeta[op.id]?.[1] === op.h) continue
    const n = idx.loc.get(op.id)
    if (n !== undefined && n >= 0) {
      const sealed = idx.hashes.get(op.id)
      if (sealed !== undefined ? sealed === op.h : (await storage.get(segKey(sid, n)))?.h[op.id] === op.h) continue
    }
    live.win[op.id] = { r: rev, i: op.item }
    live.winMeta[op.id] = [sid, op.h]
    live.winTuples[sid] = [...(live.winTuples[sid] ?? [])]
    indexApply(live.winTuples[sid], op.item, false, op.json.length)
    changed.push(op.item)
  }
  // every frozen row this step removes messages from is rewritten once
  for (const d of drops.values()) {
    for (const b of await dropFromRow(storage, live, d.sid, idxCache.get(d.sid), d.n, d.ids, io)) mark(d.sid, b)
  }
  // the rows this frame rewrote come off the transaction's budget, which
  // the seal that follows it shares
  budget.left = Math.max(0, budget.left - drops.size)
  let rows = 0
  for (const [sid, set] of dirtyBuckets) {
    for (const b of set) {
      await io.put(ixKey(sid, idxCache.get(sid).buckets.indexOf(b)), b)
      rows++
    }
    live.ix[sid] = idxCache.get(sid).buckets.length
    live.ixD[sid] = idxCache.get(sid).buckets.map((b) => b.dmax ?? 0)
  }
  for (const sid of dirtyBuckets.keys()) touched.add(sid)
  for (const sid of touched) bump(live, sid)
  return { changed, rows }
}

/** Finish the deletes earlier steps could not: every pending marker that
 * still names its frozen row gets that row rewritten without the message,
 * whole rows, at most `budget.left` of them (the rest keep waiting and
 * set `budget.deferred`). The marker reached its bucket when the delete
 * landed, so readers saw the message gone from the start. Returns the
 * rows written. */
export async function drainDeferred(storage, live, io, budget = newBudget()) {
  const waiting = new Map() // sid -> Map(frozen row -> [ids])
  for (const [id, m] of Object.entries(live.winDel)) {
    if (m.n === undefined) continue
    if (!waiting.has(m.sid)) waiting.set(m.sid, new Map())
    const rows = waiting.get(m.sid)
    if (!rows.has(m.n)) rows.set(m.n, [])
    rows.get(m.n).push(id)
  }
  let rows = 0
  const indexes = new Map()
  const touched = new Map() // sid -> Set(bucket), written once below
  for (const [sid, list] of waiting) {
    for (const [n, ids] of [...list].sort((a, b) => a[0] - b[0])) {
      if (budget.left <= 0) {
        budget.deferred = true
        continue
      }
      budget.left--
      if (!indexes.has(sid)) indexes.set(sid, await sessionIndex(storage, live, sid))
      const idx = indexes.get(sid)
      if (!touched.has(sid)) touched.set(sid, new Set())
      for (const b of await dropFromRow(storage, live, sid, idx, n, new Set(ids), io)) touched.get(sid).add(b)
      for (const id of ids) delete live.winDel[id]
      live.wd = (live.wd ?? 0) + ids.length
      live.ix[sid] = idx.buckets.length
      live.ixD[sid] = idx.buckets.map((b) => b.dmax ?? 0)
      bump(live, sid)
    }
  }
  // a bucket several rows repointed is one write
  for (const [sid, set] of touched) {
    for (const b of set) {
      await io.put(ixKey(sid, indexes.get(sid).buckets.indexOf(b)), b)
      rows++
    }
  }
  return rows
}

// ---- attachments -----------------------------------------------------------
// A message too large for the item cap sends its payloads (screenshots,
// files) as items of their own and keeps `media:<sha256>` references. The
// payloads live in packed rows `a:<n>`, never under `i:`, so no page,
// skeleton or delta ever lists them; `live.attAt` locates them:
// {hash: [row, writtenAt]}, and `live.attBins` {next, open, openBytes}
// names the row the next payload packs into.

/** one packed payload row holds at most this many characters: a stored
 *  value may reach 8 MB, and the row carries its envelope besides */
export const ATT_BIN_BYTES = 6_500_000
/** a single payload's base64 cap (the plugin sends at most 6,000,000) */
export const ATT_MAX_B64 = 7_000_000
export const ATT_HASH_RE = /^[0-9a-f]{64}$/
const MEDIA_RE = /media:([0-9a-f]{64})/g
/** a frame that removed or rewrote no message body still sweeps this
 *  often: a sealed message rewritten elsewhere leaves no churn signal */
export const ATT_SWEEP_MS = 24 * 60 * 60_000
export const attBinKey = (n) => `a:${n}`

/** Pack a frame's attachment items into the rows `a:<n>`. `atts` maps
 *  hash -> item; a hash the share already holds is skipped, so a replay
 *  stores nothing. Returns the payloads stored. */
export async function storeAttachments(storage, live, atts, io, now = Date.now()) {
  if (!atts?.size) return 0
  live.attBins ??= { next: 1, open: 0, openBytes: 0 }
  live.attAt ??= {}
  const bins = live.attBins
  const touched = new Map() // row number -> the row as it will be written
  let stored = 0
  for (const [hash, it] of atts) {
    if (live.attAt[hash]) continue
    const d = it.data
    const size = d.data.length + 96 + (typeof d.name === "string" ? d.name.length : 0)
    if (!bins.open || bins.openBytes + size > ATT_BIN_BYTES) {
      bins.open = bins.next++
      bins.openBytes = 0
    }
    let bin = touched.get(bins.open)
    if (!bin) {
      const prev = await storage.get(attBinKey(bins.open))
      bin = { n: bins.open, att: prev && typeof prev === "object" && prev.att ? { ...prev.att } : {} }
      touched.set(bins.open, bin)
    }
    bin.att[hash] = {
      m: String(d.mime ?? "application/octet-stream").slice(0, 128),
      ...(typeof d.name === "string" && d.name ? { name: d.name.slice(0, 512) } : {}),
      b: Number(d.bytes) || 0,
      w: now,
      d: d.data,
    }
    live.attAt[hash] = [bins.open, now]
    bins.openBytes += size
    stored++
  }
  for (const bin of touched.values()) await io.put(attBinKey(bin.n), bin)
  return stored
}

/** every `media:` hash a list of items references */
export function referencedHashes(items) {
  const out = new Set()
  for (const item of items) {
    if (item === undefined || item === null) continue
    MEDIA_RE.lastIndex = 0
    for (const m of JSON.stringify(item).matchAll(MEDIA_RE)) out.add(m[1])
  }
  return out
}

/** a snapshot embeds at most this much payload (base64 characters): the
 *  file is built in one string, and a share may hold far more */
export const ATT_SNAPSHOT_MAX_CHARS = 24_000_000

/** Delete the payloads no message references any more. The decision is a
 *  scan of EVERY message body (the window and every frozen row), never a
 *  running count: a miscount must not be able to delete a picture a
 *  message still shows. A payload younger than `grace` waits (its message
 *  may still be travelling: attachments ride ahead of it). One scan per
 *  `every`, or per `sweep` when `sweepOnly` (the frame itself removed and
 *  rewrote nothing). The scan reads every frozen row of the share, so it
 *  is deliberately rare and only runs on a share that holds payloads.
 *  Hashes deleted are appended to `gone` (the ack tells the plugin, which
 *  would otherwise never send them again). Returns the rows written. */
export async function gcAttachments(storage, live, io, { now = Date.now(), grace = 60 * 60_000, every = 5 * 60_000, sweep = ATT_SWEEP_MS, sweepOnly = false, gone } = {}) {
  const at = live.attAt
  if (!at || !Object.keys(at).length) return 0
  const wait = sweepOnly ? sweep : every
  if (live.attGCAt !== undefined && now - live.attGCAt < wait) return 0
  live.attGCAt = now
  const referenced = referencedHashes(Object.values(live.win ?? {}).map((w) => w?.i))
  for (const [sid, rows] of Object.entries(live.rows ?? {})) {
    for (const [n] of rows) {
      const row = await storage.get(segKey(sid, n))
      for (const hash of referencedHashes(Object.values(row?.items ?? {}).map((entry) => entry?.i))) referenced.add(hash)
    }
  }
  const dead = Object.keys(at).filter((hash) => !referenced.has(hash) && now - at[hash][1] > grace)
  if (!dead.length) return 0
  const byRow = new Map()
  for (const hash of dead) {
    const n = at[hash][0]
    if (!byRow.has(n)) byRow.set(n, [])
    byRow.get(n).push(hash)
  }
  let rows = 0
  for (const [n, hashes] of byRow) {
    const key = attBinKey(n)
    const bin = await storage.get(key)
    if (bin?.att) {
      for (const hash of hashes) delete bin.att[hash]
      if (Object.keys(bin.att).length) await io.put(key, bin)
      else await io.delete([key])
      rows++
    }
    for (const hash of hashes) {
      delete at[hash]
      gone?.push(hash)
    }
  }
  return rows
}

/** One stored payload by hash, or null when the share holds none (never
 *  fetched, swept, or nothing ever referenced it). */
export async function readAttachment(storage, live, hash) {
  const at = live?.attAt?.[hash]
  if (!at) return null
  const entry = (await storage.get(attBinKey(at[0])))?.att?.[hash]
  return typeof entry?.d === "string" ? entry : null
}

/** A bucket with room for one more tuple. */
const bucketForTuple = (buckets, last) => {
  if (last.t.length >= IX_TUPLES || bucketBytes(last) > BUCKET_BYTES) {
    last = { t: [], l: {}, d: {}, dmax: 0 }
    buckets.push(last)
  }
  return last
}

/** A bucket with room for one more delete marker. */
const bucketForMarker = (buckets, last) => {
  if (Object.keys(last.d).length >= IX_TUPLES || bucketBytes(last) > BUCKET_BYTES) {
    last = { t: [], l: {}, d: {}, dmax: 0 }
    buckets.push(last)
  }
  return last
}

/**
 * Seal the window when it has grown past WIN_BYTES. Per session: new
 * messages go into fresh frozen rows, changed sealed ones rewrite theirs
 * under a new number, the tuples fold into the buckets, pending delete
 * markers fold in, and the session's window empties. Changed sealed
 * messages rewrite whole rows, as many as `budget.left` allows: the rest
 * stay in the window (readers see a window entry over its frozen copy)
 * and set `budget.deferred`, for the caller's next step. Returns the rows
 * written.
 */
export async function sealIfNeeded(storage, live, io, force = false, budget = newBudget()) {
  if (!force && windowBytes(live) <= WIN_BYTES) return 0
  let rows = 0
  const sids = new Set()
  for (const e of Object.values(live.winMeta)) sids.add(e[0])
  for (const sid of Object.keys(live.winTuples)) sids.add(sid)
  for (const m of Object.values(live.winDel)) sids.add(m.sid)
  for (const sid of sids) {
    const idx = await sessionIndex(storage, live, sid)
    const buckets = idx.buckets
    // a window entry may still sit in a frozen row (a changed sealed
    // message): the buckets know, the overlay locator does not
    const sealedIn = new Map()
    for (const b of buckets) for (const [id, v] of Object.entries(b.l)) sealedIn.set(id, locRow(v))
    const wids = Object.keys(live.winMeta).filter((id) => live.winMeta[id][0] === sid)
    // changed sealed messages rewrite their rows: whole rows, oldest row
    // first, as many as this step's block budget allows
    const rowIds = new Map() // frozen row -> the window ids it holds
    for (const id of wids) {
      const n = sealedIn.get(id)
      if (n === undefined) continue
      if (!rowIds.has(n)) rowIds.set(n, [])
      rowIds.get(n).push(id)
    }
    const waiting = new Set()
    if (rowIds.size > budget.left) {
      budget.deferred = true
      for (const n of [...rowIds.keys()].sort((a, b) => a - b).slice(Math.max(0, budget.left))) for (const id of rowIds.get(n)) waiting.add(id)
    }
    budget.left = Math.max(0, budget.left - rowIds.size)
    const todo = wids.filter((id) => !waiting.has(id))
    const rowOf = new Map() // id -> [the frozen row that holds it after the seal, its hash]
    const dirty = new Set()
    // changed sealed messages: their rows rewrite under a new number
    const rewrites = new Map()
    for (const id of todo) {
      const n = sealedIn.get(id)
      if (n === undefined) continue
      if (!rewrites.has(n)) rewrites.set(n, (await storage.get(segKey(sid, n))) ?? { n, rmax: 0, items: {}, h: {} })
      const row = rewrites.get(n)
      row.items[id] = live.win[id]
      row.h[id] = live.winMeta[id][1]
    }
    for (const [n, row] of rewrites) {
      // a delete still waiting for this row leaves with the rewrite
      for (const id of pendingOn(live, sid, n)) {
        delete row.items[id]
        delete row.h[id]
        delete live.winDel[id].n
      }
      const nn = allocRow(live, sid)
      const bytes = JSON.stringify(row.items).length
      const rmax = rmaxOf(row.items)
      await io.put(segKey(sid, nn), { n: nn, rmax, items: row.items, h: row.h })
      live.gc.push(segKey(sid, n))
      setRows(live, sid, [...(rowsOf(live, sid) ?? [])].map((e) => (e[0] === n ? [nn, rmax, bytes] : e)))
      for (const id of Object.keys(row.items)) rowOf.set(id, [nn, row.h[id]])
    }
    // new messages, oldest first, into rows of at most SEG_BYTES
    const fresh = todo.filter((id) => !rowOf.has(id))
    const createdOf = new Map((live.winTuples[sid] ?? []).map((t) => [t[0], t[1]]))
    fresh.sort((a, b) => (createdOf.get(a) ?? 0) - (createdOf.get(b) ?? 0) || (a < b ? -1 : 1))
    let cur = null
    let curBytes = 0
    const flushRow = async () => {
      if (!cur) return
      const rmax = rmaxOf(cur.items)
      await io.put(segKey(sid, cur.n), { n: cur.n, rmax, items: cur.items, h: cur.h })
      setRows(live, sid, [...(rowsOf(live, sid) ?? []), [cur.n, rmax, curBytes]])
      rows++
    }
    for (const id of fresh) {
      const w = live.win[id]
      const len = JSON.stringify(w.i).length
      if (cur && curBytes + len > SEG_BYTES) {
        await flushRow()
        cur = null
      }
      if (!cur) {
        cur = { n: allocRow(live, sid), items: {}, h: {} }
        curBytes = 0
      }
      cur.items[id] = w
      cur.h[id] = live.winMeta[id][1]
      curBytes += len
      rowOf.set(id, [cur.n, cur.h[id]])
    }
    await flushRow()
    // tuples fold into the buckets: an id keeps the bucket it had
    let last = buckets[buckets.length - 1]
    if (!last) {
      last = { t: [], l: {}, d: {}, dmax: 0 }
      buckets.push(last)
    }
    for (const t of live.winTuples[sid] ?? []) {
      const id = t[0]
      if (waiting.has(id)) continue
      let b = buckets.find((x) => id in x.l)
      if (b) {
        b.t = b.t.filter((x) => x[0] !== id)
      } else {
        last = bucketForTuple(buckets, last)
        b = last
      }
      // tuple plus its locator
      growBucket(b, JSON.stringify(t).length + 110)
      b.t.push(t)
      if (rowOf.has(id)) {
        const at = rowOf.get(id)
        b.l[id] = locOf(at[0], at[1])
      }
      dirty.add(b)
    }
    // pending delete markers fold in (one still naming its row waits for
    // drainDeferred: its body is not gone yet)
    for (const [id, m] of Object.entries(live.winDel)) {
      if (m.sid !== sid || m.n !== undefined) continue
      if (buckets.some((x) => id in x.d)) {
        delete live.winDel[id] // a sealed delete this frame already marked its bucket
        live.wd = (live.wd ?? 0) + 1
        continue
      }
      last = bucketForMarker(buckets, last)
      growBucket(last, 48)
      last.d[id] = { r: m.r }
      last.dmax = Math.max(last.dmax ?? 0, m.r)
      dirty.add(last)
      for (const b of buckets) delete b.l[id]
      delete live.winDel[id]
      live.wd = (live.wd ?? 0) + 1
    }
    // a rewritten row moved rows: every bucket pointing at its old row
    // learns the new one, for every message the row still holds
    for (const [id, at] of rowOf) {
      const b = buckets.find((x) => id in x.l && locRow(x.l[id]) !== at[0])
      if (b) {
        b.l[id] = locOf(at[0], at[1])
        dirty.add(b)
      }
    }
    for (const b of dirty) {
      b.t.sort(byCreated)
      await io.put(ixKey(sid, buckets.indexOf(b)), b)
      rows++
    }
    live.ix[sid] = buckets.length
    live.ixD[sid] = buckets.map((b) => b.dmax ?? 0)
    for (const id of todo) {
      delete live.win[id]
      delete live.winMeta[id]
    }
    const rest = (live.winTuples[sid] ?? []).filter((t) => waiting.has(t[0]))
    if (rest.length) live.winTuples[sid] = rest
    else delete live.winTuples[sid]
    bump(live, sid)
  }
  return rows
}

/** Items changed since a rev, tombstones included: the window, the frozen
 * rows whose newest write is past the rev, and the pending and sealed
 * delete markers. Skeleton rows are the caller's. Returns null when the
 * rows the delta would read exceed `maxBytes` (the single-response
 * ceiling): the caller answers 413 instead of materializing the share. */
export async function deltaSince(storage, live, since, maxBytes = Infinity) {
  const plan = []
  let bytes = JSON.stringify(live.win).length + JSON.stringify(live.winDel).length
  for (const [sid, list] of Object.entries(live.rows)) {
    for (const e of list) {
      if (e[1] > since) {
        plan.push([sid, e[0]])
        bytes += e[2] ?? 0
      }
    }
  }
  for (const [sid, dmax] of Object.entries(live.ixD)) {
    if (dmax.some((r) => r > since) && !rowsOf(live, sid)) bytes += 64 * 1024 // markers of a session without rows
  }
  if (bytes > maxBytes) return null
  const out = []
  const seenTombs = new Set()
  for (const w of Object.values(live.win)) if (w.r > since) out.push(w.i)
  for (const [id, m] of Object.entries(live.winDel)) {
    if (m.r > since) {
      seenTombs.add(id)
      out.push(tomb(id, m.sid))
    }
  }
  for (const [sid, n] of plan) {
    const row = await storage.get(segKey(sid, n))
    if (!row) continue
    // the window holds the newest body of a changed sealed message: the
    // frozen copy is older, and a viewer merges last-wins
    for (const [id, w] of Object.entries(row.items)) if (w.r > since && !live.winDel[id] && !live.win[id]) out.push(w.i)
  }
  // sealed markers: every session with buckets, with or without rows left
  for (const [sid, dmax] of Object.entries(live.ixD)) {
    const keys = []
    for (let b = 0; b < dmax.length; b++) if (dmax[b] > since) keys.push(ixKey(sid, b))
    if (!keys.length) continue
    const got = await getMany(storage, keys)
    for (const k of keys) {
      const b = got.get(k)
      if (!b) continue
      for (const [id, m] of Object.entries(b.d)) {
        if (m.r > since && !seenTombs.has(id)) {
          seenTombs.add(id)
          out.push(tomb(id, sid))
        }
      }
    }
  }
  return out
}

/** Bodies for a page's tuples, in tuple order. `index` comes from
 * `sessionIndex`. A body that is missing (its row rewritten by a seal
 * that committed after the reader loaded the hot row) is counted, never
 * skipped silently: the caller re-reads the hot row and retries. */
export async function bodiesFor(storage, live, sid, tuples, index) {
  const items = new Map()
  const byRow = new Map()
  let missing = 0
  for (const t of tuples) {
    const id = t[0]
    const n = index.loc.get(id)
    if (n === undefined || n < 0) {
      const w = live.win[id]
      if (w) items.set(id, w.i)
      else missing++
    } else {
      if (!byRow.has(n)) byRow.set(n, [])
      byRow.get(n).push(id)
    }
  }
  for (const [n, ids] of byRow) {
    const row = await storage.get(segKey(sid, n))
    if (!row) {
      missing += ids.length
      continue
    }
    for (const id of ids) {
      const w = row.items[id]
      if (w) items.set(id, w.i)
      else missing++
    }
  }
  return { items: tuples.map((t) => items.get(t[0])).filter(Boolean), missing }
}

/** Every message body of the share for a whole render: the window wins
 * over a frozen copy of the same id (a changed sealed message appears
 * once, as changed), a pending delete hides its body. `missing` counts
 * bodies a concurrent seal moved: the caller re-reads the hot row and
 * retries once. */
export async function fullMessages(storage, live) {
  const out = []
  const overlay = new Set(Object.keys(live.win))
  const dead = new Set(Object.keys(live.winDel))
  let missing = 0
  for (const w of Object.values(live.win)) out.push(w.i)
  for (const [sid, list] of Object.entries(live.rows)) {
    for (let i = 0; i < list.length; i += KEY_BATCH) {
      const keys = list.slice(i, i + KEY_BATCH).map((e) => segKey(sid, e[0]))
      const got = await storage.get(keys)
      for (const k of keys) {
        const row = got.get(k)
        if (!row) {
          missing++
          continue
        }
        for (const [id, w] of Object.entries(row.items)) if (!overlay.has(id) && !dead.has(id)) out.push(w.i)
      }
    }
  }
  return { items: out, missing }
}

/**
 * Move a share from an older layout to layout 3: the per-message one
 * (`i:message/<id>` rows, `idx:<sid>` index rows, the `idxbuilt` marker)
 * or the single `items` blob before it. Streams the old rows in bounded
 * pages and writes at most one frozen row at a time, so memory stays
 * bounded; the caller runs it inside the first write's transaction, so
 * the share is either old or new, never half. `hot` carries the fields
 * the new hot row inherits (rev, status, presence, governor).
 *
 * Membership is the union of the old index tuples and the message rows
 * (a row the old index never listed still migrates, and is indexed from
 * its own body); the old index is trusted for the tuple shape only when
 * it was built under the current schema. Item revs survive, so `since`
 * keeps working across the migration; a body that never had a rev (the
 * blob era) gets the share's current one. Non-message blob entries move
 * to their `i:` rows like the old read path did. Never touches
 * `i:part/` rows. Returns the new hot row and the rows written.
 */
export async function migrateLegacy(storage, meta, hot, io) {
  const live = newLive(hot)
  let rows = 0
  const legacy = await storage.get("items")
  const legacyMap = legacy && typeof legacy === "object" ? legacy : null
  const facts = new Map() // message key -> {sid, r, dead}
  const rowTuples = new Map() // sid -> [tuple]
  const blobById = new Map() // message id -> blob body
  const note = (key, v) => {
    const it = rowItem(v)
    const dead = v?.d === 1
    const sid = sessionOf(it) || meta.sessionID || ""
    facts.set(key, { sid, r: v?.r ?? hot.rev ?? 0, dead })
    if (!dead) {
      if (!rowTuples.has(sid)) rowTuples.set(sid, [])
      rowTuples.get(sid).push(tupleOf(it, JSON.stringify(it).length))
    }
  }
  if (legacyMap) {
    for (const k of Object.keys(legacyMap)) {
      if (!k.startsWith("message/")) {
        // the blob held every item type: the non-message ones keep a key
        await io.put("i:" + k, legacyMap[k])
        continue
      }
      note("i:" + k, legacyMap[k])
      const noted = rowItem(legacyMap[k])
      if (noted?.data?.id) blobById.set(noted.data.id, legacyMap[k])
    }
  } else {
    await scan(storage, LEGACY_MSG, (page) => {
      for (const [k, v] of page) note(k, v)
    })
  }
  // the old index rows: display order, previews and links, where they
  // were built under the current shape
  const idxKeys = legacyMap ? [] : await listKeys(storage, "idx:")
  const oldIdx = await getMany(storage, idxKeys)
  const built = legacyMap ? 0 : ((await storage.get("idxbuilt")) ?? 0)
  const tuplesBySid = new Map()
  const rowSession = new Map() // message id -> the session its body row names
  for (const [sid, list] of rowTuples) {
    list.sort(byCreated)
    for (const t of list) rowSession.set(t[0], sid)
    tuplesBySid.set(sid, list)
  }
  if (built === INDEX_SCHEMA) {
    for (const [k, list] of oldIdx) {
      const sid = k.slice(4)
      if (!Array.isArray(list)) continue
      // a row the index never listed keeps its own tuple
      // a tuple whose body lives in ANOTHER session is a corrupt index
      // entry: the body migrates once, under its own session
      const merged = list.filter((x) => !rowSession.has(x[0]) || rowSession.get(x[0]) === sid)
      const listed = new Set(merged.map((x) => x[0]))
      for (const t of rowTuples.get(sid) ?? []) if (!listed.has(t[0])) merged.push(t)
      merged.sort(byCreated)
      tuplesBySid.set(sid, merged)
    }
  }
  // every session that has anything: tuples, or delete markers alone
  const sids = new Set(tuplesBySid.keys())
  for (const f of facts.values()) if (f.dead) sids.add(f.sid)
  const deadOf = new Map() // sid -> Map(id -> r)
  for (const [k, f] of facts.entries()) {
    if (!f.dead) continue
    if (!deadOf.has(f.sid)) deadOf.set(f.sid, new Map())
    deadOf.get(f.sid).set(k.slice(LEGACY_MSG.length), f.r)
  }
  for (const sid of sids) {
    const tuples = tuplesBySid.get(sid) ?? []
    const byId = new Map(tuples.map((t) => [t[0], t]))
    const deadHere = deadOf.get(sid) ?? new Map()
    const ids = tuples.map((t) => t[0]).filter((id) => !deadHere.has(id))
    const buckets = []
    let bucket = { t: [], l: {}, d: {}, dmax: 0 }
    const flushBucket = async () => {
      bucket.t.sort(byCreated)
      await io.put(ixKey(sid, buckets.length), bucket)
      buckets.push(bucket)
      rows++
    }
    const rowList = []
    let nn = 0
    let cur = null
    let curBytes = 0
    const flushRow = async () => {
      if (!cur) return
      const rmax = rmaxOf(cur.items)
      await io.put(segKey(sid, cur.n), { n: cur.n, rmax, items: cur.items, h: cur.h })
      rowList.push([cur.n, rmax, curBytes])
      rows++
    }
    // bodies in display order, a batch of keys at a time (blob bodies by
    // their message id: real blobs keyed them that way, and a key that
    // differs must not cost the body)
    for (let i = 0; i < ids.length; i += KEY_BATCH) {
      const slice = ids.slice(i, i + KEY_BATCH)
      const sliceKeys = slice.map((id) => LEGACY_MSG + id)
      const got = legacyMap ? blobById : await storage.get(sliceKeys)
      for (const [j, id] of slice.entries()) {
        const v = legacyMap ? got.get(id) : got.get(sliceKeys[j])
        const it = rowItem(v)
        if (!it || it.type !== "message" || v?.d === 1) {
          bucket.d[id] = { r: v?.r ?? hot.rev ?? 0 }
          bucket.dmax = Math.max(bucket.dmax, bucket.d[id].r)
          continue
        }
        const json = JSON.stringify(it)
        if (cur && curBytes + json.length > SEG_BYTES) {
          await flushRow()
          cur = null
        }
        if (!cur) {
          cur = { n: ++nn, items: {}, h: {} }
          curBytes = 0
        }
        cur.items[id] = { r: v?.r ?? hot.rev ?? 0, i: it }
        cur.h[id] = await hashJson(json)
        curBytes += json.length
        if (bucket.t.length >= IX_TUPLES || Object.keys(bucket.d).length >= IX_TUPLES || bucketBytes(bucket) > BUCKET_BYTES) {
          await flushBucket()
          bucket = { t: [], l: {}, d: {}, dmax: 0 }
        }
        const tuple = byId.get(id) ?? tupleOf(it, json.length)
        growBucket(bucket, JSON.stringify(tuple).length + 110)
        bucket.t.push(tuple)
        bucket.l[id] = locOf(cur.n, cur.h[id])
      }
    }
    await flushRow()
    // this session's delete markers fold into its last bucket
    for (const [id, r] of deadHere) {
      if (Object.keys(bucket.d).length >= IX_TUPLES || bucketBytes(bucket) > BUCKET_BYTES) {
        await flushBucket()
        bucket = { t: [], l: {}, d: {}, dmax: 0 }
      }
      growBucket(bucket, 48)
      bucket.d[id] = { r }
      bucket.dmax = Math.max(bucket.dmax, r)
    }
    if (bucket.t.length || Object.keys(bucket.d).length) await flushBucket()
    setRows(live, sid, rowList)
    live.nextRow[sid] = nn
    live.ix[sid] = buckets.length
    live.ixD[sid] = buckets.map((b) => b.dmax ?? 0)
  }
  if (legacyMap) {
    await io.delete(["items"])
  } else {
    const gone = [...facts.keys()]
    if (gone.length) await io.delete(gone)
    if (idxKeys.length) await io.delete(idxKeys)
    await io.delete(["idxbuilt"])
  }
  return { live, rows }
}
