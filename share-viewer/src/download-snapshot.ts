// Build the offline snapshot ENTIRELY in the browser: fetch the live
// envelope, then fetch the page's own assets and inline them (the same
// bundling rules as the server endpoint - see tools/snapshot-builder.mjs).
// Browser-side generation exists because a Cloudflare isolate allows 50
// subrequests per invocation on the free plan (10,000 paid), far below the
// ~1500 files a snapshot needs; the browser has no such cap. The CLI
// (tools/osh-snapshot.mjs) does the same from CI over static assets.
import type { ShareData } from "./fold"

/** the JSON island the offline page boots from */
type Envelope = {
  items: unknown[]
  status: string
  rev: number
  sessionID: string
  private?: Record<string, Record<string, string>>
  /** the payloads the messages reference (`media:<hash>`), embedded: an
   *  offline page has no server to fetch them from */
  attachments?: Record<string, { mime: string; data: string }>
}
import type { Branding } from "./data-source"
import { mediaHashes } from "./media"

/** Every payload the share's messages reference. One that cannot be read
 *  (swept, never landed) is left out: the offline page says so where it
 *  would show. */
async function fetchAttachments(shareID: string, items: unknown[]): Promise<Envelope["attachments"]> {
  const hashes = new Set<string>()
  for (const it of items) for (const hash of mediaHashes(it)) hashes.add(hash)
  const out: Record<string, { mime: string; data: string }> = {}
  for (const hash of hashes) {
    const r = await fetch(`/api/share/${shareID}/attachment/${hash}`, { credentials: "same-origin", signal: AbortSignal.timeout(60_000) })
    if (!r.ok) continue
    const bytes = new Uint8Array(await r.arrayBuffer())
    let binary = ""
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    out[hash] = { mime: r.headers.get("content-type") ?? "application/octet-stream", data: btoa(binary) }
  }
  return Object.keys(out).length ? out : undefined
}

async function fetchEnvelope(shareID: string): Promise<Envelope> {
  const getJson = async (query: string) => {
    const r = await fetch(`/api/share/${shareID}/data?${query}`, { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`share data unavailable (${r.status})`)
    return r.json() as Promise<any>
  }
  const items: unknown[] = []
  const seen = new Set<string>()
  const add = (list: unknown[] | undefined) => {
    for (const it of list ?? []) {
      const d = (it as any)?.data
      const key = `${(it as any)?.type ?? ""}/${(it as any)?.sessionID ?? d?.sessionID ?? ""}/${d?.id ?? ""}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push(it)
    }
  }
  const first = await getJson("paged=1")
  if (!first.index) {
    // an unpaged server (or a small share on an old one): one body is the
    // whole share
    const all = (first.data ?? first.items ?? []) as Envelope["items"]
    const root = (all as Array<{ type?: string; data?: { id?: string; parentID?: string } }>).find((i) => i.type === "session" && i.data && !i.data.parentID)
    return { items: all, status: first.status ?? "completed", rev: first.rev ?? 0, sessionID: root?.data?.id ?? "", private: first.private }
  }
  add(first.index.skeleton)
  add(first.data)
  // every session that has messages: the root's own pages first, then each
  // subagent's. The share is assembled here, in the browser, because the
  // server-built whole share is capped by the worker's memory ceiling -
  // this walk has no such cap. Sessions come from the SKELETON (every
  // `session` item, complete): the first page's index stops at a tuple
  // cap, so an index-only list would silently drop every subagent behind it
  const sessions: string[] = []
  const skeleton = (first.index.skeleton ?? []) as Array<{ type?: string; data?: { id?: string; parentID?: string } }>
  const root = skeleton.find((i) => i.type === "session" && i.data && !i.data.parentID)?.data.id ?? ""
  const known = new Set<string>([root])
  for (const it of skeleton) {
    const id = it.type === "session" ? it.data?.id : undefined
    if (id && !known.has(id)) {
      known.add(id)
      sessions.push(id)
    }
  }
  const walk = async (sid: string) => {
    const isRoot = sid === root
    let cursor: number | null | undefined = isRoot ? first.cursor : undefined
    for (let i = 0; i < 2000; i++) {
      const body = await getJson(`paged=1${isRoot ? "" : `&session=${encodeURIComponent(sid)}`}${cursor == null ? "" : `&cursor=${cursor}`}`)
      add(body.data)
      if (body.cursor == null) return
      // a page that does not move the cursor would spin the loop: that is
      // a failed walk, and the caller must hear it (a snapshot missing
      // pages is worse than an error)
      if (body.cursor === cursor) throw new Error("snapshot walk stalled")
      cursor = body.cursor
    }
    throw new Error("snapshot walk exceeded its page bound")
  }
  // the first read already IS the root's whole body when its cursor is spent
  if (root && first.cursor != null) await walk(root)
  for (const sid of sessions) await walk(sid)
  return { items, status: first.status ?? "completed", rev: first.rev ?? 0, sessionID: root, private: first.private }
}

/**
 * Assemble the offline HTML for a share and hand it to the browser as a
 * download. Throws when the share is gone or gated and unauthenticated.
 */
export async function downloadSnapshot(shareID: string, branding: Branding): Promise<void> {
  const envelope = await fetchEnvelope(shareID)
  envelope.attachments = await fetchAttachments(shareID, envelope.items)
  const { buildSnapshotHtml } = await import("../../tools/snapshot-builder.mjs")
  const html = await (await fetch("/index.html", { cache: "force-cache" })).text()
  const island = JSON.stringify({ ...envelope, branding }).replace(/</g, "\\u003c")
  const out = await buildSnapshotHtml({
    html,
    island,
    readAsset: async (name) => {
      const r = await fetch(`/assets/${name}`)
      return r.ok ? await r.text() : null
    },
  })
  const blob = new Blob([out], { type: "text/html;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `openshare-${shareID}.html`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

export type { ShareData }
