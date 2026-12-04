// The plugin's copy of the servers' item cap (tools/fit-item.mjs). The
// npm package cannot import that folder, so this is a port, and the unit
// suite runs both over the same items. The plugin clips BEFORE sending:
// the server would clip the same way on arrival, so the stored result is
// identical and only the bytes that could never land are saved - and a
// message past the socket cap can no longer produce a frame the server
// refuses and the plugin replays forever.

/** Serialized size one item may take in a share. */
export const MAX_ITEM_JSON = 1_500_000

const MARKER = "\n…[openshare: field truncated for share]"

type Obj = Record<string, unknown>

/** `it` fitted to the item cap, with the JSON the check produced (an
 * item that fits is serialized exactly once): `item` is `it` itself when
 * it serializes to at most `max` characters, else a clipped copy flagged
 * `_oshTruncated` (the input is never mutated), else the stub
 * (`_oshDropped`). */
export function fitWithJson<T>(it: T, max: number = MAX_ITEM_JSON): { item: T; json: string } {
  const s = JSON.stringify(it) ?? "null"
  if (s.length <= max) return { item: it, json: s }
  const clone = structuredClone(it) as T
  const clips: Array<{ obj: Obj; key: string; len: number }> = []
  const walk = (obj: unknown): void => {
    if (!obj || typeof obj !== "object") return
    if (Array.isArray(obj)) {
      for (const v of obj) walk(v)
      return
    }
    for (const [k, v] of Object.entries(obj as Obj)) {
      if (typeof v === "string" && v.length > 1024) clips.push({ obj: obj as Obj, key: k, len: v.length })
      else if (v && typeof v === "object") walk(v)
    }
  }
  walk(clone)
  clips.sort((a, b) => b.len - a.len)
  for (let round = 0; round < 4 && JSON.stringify(clone).length > max; round++) {
    for (const c of clips) {
      const cur = c.obj[c.key] as string
      c.obj[c.key] = cur.slice(0, Math.max(1024, Math.floor(cur.length / 2))) + MARKER
      if (JSON.stringify(clone).length <= max) break
    }
  }
  let item: T = clone
  if (JSON.stringify(clone).length > max) {
    const o = it as { type?: unknown; sessionID?: unknown; data?: { id?: unknown } }
    item = { type: o.type, sessionID: o.sessionID, data: { id: o.data?.id }, _oshDropped: "oversize" } as T
  } else {
    ;(clone as unknown as { _oshTruncated?: boolean })._oshTruncated = true
  }
  return { item, json: JSON.stringify(item) }
}

/** `fitWithJson` without the JSON (tests and one-off callers). */
export function fitItem<T>(it: T, max: number = MAX_ITEM_JSON): T {
  return fitWithJson(it, max).item
}
