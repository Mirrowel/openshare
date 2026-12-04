// A plugin-facing proxy for one share server that can stall or refuse
// sync frames on demand (manual-tests S19): the engine then talks to a
// server that completes every handshake and never answers a sync.
//
//   bun scripts/stall-proxy.mjs <port> <upstream>
//
// Control, on the proxy's own port:
//   POST /__stall {"mode":"pass"|"stall"|"refuse"|"jam"}
//     pass    everything is forwarded (the default)
//     stall   sync frames are swallowed: no answer ever comes
//     refuse  sync frames get a final refusal (reason bad_frame)
//     jam     a sync frame whose text contains JAMMEPOISON gets a
//             non-final error naming the frame; every other sync passes
//   GET /__stall   the mode and the counters: syncs stalled, refused
//     and jammed, and how often each refused or jammed frame came back
//     (a final refusal must end its frame: every count stays 1; a jammed
//     one is set aside on its third try)

const [port, upstream] = process.argv.slice(2)
if (!port || !upstream) {
  console.error("usage: bun scripts/stall-proxy.mjs <port> <upstream>")
  process.exit(2)
}
let mode = "pass"
const seen = { stalled: 0, refused: 0, refusedSeqs: {}, jammed: 0, jammedSeqs: {} }

Bun.serve({
  port: Number(port),
  async fetch(req, server) {
    const url = new URL(req.url)
    if (url.pathname === "/__stall") {
      if (req.method === "POST") mode = (await req.json()).mode
      return Response.json({ mode, ...seen })
    }
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const link = { up: new WebSocket(upstream.replace(/^http/, "ws") + url.pathname + url.search), plugin: null, early: [] }
      link.up.onopen = () => {
        for (const text of link.early) link.up.send(text)
        link.early = []
      }
      link.up.onmessage = (m) => {
        try {
          link.plugin?.send(String(m.data))
        } catch {}
      }
      // the upstream's close reaches the plugin as its own: the engine reconnects
      link.up.onclose = () => {
        try {
          link.plugin?.close(1006, "upstream closed")
        } catch {}
      }
      if (server.upgrade(req, { data: link })) return
      return new Response("upgrade refused", { status: 500 })
    }
    const headers = new Headers(req.headers)
    headers.delete("host")
    return fetch(upstream + url.pathname + url.search, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer() })
  },
  websocket: {
    open(ws) {
      ws.data.plugin = ws
    },
    message(ws, msg) {
      const link = ws.data
      const text = String(msg)
      let frame = null
      try {
        frame = JSON.parse(text)
      } catch {}
      if (frame?.op === "sync" && mode !== "pass") {
        if (mode === "stall") {
          seen.stalled++
          return
        }
        const key = String(frame.seq)
        if (mode === "jam") {
          // only the frame carrying the marker fails; the frames behind it
          // pass and are acked
          if (!text.includes("JAMMEPOISON")) {
            if (link.up.readyState === 1) link.up.send(text)
            else link.early.push(text)
            return
          }
          seen.jammed++
          seen.jammedSeqs[key] = (seen.jammedSeqs[key] ?? 0) + 1
          ws.send(JSON.stringify({ op: "error", error: "boom", reason: "internal", seq: frame.seq }))
          return
        }
        seen.refused++
        seen.refusedSeqs[key] = (seen.refusedSeqs[key] ?? 0) + 1
        ws.send(JSON.stringify({ op: "nack", ok: false, error: "invalid id", reason: "bad_frame", fatal: true, seq: frame.seq }))
        return
      }
      if (link.up.readyState === 1) link.up.send(text)
      else link.early.push(text)
    },
    close(ws) {
      try {
        ws.data.up.close()
      } catch {}
    },
  },
})
console.log(`stall-proxy ${port} -> ${upstream}`)
