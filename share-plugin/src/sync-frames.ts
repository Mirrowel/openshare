/**
 * Sync frame chunking: one logical frame travels as N chunk-frames, each
 * within a budget of items and of serialized bytes. A count-only split
 * could pack hundreds of large tool outputs into one frame that exceeds a
 * server's receive cap and dies wholesale; worker apply is
 * keyed-idempotent, so chunks just bump rev, and status rides each chunk
 * (last write wins). An item past the item cap is clipped here, before it
 * is chunked (fit-item.ts): it could never land as it is.
 */

import { fitWithJson } from "./fit-item.js"
import { ATTACHMENT_TYPE, ATT_FRAME_BYTES, ATT_FRAME_ITEMS, extractAttachments, stripAttachments } from "./attachments.js"

/** One chunk's item budget. */
export const SYNC_FRAME_ITEMS = 500

/** One chunk's serialized-bytes budget. Both servers refuse a socket
 * message above 4M (worker) and 8M (Bun) characters, and the worker fits
 * an item to 1.5 MB: a chunk, and an oversize single item of that size,
 * pass the caps. */
export const SYNC_FRAME_BYTES = 2 * 1024 * 1024

/** The HTTP fallback's byte budget (same item budget): a request body may
 * be larger than a socket message, and both servers cap it at 8M. */
export const SYNC_HTTP_BYTES = 4 * 1024 * 1024

/** Split `items` into chunks of at most `maxItems` items whose serialized
 * JSON, separators included, is at most `maxBytes` characters (plus the
 * two brackets); an item larger than the whole budget rides alone.
 * Returns each chunk with its PREBUILT items JSON, so the wire frame and
 * the spool line are derived from it by concatenation and every item is
 * serialized once. */
export function chunkedFrames(items: unknown[], maxItems: number, maxBytes: number): Array<{ items: unknown[]; json: string }> {
  const chunks: Array<{ items: unknown[]; json: string }> = []
  let cur: unknown[] = []
  let curJson: string[] = []
  let curBytes = 0
  for (const raw of items) {
    // an attachment is one payload up to its own cap (attachments.ts) and
    // rides in its own frames: the item cap is not what bounds it
    const { item: it, json: j } = (raw as { type?: unknown } | null)?.type === ATTACHMENT_TYPE ? fitWithJson(raw, Infinity) : fitWithJson(raw)
    // + 1: the separator before every item after the first
    if (cur.length && (cur.length >= maxItems || curBytes + j.length + 1 > maxBytes)) {
      chunks.push({ items: cur, json: "[" + curJson.join(",") + "]" })
      cur = []
      curJson = []
      curBytes = 0
    }
    cur.push(it)
    curJson.push(j)
    curBytes += j.length + 1
  }
  if (cur.length) chunks.push({ items: cur, json: "[" + curJson.join(",") + "]" })
  return chunks
}

/** an attachment the server already holds (its handshake listed it, or
 *  an earlier chunk of this run landed it) is left out of its frames */
export const withoutKnown = (known: Set<string> | undefined, list: Array<{ items: unknown[]; json: string }>) => {
  if (!known?.size) return list
  return list.flatMap((c) => {
    const isAtt = (it: unknown) => (it as { type?: string } | null)?.type === ATTACHMENT_TYPE
    if (!c.items.some(isAtt)) return [c]
    const kept = c.items.filter((it) => !(isAtt(it) && known.has((it as { data?: { hash?: string } }).data?.hash ?? "")))
    return kept.length ? [{ items: kept, json: JSON.stringify(kept) }] : []
  })
}

/** The frames a server capability takes for a set of items: one that
 *  resolves references gets each oversized message's payloads as
 *  attachment items ahead of it, in frames of their own budget (one
 *  packed row per frame on the server, however many pictures); any other
 *  gets the message with those payloads left out. Items under the item
 *  cap travel as they are. `mapItem` sees every item first (a picture
 *  swapped for a smaller copy). What one server already holds is taken
 *  out per server afterwards (withoutKnown). */
export function attachmentChunks(items: unknown[], atts: boolean, mapItem?: (item: unknown) => unknown): Array<{ items: unknown[]; json: string }> {
  if (!items.length) return []
  const shaped = mapItem ? items.map(mapItem) : items
  if (atts) {
    const moved: unknown[] = []
    let any = false
    for (const raw of shaped) {
      const { item, attachments } = extractAttachments(raw as Parameters<typeof extractAttachments>[0])
      if (attachments.length) any = true
      moved.push(...attachments, item)
    }
    if (any) return chunkedFrames(moved, ATT_FRAME_ITEMS, ATT_FRAME_BYTES)
  }
  return chunkedFrames(
    shaped.map((it) => stripAttachments(it as Parameters<typeof stripAttachments>[0])),
    SYNC_FRAME_ITEMS,
    SYNC_FRAME_BYTES,
  )
}
