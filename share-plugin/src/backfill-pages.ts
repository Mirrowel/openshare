/**
 * Message-history paging for backfill, host-shape aware.
 *
 * v1 hosts answer `session.messages` with a bare array page, oldest-first,
 * and page with an opaque `before` cursor the caller builds from the
 * page's oldest row. v2 hosts answer `{ data, cursor }` and page with the
 * opaque `cursor.next` they return (`order: "asc"` starts at the oldest).
 */

export type PageResult = { messages: Record<string, unknown>[]; more: boolean }

export type PageSource = (state: { before?: string; cursor?: string; first: boolean }) => Promise<unknown>

const messageID = (raw: unknown): string | undefined => {
  const m = ((raw as { info?: unknown } | null)?.info ?? raw) as { id?: unknown } | null | undefined
  return typeof m?.id === "string" ? m.id : undefined
}

const created = (raw: unknown): number | undefined => {
  const m = ((raw as { info?: unknown } | null)?.info ?? raw) as { time?: { created?: unknown } } | null | undefined
  return typeof m?.time?.created === "number" ? m.time.created : undefined
}

/** Encode a v1 `before` cursor; injected so this module stays host-agnostic. */
export type CursorEncoder = (id: string, time: number) => string

/**
 * Normalize one host response into a page. A v1 array is a whole page; a v2
 * object carries its own continuation cursor. Anything else is `null`, so a
 * malformed answer stops the walk instead of being read as an empty page.
 */
export function readPage(res: unknown, isV2: boolean): { messages: Record<string, unknown>[]; next?: string } | null {
  if (isV2) {
    if (!res || typeof res !== "object" || !Array.isArray((res as { data?: unknown }).data)) return null
    const next = (res as { cursor?: { next?: unknown } }).cursor?.next
    return { messages: (res as { data: Record<string, unknown>[] }).data, next: typeof next === "string" ? next : undefined }
  }
  return Array.isArray(res) ? { messages: res as Record<string, unknown>[] } : null
}

/**
 * Whether a client response is the v2 paged shape. Decided once from the
 * first answer so the walk never mixes the two protocols.
 */
export function isV2Page(res: unknown): boolean {
  return !!res && typeof res === "object" && !Array.isArray(res) && Array.isArray((res as { data?: unknown }).data)
}

/**
 * Walk every page of a session's history, oldest to newest, calling
 * `onPage` as each page lands so a large session streams progressively.
 *
 * Termination is by exhaustion (a short page, no continuation cursor, or a
 * cursor that repeats), by the page cap, or by the stall guard: a page
 * that contributes no unseen message id means the host is not advancing
 * through the history, so the walk stops instead of re-reading a window.
 *
 * @returns the fetched messages in host order and whether the page cap
 * truncated the history.
 */
export async function walkMessagePages(input: {
  fetchPage: PageSource
  pageSize: number
  maxPages: number
  isV2: boolean
  cursorFor: CursorEncoder
  onPage?: (page: Record<string, unknown>[]) => void
}): Promise<{ messages: Record<string, unknown>[]; truncated: boolean; complete: boolean; pages: number }> {
  const { fetchPage, pageSize, maxPages, isV2, cursorFor, onPage } = input
  const out: Record<string, unknown>[] = []
  const seen = new Set<string>()
  let before: string | undefined
  let cursor: string | undefined
  let pages = 0
  // the walk ended because the host has no more pages (an empty or a
  // short page, a spent cursor), and not because something stopped it
  let complete = false
  for (; pages < maxPages; pages++) {
    const res = await fetchPage({ before, cursor, first: pages === 0 })
    const page = readPage(res, isV2)
    // an unreadable page says nothing about what else the host holds
    if (!page) break
    if (page.messages.length === 0) {
      complete = true
      break
    }
    out.push(...page.messages)
    onPage?.(page.messages)
    if (page.messages.length < pageSize) {
      complete = true
      break
    }
    let fresh = 0
    for (const raw of page.messages) {
      const id = messageID(raw)
      if (id && !seen.has(id)) {
        seen.add(id)
        fresh++
      }
    }
    if (fresh === 0) break
    if (isV2) {
      if (!page.next) {
        complete = true
        break
      }
      if (page.next === cursor) break
      cursor = page.next
      continue
    }
    // v1: the page arrives oldest-first; the next cursor is its OLDEST row
    const oldest = page.messages[0]
    const id = messageID(oldest)
    const time = created(oldest)
    if (!id || time === undefined) break
    const next = cursorFor(id, time)
    if (next === before) break
    before = next
  }
  return { messages: out, truncated: pages >= maxPages, complete, pages }
}
