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
    const { item: it, json: j } = fitWithJson(raw)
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
