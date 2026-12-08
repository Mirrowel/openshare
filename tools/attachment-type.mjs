// How a stored attachment (tools/share-index.mjs's `media:<sha256>`
// references, share-worker/store.mjs's packed rows) is served to a viewer.
// Shared by both share backends, so one rule decides what a viewer's
// browser is handed.

/** the plugin's base64 payload as bytes */
export function decodeBase64(b64) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"))
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/** stored bytes back as the base64 a snapshot island embeds */
export function encodeBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64")
  let bin = ""
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** The type a payload is SERVED as, decided by the bytes themselves and
 *  never by the mime the client declared: the four picture formats and
 *  SVG by signature, plain text when the bytes read as text (whatever the
 *  file calls itself: HTML never renders on the share's origin), and
 *  null for everything else, which is offered as a download. */
export function attachmentType(bytes) {
  const sig = (at, n) => Array.from(bytes.subarray(at, at + n), (b) => b.toString(16).padStart(2, "0")).join("")
  if (sig(0, 8) === "89504e470d0a1a0a") return "image/png"
  if (sig(0, 3) === "ffd8ff") return "image/jpeg"
  if (sig(0, 4) === "47494638") return "image/gif"
  if (sig(0, 4) === "52494646" && sig(8, 4) === "57454250") return "image/webp"
  const head = new TextDecoder().decode(bytes.subarray(0, 512))
  const trimmed = head.trimStart().toLowerCase()
  // an XML document is a picture only when it says it is one
  if (/<svg[\s>]/.test(trimmed.slice(0, 400))) return "image/svg+xml"
  const sample = head.slice(0, Math.min(head.length, 512))
  let printable = 0
  for (const ch of sample) if (ch === "\t" || ch === "\n" || ch === "\r" || (ch >= " " && ch !== "\x7f")) printable++
  if (sample.length && printable / sample.length > 0.95 && !trimmed.startsWith("<!doctype html") && !trimmed.startsWith("<html")) return "text/plain; charset=utf-8"
  return null
}

/** The response of one stored payload (`bytes` as stored, decoded by
 *  the backend that holds it): 304 for a matching etag, else the bytes
 *  with the headers both backends send. `gated` marks a share behind a
 *  login (its pictures must not sit in a shared cache). */
export function attachmentResponse(hash, entry, ifNoneMatch, gated) {
  const etag = `"${hash}"`
  const headers = {
    etag,
    "x-content-type-options": "nosniff",
    // harmless for a picture, a sandbox for anything opened directly
    "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    // immutable by construction (the name is the hash of the bytes): a
    // public share caches briefly, a gated one only in this browser
    "cache-control": gated ? "private, max-age=3600" : "public, max-age=300",
  }
  if (ifNoneMatch === etag) return new Response(null, { status: 304, headers })
  const bytes = entry.bytes
  const type = attachmentType(bytes)
  if (!type) {
    headers["content-type"] = "application/octet-stream"
    headers["content-disposition"] = `attachment; filename="${String(entry.name ?? hash).replace(/[^\w.\- ]+/g, "_").slice(0, 120)}"`
  } else {
    headers["content-type"] = type
  }
  return new Response(bytes, { status: 200, headers })
}
