// Payloads moved out of an oversized message.
//
// A prompt with a few screenshots, or a tool that read several images,
// serializes past the item cap, where the clipper halved its longest
// strings (a broken picture) or stubbed the whole message. A message over
// the cap therefore ships each inline payload as an item of its own and
// keeps a content-addressed reference instead (`media:<sha256>`, the shape
// the viewer resolves lazily through DataProvider.readMedia). The server
// packs those items and lists what it already holds, so a hash is sent
// once per share. A message under the cap is sent exactly as before.

import { createHash } from "node:crypto"
import { MAX_ITEM_JSON } from "./fit-item.js"

export const ATTACHMENT_TYPE = "attachment"
/** one payload at most this many base64 characters (about 4.4 MiB): the
 *  host keeps every image under that, so it only bounds something else */
export const ATTACHMENT_MAX_B64 = 6_000_000
/** attachment frames ride alone, up to the servers' socket cap */
export const ATT_FRAME_BYTES = 7_000_000
export const ATT_FRAME_ITEMS = 500
/** the prefix a reference carries in place of the payload */
export const MEDIA_REF = "media:"

export type AttachmentItem = {
  type: "attachment"
  sessionID: string
  data: { id: string; hash: string; mime: string; name?: string; bytes: number; data: string }
}

/** payloads the share keeps: pictures and text. Anything else (a PDF, an
 *  archive) stays a placeholder: nothing renders it and it would only
 *  spend storage */
const KEEP_MIME = /^(image|text)\/|^(application|chemical)\/(json|[^;]+\+json|xml|javascript|yaml|x-yaml|toml|x-toml|csv)$/i

/** `data:<mime>;<params>,<payload>`: the payload as base64 whatever its
 *  encoding, and the mime */
export function readDataUrl(url: string): { mime: string; b64: string } | undefined {
  const comma = url.indexOf(",")
  if (comma < 0) return undefined
  const [mime = "", ...params] = url.slice(5, comma).split(";")
  const payload = url.slice(comma + 1)
  if (params.includes("base64")) return { mime: mime || "application/octet-stream", b64: payload }
  let text: string
  try {
    text = decodeURIComponent(payload)
  } catch {
    return undefined
  }
  return { mime: mime || "text/plain", b64: Buffer.from(text, "utf8").toString("base64") }
}

export type AttachmentRef = { mime: string; name?: string; hash?: string; bytes: number; omitted?: "not-included" | "over-limit" }

/** the bytes a base64 payload holds, without decoding it */
const approxBytes = (b64: string) => Math.max(0, Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0))

/** what one payload becomes for its message */
function resolve(payload: { mime: string; b64: string }, name: string | undefined, out: Map<string, AttachmentItem>, sid: string): AttachmentRef {
  const base = { mime: payload.mime, ...(name ? { name } : {}), bytes: approxBytes(payload.b64) }
  if (!KEEP_MIME.test(payload.mime)) return { ...base, omitted: "not-included" }
  if (payload.b64.length > ATTACHMENT_MAX_B64) return { ...base, omitted: "over-limit" }
  const raw = Buffer.from(payload.b64, "base64")
  const hash = createHash("sha256").update(raw).digest("hex")
  if (!out.has(hash)) {
    out.set(hash, {
      type: ATTACHMENT_TYPE,
      sessionID: sid,
      data: { id: `att_${hash}`, hash, mime: payload.mime, ...(name ? { name: name.slice(0, 512) } : {}), bytes: raw.length, data: payload.b64 },
    })
  }
  return { ...base, bytes: raw.length, hash }
}

/** Move the inline payloads of one item into attachment items. An item
 *  that fits its cap, or that carries no payload, comes back as it is. */
export function extractAttachments<T extends { type?: unknown; sessionID?: unknown; data?: unknown; del?: unknown }>(item: T, cap: number = MAX_ITEM_JSON): { item: T; attachments: AttachmentItem[] } {
  if (item.type !== "message" || item.del || typeof item.sessionID !== "string") return { item, attachments: [] }
  if (JSON.stringify(item).length <= cap) return { item, attachments: [] }
  const sid = item.sessionID
  const out = new Map<string, AttachmentItem>()
  let moved = 0
  const clone = structuredClone(item)
  const data = clone.data as Record<string, any>
  const finish = () => (moved ? { item: clone, attachments: [...out.values()] } : { item, attachments: [] as AttachmentItem[] })

  // a prompt's attached files: v1's inline file parts and v2's data URLs
  if (Array.isArray(data.files)) {
    data.files = data.files.map((file: Record<string, any>) => {
      const name = typeof file?.name === "string" ? file.name : typeof file?.filename === "string" ? file.filename : undefined
      let payload: { mime: string; b64: string } | undefined
      if (file && typeof file.url === "string" && file.url.startsWith("data:")) payload = readDataUrl(file.url)
      else if (file && (file.source === undefined || file.source?.type === "inline") && typeof file.data === "string" && file.data.length > 64) {
        payload = { mime: typeof file.mime === "string" ? file.mime : "application/octet-stream", b64: file.data }
      }
      if (!file || !payload) return file
      const ref = resolve(payload, name, out, sid)
      moved++
      const rest = { ...file }
      delete rest.url
      delete rest.data
      return {
        ...rest,
        mime: ref.mime,
        source: { type: "inline" },
        ...(name ? { name } : {}),
        bytes: ref.bytes,
        ...(ref.hash ? { uri: MEDIA_REF + ref.hash } : ref.omitted ? { omitted: ref.omitted } : {}),
      }
    })
  }

  // a tool's pictures: v1's read result (state.attachments) and v2's
  // file content blocks (state.content)
  if (Array.isArray(data.content)) {
    for (const part of data.content) {
      if (part?.type !== "tool" || !part.state || typeof part.state !== "object") continue
      const state = part.state
      if (Array.isArray(state.attachments)) {
        state.attachments = state.attachments.map((att: Record<string, any>) => {
          if (!(typeof att?.url === "string" && att.url.startsWith("data:"))) return att
          const payload = readDataUrl(att.url)
          if (!payload) return att
          const name = typeof att.filename === "string" ? att.filename : typeof att.name === "string" ? att.name : undefined
          const ref = resolve(payload, name, out, sid)
          moved++
          const rest = { ...att }
          if (ref.hash) rest.url = MEDIA_REF + ref.hash
          else {
            delete rest.url
            rest.omitted = ref.omitted
          }
          return rest
        })
      }
      if (Array.isArray(state.content)) {
        state.content = state.content.map((block: Record<string, any>) => {
          if (!(block?.type === "file" && typeof block.uri === "string" && block.uri.startsWith("data:"))) return block
          const payload = readDataUrl(block.uri)
          if (!payload) return block
          const ref = resolve(payload, typeof block.name === "string" ? block.name : undefined, out, sid)
          moved++
          if (ref.hash) return { ...block, mime: ref.mime, uri: MEDIA_REF + ref.hash }
          const rest = { ...block }
          delete rest.uri
          return { ...rest, mime: ref.mime, omitted: ref.omitted }
        })
      }
    }
  }
  return finish()
}

/** An oversized message for a server that cannot resolve references:
 *  its payloads come out whole (the picture is missing from that share,
 *  the text and every tool call land intact) instead of being clipped
 *  into half a picture. Under the cap, or with nothing to take out, the
 *  item is returned as it is. */export function stripAttachments<T extends { type?: unknown; data?: unknown; del?: unknown }>(item: T, cap: number = MAX_ITEM_JSON): T {
  if (item.type !== "message" || item.del || JSON.stringify(item).length <= cap) return item
  const clone = structuredClone(item)
  const data = clone.data as Record<string, any>
  let dropped = 0
  // a prompt's own files become cards by name: the picture is gone, the
  // message still says a file was there
  if (Array.isArray(data.files)) {
    data.files = data.files.map((file: Record<string, any>) => {
      if (!((typeof file?.data === "string" && file.data.length > 4096) || (typeof file?.url === "string" && file.url.length > 4096))) return file
      dropped++
      const rest = { ...file }
      delete rest.data
      delete rest.url
      return { ...rest, mime: "application/octet-stream", omitted: "too-large" }
    })
  }
  if (Array.isArray(data.content)) {
    for (const part of data.content) {
      const state = part?.state
      if (part?.type !== "tool" || !state || typeof state !== "object") continue
      if (Array.isArray(state.attachments)) {
        const kept = state.attachments.filter((att: { url?: unknown }) => !(typeof att?.url === "string" && att.url.length > 4096))
        dropped += state.attachments.length - kept.length
        if (kept.length) state.attachments = kept
        else delete state.attachments
      }
      if (Array.isArray(state.content)) {
        const kept = state.content.filter((block: { type?: string; uri?: unknown }) => !(block?.type === "file" && typeof block.uri === "string" && block.uri.length > 4096))
        dropped += state.content.length - kept.length
        state.content = kept
      }
    }
  }
  if (!dropped) return item
  // the card says what happened where the picture would be
  const note = { type: "text", text: "[image omitted: too large for this share]" }
  for (const part of data.content ?? []) {
    if (part?.type === "tool" && part.state && typeof part.state === "object" && Array.isArray(part.state.content)) part.state.content.push(note)
  }
  return clone
}

/** the attachment hashes an item references */
export function refHashes(item: unknown): string[] {
  const text = JSON.stringify(item)
  const out: string[] = []
  const re = /media:([0-9a-f]{64})/g
  for (const m of text.matchAll(re)) if (!out.includes(m[1])) out.push(m[1])
  return out
}
