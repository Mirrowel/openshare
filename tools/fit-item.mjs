/** Serialized size one item may take in a share (the servers' item cap,
 * and the plugin's: it clips before sending, so a frame can never be
 * refused for one oversize message). A larger item is clipped, deepest
 * longest strings first, until it fits: the share is a view artifact, not
 * a source of truth, and a visible truncation marker beats a frame that
 * never lands. Falls back to a stub when the structure refuses to fit (in
 * practice unreachable: halving strings of 1024+ characters converges). */
export const MAX_ITEM_JSON = 1_500_000

/** `it` itself when it serializes to at most `max` characters, else a
 * clipped copy flagged `_oshTruncated` (the input is never mutated), else
 * the stub (`_oshDropped`). The plugin carries a port of this function
 * (share-plugin/src/fit-item.ts: the npm package cannot import this
 * folder); the unit suite runs both over the same items. */
export function fitItem(it, max = MAX_ITEM_JSON) {
  let s = JSON.stringify(it)
  if (s.length <= max) return it
  const clone = structuredClone(it)
  const clips = []
  const walk = (obj) => {
    if (!obj || typeof obj !== "object") return
    if (Array.isArray(obj)) {
      for (const v of obj) walk(v)
      return
    }
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && v.length > 1024) clips.push({ obj, key: k, len: v.length })
      else if (v && typeof v === "object") walk(v)
    }
  }
  walk(clone)
  clips.sort((a, b) => b.len - a.len)
  for (let round = 0; round < 4 && JSON.stringify(clone).length > max; round++) {
    for (const c of clips) {
      c.obj[c.key] = c.obj[c.key].slice(0, Math.max(1024, Math.floor(c.obj[c.key].length / 2))) + "\n…[openshare: field truncated for share]"
      if (JSON.stringify(clone).length <= max) break
    }
  }
  if (JSON.stringify(clone).length > max) {
    return { type: it.type, sessionID: it.sessionID, data: { id: it.data?.id }, _oshDropped: "oversize" }
  }
  clone._oshTruncated = true
  return clone
}
