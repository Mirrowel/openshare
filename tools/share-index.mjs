/**
 * Share index and content paging.
 *
 * A share's message bodies are stored one per key and are never all loaded
 * into memory at once: whole-share renders exceeded the Durable Object
 * memory limit on sessions past a few thousand messages. The index is a
 * per-session ordered list of message summaries:
 *
 *   idx:<sessionID> = [[messageID, created, bytes, role, tools, preview?], ...]
 *   idx:<sessionID> = [[messageID, created, bytes, role, tools, null, tasks?], ...]
 *
 * ordered by `created` ascending. Readers page through it by position with
 * a byte budget; only the page's keys are fetched from storage. `preview`
 * (6th slot, user messages only) is a short whitespace-collapsed excerpt of
 * the prompt so the turn nav can title a turn whose body is not loaded;
 * `tasks` (7th slot, assistant messages that spawn children only) lists
 * the spawning calls as `[partID, childSessionID]`.
 *
 * Pure functions over storage-shaped values so both backends (the Cloudflare
 * worker and the Bun server) share one implementation.
 */

/** Page budgets, the guard against millions of tiny rows: rows and bytes. */
export const PAGE_ITEMS = 400
/** The default budget a bulk reader uses (search, copy, export): fewer
 * round trips, the response arrives off the hot path. */
export const PAGE_BYTES = 1_500_000
/** A scroll page: what the reader reaches within a second or two of
 * wheeling up, so the scrollbar moves less per landing and each landing
 * re-measures a third of the rows a bulk page would. */
export const PAGE_BYTES_CHUNK = 1_000_000
/** The FIRST page of a session: about one screen past the end, so the
 * transcript paints on a quarter of the bytes; the fill pass tops it up
 * to the viewport before the reader looks. */
export const PAGE_BYTES_FIRST = 512_000
/** Prompt preview length (characters) for the index tuple. */
export const PREVIEW_CHARS = 120
/** Tuple cap for shipping every session's index on a first frame: past
 * this, remaining sessions are omitted and the viewer pages them on
 * demand (a session with no index of its own reads as "never fetched"
 * there, and its first page carries that index). */
export const INDEX_TUPLE_CAP = 20_000

/** The budget a reader asked for by name. Unknown names get the bulk
 * default (an old viewer sending nothing, a bulk reader). */
export function pageBudget(name) {
  if (name === "first") return { items: PAGE_ITEMS, bytes: PAGE_BYTES_FIRST }
  if (name === "chunk") return { items: PAGE_ITEMS, bytes: PAGE_BYTES_CHUNK }
  return { items: PAGE_ITEMS, bytes: PAGE_BYTES }
}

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

/** A short excerpt of a user message's text: the first text found (v2
 * top-level `text`, v1 text content parts), whitespace-collapsed. Empty
 * string when there is no text (a file-only prompt). */
export function previewOf(d) {
  let text = ""
  if (typeof d?.text === "string") text = d.text
  else if (Array.isArray(d?.content)) {
    for (const p of d.content) {
      if (typeof p?.text === "string") {
        text = p.text
        break
      }
    }
  }
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > PREVIEW_CHARS ? flat.slice(0, PREVIEW_CHARS) : flat
}

/** What the index keeps of an assistant reply for a reader that has not
 *  loaded its body: whether the plugin captured the request behind it, how
 *  long it ran, and what that request used. A turn's footers and its info
 *  read it for replies a page has not delivered, so a request count, a
 *  duration or a token total never depends on paging.
 *  `[captured, ran, input, output, reasoning, cacheRead, cacheWrite, cost]`:
 *  `ran` is the time from the reply's creation to its completion, -1 while
 *  it has none; a figure the host did not record is null; the usage figures
 *  ride a captured reply only. Null for a reply that was neither captured
 *  nor completed. */
export function usageOf(d) {
  const created = d.time?.created
  const done = d.time?.completed
  const ran = typeof created === "number" && typeof done === "number" && done >= created ? done - created : -1
  const stamp = d.metadata?.openshare?.req
  if (!stamp && ran < 0) return null
  const t = stamp && d.tokens && typeof d.tokens === "object" ? d.tokens : {}
  const c = t.cache ?? {}
  const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)
  return stamp ? [1, ran, n(t.input), n(t.output), n(t.reasoning), n(c.read), n(c.write), n(d.cost)] : [0, ran]
}

/** Summary tuple for one message item, or null when it is not one.
 * `bytes` is the item's serialized size: the page budget is computed from
 * the index alone, so a reader never has to load a message to size it.
 * The role is read from either wire shape (v2 `type`, v1 `role`) and is
 * always a string: a NULL here would fail the Bun index row's constraint
 * and reject the whole sync frame. User messages carry a preview. A
 * message whose tool parts spawn child sessions carries, at slot 6, the
 * calls as `[partID, childSessionID]`: the child's own back-link stamps
 * cannot be written for a child deleted on the client (its prompts are
 * gone from the host), so the parent side is where the link survives. An
 * assistant reply carries, at slot 7, what `usageOf` keeps of it. */
export function tupleOf(it, bytes) {
  if (it?.type !== "message" || !it?.data?.id) return null
  const d = it.data
  let tools = 0
  const tasks = []
  if (Array.isArray(d.content)) {
    for (const p of d.content) {
      if (p?.type !== "tool") continue
      tools++
      const meta = p.state?.metadata ?? p.metadata
      const child = meta?.sessionID ?? meta?.sessionId
      const partID = p.id ?? p.callID
      if (typeof child === "string" && child && typeof partID === "string" && partID) tasks.push([partID, child])
    }
  }
  const role = d.type === "user" || d.role === "user" ? "user" : String(d.type ?? d.role ?? "")
  const head = [d.id, d.time?.created ?? 0, bytes ?? 0, role, tools]
  if (role === "user") return [...head, previewOf(d)]
  const usage = role === "assistant" ? usageOf(d) : null
  // the slots grow only as far as the message fills them (both stores keep
  // a tuple's length, so they must agree on where an array ends)
  if (usage) return [...head, null, tasks.length ? tasks : null, usage]
  return tasks.length ? [...head, null, tasks] : head
}

/** The index shape this build writes (slot 6: task calls; slot 7: what an
 * assistant reply used). A stored index built under an older shape is
 * rebuilt once on first read; a share marked built at this version is never
 * re-scanned. */
export const INDEX_SCHEMA = 3

/** The task calls of an index tuple: `[partID, childSessionID]` pairs, or
 * an empty array. */
export function tasksOf(tuple) {
  return Array.isArray(tuple?.[6]) ? tuple[6] : []
}

/** The children a session's index says its task calls spawned. */
export function namedChildren(tuples) {
  const out = new Set()
  for (const t of tuples) for (const [, child] of tasksOf(t)) if (typeof child === "string" && child) out.add(child)
  return out
}

/** The title prefix Magic Context gives the sessions it starts. */
export const EXTERNAL_TITLE = "magic-context-"
const EXTERNAL_AGENTS = ["historian", "smart-note-compiler"]

/** Whether a session record is one another tool started under the shared
 *  session. Magic Context's dreamer, historian and note-compiler sessions
 *  carry the shared session as their parent, but no task call of the
 *  conversation spawned them, so they are no part of the share; a plugin
 *  before the task-named-children rule (2026-11-30) synced them anyway.
 *  Known by the title that tool gives every session it starts (so a kind
 *  it adds later is covered) or by one of its agent names. `named` holds
 *  the children the share's task calls spawned: a session a call names
 *  is a subagent whatever it is called, and a session without a parent
 *  is never touched. */
export function isExternalSession(data, named) {
  if (!data || typeof data !== "object") return false
  const id = data.id
  if (typeof id !== "string" || !id || named.has(id)) return false
  if (typeof data.parentID !== "string" || !data.parentID) return false
  if (typeof data.title === "string" && data.title.startsWith(EXTERNAL_TITLE)) return true
  const agent = typeof data.agent === "string" ? data.agent : ""
  return agent.startsWith("dreamer") || EXTERNAL_AGENTS.includes(agent)
}

/** Version of that rule: a share is passed once per version, so a rule
 *  that ever widens runs again over old shares. */
export const PRUNE_VERSION = 1

export const byCreated = (a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)

/** A message's stored size is folded into the index only once it drifts
 * this far (both bounds): a streaming message rewrites its row every
 * flush otherwise, and the page budget tolerates the lag. */
export const SIZE_DRIFT_BYTES = 4096
export const SIZE_DRIFT_RATIO = 1.5

/**
 * Fold one upserted or deleted message item into a session's index.
 * Mutates and returns `list`; membership-only, so a content update that
 * keeps the message in place costs a sort-free in-place replace.
 * `changed` says the stored index differs from `list`; `sizeOnly` says the
 * difference is a small byte-count drift, which a row-priced store may
 * skip persisting until a later flush (the turn-end status frame).
 */
export function indexApply(list, it, deleted, bytes) {
  const sid = sessionOf(it)
  const t = tupleOf(it, bytes)
  if (!t) return { list, sid, changed: false, sizeOnly: false }
  const i = list.findIndex((e) => e[0] === t[0])
  if (deleted) {
    if (i < 0) return { list, sid, changed: false, sizeOnly: false }
    list.splice(i, 1)
    return { list, sid, changed: true, sizeOnly: false }
  }
  if (i < 0) {
    list.push(t)
    list.sort(byCreated)
    return { list, sid, changed: true, sizeOnly: false }
  }
  const prev = list[i]
  // slots 6 and 7 are arrays: compare what they say, not which array they
  // are. In slot 7 the capture flag and the completion are structure; what
  // the request used may drift while it streams and rides the size-only
  // update a row-priced store skips until a later flush
  const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b))
  const u = t[7]
  const v = prev[7]
  const sameStructure = same(u, v) || (Array.isArray(u) && Array.isArray(v) && u[0] === v[0] && (u[1] >= 0) === (v[1] >= 0))
  const structure = t[1] === prev[1] && t[3] === prev[3] && t[4] === prev[4] && t[5] === prev[5] && same(t[6], prev[6]) && sameStructure
  // a drift is a small change a row-priced store may skip: the byte count,
  // or what the request used
  const drift = t[2] !== prev[2] || !same(u, v)
  const sizeOnly = structure && drift && !(t[2] > prev[2] + SIZE_DRIFT_BYTES && t[2] > prev[2] * SIZE_DRIFT_RATIO)
  const changed = !structure || drift
  if (prev[1] === t[1]) {
    list[i] = t
    return { list, sid, changed, sizeOnly }
  }
  list[i] = t
  list.sort(byCreated)
  return { list, sid, changed: true, sizeOnly: false }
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
    // the item's own bytes: an envelope's rev would ride into every
    // lazily built tuple and skew its page budget
    const t = tupleOf(it, JSON.stringify(it).length)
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
export function pageBefore(list, cursor, budget = pageBudget()) {
  if (!Array.isArray(list) || list.length === 0) return null
  let end = cursor == null ? list.length : Math.min(cursor, list.length)
  if (end <= 0) return null
  let start = end
  let bytes = 0
  while (start > 0 && end - start < budget.items) {
    const b = list[start - 1][2] || 0
    if (start < end && bytes + b > budget.bytes) break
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
export function pageAfter(list, cursor, budget = pageBudget()) {
  if (!Array.isArray(list) || list.length === 0) return null
  let start = cursor == null ? 0 : Math.max(0, Math.min(cursor, list.length))
  if (start >= list.length) return null
  let end = start
  let bytes = 0
  while (end < list.length && end - start < budget.items) {
    const b = list[end][2] || 0
    if (end > start && bytes + b > budget.bytes) break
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
