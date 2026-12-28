// Message storage, layout 3: one hot row per share, frozen rows, and
// index buckets. A persisted sync costs ONE row whatever it changes.
//
// Rows of a share (Cloudflare bills one row per key written, whatever
// its size; reads are fifty times cheaper than writes):
//
//   live             {rev, status, presence, governor, win, winMeta,
//                     winTuples, winDel, open, mrefs, rows, nextRow, gc,
//                     ix, ixD, sv, wd, epoch, fmt}. winTuples holds each
//                     session's window tuples keyed by message id, so an
//                     upsert is one write whatever the window holds (the
//                     readers sort once, when they merge)
//                     written once per sync, by the frame chain
//                     only, inside the sync's transaction. `sv` counts
//                     each session's index changes and `wd` the pending
//                     delete changes: the readers' index cache is keyed
//                     on them, so a sync invalidates exactly what it
//                     touched
//   live.open[sid]   the session's open row, on the content row: the
//                     messages changed since the last seal. A new
//                     message joins its tail as plain JSON; a tail past
//                     BLOCK_BYTES closes into a block (compressed once,
//                     never edited); a seal turns the whole row into a
//                     frozen row as it is, blocks untouched
//   m:<sid>:<n>      a frozen row: {n, rmax, bytes, plain, blk: [{z,
//                     rmax, plain, n, ids}]}, listed on `live` as [n,
//                     rmax, bytes, plain]. Never mutated once `live`
//                     points at it: a changed or deleted message
//                     rewrites its row under a NEW number
//                     (copy-on-write) and the old key is deleted in the
//                     same sync, so no body outlives its message. Only
//                     the one block the message sits in is compressed
//                     again; every other block is carried over
//   ix:<sid>:<b>     index bucket b of a session: {t: wire tuples, l: {id:
//                     [rowNo, hash]}, d: {id: {r}} (delete markers, kept
//                     for the share's life), dmax}. At most IX_TUPLES
//                     tuples and IX_TUPLES markers, so no row grows with
//                     a long session
//   i:session/...    skeleton items, one key each, unchanged
//   live.pruned      the external-session prune (pruneSessions) ran on
//                     this share under rule version PRUNE_VERSION
//   live.dropped     the sessions it dropped, remembered so a frame that
//                     names one again lands nothing
//
// Bodies live in compressed blocks (tools/block-codec.mjs): a block is
// a JSON array of [id, rev, item], so 256 KB of transcript text is about
// 45 KB on disk where a serialized object row was 290 KB. The window
// (`win` names every message changed since the last seal, `open` holds
// their bodies) seals when its real size passes WIN_BYTES or it holds
// WIN_ITEMS messages. Per session: the open row becomes one frozen row,
// changed sealed messages rewrite theirs, the buckets are rewritten, and
// the session's window empties. Readers merge bucket tuples with window
// tuples (the window wins) and subtract deletes, so a seal never changes
// what a reader sees. A delete whose row a step could not rewrite yet is
// a pending marker (`winDel`) still naming that row; the message is gone
// for every reader from the moment the delete landed.
//
// `mrefs` holds the `media:` hashes each message references (only
// messages that have any), so the attachment sweep decides from the
// content row and reads no body.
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
//
// A share written before the block format (`fmt` absent: window bodies
// as objects, rows as {items, h}) reads the same way until
// `convertRows` rewrites it, on the plugin's next attach or first write.

import { byCreated, tupleOf, INDEX_SCHEMA, namedChildren, isExternalSession, PRUNE_VERSION } from "../tools/share-index.mjs"
import { packBlock, unpackBlock, compressBytes, decompressBytes } from "../tools/block-codec.mjs"
import { decodeBase64 } from "../tools/attachment-type.mjs"

export const LAYOUT = 3

/** Row format of the content row and the frozen rows: 4 = bodies in
 *  compressed blocks. A row without it was written before and converts
 *  (`convertRows`). */
export const ROW_FORMAT = 4

/** Real size of the window (blocks, tail, hashes, tuples and pending
 * delete markers) that triggers a seal. Blocks are compressed, so this
 * holds about eight times the transcript the same budget held as
 * objects; every sync rewrites the content row, so this is also the most
 * a sync writes and reads back. */
export const WIN_BYTES = 3_000_000
/** Or this many messages: the window's per-message maps are plain and
 *  grow with the count, not with the bytes. */
export const WIN_ITEMS = 5_000
/** Plain characters a block packs before the next one starts; one
 *  oversize message gets a block of its own. A page read decompresses
 *  one block per screenful, about 2 ms. */
export const BLOCK_BYTES = 256_000
/** No stored value is written past this: the store's limit is 8 MB and
 *  an over-limit value fails at the final write of a transaction. */
export const ROW_MAX = 7_500_000
/** A row built by a migration also stops at this much plain text, for
 *  text that compresses better than WIN_BYTES worth (a migration packs
 *  its rows as it goes and closes one at WIN_BYTES stored). */
export const MIGRATE_ROW_PLAIN = 16_000_000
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
 * `sealIfNeeded`, `drainDeferred`) or convert (`convertRows`). A
 * transaction holds the whole object while it runs and the object dies
 * near 128 MB of writes in one commit (measured on object rows: 60 rows
 * of 2 MB pass, 70 die), so a frame that touches more rows leaves the
 * rest recorded on the content row and the worker's next step finishes
 * it. */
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
    fmt: ROW_FORMAT,
    ...hot,
    win: {},
    winMeta: {},
    winTuples: {},
    winDel: {},
    open: {},
    mrefs: {},
    mrefsBuilt: true,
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
 * row untouched. An open row's blocks are never edited, so its copy
 * shares them. A row written before the cache existed gets its epoch
 * here, so its next real write makes it cacheable. */
export function forkLive(live) {
  const open = {}
  for (const [sid, o] of Object.entries(live.open ?? {})) open[sid] = { ...o, tail: Object.fromEntries(Object.entries(o.tail ?? {}).map(([id, t]) => [id, { ...t }])), blk: [...(o.blk ?? [])] }
  const copy = (m) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k, { ...v }]))
  return {
    ...live,
    // the window's entries (the block and position a message sits at, the
    // row a pending delete still waits for) are edited in place, so each
    // gets its own copy
    win: copy(live.win),
    winMeta: { ...(live.winMeta ?? {}) },
    // the window's tuples are edited in place too
    winTuples: Object.fromEntries(Object.entries(live.winTuples ?? {}).map(([sid, list]) => [sid, Array.isArray(list) ? [...list] : { ...list }])),
    winDel: copy(live.winDel),
    open,
    mrefs: { ...(live.mrefs ?? {}) },
    rows: { ...(live.rows ?? {}) },
    nextRow: { ...(live.nextRow ?? {}) },
    gc: [...(live.gc ?? [])],
    ix: { ...(live.ix ?? {}) },
    ixD: { ...(live.ixD ?? {}) },
    sv: { ...(live.sv ?? {}) },
    // remembered drops are edited in place too
    ...(live.dropped ? { dropped: { ...live.dropped } } : {}),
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
 * of KEY_BATCH keys (its bulk-delete cap), counted per key. `kinds` says
 * what the rows went to (the operator's usage view). */
const kindOf = (k) =>
  k === "meta" ? "control" : k === "live" ? "content" : k.startsWith("m:") ? "sealed" : k.startsWith("ix:") ? "index" : k.startsWith("i:") ? "skeleton" : k.startsWith("a:") || k === "attix" ? "payloads" : "other"
export function countingIo(tx) {
  const io = {
    rows: 0,
    kinds: {},
    put: async (k, v) => {
      io.rows++
      io.kinds[kindOf(k)] = (io.kinds[kindOf(k)] ?? 0) + 1
      await tx.put(k, v)
    },
    delete: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys]
      io.rows += list.length
      for (const k of list) io.kinds[kindOf(k)] = (io.kinds[kindOf(k)] ?? 0) + 1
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

// ---- blocks, rows and the open row -----------------------------------------

/** Picture references remembered on the content row, at most: past this
 *  many the sweep reads the bodies instead (a session never comes near
 *  it; the bound is here so the row cannot grow without one). */
export const MREFS_MAX = 20_000

/** What the content row's envelope costs per tail entry on top of its
 * text, and per block on top of its bytes. */
const TAIL_OVERHEAD = 24
const BLOCK_OVERHEAD = 64

const emptyRow = (n) => ({ n, rmax: 0, bytes: 0, plain: 0, blk: [] })
/** An open row takes a row number only once it freezes into a frozen
 *  row: most never do (their messages change again, or leave for a row
 *  they already sit in). */
const newOpen = () => ({ rmax: 0, bytes: 0, plain: 0, tail: {}, blk: [] })
const openRow = (live, sid) => {
  live.open ??= {}
  return live.open[sid] ?? (live.open[sid] = newOpen(live, sid))
}

/** Recompute an open row's size and newest rev from its blocks and tail. */
function recount(o) {
  let bytes = 0
  let plain = 0
  let rmax = 0
  for (const b of o.blk) {
    bytes += b.z.length + BLOCK_OVERHEAD
    plain += b.plain
    if (b.rmax > rmax) rmax = b.rmax
  }
  for (const [id, t] of Object.entries(o.tail)) {
    bytes += t.s.length + id.length + TAIL_OVERHEAD
    plain += t.s.length
    if (t.r > rmax) rmax = t.r
  }
  o.bytes = bytes
  o.plain = plain
  o.rmax = rmax
}

/** An entry as it is packed: `[id, rev, itemJson]`. */
const toText = ([id, r, it]) => [id, r, typeof it === "string" ? it : JSON.stringify(it)]

const packEntries = (entries) => ({ ...packBlock(entries), ids: entries.map((e) => e[0]) })

/** Fold entries `[id, rev, itemJson]` into blocks of at most BLOCK_BYTES
 * plain characters and wrap them in a row. */
function buildRow(n, entries) {
  const blk = []
  let cur = []
  let len = 0
  const flush = () => {
    if (!cur.length) return
    blk.push(packEntries(cur))
    cur = []
    len = 0
  }
  for (const [id, r, s] of entries) {
    const size = s.length + id.length + TAIL_OVERHEAD
    if (cur.length && len + size > BLOCK_BYTES) flush()
    cur.push([id, r, s])
    len += size
  }
  flush()
  return finishRow({ n, blk })
}

/** A row's size on disk, plain size, newest rev and oldest block rev. */
function finishRow(row) {
  let bytes = 0
  let plain = 0
  let rmax = 0
  let rmin
  for (const b of row.blk) {
    bytes += b.z.length + BLOCK_OVERHEAD
    plain += b.plain
    if (b.rmax > rmax) rmax = b.rmax
    if (rmin === undefined || b.rmax < rmin) rmin = b.rmax
  }
  return { ...row, rmax, rmin: rmin ?? rmax, bytes, plain }
}

/** A frozen row as the content row lists it: number, newest rev, size on
 *  disk, plain size, oldest block rev. A delta counts a row whole only
 *  when its oldest rev is past the one asked, and lets its blocks decide
 *  otherwise. */
const rowEntry = (n, row) => [n, row.rmax, row.bytes, row.plain, row.rmin]

/** Every message a row holds and where: id -> [block, position]. */
const rowPositions = (row) => {
  const out = new Map()
  row.blk.forEach((b, bi) => (b.ids ?? []).forEach((id, k) => out.set(id, [bi, k])))
  return out
}

/** Rewrite one block without the ids in `drop` and with each entry of
 * `change` (id -> [rev, item]) in place of its original. A block left
 * empty stays as a placeholder so the other blocks keep their numbers. */
function repack(block, drop, change) {
  const entries = []
  for (const e of unpackBlock(block)) {
    if (drop.has(e[0])) continue
    const c = change.get(e[0])
    entries.push(c ? [e[0], c[0], typeof c[1] === "string" ? c[1] : JSON.stringify(c[1])] : toText(e))
  }
  return packEntries(entries)
}

/** The entries of a row in block order: `[id, rev, item]`. A row from
 * before the block format (an `items` object) reads the same way until
 * its conversion. */
export function rowEntries(row) {
  const out = []
  if (!row) return out
  if (Array.isArray(row.blk)) {
    for (const b of row.blk) if (b.n) out.push(...unpackBlock(b))
  } else {
    for (const [id, w] of Object.entries(row.items ?? {})) out.push([id, w.r, w.i])
  }
  return out
}

/** Some messages of a frozen row by id: `{out: id -> [rev, item],
 * missing}`. Of a block row only the blocks the asked ids sit in are
 * decompressed; a row from before the format reads its object. `stats`
 * (optional) counts the row and its bytes. */
async function rowSome(storage, sid, n, ids, stats) {
  const row = await storage.get(segKey(sid, n))
  const out = new Map()
  if (!row) return { out, missing: ids.length }
  if (stats) {
    stats.rows++
    if (Array.isArray(row.blk)) for (const b of row.blk) stats.bytes += b.z?.byteLength ?? 0
    else stats.old++
  }
  if (!Array.isArray(row.blk)) {
    for (const id of ids) {
      const w = row.items?.[id]
      if (w) out.set(id, [w.r, w.i])
    }
    return { out, missing: ids.length - out.size }
  }
  const pos = rowPositions(row)
  const parsed = new Map()
  let missing = 0
  for (const id of ids) {
    const p = pos.get(id)
    if (!p) {
      missing++
      continue
    }
    if (!parsed.has(p[0])) parsed.set(p[0], unpackBlock(row.blk[p[0]]))
    const e = parsed.get(p[0])[p[1]]
    if (e && e[0] === id) out.set(id, [e[1], e[2]])
    else missing++
  }
  return { out, missing }
}

/** Every entry of a session's open row: blocks first, then the tail. */
function openEntries(o) {
  const out = []
  for (const b of o.blk) if (b.n) out.push(...unpackBlock(b))
  for (const [id, t] of Object.entries(o.tail)) out.push([id, t.r, JSON.parse(t.s)])
  return out
}

/** The item a window entry holds: from its session's tail, or from the
 * closed block it sits in. Undefined when the entry has no body (a
 * share from before the format, before its conversion). */
function winItem(live, id) {
  const o = live.open?.[live.winMeta[id]?.[0]]
  if (!o) return undefined
  const at = live.win[id]?.at
  if (!Array.isArray(at)) return o.tail[id] ? JSON.parse(o.tail[id].s) : undefined
  const e = unpackBlock(o.blk[at[0]])[at[1]]
  return e && e[0] === id ? e[2] : undefined
}

/** Put a message on a session's open tail: `s` is its stored JSON. The
 * window names it at position 0 (the tail). */
function stage(live, o, id, r, s) {
  o.tail[id] = { r, s }
  o.bytes += s.length + id.length + TAIL_OVERHEAD
  o.plain += s.length
  if (r > o.rmax) o.rmax = r
  live.win[id] = { r, at: 0 }
}

/** Take one message out of its session's open row (it changed again, or
 * was deleted): out of the tail, or out of its closed block, which is
 * the one block compressed again. */
function unstage(live, o, id) {
  const t = o.tail[id]
  if (t) {
    delete o.tail[id]
    o.bytes -= t.s.length + id.length + TAIL_OVERHEAD
    o.plain -= t.s.length
    if (t.r === o.rmax) recount(o)
    return
  }
  const at = live.win[id]?.at
  if (!Array.isArray(at) || !o.blk[at[0]]) return
  const entries = unpackBlock(o.blk[at[0]])
    .filter((e) => e[0] !== id)
    .map(toText)
  o.blk[at[0]] = packEntries(entries)
  entries.forEach((e, k) => {
    live.win[e[0]].at = [at[0], k]
  })
  recount(o)
}

/** Close a session's open tail into blocks once it holds at least
 * `threshold` plain characters (0 closes whatever is there). Each block
 * is compressed once here and never edited again. */
function closeTail(live, o, threshold = BLOCK_BYTES) {
  let plain = 0
  for (const t of Object.values(o.tail)) plain += t.s.length
  if (!plain || plain < threshold) return
  let cur = []
  let len = 0
  const flush = () => {
    if (!cur.length) return
    const bi = o.blk.push(packBlock(cur)) - 1
    cur.forEach((e, k) => {
      live.win[e[0]].at = [bi, k]
    })
    cur = []
    len = 0
  }
  for (const [id, t] of Object.entries(o.tail)) {
    const size = t.s.length + id.length + TAIL_OVERHEAD
    if (cur.length && len + size > BLOCK_BYTES) flush()
    cur.push([id, t.r, t.s])
    len += size
  }
  flush()
  o.tail = {}
  recount(o)
}

/** Close every open tail that has reached its block size, and forget the
 * open rows a frame left empty. */
function settleOpen(live) {
  for (const [sid, o] of Object.entries(live.open)) {
    closeTail(live, o)
    if (!o.blk.some((b) => b.n) && !Object.keys(o.tail).length) delete live.open[sid]
  }
}

const MEDIA_RE = /media:([0-9a-f]{64})/g

/** The stored content hash of a sealed message whose locator predates
 *  the hash riding along: from its row's `h`, or from the block it sits
 *  in. Undefined when the row no longer holds it. */
async function sealedHashOf(storage, sid, n, id) {
  const row = await storage.get(segKey(sid, n))
  if (!row) return undefined
  if (!Array.isArray(row.blk)) return row.h?.[id]
  const p = rowPositions(row).get(id)
  if (!p) return undefined
  const e = unpackBlock(row.blk[p[0]])[p[1]]
  return e && e[0] === id ? hashJson(JSON.stringify(e[2])) : undefined
}

/** Every `media:` hash an item's stored JSON references, once each. */
export function mediaRefsOf(item) {
  const text = typeof item === "string" ? item : JSON.stringify(item)
  const out = []
  MEDIA_RE.lastIndex = 0
  for (const m of text.matchAll(MEDIA_RE)) if (!out.includes(m[1])) out.push(m[1])
  return out
}

/** Remember (or forget) what a message references, as it enters the
 * window or as an old row converts. */
function noteRefs(live, id, item) {
  live.mrefs ??= {}
  // a share with more picture-bearing messages than this table may hold
  // reads their references from the bodies again when it sweeps
  if (Object.keys(live.mrefs).length >= MREFS_MAX && !live.mrefs[id]) {
    live.mrefs = {}
    live.mrefsBuilt = false
    return
  }
  const refs = mediaRefsOf(item)
  if (refs.length) live.mrefs[id] = refs
  else delete live.mrefs[id]
}

/** Rewrite one frozen row without some of its messages: under a new
 * number when anything remains (every id it keeps is repointed), gone
 * when nothing does. The old key goes to the garbage list. A delete that
 * was left waiting for this row leaves with it, so no rewrite ever
 * carries a deleted body forward. Only the blocks that lose a message
 * are compressed again. Returns the buckets it repointed (the caller
 * marks them dirty). `idx` is the session's working-copy index. */
async function dropFromRow(storage, live, sid, idx, n, ids, io) {
  const old = (await storage.get(segKey(sid, n))) ?? emptyRow(n)
  const gone = new Set(ids)
  for (const id of pendingOn(live, sid, n)) {
    gone.add(id)
    delete live.winDel[id].n
  }
  setRows(live, sid, [...(rowsOf(live, sid) ?? [])])
  live.gc.push(segKey(sid, n))
  let row
  if (Array.isArray(old.blk)) {
    const pos = rowPositions(old)
    const blk = [...old.blk]
    const byBlock = new Map()
    for (const id of gone) {
      const p = pos.get(id)
      if (!p) continue
      if (!byBlock.has(p[0])) byBlock.set(p[0], new Set())
      byBlock.get(p[0]).add(id)
    }
    for (const [bi, drop] of byBlock) blk[bi] = repack(blk[bi], drop, new Map())
    row = finishRow({ ...old, blk })
  } else {
    // a row from before the block format becomes one as it is rewritten
    const kept = rowEntries(old).filter((e) => !gone.has(e[0]))
    // a message that also sits in the window shows that body: its frozen copy must not speak for it
    for (const [id, , it] of kept) if (!live.win[id]) noteRefs(live, id, it)
    row = buildRow(n, kept.map(toText))
  }
  const at = rowPositions(row)
  const touched = new Set()
  if (!at.size) {
    setRows(live, sid, rowsOf(live, sid).filter((e) => e[0] !== n))
    return touched
  }
  const nn = allocRow(live, sid)
  row.n = nn
  await io.put(segKey(sid, nn), row)
  setRows(live, sid, rowsOf(live, sid).map((e) => (e[0] === n ? rowEntry(nn, row) : e)))
  // the frame's locator cache follows, for the ids the row still holds
  // that are not in the window (a window entry keeps its -1)
  for (const id of at.keys()) {
    const b = idx.buckets.find((x) => id in x.l)
    if (b) {
      b.l[id] = locOf(nn, locHash(b.l[id]) ?? old.h?.[id])
      touched.add(b)
    }
    if (!live.win[id]) idx.loc.set(id, nn)
  }
  return touched
}

/** A session's window tuples in whatever form the row holds them: an
 *  object keyed by id, or the array a row from before the block format
 *  carries until its conversion. */
const winList = (live, sid) => {
  const list = Object.hasOwn(live.winTuples ?? {}, sid) ? live.winTuples[sid] : undefined
  return Array.isArray(list) ? list : Object.values(list ?? {})
}

/** A session's window tuples as the object form (a row from before the
 *  block format is converted as it is written). */
const winMap = (live, sid) => {
  const list = live.winTuples[sid]
  if (list && !Array.isArray(list)) return list
  live.winTuples[sid] = Object.fromEntries((list ?? []).map((t) => [t[0], t]))
  return live.winTuples[sid]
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
  for (const t of winList(live, sid)) {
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

/** The window's real size: its per-message maps plus every session's
 * open row (blocks as stored, tail as text). */
export function windowBytes(live) {
  let n = JSON.stringify(live.win).length + JSON.stringify(live.winMeta).length + JSON.stringify(live.winTuples).length + JSON.stringify(live.winDel).length
  for (const o of Object.values(live.open ?? {})) n += o.bytes
  return n
}

/** Whether the window seals at the end of a sync. */
export const windowFull = (live) => windowBytes(live) > WIN_BYTES || Object.keys(live.winMeta).length >= WIN_ITEMS

/** Plain message bytes of the share: sealed plus window (what the
 * single-response ceiling is checked against). */
export function messageBytes(live) {
  let w = 0
  for (const o of Object.values(live.open ?? {})) w += o.plain
  for (const e of Object.values(live.win ?? {})) if (e?.i !== undefined) w += JSON.stringify(e.i).length
  return w + frozenPlain(live)
}

/** Plain bytes the share's frozen rows hold. */
export function frozenPlain(live) {
  let s = 0
  for (const list of Object.values(live.rows)) for (const e of list) s += e[3] ?? e[2] ?? 0
  return s
}

/** What the share holds on the server, as stored: the frozen rows, the
 *  open rows on the content row, and the payloads (a share that moved no
 *  payload since the count existed reports without them). */
export function storedBytes(live) {
  let n = frozenBytes(live) + (live.attBytes ?? 0)
  for (const o of Object.values(live.open ?? {})) n += o.bytes
  return n
}

/** Bytes the share's frozen rows hold as stored. */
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
 * everything else lands on its session's open tail for the seal. Past
 * the budget's rows a delete still hides its message at once (its
 * bucket marker) and stays on the content row as a pending marker naming
 * the row, for `drainDeferred`. `io` counts rows: `io.put(key, value)`,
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
        const o = live.open?.[sid]
        if (o) {
          unstage(live, o, op.id)
          if (!o.blk.some((b) => b.n) && !Object.keys(o.tail).length) delete live.open[sid]
        }
        delete live.win[op.id]
        delete live.winMeta[op.id]
        const list = live.winTuples[sid]
        if (Array.isArray(list)) {
          const rest = list.filter((t) => t[0] !== op.id)
          if (rest.length) live.winTuples[sid] = rest
          else delete live.winTuples[sid]
        } else if (list) {
          delete list[op.id]
          if (!Object.keys(list).length) delete live.winTuples[sid]
        }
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
      delete live.mrefs?.[op.id]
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
      if (sealed !== undefined ? sealed === op.h : (await sealedHashOf(storage, sid, n, op.id)) === op.h) continue
    }
    const o = openRow(live, sid)
    // the same id changing again before its seal: its earlier copy goes
    if (live.win[op.id]) unstage(live, live.open[live.winMeta[op.id]?.[0]] ?? o, op.id)
    stage(live, o, op.id, rev, op.json)
    live.winMeta[op.id] = [sid, op.h]
    noteRefs(live, op.id, op.json)
    winMap(live, sid)[op.id] = tupleOf(op.item, op.json.length)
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
  // a tail that has reached its block size closes now: the content row
  // carries compressed bytes from here on instead of plain text
  settleOpen(live)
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
// files) as items of their own and keeps `media:<sha256>` references. A
// payload is stored as its bytes, compressed when that saves at least a
// tenth (text yes, a picture or any other already-compressed file
// never), packed end to end into rows `a:<n>` of at most ATT_BIN_BYTES:
// never under `i:`, so no page, skeleton or delta ever lists them.
// `attix`, a row of its own that is written only when payloads come or
// go, locates them: {next, open, openBytes, at: {hash: [row, offset,
// length, packed, writtenAt]}, meta: {hash: {m, name, b}}}. The first
// attachment format kept base64 text in `att` objects and its index on
// the content row (`live.attAt`): a share still carrying that is
// cleared of it by `convertRows`, and the plugin sends its payloads
// again.

/** one packed payload row holds at most this many bytes: a stored value
 *  may reach 8 MB, and the row carries its envelope besides */
export const ATT_BIN_BYTES = ROW_MAX
/** a single payload's base64 cap (the plugin sends at most 6,000,000) */
export const ATT_MAX_B64 = 7_000_000
export const ATT_HASH_RE = /^[0-9a-f]{64}$/
/** a frame that removed or rewrote no message body still sweeps this
 *  often: a sealed message rewritten elsewhere leaves no churn signal */
export const ATT_SWEEP_MS = 24 * 60 * 60_000
export const ATT_KEY = "attix"
export const attBinKey = (n) => `a:${n}`

/** A payload whose bytes do not hash to the name it travels under: the
 *  frame is refused as final (the plugin sets it aside and says so). */
export class BadAttachment extends Error {
  constructor(hash) {
    super(`attachment ${hash.slice(0, 12)} does not hash to its name`)
    this.hash = hash
  }
}

/** The attachment index row: where every payload sits. */
export async function readAttix(storage) {
  const ix = await storage.get(ATT_KEY)
  return ix && typeof ix === "object" && ix.at && typeof ix.at === "object" ? ix : { next: 1, open: 0, openBytes: 0, at: {}, meta: {} }
}

const shaHex = async (bytes) => {
  const buf = await crypto.subtle.digest("SHA-256", bytes)
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Append payloads to the bins. A payload is `{hash, mime, name?, b,
 *  bytes, packed, w}` with `bytes` as stored and `b` its size as sent; a
 *  hash the share already holds is skipped, so a replay stores nothing.
 *  Each bin touched is written once, then the index row. Returns the
 *  payloads stored. */
async function packPayloads(storage, ix, list, io) {
  ix.meta ??= {}
  const bins = new Map() // bin number -> what it holds now and what joins
  let stored = 0
  for (const p of list) {
    if (ix.at[p.hash]) continue
    const size = p.bytes.length + 64
    if (!ix.open || ix.openBytes + size > ATT_BIN_BYTES) {
      ix.open = ix.next++
      ix.openBytes = 0
    }
    let bin = bins.get(ix.open)
    if (!bin) {
      const prev = await storage.get(attBinKey(ix.open))
      bin = { prev: prev && typeof prev === "object" && prev.buf ? prev.buf : new Uint8Array(0), parts: [], bytes: 0 }
      bins.set(ix.open, bin)
    }
    ix.at[p.hash] = [ix.open, bin.prev.length + bin.bytes, p.bytes.length, p.packed ? 1 : 0, p.w]
    ix.meta[p.hash] = { m: p.mime, ...(p.name ? { name: p.name } : {}), b: p.b }
    bin.parts.push(p.bytes)
    bin.bytes += p.bytes.length
    ix.openBytes += size
    ix.total = (ix.total ?? 0) + size
    stored++
  }
  if (!stored) return 0
  for (const [n, bin] of bins) {
    const buf = new Uint8Array(bin.prev.length + bin.bytes)
    buf.set(bin.prev, 0)
    let at = bin.prev.length
    for (const part of bin.parts) {
      buf.set(part, at)
      at += part.length
    }
    await io.put(attBinKey(n), { n, buf })
  }
  await io.put(ATT_KEY, ix)
  return stored
}

/** Pack a frame's attachment items into the rows `a:<n>`. `atts` maps
 *  hash -> item; a hash the share already holds is skipped, so a replay
 *  stores nothing. A payload is stored once its bytes were checked
 *  against its hash (`BadAttachment` otherwise). Returns the payloads
 *  stored. */
export async function storeAttachments(storage, live, atts, io, now = Date.now()) {
  if (!atts?.size) return 0
  const ix = await readAttix(storage)
  const list = []
  for (const [hash, it] of atts) {
    if (ix.at[hash]) continue
    const d = it.data
    const plain = decodeBase64(d.data)
    if ((await shaHex(plain)) !== hash) throw new BadAttachment(hash)
    const { bytes, packed } = compressBytes(plain)
    list.push({
      hash,
      mime: String(d.mime ?? "application/octet-stream").slice(0, 128),
      name: typeof d.name === "string" && d.name ? d.name.slice(0, 512) : undefined,
      b: plain.length,
      bytes,
      packed,
      w: now,
    })
  }
  const stored = await packPayloads(storage, ix, list, io)
  if (stored) live.attBytes = ix.total
  return stored
}

/** Move a share's payloads of the first attachment format (base64 text
 *  in `att` objects, indexed on the content row) into byte rows. Each
 *  is checked against its hash again; one that fails is left out. One
 *  old row at a time, each deleted before its payloads are packed, so
 *  memory holds one row's worth and no new row takes an old number. */
async function convertLegacyAttachments(storage, live, io) {
  const ix = await readAttix(storage)
  const keys = await listKeys(storage, "a:")
  for (const key of keys) {
    const n = Number(key.slice(2))
    if (n >= ix.next) ix.next = n + 1
  }
  for (const key of keys) {
    const bin = await storage.get(key)
    const list = []
    for (const [hash, e] of Object.entries(bin && typeof bin === "object" ? bin.att ?? {} : {})) {
      if (ix.at[hash] || !ATT_HASH_RE.test(hash) || typeof e?.d !== "string") continue
      const plain = decodeBase64(e.d)
      if ((await shaHex(plain)) !== hash) continue
      const { bytes, packed } = compressBytes(plain)
      list.push({
        hash,
        mime: String(e.m ?? "application/octet-stream").slice(0, 128),
        name: typeof e.name === "string" && e.name ? e.name.slice(0, 512) : undefined,
        b: Number(e.b) || plain.length,
        bytes,
        packed,
        w: live.attAt[hash]?.[1] ?? e.w ?? 0,
      })
    }
    await io.delete([key])
    await packPayloads(storage, ix, list, io)
  }
  live.attBytes = ix.total
}

/** every `media:` hash a list of items references */
export function referencedHashes(items) {
  const out = new Set()
  for (const item of items) {
    if (item === undefined || item === null) continue
    for (const h of mediaRefsOf(item)) out.add(h)
  }
  return out
}

/** a snapshot embeds at most this much payload (base64 characters): the
 *  file is built in one string, and a share may hold far more */
export const ATT_SNAPSHOT_MAX_CHARS = 24_000_000

/** Every `media:` hash the share's messages reference, decided from the
 * content row. A share from before the block format carries no `mrefs`
 * yet: its bodies are read once, here, until its conversion builds them. */
async function referencedAll(storage, live) {
  if (live.mrefsBuilt === true) return new Set(Object.values(live.mrefs ?? {}).flat())
  const referenced = new Set()
  const note = (it) => {
    for (const h of mediaRefsOf(it)) referenced.add(h)
  }
  for (const w of Object.values(live.win ?? {})) if (w?.i !== undefined) note(w.i)
  for (const o of Object.values(live.open ?? {})) for (const [, , it] of openEntries(o)) note(it)
  for (const [sid, rows] of Object.entries(live.rows ?? {})) {
    for (const [n] of rows) for (const [, , it] of rowEntries(await storage.get(segKey(sid, n)))) note(it)
  }
  return referenced
}

/** Delete the payloads no message references any more. The decision is a
 *  complete scan of every `media:` reference the share's messages hold
 *  (the content row's `mrefs`), never a running count: a miscount must
 *  not be able to delete a picture a message still shows. A payload
 *  younger than `grace` waits (its message may still be travelling:
 *  attachments ride ahead of it). One scan per `every`, or per `sweep`
 *  when `sweepOnly` (the frame itself removed and rewrote nothing). A
 *  share in the block format needs no body read for it. A payload
 *  removed leaves no dead bytes: its row is rewritten without them and
 *  the survivors behind it move up. Hashes deleted are appended to
 *  `gone` (the ack tells the plugin, which would otherwise never send
 *  them again). Returns the payload rows written or removed (the index
 *  row is one more). */
export async function gcAttachments(storage, live, io, { now = Date.now(), grace = 60 * 60_000, every = 5 * 60_000, sweep = ATT_SWEEP_MS, sweepOnly = false, gone } = {}) {
  const ix = await readAttix(storage)
  const at = ix.at
  if (!Object.keys(at).length) return 0
  const wait = sweepOnly ? sweep : every
  if (live.attGCAt !== undefined && now - live.attGCAt < wait) return 0
  live.attGCAt = now
  const referenced = await referencedAll(storage, live)
  const dead = Object.keys(at).filter((hash) => !referenced.has(hash) && now - at[hash][4] > grace)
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
    const goneRanges = hashes.map((h) => at[h]).sort((a, b) => a[1] - b[1])
    ix.total = Math.max(0, (ix.total ?? 0) - goneRanges.reduce((s, r) => s + r[2] + 64, 0))
    if (bin?.buf) {
      const keep = new Uint8Array(bin.buf.length - goneRanges.reduce((s, r) => s + r[2], 0))
      let from = 0
      let to = 0
      for (const r of goneRanges) {
        keep.set(bin.buf.subarray(from, r[1]), to)
        to += r[1] - from
        from = r[1] + r[2]
      }
      keep.set(bin.buf.subarray(from), to)
      if (keep.length) await io.put(key, { n, buf: keep })
      else await io.delete([key])
      // the survivors behind a removed payload move up
      for (const [hash, loc] of Object.entries(at)) {
        if (loc[0] !== n || hashes.includes(hash)) continue
        loc[1] -= goneRanges.filter((r) => r[1] < loc[1]).reduce((s, r) => s + r[2], 0)
      }
    }
    rows++
    for (const hash of hashes) {
      delete at[hash]
      delete ix.meta[hash]
      gone?.push(hash)
    }
  }
  // the open bin's room is what it holds now
  if (byRow.has(ix.open)) {
    ix.openBytes = 0
    for (const loc of Object.values(at)) if (loc[0] === ix.open) ix.openBytes += loc[2] + 64
  }
  await io.put(ATT_KEY, ix)
  live.attBytes = ix.total
  return rows
}

/** One stored payload by hash: `{bytes, m, name, b, w}` with the bytes
 *  as the plugin sent them, or null when the share holds none (never
 *  fetched, swept, or nothing ever referenced it). `ix` is the index
 *  row, for a caller that reads several. */
export async function readAttachment(storage, hash, ix) {
  const index = ix ?? (await readAttix(storage))
  const at = index.at?.[hash]
  if (!at) return null
  const buf = (await storage.get(attBinKey(at[0])))?.buf
  if (!buf || at[1] + at[2] > buf.length) return null
  let bytes = buf.slice(at[1], at[1] + at[2])
  if (at[3]) bytes = decompressBytes(bytes)
  return { bytes, m: index.meta?.[hash]?.m, name: index.meta?.[hash]?.name, b: bytes.length, w: at[4] }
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

/** Turn a session's open row into a frozen row: the tail closes, every
 * block is carried as it is, and the ids in `out` (changed sealed
 * messages: written to their own rows already, or waiting for a later
 * step) leave it; those in `waiting` move to the fresh open row that
 * replaces this one. Returns the row, or null when nothing remains. The
 * session's open row is gone (or replaced) afterwards. */
function freezeOpen(live, sid, o, out, waiting) {
  closeTail(live, o, 0)
  const next = out.size ? newOpen() : null
  const blk = []
  const place = [] // index of the old row's blocks in the new one (-1 = gone)
  o.blk.forEach((b, bi) => {
    place[bi] = -1
    if (!b.n) return
    let keep = { ...b }
    if (out.size) {
      const entries = unpackBlock(b)
      if (entries.some((e) => out.has(e[0]))) {
        const stay = []
        for (const e of entries) {
          if (!out.has(e[0])) stay.push(e)
          else if (waiting.has(e[0])) stage(live, next, e[0], e[1], JSON.stringify(e[2]))
        }
        if (!stay.length) return
        keep = packEntries(stay.map(toText)) // its ids are its own: the positions the window knew no longer hold
      }
    }
    place[bi] = blk.push(keep) - 1
  })
  // the ids of an untouched block, from the window's positions: the
  // block is not decompressed for them
  const ids = blk.map((b) => (b.ids ? null : []))
  for (const [id, w] of Object.entries(live.win)) {
    const at = w?.at
    if (!Array.isArray(at) || live.winMeta[id]?.[0] !== sid) continue
    const bi = place[at[0]]
    if (bi >= 0 && ids[bi]) ids[bi][at[1]] = id
  }
  blk.forEach((b, bi) => {
    if (b.ids) return
    // a place the window did not name (it always does): read the block
    // for its ids rather than store a hole
    const list = ids[bi]
    b.ids = list.length === b.n && list.every(Boolean) ? list : unpackBlock(b).map((e) => e[0])
  })
  if (next && (next.blk.length || Object.keys(next.tail).length)) {
    recount(next)
    live.open[sid] = next
  } else delete live.open[sid]
  return blk.length ? finishRow({ n: allocRow(live, sid), blk }) : null
}

/**
 * Seal the window when it is full. Per session: the open row becomes a
 * frozen row as it is, changed sealed messages rewrite theirs under a
 * new number, the tuples fold into the buckets, pending delete markers
 * fold in, and the session's window empties. Changed sealed messages
 * rewrite whole rows, as many as `budget.left` allows: the rest stay in
 * the window (readers see a window entry over its frozen copy) and set
 * `budget.deferred`, for the caller's next step. Returns the rows
 * written.
 */
export async function sealIfNeeded(storage, live, io, force = false, budget = newBudget()) {
  if (!force && !windowFull(live)) return 0
  let rows = 0
  const sids = new Set()
  for (const e of Object.values(live.winMeta)) sids.add(e[0])
  for (const sid of Object.keys(live.winTuples)) sids.add(sid)
  for (const sid of Object.keys(live.open ?? {})) sids.add(sid)
  for (const m of Object.values(live.winDel)) sids.add(m.sid)
  for (const sid of sids) {
    const idx = await sessionIndex(storage, live, sid)
    const buckets = idx.buckets
    // a window entry may still sit in a frozen row (a changed sealed
    // message): the buckets know, the overlay locator does not
    const sealedIn = new Map()
    const sealedHash = new Map()
    for (const b of buckets) {
      for (const [id, v] of Object.entries(b.l)) {
        sealedIn.set(id, locRow(v))
        if (locHash(v) !== undefined) sealedHash.set(id, locHash(v))
      }
    }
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
    // changed sealed messages: their rows rewrite under a new number, the
    // one block each sits in compressed again
    for (const [n, ids] of rowIds) {
      const change = new Map() // id -> [rev, item]
      for (const id of ids) {
        if (waiting.has(id)) continue
        const it = winItem(live, id)
        if (it !== undefined) change.set(id, [live.win[id].r, it])
      }
      if (!change.size) continue
      const old = (await storage.get(segKey(sid, n))) ?? emptyRow(n)
      // a delete still waiting for this row leaves with the rewrite
      const drop = new Set(pendingOn(live, sid, n))
      for (const id of drop) delete live.winDel[id].n
      let row
      if (Array.isArray(old.blk)) {
        const pos = rowPositions(old)
        const blk = [...old.blk]
        const byBlock = new Map()
        const loose = []
        for (const id of [...drop, ...change.keys()]) {
          const p = pos.get(id)
          if (!p) {
            if (change.has(id)) loose.push(id) // its locator outlived its body: it joins the row rather than vanishing
            continue
          }
          if (!byBlock.has(p[0])) byBlock.set(p[0], [new Set(), new Map()])
          if (drop.has(id)) byBlock.get(p[0])[0].add(id)
          if (change.has(id)) byBlock.get(p[0])[1].set(id, change.get(id))
        }
        for (const [bi, [gone, changed]] of byBlock) blk[bi] = repack(blk[bi], gone, changed)
        if (loose.length) blk.push(packEntries(loose.map((id) => toText([id, ...change.get(id)]))))
        row = finishRow({ ...old, blk })
      } else {
        // a row from before the block format becomes one as it is rewritten
        const kept = rowEntries(old).filter((e) => !drop.has(e[0]) && !change.has(e[0]))
        for (const [id, , it] of kept) if (!live.win[id]) noteRefs(live, id, it)
        row = buildRow(n, [...kept.map(toText), ...[...change].map(([id, [r, it]]) => [id, r, JSON.stringify(it)])])
      }
      const nn = allocRow(live, sid)
      row.n = nn
      await io.put(segKey(sid, nn), row)
      live.gc.push(segKey(sid, n))
      setRows(live, sid, [...(rowsOf(live, sid) ?? [])].map((e) => (e[0] === n ? rowEntry(nn, row) : e)))
      for (const id of rowPositions(row).keys()) rowOf.set(id, [nn, live.winMeta[id]?.[1] ?? sealedHash.get(id) ?? old.h?.[id]])
    }
    // new messages: the session's open row becomes a frozen row as it is
    const open = live.open?.[sid]
    // a window the conversion has not reached (a row from before the
    // format) keeps its bodies: sealing them into nothing would lose them
    if (!open && wids.some((id) => !sealedIn.has(id))) continue
    const out = new Set() // window ids that must not join the new row
    for (const id of wids) if (sealedIn.has(id)) out.add(id)
    const frozen = open ? freezeOpen(live, sid, open, out, waiting) : null
    if (frozen) {
      await io.put(segKey(sid, frozen.n), frozen)
      setRows(live, sid, [...(rowsOf(live, sid) ?? []), rowEntry(frozen.n, frozen)])
      rows++
      for (const id of frozen.blk.flatMap((b) => b.ids)) if (id) rowOf.set(id, [frozen.n, live.winMeta[id]?.[1]])
    }
    // tuples fold into the buckets: an id keeps the bucket it had
    let last = buckets[buckets.length - 1]
    if (!last) {
      last = { t: [], l: {}, d: {}, dmax: 0 }
      buckets.push(last)
    }
    for (const t of winList(live, sid)) {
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
      const at = rowOf.get(id)
      if (at) b.l[id] = locOf(at[0], at[1])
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
    const rest = winMap(live, sid)
    for (const id of Object.keys(rest)) if (!waiting.has(id)) delete rest[id]
    if (Object.keys(rest).length) live.winTuples[sid] = rest
    else delete live.winTuples[sid]
    bump(live, sid)
  }
  return rows
}

/** Dropped sessions remembered on the content row, at most: past it the
 *  oldest are forgotten. Their records are still refused frame by frame;
 *  only a messages-only replay of one can land again (hidden in the
 *  viewer, as it was before). */
const DROPPED_MAX = 2000

/**
 * Drop the sessions another tool started under the shared one (Magic
 * Context's; `isExternalSession` in share-index.mjs) with everything of
 * theirs: frozen rows, index buckets, window state, skeleton rows, and
 * their summary and private facts on the control row. Nothing a reader
 * could reach changes: the viewer lists a child only when a task call
 * spawned it. So no rev moves and nothing is broadcast.
 *
 * Two passes in one. (1) The frame's own session records (`pending`):
 * one that is external is dropped at once, on every write, so a plugin
 * older than the task-named-children rule (2026-11-30) cannot put one
 * back. (2) What the share already stores: once per rule version
 * (`PRUNE_VERSION`), at most `budget.left` sessions per call; the rest
 * wait and set `budget.deferred`. A dropped session is remembered
 * (`live.dropped`): a frame that names it again lands nothing. With
 * `mark` false and nothing left to drop nothing is written either (the
 * plugin-attach pass): the next write marks the share for free.
 * `root` is the share's own session, never a candidate; `named` the
 * children the frame's own task calls name, by parent; `linked` the
 * sessions whose prompt the frame carries with the plugin's back-link
 * stamp (a real subagent on shares older than the call stamp). Returns
 * the rows written, the sessions dropped (which the frame's own items
 * must be cleared of), whether this call marked the share, and
 * `complete` when the stored pass ran to its end.
 */
export async function pruneSessions(storage, live, io, budget = newBudget(), { mark = true, pending = [], root, named, linked } = {}) {
  const out = { rows: 0, dropped: [], marked: false, complete: false }
  // the share's own session is never a candidate: shared on purpose,
  // whatever it is
  const own = (sid) => sid !== root
  // `named`: parent -> the children the FRAME's own task calls name. The
  // frame's messages are not stored yet when this runs, so without them
  // a call and the child it spawned, arriving together, would read as
  // unrelated. `linked`: sessions whose prompt the frame carries with
  // the plugin's back-link stamp
  const frameNamed = (parent) => named?.get(parent) ?? NO_CHILDREN
  const frameLinked = linked ?? NO_CHILDREN
  const flagged = live.pruned === PRUNE_VERSION
  // a record is a candidate by parent and kind alone; whether a call
  // names it is read afterwards, from its parent's index
  const kind = (d) => isExternalSession(d, NO_CHILDREN)
  const fresh = pending.filter((d) => kind(d) && own(d.id) && !Object.hasOwn(live.dropped ?? {}, d.id))
  if (flagged && !fresh.length) return out
  // a session's record is the authority on its parent, title and agent
  const sessions = new Map()
  for (const d of fresh) sessions.set(d.id, d)
  if (!flagged) {
    await scan(storage, "i:session/", (page) => {
      for (const v of page.values()) {
        const it = rowItem(v)
        // a deleted session's record is no candidate (Bun parity)
        if (v?.d === 1) continue
        if (it?.type === "session" && it.data && typeof it.data.id === "string" && !sessions.has(it.data.id)) sessions.set(it.data.id, it.data)
      }
    })
  }
  const namedIn = new Map() // parent -> the children its task calls name
  const gone = live.dropped ?? {} // sessions an earlier pass dropped
  const verdict = new Map() // candidate -> "drop" | "keep"
  for (const [sid, d] of sessions) {
    if (!kind(d) || !own(sid) || Object.hasOwn(gone, sid)) continue
    if (Object.hasOwn(gone, d.parentID)) {
      // a dropped session's children follow it, whatever it called: its
      // record is gone, and with it their line to the shared session
      verdict.set(sid, "drop")
      continue
    }
    if (!namedIn.has(d.parentID)) namedIn.set(d.parentID, new Set([...frameNamed(d.parentID), ...namedChildren((await sessionIndex(storage, live, d.parentID)).tuples)]))
    verdict.set(sid, namedIn.get(d.parentID).has(sid) || frameLinked.has(sid) || (await backLinked(storage, live, sid)) ? "keep" : "drop")
  }
  // a parent this pass drops takes the children of the tool's kind with it
  for (let again = true; again; ) {
    again = false
    for (const [sid, d] of sessions) {
      if (verdict.get(sid) !== "keep" || verdict.get(d.parentID) !== "drop") continue
      verdict.set(sid, "drop")
      again = true
    }
  }
  const freshIds = new Set(fresh.map((d) => d.id))
  const pendingExt = []
  const storedExt = []
  for (const [sid, v] of verdict) {
    if (v !== "drop") continue
    // the frame's own cost no row work and are never left for a step
    ;(freshIds.has(sid) ? pendingExt : storedExt).push(sid)
  }
  const now = pendingExt.concat(storedExt.slice(0, Math.max(0, budget.left)))
  const storedLeft = storedExt.length - (now.length - pendingExt.length)
  // `complete`: the stored pass ran to its end, so a caller that writes
  // the content row anyway may set the mark for free
  out.complete = !flagged && storedLeft === 0
  if (storedLeft > 0) budget.deferred = true
  if (mark && out.complete && !flagged) {
    live.pruned = PRUNE_VERSION
    out.marked = true
  }
  if (!now.length) return out
  budget.left -= now.length - pendingExt.length
  // legacy v1 part rows are listed once per pass (one call on a share
  // that has none), never per message
  const partKeys = await listKeys(storage, "i:part/")
  out.rows = await dropSessions(storage, live, io, now, partKeys)
  out.dropped = now
  return out
}

/** Whether a prompt of a stored session carries the plugin's back-link
 *  stamp (`metadata.toolCallID`): shares older than the call stamp name
 *  a real subagent this way only (the viewer's own fallback for them,
 *  over every prompt). Only the blocks holding its prompts are read. */
async function backLinked(storage, live, sid) {
  const idx = await sessionIndex(storage, live, sid)
  // bounded: a subagent's stamp sits on the prompts its calls paired,
  // and no session of the tool has anything near this many
  const prompts = idx.tuples.filter((x) => x[3] === "user").slice(0, 64)
  if (!prompts.length) return false
  const { items } = await bodiesFor(storage, live, sid, prompts, idx)
  return items.some((it) => typeof it?.data?.metadata?.toolCallID === "string")
}

/** Sessions remembered as dropped that a frame takes back. A session
 *  comes back only through its own parent: the frame's record of it,
 *  with a parent that stays and a task call of that parent naming it
 *  (this frame's, or one already stored); a call of the frame for a
 *  session whose record it does not carry (the stored record then names
 *  the parent); or a prompt of the session's own with the back-link
 *  stamp, again under a parent that stays. `named` is parent ->
 *  children (the frame's calls), `linked` the sessions whose stamped
 *  prompts the frame carries, `pending` the frame's session records.
 *  Clears them from `live.dropped` and returns them: the caller lets
 *  their items land and writes the content row. */
export async function takeBackSessions(storage, live, named, linked, pending) {
  const out = []
  const dropped = live.dropped ?? {}
  const stays = (sid) => typeof sid === "string" && !!sid && !Object.hasOwn(dropped, sid)
  const storedParent = async (child) => rowItem(await storage.get("i:session/" + child))?.data?.parentID
  for (const d of pending ?? []) {
    const child = d?.id
    if (typeof child !== "string" || !Object.hasOwn(dropped, child) || !stays(d.parentID)) continue
    const callers = new Set([...(named?.get(d.parentID) ?? []), ...namedChildren((await sessionIndex(storage, live, d.parentID)).tuples)])
    if (!callers.has(child)) continue
    delete dropped[child]
    out.push(child)
  }
  for (const [caller, children] of named ?? []) {
    // a dropped session's calls say nothing
    if (!stays(caller)) continue
    for (const child of children) {
      if (typeof child !== "string" || !Object.hasOwn(dropped, child)) continue
      if ((pending ?? []).some((d) => d?.id === child)) continue
      if ((await storedParent(child)) !== caller) continue
      delete dropped[child]
      out.push(child)
    }
  }
  for (const sid of linked ?? []) {
    if (typeof sid !== "string" || !Object.hasOwn(dropped, sid)) continue
    const record = (pending ?? []).find((d) => d?.id === sid)
    if (!stays(record ? record.parentID : await storedParent(sid))) continue
    delete dropped[sid]
    out.push(sid)
  }
  return out
}
const NO_CHILDREN = new Set()

/** Remove the sessions `sids` from the share: every row of theirs is
 *  deleted in this transaction (nothing sealed is loaded), and the
 *  control row loses their summary and private facts. Returns the rows
 *  written. */
async function dropSessions(storage, live, io, sids, partKeys) {
  const keys = []
  const maybe = []
  const messageIds = new Set()
  live.dropped ??= {}
  for (const sid of sids) {
    // its message ids from the index alone (buckets and window, no frozen
    // row): their media references go, and legacy v1 part rows with them.
    // A part key is `i:part/<message id>/<part id>`: its owner is exact
    // only when neither id holds a slash, so such ids keep their rows
    const ids = (await sessionIndex(storage, live, sid)).tuples.map((t) => t[0])
    for (const id of ids) {
      delete live.mrefs?.[id]
      if (!id.includes("/")) messageIds.add(id)
    }
    // rows and buckets are listed on the content row, committed with them
    for (const e of rowsOf(live, sid) ?? []) keys.push(segKey(sid, e[0]))
    for (let b = 0, n = live.ix?.[sid] ?? 0; b < n; b++) keys.push(ixKey(sid, b))
    maybe.push("i:session/" + sid, "i:model/" + sid, "i:session_diff/" + sid)
    keys.push(...(await listKeys(storage, `i:system_prompt/${sid}/`)), ...(await listKeys(storage, `i:tools/${sid}/`)))
    for (const [id, m] of Object.entries(live.winMeta)) {
      if (m?.[0] !== sid) continue
      delete live.win[id]
      delete live.winMeta[id]
      delete live.mrefs?.[id]
    }
    for (const [id, m] of Object.entries(live.winDel)) if (m?.sid === sid) delete live.winDel[id]
    delete live.winTuples?.[sid]
    delete live.open?.[sid]
    delete live.rows?.[sid]
    delete live.ix?.[sid]
    delete live.ixD?.[sid]
    delete live.sv?.[sid]
    delete live.nextRow?.[sid]
    delete live.summaries?.[sid]
    if (Array.isArray(live.gc)) live.gc = live.gc.filter((k) => !k.startsWith(`m:${sid}:`))
    live.dropped[sid] = 1
  }
  // the part rows, one pass over the listed keys
  for (const k of partKeys) {
    const rest = k.slice(7)
    const slash = rest.indexOf("/")
    // a remainder holding a slash may belong to a longer message id
    if (slash < 0 || rest.indexOf("/", slash + 1) >= 0) continue
    if (messageIds.has(rest.slice(0, slash))) keys.push(k)
  }
  // readers' index copies are keyed on the epoch: one change retires them all
  live.epoch = crypto.randomUUID()
  const gone = Object.keys(live.dropped)
  for (const k of gone.slice(0, Math.max(0, gone.length - DROPPED_MAX))) delete live.dropped[k]
  // a skeleton row the share never held is not deleted: a delete counts
  // as a write whether or not anything goes (these three are small, so
  // they are looked up; a frozen row is never loaded for this)
  const held = await getMany(storage, [...new Set(maybe)])
  const dead = [...new Set(keys)].concat(maybe.filter((k) => held.has(k)))
  if (dead.length) await io.delete(dead)
  let rows = dead.length
  // the control row has writers off this chain: only these sessions'
  // entries go, on the row as it is now
  const meta = await storage.get("meta")
  let touched = false
  for (const sid of sids) {
    if (meta?.summaries && Object.hasOwn(meta.summaries, sid)) {
      delete meta.summaries[sid]
      touched = true
    }
    if (meta?.private && Object.hasOwn(meta.private, sid)) {
      delete meta.private[sid]
      touched = true
    }
  }
  if (touched) {
    await io.put("meta", meta)
    rows++
  }
  return rows
}

/** Items changed since a rev, tombstones included: the window's entries
 * and the frozen blocks whose newest write is past the rev, and the
 * pending and sealed delete markers. Skeleton rows are the caller's.
 * Returns null when the plain text the delta would read exceeds
 * `maxBytes` (the single-response ceiling): the caller answers 413
 * instead of materializing the share. */
export async function deltaSince(storage, live, since, maxBytes = Infinity) {
  // what the answer may hold, as plain text: the window, then the frozen
  // rows whose newest write is past the rev. A row whose oldest write is
  // past it counts whole; one that straddles it counts whole only while
  // that stays under the ceiling, and is read for its blocks' own revs
  // otherwise
  let bytes = JSON.stringify(live.winDel).length
  const open = live.open ?? {}
  for (const o of Object.values(open)) {
    for (const b of o.blk) if (b.rmax > since) bytes += b.plain
    for (const t of Object.values(o.tail)) if (t.r > since) bytes += t.s.length
  }
  for (const [id, w] of Object.entries(live.win)) if (w?.i !== undefined && w.r > since) bytes += JSON.stringify(w.i).length
  const plan = []
  const straddle = []
  for (const [sid, list] of Object.entries(live.rows)) {
    for (const e of list) {
      if (e[1] <= since) continue
      const plain = e[3] ?? e[2] ?? 0
      bytes += plain
      // a row from before the block format carries no oldest rev
      if (e[4] !== undefined && e[4] > since) plan.push([sid, e[0]])
      else straddle.push([sid, e[0], plain])
    }
  }
  for (const [sid, dmax] of Object.entries(live.ixD)) {
    if (dmax.some((r) => r > since) && !rowsOf(live, sid)) bytes += 64 * 1024 // markers of a session without rows
  }
  if (bytes > maxBytes && straddle.length) {
    // the coarse count went past the ceiling: the straddling rows decide
    // with the blocks they actually hold past the rev
    for (const [sid, n, plain] of straddle) {
      bytes -= plain
      const row = await storage.get(segKey(sid, n))
      if (!Array.isArray(row?.blk)) {
        bytes += plain
        plan.push([sid, n])
        continue
      }
      let here = 0
      for (const b of row.blk) if (b.rmax > since) here += b.plain
      bytes += here
      if (here) plan.push([sid, n])
    }
  } else plan.push(...straddle.map(([sid, n]) => [sid, n]))
  if (bytes > maxBytes) return null
  const out = []
  const seenTombs = new Set()
  for (const w of Object.values(live.win)) if (w?.i !== undefined && w.r > since) out.push(w.i)
  for (const o of Object.values(open)) {
    for (const t of Object.values(o.tail)) if (t.r > since) out.push(JSON.parse(t.s))
    for (const b of o.blk) if (b.rmax > since) for (const [id, r, it] of unpackBlock(b)) if (r > since && !live.winDel[id]) out.push(it)
  }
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
    // frozen copy is older, and a viewer merges last-wins. Only the
    // blocks written past the rev are opened
    const entries = Array.isArray(row.blk) ? row.blk.filter((b) => b.rmax > since).flatMap(unpackBlock) : rowEntries(row)
    for (const [id, r, it] of entries) if (r > since && !live.winDel[id] && !live.win[id]) out.push(it)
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
 * `sessionIndex`. A window entry reads its session's tail or the one
 * block it sits in; a sealed one its row, and of it only the blocks the
 * page needs. A body that is missing (its row rewritten by a seal that
 * committed after the reader loaded the hot row) is counted, never
 * skipped silently: the caller re-reads the hot row and retries. `stats`
 * (optional) counts what was read: `window` bodies, and per frozen row
 * `rows` and `bytes` (block rows) or `old` (a row from before the block
 * format, which carries no size to count). */
export async function bodiesFor(storage, live, sid, tuples, index, stats) {
  const got = new Map() // id -> stored JSON
  const byRow = new Map()
  const open = live.open?.[sid]
  const parsed = new Map() // open-row block -> entries
  let missing = 0
  for (const t of tuples) {
    const id = t[0]
    const n = index.loc.get(id)
    if (n === undefined || n < 0) {
      if (stats) stats.window++
      const w = live.win[id]
      const at = w?.at
      if (Array.isArray(at) && open?.blk[at[0]]) {
        if (!parsed.has(at[0])) parsed.set(at[0], unpackBlock(open.blk[at[0]]))
        const e = parsed.get(at[0])[at[1]]
        if (e && e[0] === id) got.set(id, JSON.stringify(e[2]))
        else missing++
      } else if (at === 0 && open?.tail[id]) got.set(id, open.tail[id].s)
      else if (w?.i !== undefined) got.set(id, JSON.stringify(w.i))
      else missing++
    } else {
      if (!byRow.has(n)) byRow.set(n, [])
      byRow.get(n).push(id)
    }
  }
  for (const [n, ids] of byRow) {
    const r = await rowSome(storage, sid, n, ids, stats)
    for (const [id, [, it]] of r.out) got.set(id, JSON.stringify(it))
    missing += r.missing
  }
  const items = []
  for (const t of tuples) if (got.has(t[0])) items.push(JSON.parse(got.get(t[0])))
  return { items, missing }
}

/** Every message body of the share for a whole render: the window wins
 * over a frozen copy of the same id (a changed sealed message appears
 * once, as changed), a pending delete hides its body. `missing` counts
 * rows a concurrent seal moved: the caller re-reads the hot row and
 * retries once. */
export async function fullMessages(storage, live) {
  const out = []
  const overlay = new Set(Object.keys(live.win))
  const dead = new Set(Object.keys(live.winDel))
  let missing = 0
  for (const w of Object.values(live.win)) if (w?.i !== undefined) out.push(w.i)
  for (const o of Object.values(live.open ?? {})) for (const [id, , it] of openEntries(o)) if (!dead.has(id)) out.push(it)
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
        for (const [id, , it] of rowEntries(row)) if (!overlay.has(id) && !dead.has(id)) out.push(it)
      }
    }
  }
  return { items: out, missing }
}

/**
 * Bring a share written before the block format up to it, inside a
 * write's transaction: the window's object bodies move onto their
 * sessions' open tails as text, and every frozen row still in the object
 * format is rewritten in place as blocks (its row number stands, so no
 * locator moves and no bucket is written), at most `budget.left` rows per
 * call; the rest wait and set `budget.deferred`. `mrefs` is built from
 * every body seen. A row a frame rewrites meanwhile converts as it is
 * rewritten. `fmt` is set when nothing is left. Item revs stand, so
 * `since` keeps working, and nothing a viewer sees changes. Returns the
 * rows written.
 */
export async function convertRows(storage, live, io, budget = newBudget()) {
  if (live.fmt === ROW_FORMAT) return 0
  live.open ??= {}
  live.mrefs ??= {}
  let rows = 0
  // payloads of the first attachment format (base64 text in `att`
  // objects, indexed on the content row) become byte rows here, in
  // place: nothing waits for the plugin to send them again
  if (live.attAt) {
    const before = io.rows
    await convertLegacyAttachments(storage, live, io)
    rows += io.rows - before
    delete live.attAt
    delete live.attBins
  }
  for (const [id, w] of Object.entries(live.win)) {
    if (!w || w.i === undefined) continue
    const sid = live.winMeta[id]?.[0]
    if (!sid) {
      delete live.win[id]
      delete live.winMeta[id]
      continue
    }
    const s = JSON.stringify(w.i)
    stage(live, openRow(live, sid), id, w.r, s)
    noteRefs(live, id, s)
  }
  outer: for (const sid of Object.keys(live.rows)) {
    const list = [...(live.rows[sid] ?? [])]
    setRows(live, sid, list)
    for (let i = 0; i < list.length; i++) {
      const e = list[i]
      if (e.length >= 4) continue
      if (budget.left <= 0) {
        budget.deferred = true
        break outer
      }
      budget.left--
      const old = await storage.get(segKey(sid, e[0]))
      const entries = old ? rowEntries(old) : []
      // the window's bodies were noted above and win for a message that changed since its row was written
      for (const [id, , it] of entries) if (!live.win[id]) noteRefs(live, id, it)
      const row = buildRow(e[0], entries.map(toText))
      await io.put(segKey(sid, row.n), row)
      list[i] = rowEntry(row.n, row)
      rows++
    }
  }
  if (!budget.deferred) {
    for (const sid of Object.keys(live.winTuples)) winMap(live, sid)
    live.fmt = ROW_FORMAT
    live.mrefsBuilt = true
    settleOpen(live)
  }
  return rows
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
    let cur = null // the row being filled: {n, blocks, bytes, plain, pending, pendingPlain}
    const closeBlock = () => {
      if (!cur.pending.length) return
      const b = packEntries(cur.pending)
      cur.blocks.push(b)
      cur.bytes += b.z.length + BLOCK_OVERHEAD
      cur.pending = []
      cur.pendingPlain = 0
    }
    const flushRow = async () => {
      if (!cur) return
      closeBlock()
      const row = finishRow({ n: cur.n, blk: cur.blocks })
      await io.put(segKey(sid, row.n), row)
      rowList.push(rowEntry(row.n, row))
      rows++
      cur = null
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
        noteRefs(live, id, json)
        // a block closes at the block size; a row once its stored size
        // reaches WIN_BYTES (text that barely compresses, like inline
        // base64, must not outgrow the value limit) or its text
        // MIGRATE_ROW_PLAIN
        if (cur && cur.pendingPlain + json.length > BLOCK_BYTES) {
          closeBlock()
          if (cur.bytes >= WIN_BYTES || cur.plain + json.length > MIGRATE_ROW_PLAIN) await flushRow()
        }
        if (!cur) cur = { n: ++nn, blocks: [], bytes: 0, plain: 0, pending: [], pendingPlain: 0 }
        cur.pending.push([id, v?.r ?? hot.rev ?? 0, json])
        cur.pendingPlain += json.length
        cur.plain += json.length
        if (bucket.t.length >= IX_TUPLES || Object.keys(bucket.d).length >= IX_TUPLES || bucketBytes(bucket) > BUCKET_BYTES) {
          await flushBucket()
          bucket = { t: [], l: {}, d: {}, dmax: 0 }
        }
        const tuple = byId.get(id) ?? tupleOf(it, json.length)
        growBucket(bucket, JSON.stringify(tuple).length + 110)
        bucket.t.push(tuple)
        bucket.l[id] = locOf(cur.n, await hashJson(json))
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
