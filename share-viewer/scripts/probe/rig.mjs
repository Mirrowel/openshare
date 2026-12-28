// Local rig for the viewer probes: serves a built viewer (dist/) plus the
// share API backed by an in-memory fixture, speaking the production paged
// protocol through the same page math the backends use (tools/share-index.mjs).
//
//   node scripts/probe/rig.mjs <distDir> <port>
//
// Knobs (env): PROBE_DELAY_MS (added latency on /api reads), PROBE_STATUS
// (live | paused), PROBE_NOWS=1 (refuse the WebSocket so the viewer polls),
// PROBE_TURNS, PROBE_BIG_THINKING, PROBE_BIG_CHILD (fixture shape).
//
// Control routes (probe only): /__reset, /__state, /__log, /__append,
// /__close, /__tombstone, /__status, /__latency, /__holdjs (the bundle
// answers late by ?ms, so a check can see what the document shows alone).
import http from "node:http"
import os from "node:os"
import { createHash } from "node:crypto"
import { readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { pageBefore, pageAfter, pageBudget, indexApply, indexFinish, INDEX_TUPLE_CAP } from "../../../tools/share-index.mjs"
import { buildFixture, ROOT, filler } from "./fixture.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const [distDir, portArg] = process.argv.slice(2)
if (!distDir || !portArg) {
  console.error("usage: node scripts/probe/rig.mjs <distDir> <port>")
  process.exit(2)
}
const port = Number(portArg)
const SHARE = "aaaaaaaabbbbbbbbccccccccdddddddd"
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm", ".map": "application/json" }

const bytesOf = (it) => Buffer.byteLength(JSON.stringify(it))

function fresh() {
  const fx = buildFixture({
    turns: Number(process.env.PROBE_TURNS) || undefined,
    bigThinkingTurn: Number(process.env.PROBE_BIG_THINKING) || undefined,
    bigChildTurn: process.env.PROBE_BIG_CHILD === "none" ? -1 : Number(process.env.PROBE_BIG_CHILD) || undefined,
  })
  const st = { items: [], byId: new Map(), indexes: {}, skeleton: [], rev: 1, live: 0, log: [], delay: Number(process.env.PROBE_DELAY_MS) || 0, status: process.env.PROBE_STATUS || "live", touched: [], brand: {}, title: undefined, failData: 0, busy: null }
  for (const it of fx.items) put(st, it)
  indexFinish(st.indexes)
  st.skeleton = st.items.filter((it) => it.type !== "message")
  return { st, fx }
}
function put(st, it) {
  const idx = st.items.findIndex((x) => x.type === it.type && x.data?.id === it.data?.id && (x.type !== "message" || x.sessionID === it.sessionID))
  if (idx < 0) st.items.push(it)
  else st.items[idx] = it
  if (it.type === "message") {
    st.byId.set(it.data.id, it)
    const list = st.indexes[it.sessionID] ?? (st.indexes[it.sessionID] = [])
    indexApply(list, it, false, bytesOf(it))
  }
}
function drop(st, id) {
  const it = st.byId.get(id)
  if (!it) return null
  st.items = st.items.filter((x) => !(x.type === "message" && x.data.id === id))
  st.byId.delete(id)
  indexApply(st.indexes[it.sessionID], it, true, 0)
  return it
}

let { st, fx } = fresh()
const sockets = new Set()
// the share's working set rides every envelope once the rig states one,
// as on both backends; null = a server or share from before the fact
const busyField = () => (st.busy ? { busy: st.busy } : {})

function frame(data) {
  const payload = Buffer.from(JSON.stringify(data))
  const len = payload.length
  let head
  if (len < 126) head = Buffer.from([0x81, len])
  else if (len < 65_536) {
    head = Buffer.alloc(4)
    head[0] = 0x81
    head[1] = 126
    head.writeUInt16BE(len, 2)
  } else {
    head = Buffer.alloc(10)
    head[0] = 0x81
    head[1] = 127
    head.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([head, payload])
}

// The boot frame carries every session's index up to a tuple cap, whole
// sessions only: the crossing session is included whole, the rest are left
// out (the backends' exact rule; an absent index reads as "never fetched"
// viewer-side and the session's own first page brings it).
function cappedIndexes(indexes) {
  const out = {}
  let used = 0
  for (const [s, list] of Object.entries(indexes)) {
    out[s] = list
    used += list.length
    if (used > INDEX_TUPLE_CAP) break
  }
  return out
}

function bootFrame(query) {
  const sid = query.get("session") || ROOT
  const budget = query.get("budget") || undefined
  const page = pageBefore(st.indexes[sid] ?? [], null, pageBudget(budget))
  const tuples = page ? page.tuples : []
  const messages = cappedIndexes(st.indexes)
  return {
    op: "frame",
    kind: "paged",
    paged: true,
    v: 2,
    status: st.status,
    rev: st.rev,
    ...busyField(),
    title: "viewer probe fixture",
    index: { skeleton: st.skeleton, messages },
    items: tuples.map((t) => st.byId.get(t[0])).filter(Boolean),
    cursor: page ? page.cursor : null,
    total: (st.indexes[sid] ?? []).length,
  }
}
function deltaFrame(since, key = "items") {
  const title = st.title ? { title: st.title } : {}
  if (since != null && Number(since) >= st.rev) return { op: "frame", [key]: [], status: st.status, rev: st.rev, ...title, ...busyField() }
  return { op: "frame", kind: "delta", [key]: st.touched ?? [], status: st.status, rev: st.rev, ...title, ...busyField() }
}
function pagedBody(query) {
  const sid = query.get("session") || ROOT
  const list = st.indexes[sid] ?? []
  const budget = pageBudget(query.get("budget") || undefined)
  const isRoot = sid === ROOT
  let page
  if (query.get("at") != null) {
    page = pageBefore(list, Number(query.get("at")), budget)
    return envelope(page, sid, false)
  }
  if (query.get("dir") === "after") {
    page = pageAfter(list, query.get("cursor") != null ? Number(query.get("cursor")) : null, budget)
    return envelope(page, sid, false)
  }
  const cursor = query.get("cursor")
  page = pageBefore(list, cursor != null ? Number(cursor) : null, budget)
  const first = cursor == null
  return envelope(page, sid, first, isRoot)
  function envelope(page, sid, withIndex, all = false) {
    // the title rides an answer only while one is set, as on both backends
    const title = st.title ? { title: st.title } : {}
    if (!page) return { v: 2, status: st.status, rev: st.rev, ...title, ...busyField(), ...(withIndex ? { index: { skeleton: st.skeleton, messages: all ? Object.fromEntries(Object.entries(st.indexes).map(([s, l]) => [s, l.slice(0, INDEX_TUPLE_CAP)])) : { [sid]: [] } } } : {}), data: [], cursor: null, total: list.length }
    const data = page.tuples.map((t) => st.byId.get(t[0])).filter(Boolean)
    const out = { v: 2, status: st.status, rev: st.rev, ...title, ...busyField(), data, cursor: page.cursor, total: list.length }
    if (withIndex) {
      out.index = { skeleton: st.skeleton, messages: {} }
      if (all) out.index.messages = cappedIndexes(st.indexes)
      else out.index.messages[sid] = list
    }
    return out
  }
}

const json = (res, code, body) => {
  const s = JSON.stringify(body)
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(s), "cache-control": "no-store" })
  res.end(s)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function serveStatic(res, pathname) {
  let file = path.join(distDir, pathname)
  try {
    const s = await stat(file)
    if (s.isDirectory()) file = path.join(file, "index.html")
    const body = await readFile(file)
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "content-length": body.length })
    res.end(body)
  } catch {
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("not found")
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://rig")
  const p = url.pathname
  const api = p.match(/^\/api\/share\/([0-9a-f]+)\/(data|meta|auth|snapshot)$/)
  try {
    // a deployment's brand: `{}` unless /__brand set one (logged: a load
    // asks for it once)
    if (p === "/branding") {
      st.log.push({ t: Date.now(), q: "/branding" })
      return json(res, 200, st.brand ?? {})
    }
    // one stored payload, as the backends serve it (tools/attachment-type.mjs)
    const att = p.match(/^\/api\/share\/[0-9a-f]+\/attachment\/([0-9a-f]{64})$/)
    if (att) {
      st.log.push({ t: Date.now(), q: url.search, attachment: att[1] })
      const hit = fx.attachments?.[att[1]]
      if (!hit) return json(res, 404, { error: "no such attachment" })
      res.writeHead(200, { "content-type": hit.mime, etag: `"${att[1]}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" })
      return res.end(Buffer.from(hit.data, "base64"))
    }
    if (api && api[2] === "data") {
      st.log.push({ t: Date.now(), q: url.search })
      if (st.delay) await sleep(st.delay)
      // the next n reads fail the way a backend does (a 500 with `{error}`)
      if (st.failData > 0) {
        st.failData--
        return json(res, 500, { error: "internal" })
      }
      if (url.searchParams.get("paged")) return json(res, 200, pagedBody(url.searchParams))
      if (url.searchParams.get("since") != null) return json(res, 200, deltaFrame(url.searchParams.get("since"), "data"))
      return json(res, 200, { v: 2, status: st.status, rev: st.rev, ...busyField(), title: st.title ?? "viewer probe fixture", items: st.items })
    }
    if (api && api[2] === "meta") return json(res, 200, { id: SHARE, status: st.status, rev: st.rev, title: "viewer probe fixture", items: st.items.length })
    if (p === "/__reset") {
      for (const s of sockets) try { s.destroy() } catch {}
      ;({ st, fx } = fresh())
      return json(res, 200, { ok: true, rev: st.rev })
    }
    if (p === "/__state") return json(res, 200, { rev: st.rev, status: st.status, items: st.items.length, sessions: Object.fromEntries(Object.entries(st.indexes).map(([s, l]) => [s, l.length])), sockets: sockets.size })
    if (p === "/__log") return json(res, 200, st.log.map((l) => ({ ...l, q: l.q.replace(/session=[^&]+/, (m) => m.replace(/ses_probe_child_\d+/, "CHILD")) })))
    if (p === "/__status") {
      st.status = url.searchParams.get("s") || "live"
      push()
      return json(res, 200, { ok: true, status: st.status })
    }
    // the share's working set: `sids` is a comma-separated list of the
    // sessions the plugin's host reports working; none or empty = none
    // working. Pushed to open sockets without a rev bump, as a plugin's
    // status-only frame rides
    if (p === "/__busy") {
      const sids = (url.searchParams.get("sids") || "").split(",").filter(Boolean)
      st.busy = Object.fromEntries(sids.map((s) => [s, 1]))
      push()
      return json(res, 200, { ok: true, busy: st.busy })
    }
    if (p === "/__latency") {
      st.delay = Number(url.searchParams.get("ms")) || 0
      return json(res, 200, { ok: true, delay: st.delay })
    }
    if (p === "/__brand") {
      st.brand = { ...(url.searchParams.has("name") ? { name: url.searchParams.get("name") } : {}), ...(url.searchParams.has("logo") ? { logoUrl: url.searchParams.get("logo") } : {}) }
      return json(res, 200, { ok: true, brand: st.brand })
    }
    // the owner's sticky title: set while `text` is given, cleared without
    // it. No rev moves, as on the backends
    if (p === "/__title") {
      st.title = url.searchParams.get("text") || undefined
      return json(res, 200, { ok: true, title: st.title ?? null })
    }
    if (p === "/__faildata") {
      st.failData = Number(url.searchParams.get("n")) || 1
      return json(res, 200, { ok: true, failData: st.failData })
    }
    // the share's rev, set by hand: 0 is a share created but not yet
    // synced into
    if (p === "/__rev") {
      st.rev = Math.max(0, Number(url.searchParams.get("n")) || 0)
      return json(res, 200, { ok: true, rev: st.rev })
    }
    if (p === "/__holdjs") {
      st.holdJs = Number(url.searchParams.get("ms")) || 0
      return json(res, 200, { ok: true, holdJs: st.holdJs })
    }
    if (p === "/__append") {
      const sid = url.searchParams.get("session") || ROOT
      const role = url.searchParams.get("role") || "assistant"
      const n = ++st.live
      const base = 10_000_000 + n * 10
      const text = url.searchParams.get("text") || `Live update ${n}: ${filler(() => 0.5, Number(url.searchParams.get("bytes")) || 200)}`
      // stamp=1: the reply carries a request stamp; open=1: it is still running
      // think=<text>: the reply opens with a reasoning part (a thought streaming)
      // think=<text>: the reply opens with a reasoning part (a thought
      // streaming); with think and no text the thought is the reply so far
      const parts = url.searchParams.has("think") ? [{ type: "reasoning", text: url.searchParams.get("think") }] : []
      if (!url.searchParams.has("think") || url.searchParams.has("text")) parts.push({ type: "text", text })
      const reply = { id: `msg_live_${n}`, type: "assistant", modelID: "md_probe", time: { created: base }, content: parts }
      if (!url.searchParams.has("open")) reply.time.completed = base + 50
      if (url.searchParams.has("stamp")) reply.metadata = { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: {} } } }
      const it = role === "user"
        ? { type: "message", sessionID: sid, data: { id: `msg_live_${n}`, type: "user", time: { created: base }, text } }
        : { type: "message", sessionID: sid, data: reply }
      put(st, it)
      st.touched = [it]
      st.rev++
      push()
      return json(res, 200, { ok: true, rev: st.rev, id: it.data.id })
    }
    // a streaming reply's thought grows: appends to the message's reasoning
    // part and pushes the change (what a hint does live; here persisted)
    if (p === "/__think") {
      const it = st.byId.get(url.searchParams.get("id") || "")
      const part = it?.data?.content?.find((c) => c.type === "reasoning")
      if (!it || !part) return json(res, 404, { error: "unknown thought" })
      part.text += url.searchParams.get("append") ?? ""
      put(st, it)
      st.touched = [it]
      st.rev++
      push()
      return json(res, 200, { ok: true, rev: st.rev })
    }
    if (p === "/__close") {
      // a running message finishes: completion time set, pushed as a change
      const it = st.byId.get(url.searchParams.get("id") || "")
      if (!it) return json(res, 404, { error: "unknown message" })
      it.data.time = { ...it.data.time, completed: it.data.time.created + 900 }
      put(st, it)
      st.touched = [it]
      st.rev++
      push()
      return json(res, 200, { ok: true, rev: st.rev })
    }
    if (p === "/__tombstone") {
      const it = drop(st, url.searchParams.get("id"))
      if (!it) return json(res, 404, { error: "unknown message" })
      st.touched = [{ type: "message", sessionID: it.sessionID, data: { id: it.data.id }, del: true }]
      st.rev++
      push()
      return json(res, 200, { ok: true, rev: st.rev })
    }
    if (p === "/__hint" && req.method === "POST") {
      // push a live hint (ephemeral frame, never stored) to every viewer
      // socket: body { e: entries, rev?, hseq?, snapshot?, busy? }
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
      const msg = { v: 2, op: "hint", rev: typeof body.rev === "number" ? body.rev : st.rev, hseq: body.hseq, e: body.e ?? [], ...(body.snapshot ? { snapshot: true } : {}), ...(Array.isArray(body.busy) ? { busy: body.busy } : {}) }
      for (const s of sockets) try { s.write(frame(msg)) } catch {}
      return json(res, 200, { ok: true, sockets: sockets.size, rev: st.rev })
    }
    if (p === "/__snapshot" && req.method === "POST") {
      // the probe's stand-in for the browser's "save download": the page
      // posts the built snapshot here and the probe opens it from disk
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = Buffer.concat(chunks)
      await writeFile(path.join(os.tmpdir(), "osh-probe-snapshot.html"), body)
      return json(res, 200, { ok: true, bytes: body.length })
    }
    if (p.startsWith("/s/")) return serveStatic(res, "/index.html")
    // the bundle held back for a while: what the document shows on its own
    if (st.holdJs && /\/assets\/index-[^/]+\.js$/.test(p)) await sleep(st.holdJs)
    if (p === "/" || p === "/index.html" || p.startsWith("/assets/") || p.startsWith("/branding/")) return serveStatic(res, p)
    return serveStatic(res, p)
  } catch (e) {
    return json(res, 500, { error: String(e?.stack ?? e) })
  }
})

function push() {
  for (const s of sockets) try { s.write(frame(deltaFrame(null))) } catch {}
}

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://rig")
  if (!/^\/api\/share\/[0-9a-f]+\/ws$/.test(url.pathname) || process.env.PROBE_NOWS) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
    socket.destroy()
    return
  }
  const key = req.headers["sec-websocket-key"]
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
  sockets.add(socket)
  const q = url.searchParams
  const first = q.has("since") ? deltaFrame(q.get("since")) : bootFrame(q)
  setTimeout(() => socket.write(frame(first)), st.delay)
  let buf = Buffer.alloc(0)
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk])
    // client frames are masked; only the opcode is of interest (close = 8)
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126 && buf.length >= 4) { len = buf.readUInt16BE(2); off = 4 }
      else if (len === 127 && buf.length >= 10) { len = Number(buf.readBigUInt64BE(2)); off = 10 }
      const total = off + 4 + len
      if (buf.length < total) return
      if (opcode === 8) {
        sockets.delete(socket)
        socket.end(Buffer.from([0x88, 0x00]))
        return
      }
      // a text frame from the viewer (masked, as every client frame is),
      // kept with the request log: what the page told its socket
      if (opcode === 1) {
        const mask = buf.subarray(off, off + 4)
        const payload = Buffer.from(buf.subarray(off + 4, total))
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
        st.log.push({ t: Date.now(), q: "ws:" + payload.toString("utf8").slice(0, 80) })
      }
      buf = buf.subarray(total)
    }
  })
  socket.on("close", () => sockets.delete(socket))
  socket.on("error", () => sockets.delete(socket))
})

server.listen(port, "127.0.0.1", () => {
  const bytes = st.items.reduce((n, it) => n + bytesOf(it), 0)
  console.log(`rig listening on http://127.0.0.1:${port}  share ${SHARE}  items ${st.items.length}  ${(bytes / 1_048_576).toFixed(1)} MB  root msgs ${st.indexes[ROOT]?.length}  prompts ${fx.spawnTurns.length} children`)
})
