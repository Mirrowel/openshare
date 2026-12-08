// Pictures re-encoded for the share.
//
// A screenshot or a photo travels as PNG or JPEG. PNG spends its bytes
// on exactly what a screenshot is made of, and the host bounds every
// picture to 2000 x 2000 pixels but not to bytes: a capture is 300 KB to
// 2 MB as PNG and a quarter of that as WebP. Before a frame is shaped,
// each picture past SHRINK_MIN_BYTES is encoded once as WebP and kept
// only when it is at least a quarter smaller (a PNG screenshot almost
// always is, a JPEG rarely); the original travels otherwise. The encoded
// copies live in the spool directory keyed by the original's hash, so a
// picture is encoded once ever and never on every sync. GIF and SVG are
// left alone (animation, vectors), and nothing is resized.
//
// Needs Bun's image pipeline (Bun 1.3.14+); without it pictures travel as
// they are.

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readDataUrl } from "./attachments.js"

/** a picture is considered from this many bytes decoded */
export const SHRINK_MIN_BYTES = 250_000
/** a smaller copy is used only when it stays under this share of the original */
export const SHRINK_KEEP_UNDER = 0.75
export const SHRINK_QUALITY = 80
/** encoded at once, at most (each runs off the JS thread) */
const CONCURRENCY = 4
/** smaller copies remembered in memory before the map starts over (the
 *  disk holds them all) */
const CACHE_MAX = 4000
const MIN_B64 = Math.ceil((SHRINK_MIN_BYTES * 4) / 3)

export type Payload = { mime: string; b64: string; key?: string }
export type Smaller = { mime: string; b64: string; hash: string; bytes: number }
/** raw picture bytes to WebP, or undefined when the runtime cannot */
export type Encoder = (raw: Buffer) => Promise<Uint8Array | undefined>

type Item = { type?: unknown; sessionID?: unknown; data?: unknown; del?: unknown }
type Place = { payload: Payload; write: (s: Smaller) => void }

/** An animated PNG says so in an `acTL` chunk before its first `IDAT`. */
function animatedPng(raw: Buffer): boolean {
  for (let at = 8; at + 8 <= raw.length; ) {
    const type = raw.toString("latin1", at + 4, at + 8)
    if (type === "acTL") return true
    if (type === "IDAT" || type === "IEND") return false
    at += 12 + raw.readUInt32BE(at)
  }
  return false
}

/** An animated WebP carries `ANIM` / `ANMF` chunks. */
function animatedWebp(raw: Buffer): boolean {
  for (let at = 12; at + 8 <= raw.length; ) {
    const type = raw.toString("latin1", at, at + 4)
    if (type === "ANIM" || type === "ANMF") return true
    const size = raw.readUInt32LE(at + 4)
    at += 8 + size + (size & 1)
  }
  return false
}

/** A still PNG, JPEG or WebP by what the bytes are, whatever the mime
 *  says; undefined for anything else, animation included. */
function pictureMime(raw: Buffer): "image/png" | "image/jpeg" | "image/webp" | undefined {
  if (raw.length >= 12 && raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4e && raw[3] === 0x47) return animatedPng(raw) ? undefined : "image/png"
  if (raw.length >= 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) return "image/jpeg"
  if (raw.length >= 12 && raw.toString("latin1", 0, 4) === "RIFF" && raw.toString("latin1", 8, 12) === "WEBP") return animatedWebp(raw) ? undefined : "image/webp"
  return undefined
}

const dataUrl = (s: Smaller) => `data:${s.mime};base64,${s.b64}`

/** Every inline picture of a message with the place a smaller copy is
 *  written back to: a prompt's files (v1's inline file parts, v2's data
 *  URLs) and a tool's pictures (v1's read result, v2's file blocks). The
 *  same places attachments.ts moves out of an oversized message. */
export function picturePlaces(item: Item): Place[] {
  const out: Place[] = []
  if (item?.type !== "message" || item.del || !item.data || typeof item.data !== "object") return out
  const data = item.data as Record<string, any>
  if (Array.isArray(data.files)) {
    for (const file of data.files) {
      if (!file || typeof file !== "object") continue
      let payload: Payload | undefined
      if (typeof file.url === "string" && file.url.startsWith("data:")) payload = readDataUrl(file.url)
      else if ((file.source === undefined || file.source?.type === "inline") && typeof file.data === "string") payload = { mime: typeof file.mime === "string" ? file.mime : "", b64: file.data }
      if (!payload) continue
      out.push({
        payload,
        write: (s) => {
          if (typeof file.url === "string") file.url = dataUrl(s)
          else file.data = s.b64
          file.mime = s.mime
          if (typeof file.bytes === "number") file.bytes = s.bytes
        },
      })
    }
  }
  if (Array.isArray(data.content)) {
    for (const part of data.content) {
      const state = part?.type === "tool" && part.state && typeof part.state === "object" ? part.state : undefined
      if (!state) continue
      if (Array.isArray(state.attachments)) {
        for (const att of state.attachments) {
          if (!(typeof att?.url === "string" && att.url.startsWith("data:"))) continue
          const payload = readDataUrl(att.url)
          if (!payload) continue
          out.push({
            payload,
            write: (s) => {
              att.url = dataUrl(s)
              if (typeof att.mime === "string") att.mime = s.mime
            },
          })
        }
      }
      if (Array.isArray(state.content)) {
        for (const block of state.content) {
          if (!(block?.type === "file" && typeof block.uri === "string" && block.uri.startsWith("data:"))) continue
          const payload = readDataUrl(block.uri)
          if (!payload) continue
          out.push({
            payload,
            write: (s) => {
              block.uri = dataUrl(s)
              block.mime = s.mime
            },
          })
        }
      }
    }
  }
  return out
}

/** Bun's image pipeline: decode, encode as WebP. The pixel bound is read
 *  from the header before the pixel buffer exists, so a crafted image
 *  cannot ask for gigabytes (64 megapixels: the host's own 2000 x 2000
 *  bound, with room for a picture from anywhere else). */
const bunEncoder: Encoder | undefined = (() => {
  type Pipeline = { webp(o: { quality: number }): { bytes(): Promise<Uint8Array> } }
  const Image = (globalThis as { Bun?: { Image?: new (input: Uint8Array, options: { maxPixels: number }) => Pipeline } }).Bun?.Image
  if (typeof Image !== "function") return undefined
  return async (raw) => new Uint8Array(await new Image(raw, { maxPixels: 64_000_000 }).webp({ quality: SHRINK_QUALITY }).bytes())
})()

/** The identity of a payload, without decoding it: the hash of the text
 *  it travels as. */
export const payloadKey = (b64: string) => createHash("sha256").update(b64).digest("hex")

export class ImageShrinker {
  private cache = new Map<string, Smaller | null>()
  private dirReady = false

  constructor(
    private dir: string | undefined,
    public enabled: boolean,
    private encode: Encoder | undefined = bunEncoder,
  ) {}

  /** whether pictures are re-encoded at all (switched on, and the runtime can) */
  get active(): boolean {
    return this.enabled && !!this.encode
  }

  /** the directory and the switch as configured now (both can change on a config reload) */
  configure(dir: string | undefined, enabled: boolean) {
    if (dir !== this.dir) {
      // another root holds other verdicts
      this.dirReady = false
      this.cache.clear()
    }
    this.dir = dir
    this.enabled = enabled
  }

  /** the file holding a payload's verdict, when it has one */
  private fileOf(key: string): string | undefined {
    if (!this.dir) return undefined
    const webp = join(this.dir, "images", key + ".webp")
    if (existsSync(webp)) return webp
    const keep = join(this.dir, "images", key + ".keep")
    return existsSync(keep) ? keep : undefined
  }

  private known(key: string): boolean {
    return this.cache.has(key) || this.smaller(key) !== undefined
  }

  /** the smaller copy of a payload: null when the original is the better one, undefined when unknown (also when the copy on disk cannot be read or is not whole: the original travels then) */
  private smaller(key: string): Smaller | null | undefined {
    const hit = this.cache.get(key)
    if (hit !== undefined) return hit
    const file = this.fileOf(key)
    if (!file) return undefined
    if (file.endsWith(".keep")) {
      this.cache.set(key, null)
      return null
    }
    try {
      const stored = readFileSync(file)
      // the file opens with its own byte count: a torn write is shorter
      if (stored.length < 4 || stored.readUInt32LE(0) !== stored.length - 4) return undefined
      const s = bytesToSmaller(stored.subarray(4))
      this.cache.set(key, s)
      return s
    } catch {
      return undefined
    }
  }

  private remember(key: string, s: Smaller | null) {
    if (this.cache.size >= CACHE_MAX) this.cache.clear()
    this.cache.set(key, s)
    if (!this.dir) return
    try {
      const dir = join(this.dir, "images")
      if (!this.dirReady) {
        mkdirSync(dir, { recursive: true })
        this.dirReady = true
      }
      // written beside its name and renamed into place: a verdict is either whole or absent
      const file = join(dir, key + (s ? ".webp" : ".keep"))
      if (s) {
        const bytes = Buffer.from(s.b64, "base64")
        const stored = Buffer.alloc(4 + bytes.length)
        stored.writeUInt32LE(bytes.length, 0)
        bytes.copy(stored, 4)
        writeFileSync(file + ".part", stored)
      } else writeFileSync(file + ".part", "")
      renameSync(file + ".part", file)
    } catch {
      // a cache that cannot be written is a cache that encodes again next time
    }
  }

  /** The pictures among `items` that have no verdict yet. */
  pending(items: Iterable<unknown>): Payload[] {
    const out: Payload[] = []
    if (!this.active) return out
    const seen = new Set<string>()
    for (const it of items) {
      for (const { payload } of picturePlaces(it as Item)) {
        if (payload.b64.length < MIN_B64) continue
        const key = payloadKey(payload.b64)
        if (seen.has(key) || this.known(key)) continue
        seen.add(key)
        out.push({ ...payload, key })
      }
    }
    return out
  }

  /** Encode what `pending` listed and remember every verdict, on disk too. */
  async ensure(list: Payload[]): Promise<void> {
    const queue = [...list]
    const work = async () => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        let s: Smaller | null = null
        try {
          const raw = Buffer.from(p.b64, "base64")
          const out = pictureMime(raw) && this.encode ? await this.encode(raw) : undefined
          if (out && out.length <= raw.length * SHRINK_KEEP_UNDER) s = bytesToSmaller(Buffer.from(out))
        } catch {
          s = null
        }
        this.remember(p.key!, s)
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, work))
  }

  /** `items` with every picture that has a smaller copy swapped for it.
   *  The same array when nothing changes (most frames). */
  apply(items: unknown[]): unknown[] {
    if (!this.active) return items
    let changed = false
    const out = items.map((it) => {
      const spots = picturePlaces(it as Item)
      if (!spots.length) return it
      const swaps: Array<(places: Place[]) => void> = []
      for (const [i, { payload }] of spots.entries()) {
        if (payload.b64.length < MIN_B64) continue
        const s = this.smaller(payloadKey(payload.b64))
        if (!s) continue
        swaps.push((places) => places[i].write(s))
      }
      if (!swaps.length) return it
      changed = true
      const clone = structuredClone(it) as Item
      const places = picturePlaces(clone)
      for (const swap of swaps) swap(places)
      return clone
    })
    return changed ? out : items
  }
}

function bytesToSmaller(bytes: Buffer): Smaller {
  return { mime: "image/webp", b64: bytes.toString("base64"), hash: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }
}
