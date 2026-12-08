// Compressed message blocks: the unit every multi-message row is made of
// (a frozen row, a share's open row, an attachment bin). A block is a JSON
// array of entries, compressed once and never edited: a change rewrites
// the one block it sits in, every other block of the row is carried over
// as it is. 256 KB of transcript text compresses to about a seventeenth
// of the serialized object rows it replaces and reads back in about 2 ms.
//
// The first byte names the codec, so rows written by another one (or a
// later level) stay readable: 1 = zstd.
import zlib from "node:zlib"

export const CODEC_ZSTD = 1
/** zstd compression level: 5 compresses transcript JSON 6% smaller than
 *  deflate in a third of its time; 9 costs four times more for 4%. */
export const ZSTD_LEVEL = 5

const LEVEL = zlib.constants.ZSTD_c_compressionLevel
const params = { params: { [LEVEL]: ZSTD_LEVEL } }

/** Pack entries into one block. An entry is `[id, rev, itemJson]` with
 *  the item already serialized (it is stored as it was received, so a
 *  replay hashes to the same value). Returns `{z, rmax, plain, n}`: the
 *  compressed bytes, the newest rev, the plain size of the item text in
 *  characters and the entry count. */
export function packBlock(entries) {
  let text = "["
  let plain = 0
  let rmax = 0
  for (let i = 0; i < entries.length; i++) {
    const [id, r, s] = entries[i]
    text += (i ? ",[" : "[") + JSON.stringify(id) + "," + r + "," + s + "]"
    plain += s.length
    if (r > rmax) rmax = r
  }
  const body = zlib.zstdCompressSync(Buffer.from(text + "]", "utf8"), params)
  const z = new Uint8Array(body.length + 1)
  z[0] = CODEC_ZSTD
  z.set(body, 1)
  return { z, rmax, plain, n: entries.length }
}

/** The entries of one block, in pack order. */
export function unpackBlock(block) {
  const z = block.z ?? block
  if (z[0] !== CODEC_ZSTD) throw new Error(`unknown block codec ${z[0]}`)
  return JSON.parse(zlib.zstdDecompressSync(z.subarray(1)).toString("utf8"))
}

/** Bytes for storage, compressed when that saves at least a tenth (text
 *  always, a picture or any other already-compressed file never): the
 *  caller records which, so a stored value carries no marker of its own.
 *  Returns `{bytes, packed}`. */
export function compressBytes(bytes) {
  const body = zlib.zstdCompressSync(bytes, params)
  return body.length <= bytes.length * 0.9 ? { bytes: body, packed: true } : { bytes, packed: false }
}

/** The original bytes of a payload `compressBytes` stored. */
export function decompressBytes(bytes) {
  return zlib.zstdDecompressSync(bytes)
}
