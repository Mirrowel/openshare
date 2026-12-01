// Data source. Two modes, identical downstream:
//   live    — served by the share worker at /s/<id>[/<sub>]: one GET /data,
//             then a hibernating WebSocket; every plugin sync pushes
//             {op:"frame", status, rev, items}; items merge client-side by
//             key and the fold re-runs. Polling (5s) only if WS fails.
//             Auth-gated shares: 401 {authRequired} -> login flow, then
//             everything resumes exactly as before.
//   local   — served by the decrypt tool's localhost server at /s/<id>:
//             window.__MIRROBOT_SNAPSHOT__ carries {items, sessionID} inline.
//   demo    — ?demo in vite dev renders the built-in fixture (src/demo.ts);
//             viewer development with no worker, share or auth.
import { createMemo, createSignal } from "solid-js"
import { fold, type MessageIndexEntry, type ShareData } from "./fold"
import { demoSnapshot } from "./demo"

/** Pause between the pages of a background gap reconnect (see fillGap):
 *  long enough for a mounting view, a scroll or a child page to get its
 *  own work in between two page merges. */
const FILL_GAP_PACE_MS = 250

export type Branding = {
  name?: string
  logoUrl?: string
  wordmarkUrl?: string
  linkUrl?: string
  accent?: string
  faviconUrl?: string
  backgroundUrl?: string
  /** one-line deployment description: login card subtitle + og:description */
  description?: string
  /** full custom embed/link-preview title (verbatim). Empty = the
   *  "<name> · Open(code)Share" template */
  ogTitle?: string
  /** social/link-preview image (og:image / twitter:image). Falls back to
   *  logoUrl when unset. Deployment-branded, never session content. */
  ogImage?: string
}

export type Source = {
  mode: "live" | "local"
  shareID: string
  sub: SubRoute | undefined
  data: () => ShareData | undefined
  ready: () => boolean
  status: () => string
  rev: () => number
  error: () => string | undefined
  needsAuth: () => boolean
  authState: () => { busy?: boolean; message?: string; retryAfterMs?: number }
  auth: (login: string, password: string) => Promise<void>
  branding: () => Branding
  /** Sticky custom share title set by the owner (root page override);
   *  undefined = no override, the live session title applies. */
  title?: () => string | undefined
  /** Paged shares: every message id of a session in display order with
   * its creation time and role, whether or not its body is loaded. Whole
   * for embedded snapshots and servers without paging (undefined). */
  index?: (sessionID: string) => MessageIndexEntry[] | undefined
  /** Message ids of `sessionID` whose bodies are not loaded yet, oldest
   * first. Empty when everything is loaded. */
  unloaded?: (sessionID: string) => string[]
  /** True while `sessionID` has unloaded bodies and no page was ever
   * fetched for it (a subagent page entered cold): its newest page is the
   * first request. */
  neverFetched?: (sessionID: string) => boolean
  /** Fetch the next older page of `sessionID`, or — with `toward` — the
   * page ending at that message. Resolves true when bodies arrived.
   * `bulk` asks for the server's large page (search, copy, export). */
  loadOlder?: (sessionID: string, toward?: string, bulk?: boolean) => Promise<boolean>
  /** True while an older page is in flight for `sessionID`. */
  loadingOlder?: (sessionID: string) => boolean
  /** Bring in every remaining body of `sessionID` (search, copy, export
   * read whole messages). Resolves when nothing is left. No-op on a
   * fully loaded or unpaged share. */
  loadAll?: (sessionID: string) => Promise<void>
}

/** The subagent page a route addresses. A session id is the STABLE form
 * (`/s/<share>/ses_...`): it survives history pages loading, re-syncs and
 * children being added. A bare number is the legacy positional form
 * (`/s/<share>/3`): its position is the task-appearance order over the
 * LOADED root messages, so it drifts as history loads — kept only so old
 * links still land somewhere. */
export type SubRoute = string | number

function parsePath(): { shareID: string; sub: SubRoute | undefined } {
  const parts = location.pathname.split("/").filter(Boolean)
  const i = parts.indexOf("s")
  const id = i >= 0 && parts[i + 1] ? parts[i + 1] : (parts.at(-1) ?? "")
  const seg = i >= 0 ? parts[i + 2] : undefined
  const sub = seg && /^ses_/.test(seg) ? seg : seg && /^\d+$/.test(seg) ? Number(seg) : undefined
  // a snapshot file lives at file://<path> — the URL carries NO share id
  // (the filename would leak in as one) and subagent pages move to a
  // `#n<N>` hash because file:// paths cannot be rewritten by pushState
  const emb = (window as any).__MIRROBOT_SNAPSHOT__ as { sessionID?: string } | undefined
  if (emb) {
    // n<index> routes to the child page; n<index>:<msgID> additionally
    // anchors its paired prompt (snapshot subagent-card links)
    const n = /^n(\d+)(?::.+)?$/.exec(location.hash.slice(1))
    return { shareID: emb.sessionID ?? id, sub: n ? Number(n[1]) : undefined }
  }
  return { shareID: id, sub }
}

let brandingCache: Branding | null = null

/** True when the page booted from an embedded snapshot island (file:// or
 * downloaded HTML): the path cannot change, so navigation rides hashes. */
export function isEmbeddedShare(): boolean {
  return typeof window !== "undefined" && !!(window as any).__MIRROBOT_SNAPSHOT__
}
async function fetchBranding(): Promise<Branding> {
  if (brandingCache) return brandingCache
  try {
    // no force-cache: a stale /branding can point at assets the new deploy
    // deleted, which 404s the logo invisibly
    const r = await fetch("/branding", { cache: "no-store" })
    if (r.ok) brandingCache = (await r.json()) as Branding
  } catch {}
  brandingCache = brandingCache ?? {}
  return brandingCache
}

export function useShareSource(): Source {
  const { shareID, sub } = parsePath()
  // ?demo in vite dev serves the built-in fixture share (src/demo.ts) -
  // viewer development with no worker, no share, no auth
  const embedded = (import.meta.env.DEV && new URLSearchParams(location.search).has("demo")
    ? demoSnapshot
    : (window as any).__MIRROBOT_SNAPSHOT__) as
    | { items: { type: string; data?: any; sessionID?: string }[]; sessionID: string; status?: string; branding?: Branding; private?: Record<string, Record<string, string>> }
    | undefined

  const [items, setItems] = createSignal<Map<string, any>>(new Map())
  const [status, setStatus] = createSignal("waiting")
  const [rev, setRev] = createSignal(0)
  const [error, setError] = createSignal<string | undefined>(undefined)
  const [needsAuth, setNeedsAuth] = createSignal(false)
  const [authState, setAuthState] = createSignal<{ busy?: boolean; message?: string; retryAfterMs?: number }>({})
  const [brand, setBrand] = createSignal<Branding>({})
  // Wave 3 private block: per-session machine facts (directory/worktree)
  // that ride the envelope tail for authenticated readers of gated shares
  const [priv, setPriv] = createSignal<Record<string, Record<string, string>> | undefined>(undefined)
  // owner-set sticky title (envelope `title`): overrides the root page's
  // header once set; subagent pages always use their own session titles
  const [shareTitle, setShareTitle] = createSignal<string | undefined>(undefined)
  // paging state (live shares read paged): the per-session message index
  // and, per session, the cursor of the next older page and whether that
  // page is in flight. A cursor of `undefined` means the session was never
  // fetched (a subagent page entered cold), `null` that nothing is older
  // than what is loaded, a number the position the next older page ends
  // at. A session missing from `index` is either fully loaded in the boot
  // frame (unpaged shares carry no index) or not indexed yet
  // (`neverFetched` tells those apart by the index's presence).
  const [index, setIndex] = createSignal<Record<string, MessageIndexEntry[]> | undefined>(undefined)
  const [cursors, setCursors] = createSignal<Record<string, number | null>>({})
  const [loading, setLoading] = createSignal<Record<string, boolean>>({})

  if (embedded?.branding) setBrand(embedded.branding) // snapshot island carries its deployment's branding; the fetch is dead offline
  else fetchBranding().then(setBrand).catch(() => {})

  const merge = (incoming: any[]) => {
    setItems((prev) => {
      // SMART SYNC: a no-op update (identical poll, empty since-frame,
      // re-delivery of the same item objects) must NOT produce a new Map
      // identity, because the whole render chain keys off items() and a fresh
      // identity refolds and rebuilds every visible row (tools close on their
      // own, on the poll interval). Only a real change (new or different item,
      // or a tombstone that actually deletes) creates the next container.
      if (!incoming || incoming.length === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const it of incoming) {
        const key = it.type === "session" ? `session/${it.data?.id ?? ""}`
          : it.type === "message" ? `message/${it.sessionID ?? it.data?.sessionID ?? ""}/${it.data?.id ?? ""}`
          : it.type === "model" ? `model/${it.sessionID ?? ""}`
          : it.type === "prefs" ? "prefs"
          : it.type === "session_diff" ? `session_diff/${it.sessionID ?? ""}`
          : null
        // tombstones (opencode undo → removed message): same key
        // derivation as the upsert, opposite effect; deleting a key that
        // is already gone is a no-op, not a change
        if (!key) continue
        if (it.del) {
          if (next.delete(key)) changed = true
        } else if (next.get(key) !== it) {
          next.set(key, it)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }

  // SKELETON replace for paged reads: the skeleton rows (session, model,
  // diff, prefs) arrive whole and carry the prune authority, while
  // message bodies arrive one page at a time and must only MERGE — a
  // page passed through replaceFull would prune every body not on it.
  const isSkeleton = (it: any) => it?.type !== "message"
  const replaceSkeleton = (incoming: any[]) => {
    setItems((prev) => {
      const next = new Map<string, any>()
      for (const [k, v] of prev) if (isSkeleton(v) === false) next.set(k, v)
      for (const it of incoming ?? []) {
        if (it?.del) continue
        const key = it.type === "session" ? `session/${it.data?.id ?? ""}`
          : it.type === "model" ? `model/${it.sessionID ?? ""}`
          : it.type === "prefs" ? "prefs"
          : it.type === "session_diff" ? `session_diff/${it.sessionID ?? ""}`
          : null
        if (key) next.set(key, it)
      }
      return next
    })
  }

  // FULL-SET replace: /data responses and a WS socket's first frame carry
  // the COMPLETE live item set, so they must prune keys the server no longer
  // has. A merge-only consumer keeps items deleted while its socket was
  // down, and an undone turn resurrects on every reconnect until a hard
  // reload. Deltas (WS delta frames, poll since-responses) keep using
  // merge(): they carry tombstone markers for what was deleted.
  const replaceFull = (incoming: any[]) => {
    setItems((prev) => {
      const next = new Map<string, any>()
      for (const it of incoming ?? []) {
        const key = it.type === "session" ? `session/${it.data?.id ?? ""}`
          : it.type === "message" ? `message/${it.sessionID ?? it.data?.sessionID ?? ""}/${it.data?.id ?? ""}`
          : it.type === "model" ? `model/${it.sessionID ?? ""}`
          : it.type === "prefs" ? "prefs"
          : it.type === "session_diff" ? `session_diff/${it.sessionID ?? ""}`
          : null
        if (key && !it.del) next.set(key, it)
      }
      if (next.size === prev.size) {
        let same = true
        for (const [k, v] of next) {
          if (prev.get(k) !== v) { same = false; break }
        }
        if (same) return prev
      }
      return next
    })
  }

  if (embedded) {
    merge(embedded.items ?? [])
    // snapshot freezes the share's real terminal status; the demo fixture
    // keeps its historic "cached"
    setStatus(embedded.status ?? "cached")
    if (embedded.private) setPriv(embedded.private)
    if ((embedded as any).title) setShareTitle((embedded as any).title)
    const all = () => Array.from(items().values())
    const sessionID = () => embedded.sessionID
    // memoized fold: data() was a plain function called many times per
    // update (8-10 call sites), each a full O(N) fold of every item —
    // the single largest viewer CPU item during live sessions. The memo
    // computes once per change epoch of its inputs.
    const dataMemo = createMemo(() => fold(all(), sessionID(), shareID, status()))
    return {
      mode: "local",
      shareID: shareID || embedded.sessionID,
      sub,
      data: dataMemo,
      ready: () => all().some((i) => i.type === "session"),
      status,
      rev,
      error,
      needsAuth,
      authState,
      auth: async () => {},
      branding: brand,
      title: shareTitle,
    }
  }
  return liveSource({
    shareID, sub, items, status, rev, error, needsAuth, authState, brand, merge, replaceFull, replaceSkeleton, priv, setPriv,
    setItems, setStatus, setRev, setError, setNeedsAuth, setAuthState, setBrand,
    shareTitle, setShareTitle, index, setIndex, cursors, setCursors, loading, setLoading,
    all: () => Array.from(items().values()),
    sessionID: () => {
      for (const it of Array.from(items().values())) if (it.type === "session" && !it.data?.parentID) return it.data.id as string
      return shareID
    },
  })
}

function liveSource(ctx: any): Source {
  const { shareID, sub, status, rev, error, needsAuth, authState, brand, merge, replaceFull, replaceSkeleton, setNeedsAuth, setStatus, setRev, setError, setAuthState } = ctx
  const { setIndex, setCursors, setLoading, cursors, loading, index } = ctx
  let stopped = false
  // set when the server refused the stream for this share (an old server
  // past its single-response ceiling): the page lives on polling
  let wsRefused = false
  let ws: WebSocket | undefined
  let pollTimer: any
  let wsRetryTimer: any
  // a socket's FIRST frame is the full item set, the empty since-hit, or
  // (when we announced delta=1) a DELTA — every later frame is a delta.
  // Full frames replace (pruning items deleted while we were away);
  // deltas merge (the merge path deletes on tombstones). A PAGED first
  // frame replaces the skeleton and merges its one page of bodies.
  let firstFrame = true
  // true until the boot poll's first page landed: the session id is not
  // known before it (no items yet), so the per-session loading slot
  // cannot stand in for it, and the shell's first-page effect runs the
  // moment the index signal is written
  let booting = true

  /** A paged envelope (first frame or first poll): adopt the index, the
   * skeleton, and the page of bodies; record where older pages start. */
  const applyPaged = (body: any) => {
    if (body.index) {
      // MERGE per session: every session's index rides the first page,
      // and a later page (a child's own first page) must not wipe the
      // ones already adopted
      const incoming = body.index.messages ?? {}
      setIndex((prev) => {
        const next: Record<string, MessageIndexEntry[]> = { ...(prev ?? {}) }
        for (const [s, list] of Object.entries(incoming) as Array<[string, MessageIndexEntry[]]>) next[s] = list
        return next
      })
      replaceSkeleton(body.index.skeleton ?? [])
    }
    // the cursor is recorded BEFORE the bodies merge: effects flush
    // synchronously on a signal write, and one that ran in between saw
    // "indexed, never fetched" and fetched the same first page again
    const sid = ctx.sessionID()
    if (body.cursor !== undefined) setCursors((prev) => ({ ...prev, [sid]: body.cursor ?? null }))
    // a paged envelope names its bodies `data`; the WebSocket first frame
    // spells it `items`
    merge(body.data ?? body.items ?? [])
  }

  /** Keep the index in step with live deltas: a new message appends to
   * its session's list, a tombstone removes one. Only when an index is
   * in use (paged shares). */
  const indexDelta = (incoming: any[]) => {
    const cur = index()
    if (!cur) return
    let next: Record<string, MessageIndexEntry[]> | undefined
    for (const it of incoming) {
      if (it?.type !== "message" || !it.data?.id) continue
      const sid = it.sessionID ?? it.data.sessionID ?? ctx.sessionID()
      const list = (next ?? cur)[sid] ?? []
      const i = list.findIndex((t) => t[0] === it.data.id)
      // membership-only: a content update keeps the server's tuple (its
      // byte size is the one height signal before the body renders), so
      // a streaming delta re-folds nothing here
      if (it.del) {
        if (i < 0) continue
      } else if (i >= 0) continue
      next ??= { ...cur }
      const copy = [...list]
      if (it.del) copy.splice(i, 1)
      else {
        const d = it.data
        let tools = 0
        if (Array.isArray(d.content)) for (const p of d.content) if (p?.type === "tool") tools++
        copy.push([d.id, d.time?.created ?? 0, 0, d.type === "user" || d.role === "user" ? "user" : String(d.type ?? d.role ?? ""), tools])
        copy.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      }
      next[sid] = copy
    }
    if (next) setIndex(next)
  }

  /** Older bodies for a session: one page per call. With `toward`, the
   * page ENDING at that message is fetched first (a far jump is one
   * request), then the gap between it and the already-loaded rows fills
   * in the background toward newer messages. A session whose cursor is
   * UNDEFINED was never fetched (a subagent page entered cold): its
   * newest page is the first page — the same request, no cursor.
   *
   * Page budgets ride `budget=`: a session's first page is the small
   * `first` page (about a screen), a scroll or seek page is a `chunk`;
   * `bulk` (search, copy, export) takes the server's large default —
   * fewer round trips off the hot path. */
  const loadOlder = async (sid: string, toward?: string, bulk = false): Promise<boolean> => {
    const cursorRaw = cursors()[sid]
    const target = toward && index()?.[sid]?.find((t) => t[0] === toward)
    if (!target && cursorRaw === null) return false
    // A seek whose target is ALREADY LOADED needs no request: the at=
    // answer would be an already-loaded page (fresh 0) whose "empty"
    // result nulls this session's cursor — read as exhausted, killing
    // all future history loads — while the landing works fine on the
    // row already in the projection. This fires when a seek is armed
    // before the boot frame merges (a mount can race the first data).
    if (target && !(unloadedBySid()[sid] ?? []).includes(toward)) return true
    // BUSY is not "no more history": returning false here read as an
    // empty page and exhausted the session's history machine for good.
    // Throw instead - the caller's cooldown path retries
    if (loading()[sid] || (booting && sid === ctx.sessionID())) throw new Error("history load already in flight")
    setLoading((prev: Record<string, boolean>) => ({ ...prev, [sid]: true }))
    const isRoot = sid === ctx.sessionID()
    const sessionParam = isRoot ? "" : `&session=${encodeURIComponent(sid)}`
    const budgetParam = bulk ? "" : `&budget=${cursorRaw === undefined && !target ? "first" : "chunk"}`
    const fetchPage = async (query: string) => {
      const res = await fetch(`/api/share/${shareID}/data?paged=1${sessionParam}${budgetParam}${query}`, { cache: "no-store", signal: AbortSignal.timeout(30000) })
      if (!res.ok) return undefined
      return res.json()
    }
    const freshCount = (items: any[]) => {
      const missing = new Set(unloadedBySid()[sid] ?? [])
      let n = 0
      for (const it of items) if (missing.has(it.data?.id)) n++
      return n
    }
    try {
      if (target) {
        // seek: the page ending at the target
        const at = (index()?.[sid] ?? []).findIndex((t) => t[0] === toward) + 1
        const body = await fetchPage(`&at=${at}`)
        if (!body) throw new Error("history page unavailable")
        const fresh = freshCount(body.data ?? [])
        merge(body.data ?? [])
        if (body.index?.messages) {
          // a seek's answer carries no index (it has a cursor/at param),
          // but a defensive merge costs nothing if a server sends one
          setIndex((prev) => {
            const next: Record<string, MessageIndexEntry[]> = { ...(prev ?? {}) }
            for (const [s, list] of Object.entries(body.index.messages) as Array<[string, MessageIndexEntry[]]>) next[s] = list
            return next
          })
        }
        setCursors((prev: Record<string, number | null>) => ({ ...prev, [sid]: body.cursor ?? null }))
        void fillGap(sid, at)
        return fresh > 0
      }
      const query = cursorRaw === undefined || cursorRaw === null ? "" : `&cursor=${cursorRaw}`
      const body = await fetchPage(query)
      // a failed fetch (network, 5xx, 413) is a FAILED page, not an empty
      // one: swallowing it as false exhausted the history machine and
      // the document could never load older pages again
      if (!body) throw new Error("history page unavailable")
      const fresh = freshCount(body.data ?? [])
      merge(body.data ?? [])
      if (body.index?.messages) {
        // a first page (no cursor) carries every session's index again:
        // merge, never replace (the sessions already adopted stay)
        setIndex((prev) => {
          const next: Record<string, MessageIndexEntry[]> = { ...(prev ?? {}) }
          for (const [s, list] of Object.entries(body.index.messages) as Array<[string, MessageIndexEntry[]]>) next[s] = list
          return next
        })
        replaceSkeleton(body.index.skeleton ?? [])
      }
      // progress is measured by the oldest loaded message moving. A page
      // that added nothing ends the session ONLY when the server also has
      // nothing older: a page can overlap what is loaded (a tombstone
      // shifted the positions by one) while older pages exist, and nulling
      // the cursor there told every reader the history was complete. A
      // FIRST page is the exception on both counts: every body in it can
      // be present already (a child that streamed in over the socket
      // before the reader opened it) while older history exists beyond it,
      // so there the server's cursor stands
      const next = body.cursor ?? null
      const first = cursorRaw === undefined || cursorRaw === null
      setCursors((prev: Record<string, number | null>) => ({ ...prev, [sid]: !first && fresh === 0 && next === null ? null : next }))
      return fresh > 0
    } catch (e) {
      // a transient fetch failure propagates: the history machine cools
      // down and retries; it must never read as "no more history"
      throw e
    } finally {
      setLoading((prev: Record<string, boolean>) => ({ ...prev, [sid]: false }))
    }
  }

  /** Pages after a seek page, toward newer messages, until the already
   * loaded rows are reached (a page that adds nothing ends it). Paced:
   * one page per idle beat, so a long reconnect never starves the
   * foreground (a child page mounting, a scroll) the way 15 back-to-back
   * megabyte merges did. One walk per session: a seek that lands
   * elsewhere while a walk runs queues its gap for when this one ends. */
  const filling = new Set<string>()
  const fillAgain = new Map<string, number>()
  const fillGap = async (sid: string, from: number) => {
    if (filling.has(sid)) {
      fillAgain.set(sid, from)
      return
    }
    filling.add(sid)
    let pos = from
    let failures = 0
    try {
      for (let i = 0; i < 500; i++) {
        try {
          const next = await fillGapStep(sid, pos)
          if (next === null) return
          pos = next
          failures = 0
        } catch {
          // a failed page is not a closed gap: retry a few times, then
          // leave the gap for the next trigger (a seek landing, a bulk
          // reader) instead of forgetting it
          if (++failures >= 3) return
        }
        await new Promise((r) => setTimeout(r, failures ? 1000 : FILL_GAP_PACE_MS))
      }
    } finally {
      filling.delete(sid)
      const again = fillAgain.get(sid)
      if (again !== undefined) {
        fillAgain.delete(sid)
        void fillGap(sid, again)
      }
    }
  }

  const wire = () => {
    if (needsAuth() || wsRefused) return
    firstFrame = true // a fresh socket's first frame arrives per the since handshake below
    try {
      // local http workers (bun server, wrangler dev) speak plain ws://
      const proto = location.protocol === "https:" ? "wss" : "ws"
      // `since`: we already hold /data at rev — the server answers with an
      // empty frame (nothing changed) or a DELTA (only what we missed;
      // delta=1 announces we can merge it — an old cached bundle that
      // can't would prune everything not in the delta). No since (first
      // ever load) or a rewound server gets the full frame.
      const r = typeof rev === "function" ? rev() : 0
      const since = Number.isFinite(r) && r > 0 ? `?since=${r}&delta=1&paged=1` : "?paged=1"
      ws = new WebSocket(`${proto}://${location.host}/api/share/${shareID}/ws${since}`)
    } catch {
      startPolling()
      return
    }
    ws.addEventListener("message", (ev) => {
      let frame: any
      try { frame = JSON.parse(ev.data) } catch { return }
      if (frame.op !== "frame") return
      lastFrameAt = Date.now()
      const isFirst = firstFrame
      firstFrame = false
      if (frame.paged && frame.error) {
        // an old-server shape for a share past its single-response
        // ceiling: that server cannot stream this share, so stop
        // reopening a socket it will refuse and poll the paged path
        wsRefused = true
        try { ws?.close() } catch {}
        startPolling()
        void tick()
        return
      }
      if (isFirst && frame.kind === "paged") {
        applyPaged(frame)
      } else if (isFirst && frame.kind !== "delta" && (frame.items ?? []).length > 0) {
        replaceFull(frame.items)
      } else {
        indexDelta(frame.items ?? [])
        merge(frame.items ?? [])
      }
      if (frame.private) ctx.setPriv?.(frame.private)
      if (typeof frame.title === "string") ctx.setShareTitle?.(frame.title)
      setRev(frame.rev ?? 0)
      if (frame.status === "gone") {
        setStatus("gone")
        stopped = true
        cleanup()
        return
      }
      setStatus(frame.status ?? "live")
    })
    ws.addEventListener("open", () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined }
    })
    ws.addEventListener("close", () => {
      if (stopped || wsRefused) return
      startPolling()
      wsRetryTimer = setTimeout(wire, 15000)
    })
  }

  const startPolling = () => {
    if (pollTimer) return
    pollTimer = setInterval(tick, 5000)
  }
  const cleanup = () => {
    if (pollTimer) clearInterval(pollTimer)
    if (wsRetryTimer) clearTimeout(wsRetryTimer)
    try { ws?.close() } catch {}
  }

  async function tick() {
    try {
      // `since`: an unchanged rev answers an empty set — the poll stops
      // re-transferring the whole share every 5s (same handshake as the WS)
      const r = typeof rev === "function" ? rev() : 0
      // a first load asks for the paged envelope; a reload at a rev keeps
      // the since handshake (older servers ignore `paged`)
      const since = Number.isFinite(r) && r > 0 ? `?since=${r}` : "?paged=1&budget=first"
      const res = await fetch(`/api/share/${shareID}/data${since}`, { cache: "no-store", signal: AbortSignal.timeout(30_000) })
      if (res.status === 401) {
        const body = await res.json().catch(() => ({}))
        if (body.authRequired) {
          setNeedsAuth(true)
          setStatus("login required")
          stopped = true
          cleanup()
        }
        return
      }
      if (res.status === 404) {
        setStatus("gone")
        setError("not found")
        stopped = true
        cleanup()
        return
      }
      const body = await res.json()
      // Two shapes by request: without `since` the answer is the FULL
      // live set — replace, so items deleted while we were disconnected
      // get pruned instead of resurrecting. With `since` and a changed
      // rev the answer is a DELTA (only items touched since, tombstones
      // included) — merge it; the merge path already deletes on
      // tombstones. Same rev = nothing changed: keep the container
      // identity (no refold, no traffic-shaped work)
      const curRev = typeof rev === "function" ? rev() : -1
      if (typeof body.rev === "number" && body.rev === curRev) {
        // unchanged
      } else if (body.index) {
        applyPaged(body)
      } else if (since) {
        // a delta moves index membership too (a new prompt, an undone
        // turn's tombstone): merging bodies alone left a deleted message
        // in the index forever, reading as an unloaded turn that no page
        // would ever bring
        indexDelta(body.data ?? [])
        merge(body.data ?? [])
      } else {
        replaceFull(body.data ?? [])
      }
      if (body.private) ctx.setPriv?.(body.private)
      if (typeof body.title === "string") ctx.setShareTitle?.(body.title)
      setRev(body.rev ?? 0)
      setStatus(body.status ?? "live")
    } catch (e) {
      // a swallowed flush exception leaves the page half-updated forever
      // (status stuck at its initial value while items render), so the catch
      // is always visible
      console.warn("[openshare] data tick failed:", e)
      // transient; WS or the next tick recovers
    }
  }

  /** Every remaining body of a session, oldest pages first. Bounded by
   * the index: a page that adds nothing ends the walk (stall rule). */
  const loadAll = async (sid: string): Promise<void> => {
    let failures = 0
    let gapId = ""
    let stalls = 0
    let empty = 0
    for (let i = 0; i < 5000; i++) {
      const list = index()?.[sid]
      if (!list) return
      const loaded = new Set<string>()
      for (const it of ctx.all()) if (it.type === "message" && (it.sessionID ?? it.data?.sessionID) === sid) loaded.add(it.data?.id)
      if (list.every((t) => loaded.has(t[0]))) return
      // a seek may have left a forward gap: fill it first
      const gaps = list.filter((t) => !loaded.has(t[0]))
      const lowest = gaps.length ? list.findIndex((t) => t[0] === gaps[0][0]) : -1
      if (lowest > 0 && loaded.has(list[lowest - 1][0])) {
        let next: number | null
        try {
          next = await fillGapStep(sid, lowest)
        } catch {
          await new Promise((r) => setTimeout(r, 400))
          if (++failures >= 5) throw new Error("history unavailable: a page failed to load")
          continue
        }
        if (next === null) {
          // closed or stalled: re-evaluate, the rows above may still be
          // unloaded. A gap whose first id never moves is a hole no page
          // will fill: report it, never copy around it
          if (gapId === gaps[0][0]) {
            if (++stalls >= 2) throw new Error("history unavailable: a page added nothing")
          } else {
            gapId = gaps[0][0]
            stalls = 0
          }
        }
        continue
      }
      if (loading()[sid]) {
        await new Promise((r) => setTimeout(r, 60))
        continue
      }
      // a failed page (thrown) is retried after a pause, bounded by the
      // loop; past the bound the walk REJECTS - a bulk reader (copy,
      // export, search) must report an incomplete load, never truncate
      let more: boolean
      try {
        more = await loadOlder(sid, undefined, true)
      } catch {
        await new Promise((r) => setTimeout(r, 400))
        if (++failures >= 5) throw new Error("history unavailable: a page failed to load")
        continue
      }
      if (more) {
        empty = 0
        continue
      }
      // the server's word ends the walk, not an empty page: ids the server
      // no longer has stay listed but cannot be fetched, and everything
      // fetchable is loaded. An empty page while older ones exist is
      // retried a few times, then reported
      if (cursors()[sid] == null) return
      if (++empty >= 3) throw new Error("history unavailable: a page added nothing")
      await new Promise((r) => setTimeout(r, 400))
    }
  }

  /** One forward page of a seek gap starting at an index position.
   * Resolves the position the next page starts at, or null when the gap
   * is closed or stalled. A failed request REJECTS: to a bulk reader a
   * failed page must never read as a closed gap. */
  const fillGapStep = async (sid: string, from: number): Promise<number | null> => {
    const isRoot = sid === ctx.sessionID()
    const res = await fetch(`/api/share/${shareID}/data?paged=1${isRoot ? "" : `&session=${encodeURIComponent(sid)}`}&dir=after&cursor=${from}`, { cache: "no-store", signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error(`gap page unavailable (${res.status})`)
    const body = await res.json()
    const before = new Set<string>()
    for (const it of ctx.all()) if (it.type === "message" && (it.sessionID ?? it.data?.sessionID) === sid) before.add(it.data?.id)
    let fresh = 0
    for (const it of body.data ?? []) if (!before.has(it.data?.id)) fresh++
    merge(body.data ?? [])
    if (fresh === 0 || body.cursor === null || body.cursor === undefined) return null
    return body.cursor
  }

  const auth = async (login: string, password: string) => {
    setAuthState({ busy: true })
    try {
      const r = await fetch(`/api/share/${shareID}/auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login, password }),
      })
      const body = await r.json().catch(() => ({}))
      if (r.ok) {
        setNeedsAuth(false)
        setAuthState({})
        stopped = false
        setStatus("waiting")
        await tick()
        wire()
        return
      }
      setAuthState({
        message: r.status === 429 ? "locked" : "wrong credentials",
        retryAfterMs: body.retryAfterMs,
      })
    } catch {
      setAuthState({ message: "network error" })
    }
  }

  let lastFrameAt = 0
  tick()
    .finally(() => (booting = false))
    .then(wire)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || stopped || needsAuth()) return
    // heal on user intent: a socket that is OPEN but silently dead (no
    // close event — sleep/wake, NAT timeout) freezes the page, because
    // polling is stopped while a socket is open. No background watchdog:
    // an always-on timer would bill idle pages (completed shares
    // legitimately never frame again) — the tab coming back to focus is
    // the free signal that it's time to check.
    if (ws?.readyState !== WebSocket.OPEN) {
      tick()
      return
    }
    if (lastFrameAt && Date.now() - lastFrameAt > 60000) {
      // stale open socket: force a poll + fresh wire; the since-handshake
      // makes the poll cheap (empty on unchanged rev)
      tick()
      try { ws.close() } catch {}
      wire()
    }
  })

  const all = ctx.all
  // memoized fold (see the local-source twin): one fold per change epoch
  // instead of one per call site per update
  const dataMemo = createMemo(() => fold(all(), ctx.sessionID(), shareID, status(), ctx.priv?.(), index()))
  const unloadedBySid = createMemo(() => {
    const out: Record<string, string[]> = {}
    const idx = index()
    if (!idx) return out
    const loaded = new Set<string>()
    for (const it of all()) if (it.type === "message" && it.data?.id) loaded.add(it.data.id)
    for (const sid of Object.keys(idx)) {
      const missing = idx[sid].filter((t) => !loaded.has(t[0])).map((t) => t[0])
      if (missing.length) out[sid] = missing
    }
    return out
  })
  const unloadedMemo = (sid: string) => unloadedBySid()[sid] ?? []
  return {
    mode: "live" as const,
    shareID,
    sub,
    data: dataMemo,
    ready: () => all().some((i: any) => i.type === "session"),
    status,
    rev,
    error,
    needsAuth,
    authState,
    auth,
    branding: brand,
    title: ctx.shareTitle,
    index: (sid: string) => index()?.[sid],
    // one pass per data epoch, not per call: the timeline reads this on
    // every scroll event
    unloaded: unloadedMemo,
    // a session the index does not list counts too: the boot frame carries
    // every session's index only up to a tuple cap, and a capped-out
    // session has no entry to be "unloaded" through - its first page
    // brings its own index
    neverFetched: (sid: string) => {
      // the boot poll is fetching the shown (root) session's first page;
      // a subagent page entered cold is nobody's first page but its own
      if (booting && sid === ctx.sessionID()) return false
      if (cursors()[sid] !== undefined) return false
      const idx = index()
      if (!idx) return false
      return idx[sid] === undefined || (unloadedBySid()[sid] ?? []).length > 0
    },
    loadOlder,
    loadingOlder: (sid: string) => !!loading()[sid],
    loadAll,
  }
}
