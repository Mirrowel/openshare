/**
 * Share index and content paging.
 *
 * A share's message bodies are stored one per key and are never all loaded
 * into memory at once: whole-share renders exceeded the Durable Object
 * memory limit on sessions past a few thousand messages. The index is a
 * per-session ordered list of message summaries:
 *
 *   idx:<sessionID> = [[messageID, created, bytes, role, tools], ...]
 *
 * ordered by `created` ascending. Readers page through it by position with
 * a byte budget; only the page's keys are fetched from storage.
 *
 * Pure functions over storage-shaped values so both backends (the Cloudflare
 * worker and the Bun server) share one implementation.
 */

/** Message rows per page, the guard against millions of tiny rows. */
export const PAGE_ITEMS = 400
/** Serialized bytes per page; the binding cap on real sessions. */
export const PAGE_BYTES = 1_500_000
/** Tuple cap for shipping every session's index on a first frame: past
 * this, remaining sessions are omitted and the viewer pages them on
 * demand (it treats an absent index as "never fetched"). */
export const INDEX_TUPLE_CAP = 20_000

const MSG = "message/"

export function indexKey(sessionID) {
  return "idx:" + sessionID
}

export function messageKey(id) {
  return "i:" + MSG + id
}

function sessionOf(it) {
  return it?.sessionID ?? it?.data?.sessionID ?? ""
}

/** Summary tuple for one message item, or null when it is not one.
 * `bytes` is the item's serialized size: the page budget is computed from
 * the index alone, so a reader never has to load a message to size it.
 * The role is read from either wire shape (v2 `type`, v1 `role`) and is
 * always a string: a NULL here would fail the Bun index row's constraint
 * and reject the whole sync frame. */
export function tupleOf(it, bytes) {
  if (it?.type !== "message" || !it?.data?.id) return null
  const d = it.data
  let tools = 0
  if (Array.isArray(d.content)) for (const p of d.content) if (p?.type === "tool") tools++
  const role = d.type === "user" || d.role === "user" ? "user" : String(d.type ?? d.role ?? "")
  return [d.id, d.time?.created ?? 0, bytes ?? 0, role, tools]
}

const byCreated = (a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)

/**
 * Fold one upserted or deleted message item into a session's index.
 * Mutates and returns `list`; membership-only, so a content update that
 * keeps the message in place costs a sort-free in-place replace.
 */
export function indexApply(list, it, deleted, bytes) {
  const sid = sessionOf(it)
  const t = tupleOf(it, bytes)
  if (!t) return { list, sid, changed: false }
  const i = list.findIndex((e) => e[0] === t[0])
  if (deleted) {
    if (i < 0) return { list, sid, changed: false }
    list.splice(i, 1)
    return { list, sid, changed: true }
  }
  if (i < 0) {
    list.push(t)
    list.sort(byCreated)
    return { list, sid, changed: true }
  }
  const prev = list[i]
  const sizeChanged = t[2] !== prev[2] || t[3] !== prev[3] || t[4] !== prev[4]
  if (prev[1] === t[1]) {
    list[i] = t
    return { list, sid, changed: sizeChanged }
  }
  list[i] = t
  list.sort(byCreated)
  return { list, sid, changed: true }
}

/**
 * Build a session's index from stored rows without holding the bodies:
 * the caller feeds storage pages in, each page is reduced to tuples and
 * released before the next is read. A row's size is measured here, once.
 */
export function indexFromRows(indexes, rows) {
  for (const v of rows) {
    if (v && v.d === 1) continue
    const it = v && typeof v === "object" && v.i !== undefined && v.r !== undefined ? v.i : v
    const t = tupleOf(it, JSON.stringify(v).length)
    if (!t) continue
    const sid = sessionOf(it)
    ;(indexes[sid] ??= []).push(t)
  }
}

export function indexFinish(indexes) {
  for (const sid of Object.keys(indexes)) indexes[sid].sort(byCreated)
  return indexes
}

/**
 * Resolve the page before a cursor for one session.
 *
 * `cursor` is the index position the previous page started at (the oldest
 * message it carried). Pages walk newest to oldest: the first page is the
 * tail of the index. Returns the tuples plus the next cursor, or null when
 * nothing remains.
 *
 * @returns {{ tuples: Array, cursor: number | null } | null}
 */
export function pageBefore(list, cursor) {
  if (!Array.isArray(list) || list.length === 0) return null
  let end = cursor == null ? list.length : Math.min(cursor, list.length)
  if (end <= 0) return null
  let start = end
  let bytes = 0
  while (start > 0 && end - start < PAGE_ITEMS) {
    const b = list[start - 1][2] || 0
    if (start < end && bytes + b > PAGE_BYTES) break
    bytes += b
    start--
  }
  return { tuples: list.slice(start, end), cursor: start > 0 ? start : null }
}

/** The storage keys for a page's tuples. */
export function pageKeys(tuples) {
  return tuples.map((t) => messageKey(t[0]))
}

/**
 * Resolve the page that STARTS at (or before) an index position and runs
 * toward newer messages — the gap filler after a seek jumped past rows.
 * Same budget as `pageBefore`; `cursor` is the position the previous page
 * ended at (exclusive). Returns null once the index end is reached.
 *
 * @returns {{ tuples: Array, cursor: number | null } | null}
 */
export function pageAfter(list, cursor) {
  if (!Array.isArray(list) || list.length === 0) return null
  let start = cursor == null ? 0 : Math.max(0, Math.min(cursor, list.length))
  if (start >= list.length) return null
  let end = start
  let bytes = 0
  while (end < list.length && end - start < PAGE_ITEMS) {
    const b = list[end][2] || 0
    if (end > start && bytes + b > PAGE_BYTES) break
    bytes += b
    end++
  }
  return { tuples: list.slice(start, end), cursor: end < list.length ? end : null }
}

/** Position of a message id in a session index, or -1. */
export function indexOfMessage(list, id) {
  if (!Array.isArray(list)) return -1
  for (let i = 0; i < list.length; i++) if (list[i][0] === id) return i
  return -1
}

/** Whether a page starting at `cursor` would reach `position`. */
export function pageReaches(list, cursor, position) {
  const p = pageBefore(list, cursor)
  if (!p) return { reached: false, done: true }
  const start = p.cursor == null ? 0 : p.cursor
  return { reached: position >= start, done: p.cursor == null }
}
