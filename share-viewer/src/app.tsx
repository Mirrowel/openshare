// The upstream share page ([shareID].tsx), client-only: identical layout
// and rendering stack (SessionTurn / SessionReview / MessageNav over the
// DataProvider fold), with the solid-start/server pieces replaced by the
// local data source (live worker WS or embedded local snapshot).
//
// Identity model (deliberate):
//   left header    — the DEPLOYMENT (brand logo; links to its git if set)
//   right header   — Open(code)Share itself: github mark -> repo (fixed in
//                    source, not configurable; the product promotes itself)
//   version badge  — the TOOL THAT RAN (opencode Mark + version; other
//                    agents get their own mark later)
//   footer         — brand wordmark image or styled text ("Open(code)Share"
//                    by default)
//
// Viewer settings (cookie, gear panel): theme (system/light/dark +
// mirrobot/midnight/sepia/nord premades), continuous mode (one scroll,
// no per-prompt selector), follow-live scroll (only when already at the
// bottom), text size, default diff style, background-image toggle,
// reasoning expand-all. Header extras: session search (Ctrl+K), copy
// session as markdown, j/k prompt navigation.
import { SessionTimeline } from "@opencode/session-ui/timeline"
import { DataProvider } from "@opencode/session-ui/context"
import { DialogProvider } from "@opencode/ui/context/dialog"
import { FileComponentProvider } from "@opencode/ui/context/file"
import { File } from "@opencode/session-ui/file"
import { PromptNav } from "./hover-rail"
import { Logo, Mark } from "@opencode/ui/logo"
import { ProviderIcon } from "@opencode/ui/provider-icon"
import { DateTime } from "luxon"
import { Title } from "@solidjs/meta"
import { Icon } from "@opencode/ui/icon"
import { createEffect, createMemo, createSignal, ErrorBoundary, For, on, onCleanup, Show, untrack } from "solid-js"
import { Dynamic } from "solid-js/web"
import { createStore } from "solid-js/store"
import { useShareSource, isEmbeddedShare, type Branding, type SubRoute } from "./data-source"
import { buildTurns, leaderOf, groupOfLeader, turnLabel, turnEndMessageID } from "./turns"
import { registerLivePref } from "./live-prefs"
import { copySessionMarkdown } from "./copy-markdown"
import { downloadSessionExport } from "./export-session"
import { SearchControl } from "./search-palette"
import { clearHistoryNotice, historyFailureNotice, historyNotice, setHistoryNotice } from "./history-notice"
import { searchQuery, setSearchQuery } from "./search-state"
import { useSessionSections } from "./views/session-data"
import { BrandMark, TranscriptMenuCore } from "./views/chrome"
import { downloadSnapshot } from "./download-snapshot"
import { mediaProps } from "./media"
import { SettingsPanel, togglePanel } from "./settings-panel"
import { ReaderView } from "./reader"
import { VirtualTimeline } from "./timeline-v2"
import { buildTimelineDetail } from "./timeline-detail"
import { fullStamp, timezoneHint, toggleLocalTime, useLocalTime } from "./timefmt"
import { promptNavKey, registerPromptNav } from "./prompt-nav"
import { findParentTurn, parentHash } from "./parent-link"
import { createMediaQuery } from "@solid-primitives/media"
import { InfoPanel } from "./views/info-panel"
import { TurnInfoHost } from "./turn-info"
import { findView, resolveSessionID, resolveSubSession, applyCodeSurface } from "./views/registry"
import { setVendoredData } from "./views/vendored-part"

// full-page views (everything except classic/reader, which live in the
// standard chrome) render INSTEAD of SessionView
function FullPageView(props: {
  source: ReturnType<typeof useShareSource>
  settings: OshSettings
  updateSettings: (patch: Partial<OshSettings>) => void
  search: string
  onSearch: (v: string) => void
  sub: () => SubRoute | undefined
}) {
  const view = createMemo(() => findView(props.settings.view))
  // the SDK code surface is opt-in per view (registry entries); the
  // standalone conversation entry applies it itself
  createEffect(() => applyCodeSurface(view()?.codeSurface === true))
  const sessionID = createMemo(() => resolveSessionID(props.source.data(), props.sub()))
  // tracked: the vendored cards read the document through a signal, so
  // every fold (a page, a delta) reaches them
  createEffect(() =>
    setVendoredData(props.source.data(), {
      sessionHref: (id, anchor) => subHref(props.source, id, anchor, subagentEdge(props.settings)),
      navigateToSession: (id, anchor) => {
        const href = subHref(props.source, id, anchor, subagentEdge(props.settings))
        if (!href) return
        scrollMemory.set(location.pathname, window.scrollY)
        window.history.pushState({}, "", href)
        window.dispatchEvent(new PopStateEvent("popstate"))
      },
    }),
  )
  // a view is mounted per (view, session): a skin builds its section
  // model and its window cache prefix from the session id it is handed,
  // once - so switching root -> subagent in-page must re-create it, the
  // same way the classic column is keyed per session
  const viewKey = createMemo(() => {
    const v = view()
    return v ? `${v.id}\u0000${sessionID()}` : undefined
  })
  return (
    <>
      <Show when={viewKey()} keyed>
        {(key) => (
          <Dynamic
            component={findView(String(key).split("\u0000")[0])!.component as any}
            {...({
              get data() {
                return props.source.data()
              },
              get sessionID() {
                return sessionID()
              },
              source: props.source,
              get settings() {
                return props.settings
              },
              updateSettings: props.updateSettings,
              get search() {
                return props.search
              },
              onSearch: props.onSearch,
            } as any)}
          />
        )}</Show>
    </>
  )
}
import { children, sessionStatus, sessionStatusFor, visibleMessages, type ShareData } from "./fold"
import { applySettings, pagedFor, readSettings, writeSettings, type OshSettings } from "./settings"

// scroll memory for in-page session switching: restore on return
const scrollMemory = new Map<string, number>()

// jump-target nonce: module-level and monotonic for the page's life. The
// timeline's consumedJumps set is module-level too; a per-component counter
// restarts on remount and collides with already-consumed nonces
let jumpNonce = 1

const iife = <T,>(fn: () => T): T => fn()

// the product's own repo (fixed in source — the right header always
// promotes Open(code)Share; flip on extraction)
const OPENSHARE_REPO_URL = "https://github.com/Mirrowel/OpenShare"

// Page footer: thin rule + brand name + product wordmark (theme tokens so
// it reads on every theme; wordmark image overrides the text)
export function PageFooter(props: { branding: Branding; class?: string }) {
  return (
    <div data-osh-footer class={`flex flex-col items-center gap-2 w-full ${props.class ?? ""}`}>
      <div class="w-full max-w-[52rem] border-t border-border-weak-base" />
      <Show
        when={props.branding.wordmarkUrl}
        fallback={
          <div class="text-12-mono text-text-base select-none">
            <Show when={props.branding.name}>
              <span class="text-text-strong">{props.branding.name}</span>
              <span class="text-text-weaker"> · </span>
            </Show>
            <span>Open</span>
            <span class="text-text-weaker">(</span>
            <span>code</span>
            <span class="text-text-weaker">)</span>
            <span>Share</span>
            <span class="text-text-weaker"> · {__OSH_VERSION__}</span>
          </div>
        }
      >
        <img src={props.branding.wordmarkUrl} alt="" class="w-58.5 opacity-60" />
      </Show>
    </div>
  )
}

function applyDocumentBranding(b: Branding) {
  const name = b.name || "openshare"
  // strip-and-reappend: the effect first runs BEFORE the branding fetch
  // resolves (appends "| openshare"); when the real name arrives it must
  // REPLACE the placeholder, not skip because " | " already exists
  document.title = document.title.replace(/\s*\|[^|]*$/, "") + ` | ${name}`
  let icon = document.querySelector<HTMLLinkElement>("link[rel='icon']")
  if (b.faviconUrl) {
    if (!icon) {
      icon = document.createElement("link")
      icon.rel = "icon"
      document.head.appendChild(icon)
    }
    icon.href = b.faviconUrl
  }
  if (b.accent) document.documentElement.style.setProperty("--openshare-accent", b.accent)
  // social/link preview tags (JS fallback - the worker serves crawler
  // user-agents a statically-injected head; this covers the rest)
  const ogTitle = b.ogTitle || `${name} · Open(code)Share`
  const ogDesc = b.description || "shared agent sessions, self-hosted"
  const ogImage = b.ogImage || b.logoUrl || ""
  const meta: [string, string][] = [
    ["og:title", ogTitle],
    ["og:description", ogDesc],
    ["twitter:title", ogTitle],
    ["twitter:description", ogDesc],
    ["twitter:card", ogImage ? "summary_large_image" : "summary"],
  ]
  if (ogImage) {
    meta.unshift(["og:image", new URL(ogImage, location.origin).href])
    meta.push(["twitter:image", new URL(ogImage, location.origin).href])
  }
  for (const [key, content] of meta) {
    let el = document.querySelector<HTMLMetaElement>(`meta[property="${key}"], meta[name="${key}"]`)
    if (!el) {
      el = document.createElement("meta")
      if (key.startsWith("og:")) el.setAttribute("property", key)
      else el.setAttribute("name", key)
      document.head.appendChild(el)
    }
    el.content = content
  }
}

function NotFound(props: { status: string; branding?: Branding }) {
  const b = () => props.branding
  return (
    <div class="min-h-screen w-full bg-background-base text-text-base flex flex-col items-center justify-center gap-4 p-6 text-center">
      <Show when={b()?.logoUrl} fallback={<Mark class="w-16 opacity-40" />}>
        <img src={b()?.logoUrl} alt="" class="w-14 rounded-xl opacity-90" />
      </Show>
      <p class="text-16-medium">{props.status}</p>
      <p class="text-14-regular text-text-weaker">
        <Show
          when={b()?.name}
          fallback={<>openshare — the encrypted artifact in the run summary is the permanent record.</>}
        >
          {(n) => <>{n()} — shared agent sessions, self-hosted</>}
        </Show>
      </p>
    </div>
  )
}

const STATUS_DOT: Record<string, string> = {
  live: "#22c55e",
  completed: "#3b82f6",
  error: "#ef4444",
  interrupted: "#eab308",
  paused: "#eab308",
  gone: "#6b7280",
  cached: "#8b5cf6",
  waiting: "#eab308",
  "login required": "#eab308",
}

function StatusLine(props: { status: string; liveLost?: boolean; onRefresh?: () => void }) {
  return (
    <div class="flex items-center gap-1.5 text-12-mono text-text-weak whitespace-nowrap">
      <span
        classList={{ "status-dot": props.status === "live", "inline-block": true, "size-1.5": true, "rounded-full": true, "shrink-0": true }}
        style={props.status === "live" ? undefined : { "background-color": STATUS_DOT[props.status] ?? "#6b7280" }}
      />
      <span>{props.status}</span>
      <Show when={props.status === "live"}>
        <span class="animate-pulse">·</span>
      </Show>
      {/* a page with no socket shows its age instead of sitting silently
          stale: the button is the one catch-up fetch a reader can ask for */}
      <Show when={props.liveLost && props.onRefresh}>
        <span class="ml-1.5 inline-flex items-center gap-1.5 pointer-events-auto">
          <span>· live updates off</span>
          <button type="button" class="underline underline-offset-2 hover:text-text-base" onClick={() => void props.onRefresh!()}>
            refresh
          </button>
        </span>
      </Show>
    </div>
  )
}

// A subagent page or the main session — same rendering, bound to one session.
// NOTE: created ONCE by App, never inside a reactive expression that re-runs
// on data/settings changes: a re-created subtree remounts the settings panel
// and resets its open state.
function SessionView(props: {
  data: ShareData
  source: ReturnType<typeof useShareSource>
  settings: OshSettings
  updateSettings: (patch: Partial<OshSettings>) => void
  search: string
  onSearch: (v: string) => void
  sub: () => SubRoute | undefined
}) {
  // resolve which session this page renders (main or a subagent). A
  // session-id route resolves by identity (stable, against the session
  // item); the legacy numeric route resolves against children()'s
  // load-dependent order - one resolver for every view
  // (the subagent label rewrite lives in fold() now - every entry
  // inherits it there, not just whichever mounts this component)
  const target = createMemo(() => {
    const data = props.data
    const hit = resolveSubSession(data, props.sub())
    return hit ? { sessionID: hit.sessionID, isSub: true } : { sessionID: data.sessionID, isSub: false }
  })
  const match = createMemo(() => {
    const idx = props.data.session.findIndex((s: any) => s.id === target().sessionID)
    return { found: idx >= 0, index: idx }
  })
  if (!match().found) return <NotFound status="session data not synced yet" branding={props.source.branding()} />
              const sessionID = () => target().sessionID
              // the header search palette's index: the same section model
              // the skins search (prompt, response, reasoning, tools).
              // sessionID captured at mount - the view subtree re-creates
              // on session (hash) navigation
              const searchSections = useSessionSections(() => props.data, sessionID())
  const isSub = () => target().isSub
  const info = createMemo(() => props.data.session[match().index])

  // classic's prompt-nav gate: shows from ONE prompt (owner-settled
  // 2026-10-27; registry views can still override via navMinTurns)
  const NAV_MIN_TURNS = 1

  // the classic/reader transcript body - see the mount-site comment
  const ClassicBody = () => {
    const [store, setStore] = createStore({ messageId: undefined as string | undefined })

              const messages = createMemo(() => visibleMessages(props.data, sessionID()))
              // consecutive prompts are ONE turn: every counting surface
              // (nav, pill, focus, search jumps) works on group leaders
              const turnGroups = createMemo(() => buildTurns(messages()))
              const userTurns = createMemo(() => turnGroups().map((g) => g.leader))
              // every tool name this share actually used (the auto-expand
              // picker appends them to the known vocabulary: mcp, ctx_*,
              // custom tools)
              const sessionToolNames = createMemo(() => [
                ...new Set(
                  messages().flatMap((m: any) =>
                    (m?.content ?? []).flatMap((c: any) => (c?.type === "tool" && typeof c.name === "string" ? [c.name] : [])),
                  ),
                ),
              ])
              // the auto-expand checkbox list drives default-open per tool
              // name (renderer input; consulted before the categories)
              // offline snapshots cannot rely on clicking through the whole
              // transcript: everything starts open so the record reads as one
              const autoExpandOpen = (tool: { name: string }) => props.settings.autoExpand.includes(tool.name)
              // the turn the narrow paged view OPENS on when the reader has
              // not picked one. Resolved once per session, then frozen:
              // the oldest turn of a paged share is a placeholder until its
              // page loads (opening on it mounts a BLANK page whose fill
              // then walks the whole history), so the fallback is the newest
              // turn - and a fallback that kept following the turn list
              // re-keyed the view onto the oldest turn the moment a search
              // or a fill landed that page, mid-read
              let defaultSession: string | undefined
              let defaultTurn: string | undefined
              const defaultTurnId = createMemo<string | undefined>(() => {
                const sid = sessionID()
                if (sid !== defaultSession) {
                  defaultSession = sid
                  defaultTurn = undefined
                }
                if (defaultTurn) return defaultTurn
                // tracked until resolved, so a turn list that arrives after
                // the first frame still resolves it
                const turns = userTurns()
                if (!turns.length) return undefined
                const unloaded = untrack(() => props.source.unloaded?.(sid) ?? [])
                const first = turns[0]
                defaultTurn = unloaded.includes(first.id) ? turns.at(-1)!.id : first.id
                return defaultTurn
              })
              const activeMessage = createMemo(() => userTurns().find((m: any) => m.id === store.messageId) ?? userTurns().find((m: any) => m.id === defaultTurnId()))
              function setActiveMessage(message: any) {
                setStore("messageId", message ? message.id : undefined)
              }
              // timezone conversion for the whole session (title toggle)
              const [localTime, setLocalTime] = createSignal(useLocalTime())
              // focus mode: ctrl+click a prompt opens one turn as an overlay
              // over the still-mounted transcript, the "read one turn" surface
              // that replaces paged-vs-continuous.
              const [focused, setFocused] = createSignal(false)
              // the parent turn that spawned this child (subagent pages):
              // resolves via the plugin's metadata.sessionID stamp on task
              // tool parts; the back chip and the nav's parent row return
              // to EXACTLY this turn
              const parentTurn = () => findParentTurn(props.data, sessionID(), info()?.parentID)
               // Bring one turn's body in (a long child page loads only its
               // newest page, and the back-link stamp sits on its FIRST
               // prompt: no link yet means the stamp is not in view). Another
               // loader can hold the session at that moment (the shell's
               // first-page fetch on a cold child page, the palette's walk):
               // "already in flight" then waits for that page and asks again
               // - a turn must never stay blank, or a back chip never appear,
               // because its first ask was busy
               const pageIn = (sid: string, toward: string, attempt = 0) => {
                 void props.source.loadOlder?.(sid, toward).catch((e: unknown) => {
                   if (attempt < 100 && /in flight/.test(String((e as Error)?.message ?? e))) setTimeout(() => pageIn(sid, toward, attempt + 1), 100)
                 })
               }
               const askedOldest = new Set<string>()
               createEffect(() => {
                 const child = sessionID()
                 if (child === props.data.sessionID || askedOldest.has(child) || parentTurn()) return
                 const unloaded = props.source.unloaded?.(child) ?? []
                 if (!unloaded.length) return
                 askedOldest.add(child)
                 pageIn(child, unloaded[0])
               })
               // arriving with #<messageID> (a turn-anchored return, a task
               // card's link) jumps to that turn. A target whose session index
               // is not here YET (a child the boot frame's index cap left out)
               // becomes known with its first page: the jump waits for that
               // instead of being lost
               let hashPending: { id: string; edge: "start" | "end" } | undefined
               const hashJump = () => {
                 hashPending = undefined
                 // a snapshot's compound child-route hash carries the sub
                 // page and a prompt anchor (n<index>:<msgID>); only the
                 // message id is a jump target
                 const raw = location.hash.slice(1).replace(/^n\d+:/, "")
                 if (!raw) return
                 // back-to-parent part anchor: the spawning task call's
                 // card (`p:<messageID>:<partID>`)
                 const part = /^p:([^:]+):(.+)$/.exec(raw)
                 if (part) {
                   jumpToPart(decodeURIComponent(part[1]), decodeURIComponent(part[2]))
                   return
                 }
                 const id = decodeURIComponent(raw.split(":")[0])
                 // `#<prompt>:end` lands on the last response of the
                 // prompt's turn (the subagent "bottom" setting)
                 const edge = /:end$/.test(raw) ? "end" : "start"
                 // only a message id is a turn jump (a `row=` anchor or a
                 // stray fragment is not)
                 if (!/^msg[\w-]+$/.test(id)) return
                 // a hash may point at any prompt of a burst; the group jumps as one
                 const leader = leaderOf(turnGroups(), id)
                 if (!leader) {
                   // unknown to a session index that IS here: a stale link,
                   // never a late one - drop it rather than retry forever
                   const list = props.source.index?.(sessionID())
                   if (list && !list.some((t) => t[0] === id)) return
                   hashPending = { id, edge }
                   return
                 }
                 // hash navigation is restore navigation (back-to-parent
                 // return, anchor on load) - land instantly, never animate
                 jumpTo(leader.id, true, edge)
               }
              const onHashNav = () => hashJump()
              window.addEventListener("popstate", onHashNav)
              onCleanup(() => window.removeEventListener("popstate", onHashNav))
              queueMicrotask(hashJump)
              createEffect(
                on(
                  () => props.source.index?.(sessionID())?.length,
                  () => {
                    if (hashPending) hashJump()
                  },
                  { defer: true },
                ),
              )
              const focusTurn = (i: number) => {
                const m = userTurns()[i]
                if (!m) return
                setActiveMessage(m)
                setFocused(true)
                // a turn whose body is not loaded pages in; the overlay is
                // keyed on the turn, so its rows appear under the reader
                if ((props.source.unloaded?.(sessionID()) ?? []).includes(m.id)) pageIn(sessionID(), m.id)
              }
              // the active turn's index among the turns, computed ONCE per
              // change: the nav reads it six times per turn row, so an
              // unmemoized findIndex there is quadratic in the turn count
              const activeIndex = createMemo(() => userTurns().findIndex((m: any) => m.id === activeMessage()?.id))
              const focusIndex = activeIndex
              // Esc exits focus (the bar's back button and Esc both work)
              const onFocusKey = (e: KeyboardEvent) => {
                if (e.key === "Escape" && focused()) setFocused(false)
              }
              window.addEventListener("keydown", onFocusKey)
              onCleanup(() => window.removeEventListener("keydown", onFocusKey))
              // continuous-mode fast-skip: the rail's jump target for the
              // VirtualTimeline (nonce so repeat jumps to the same message
              // re-fire). MODULE-level: the timeline's consumedJumps set
              // outlives this component, and a component-local counter
              // restarts at 1 on every view switch / auth-gate remount,
              // colliding with nonces the previous mount already consumed
              // (the first nav click after the switch silently did nothing)
               const [jumpTarget, setJumpTarget] = createSignal<{ id: string; nonce: number; behavior?: ScrollBehavior; force?: boolean; edge?: "start" | "end"; turn?: string }>()
              // one prompt-nav implementation for classic: always jump the
              // virtualizer - classic has no paged mode,
              // focus mode is the one-turn surface. Tri-state smoothness:
              // instant | near (smooth, long jumps snap) | always (smooth
              // everywhere - the timeline's 4-viewport cap is bypassed)
              const jumpBehavior = () => (props.settings.smoothScroll === "instant" ? ("auto" as const) : ("smooth" as const))
              const jumpForce = () => props.settings.smoothScroll === "always"
              registerPromptNav({
                next: () => {
                  const i = Math.min(activeIndex() + 1, userTurns().length - 1)
                  if (i === activeIndex()) return
                  jumpTo(userTurns()[i]?.id ?? "")
                },
                prev: () => {
                  const i = Math.max(activeIndex() - 1, 0)
                  if (i === activeIndex()) return
                  jumpTo(userTurns()[i]?.id ?? "")
                },
              })
              // the model of the ACTIVE turn: user metadata first (stamped
              // at ingestion), else the following assistant's model
              const provider = createMemo(() => {
                const meta = (activeMessage() as any)?.metadata?.model
                if (meta?.providerID) return meta.providerID as string
                const all = messages()
                const idx = all.findIndex((m) => m.id === activeMessage()?.id)
                for (let i = idx; i < all.length; i++) if ((all[i] as any)?.model?.providerID) return (all[i] as any).model.providerID
                return undefined
              })
              const modelID = createMemo(() => {
                const meta = (activeMessage() as any)?.metadata?.model
                if (meta?.id) return meta.id as string
                const all = messages()
                const idx = all.findIndex((m) => m.id === activeMessage()?.id)
                for (let i = idx; i < all.length; i++) if ((all[i] as any)?.model?.id) return (all[i] as any).model.id
                return undefined
              })
              const model = createMemo(() =>
                props.data.model[sessionID()]?.find((m: any) => m.id === modelID()),
              )
              const modelDisplay = createMemo(() => {
                const name = (model() as any)?.name
                if (name === "") return undefined // sender chose to hide
                return name ?? modelID()
              })
              const diffs = createMemo(() => props.data.session_diff[sessionID()] ?? [])
              const timelineDetail = createMemo(() => buildTimelineDetail(props.settings))
              // the v2 timeline document: full session (continuous mode)
              const document = createMemo(() => ({
                sessionID: sessionID(),
                messages: messages() as any,
                status: sessionStatusFor(props.source.status(), props.data, sessionID()),
                diffs: diffs() as any,
              }))
              // paged (classic) mode: one turn — the active group's span,
              // every prompt of the burst through the last response
              const pagedDocument = createMemo(() => {
                const all = messages()
                const group = groupOfLeader(turnGroups(), activeMessage()?.id)
                if (!group) return { ...document(), messages: [] as any[] }
                return { ...document(), messages: all.slice(group.startIdx, group.endIdx) }
              })

              // display title: opencode creates child titles as
              // "description (@agent subagent)", and the suffix carries the
              // agent variant which can change mid-session, so it never
              // belongs in the header. Subagent pages get a plain "subagent"
              // label instead; the title itself is live from the folded data,
              // so renames propagate.
              const stripSubagentSuffix = (raw: string) => raw.replace(/\s*\(@[^)]*\s*subagent\)\s*$/i, "")
              // owner-set sticky title overrides the ROOT page's header
              // (survives session renames); sub pages always use their own
              const overrideTitle = () => (!isSub() ? props.source.title?.() : undefined)
              const displayTitle = () => overrideTitle() ?? stripSubagentSuffix(info().title ?? "")
              // a bulk reader's failure, shown in the title block (shared
              // with the other views): a copy or export that could not load
              // the whole history says so instead of handing over a
              // truncated transcript
              const title = () => (
                <div class="flex flex-col gap-2">
                  {/* line 1: version, model, date */}
                  <div class="flex flex-col gap-2 sm:flex-row sm:gap-4 sm:items-center sm:h-8 justify-start self-stretch">
                    <div class="pl-[2.5px] pr-2 flex items-center gap-1.75 bg-surface-strong shadow-xs-border-base w-fit">
                      <Mark class="shrink-0 w-3 my-0.5" />
                      <div class="text-12-mono text-text-base">v{String(info().version ?? "")}</div>
                    </div>
                    <div class="flex gap-4 items-center">
                      <div class="flex gap-2 items-center">
                        <Show when={provider()}>
                          <ProviderIcon id={provider()!} class="size-3.5 shrink-0 text-icon-strong-base" />
                        </Show>
                        <div class="text-12-regular text-text-base">{modelDisplay()}</div>
                      </div>
                      <div class="text-12-regular text-text-weaker">
                        {/* time as recorded by default; the click converts the
                            whole session to the reader's timezone and says so */}
                        <button
                          type="button"
                          class="bg-transparent border-none p-0 cursor-pointer text-12-regular text-text-weaker hover:text-text-base"
                          title={timezoneHint()}
                          aria-pressed={localTime()}
                          onClick={() => setLocalTime(toggleLocalTime())}
                        >
                          {fullStamp(info().time.created)}
                        </button>
                      </div>
                    </div>
                  </div>
                  {/* line 2: title, then (subagent pages) the tag and the
                      back-to-parent pill - the conversation view's exact
                      treatment, so both core views read the same */}
                  <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <div class="text-left text-16-medium text-text-strong">{displayTitle()}</div>
                    <Show when={isSub()}>
                      <span class="text-12-regular text-text-weaker">subagent</span>
                    </Show>
                    <Show when={isSub() && parentTurn()}>
                      <button
                        type="button"
                        class="self-center inline-flex items-center gap-1 h-6 pl-1.5 pr-2.5 rounded-full bg-surface-base text-12-regular text-text-weak hover:text-text-strong hover:bg-surface-raised-base border-none cursor-pointer transition-colors duration-150"
                        title={`back to parent: ${parentTurn()!.label}`}
                        onClick={() => {
                          scrollMemory.set(location.pathname, window.scrollY)
                          // card-anchored return: the parent task call that
                          // spawned this child (the prompt when the part
                          // identity is unknown - old shares)
                          const turn = parentTurn()!
                          window.history.pushState({}, "", `/s/${props.source.shareID}${parentHash(turn)}`)
                          window.dispatchEvent(new PopStateEvent("popstate"))
                        }}
                      >
                        ← back to parent
                      </button>
                    </Show>
                  </div>
                  <Show when={historyNotice()}>
                    <div role="alert" class="text-left text-12-regular text-text-base bg-surface-raised-base px-2 py-1">
                      {historyNotice()}
                      <button
                        type="button"
                        class="ml-2 bg-transparent border-none p-0 cursor-pointer text-12-regular text-text-weak hover:text-text-strong"
                        onClick={clearHistoryNotice}
                      >
                        dismiss
                      </button>
                    </div>
                  </Show>
                </div>
              )

              // search: prompts AND responses, unified with the skins'
              // semantics; a turn (group) matches when ANY of its prompts'
              // text or any of its span's responses' text/reasoning/tool
              // titles contain the query
              const filtered = createMemo(() => {
                const q = props.search.trim().toLowerCase()
                if (!q) return userTurns()
                const all = messages()
                return turnGroups()
                  .filter((g) => {
                    for (const p of g.prompts) {
                      if (typeof p?.text === "string" && p.text.toLowerCase().includes(q)) return true
                    }
                    for (let i = g.startIdx; i < g.endIdx; i++) {
                      const msg: any = all[i]
                      if (msg?.type !== "assistant") continue
                      for (const c of msg?.content ?? []) {
                        const text =
                          c?.type === "text" || c?.type === "reasoning" ? c.text :
                          c?.type === "tool" ? `${c.name} ${typeof c.state?.input?.prompt === "string" ? c.state.input.prompt : ""}` : ""
                        if (typeof text === "string" && text.toLowerCase().includes(q)) return true
                      }
                    }
                    return false
                  })
                  .map((g) => g.leader)
              })
              const searching = createMemo(() => props.search.trim().length > 0)
              // hover previews for the prompt nav: the first text of the
              // response that follows the prompt (240 chars). Scans to the
              // GROUP's end - a burst leader is followed by further user
              // prompts of the same turn before the assistant reply
              const responsePreview = (messageID: string | undefined) => {
                if (!messageID) return undefined
                const all = messages()
                const group = groupOfLeader(turnGroups(), messageID)
                if (!group) return undefined
                for (let i = group.startIdx + 1; i < group.endIdx; i++) {
                  if ((all[i] as any)?.type !== "assistant") continue
                  for (const part of (all[i] as any).content ?? []) {
                    if (part.type === "text" && part.text?.trim()) return part.text.trim().slice(0, 240)
                  }
                }
                return undefined
              }
              const reasoningMode = () => (props.settings.reasoningOpen ? "full" : "compact")
              // the vendored thinking panel reads the setting through the registry (src/live-prefs.ts)
              onCleanup(registerLivePref("thinkingLive", () => props.settings.thinkingLive))
              const timelineDoc = () => {
                if (!searching()) return document()
                // while searching, drop whole unmatched GROUPS (a group
                // matches when any prompt or any response in its span does):
                // dropping only the unmatched prompts left their replies
                // behind, attached to the previous matched turn
                const matched = new Set<string>(filtered().map((m: any) => m.id))
                const all = messages()
                const keep = new Array<boolean>(all.length).fill(false)
                for (const g of turnGroups()) {
                  if (!matched.has(g.leader.id)) continue
                  for (let i = g.startIdx; i < g.endIdx; i++) keep[i] = true
                }
                return { ...document(), messages: all.filter((_, i) => keep[i]) }
              }

              // mobile (narrow) layout: paged timeline under the title.
              // Virtualized like every path, so rows outside the viewport
              // never enter the DOM. GATED on a real media query: a CSS-hidden
              // duplicate still mounts its own virtualizer and disclosure
              // store, and rows in the hidden copy swallow DOM-first queries.
              // 900 (not 767): the single-turn surface engages exactly where
              // the header/narrow-bar mode does - the 768-899 band otherwise
              // ran the continuous desktop transcript inside a header that
              // promised the single-turn view (blank/mangled on resize)
              const narrow = createMediaQuery("(max-width: 899px)")
              // jumps route by surface: the desktop timeline scrolls to the
              // row; below 900px the single-turn view pages to the turn (its
              // virtualizer is per-turn - a scroll target has no home there).
              // `instant` marks position-RESTORE navigation (the back-to-
              // parent return, an anchor on load): the page must LAND at
              // the turn mounted-at-position, like the reload restore - a
              // smooth glide from wherever the view mounted reads as the
              // position being lost and re-found
              // copy/export/search read whole messages: a paged share loads
              // the rest of its history first, through the timeline so the
              // reader's row stays pinned through every prepend
              let classicTimeline: { loadAll?: () => Promise<void> } | undefined
              // the narrow layout has no desktop timeline: the pointer
              // above still names the disposed one, whose frozen row keys
              // ended the walk after a single page
              const loadHistory = () => (narrow() ? undefined : classicTimeline?.loadAll?.()) ?? props.source.loadAll?.(sessionID()) ?? Promise.resolve()
              const withHistory = async (run: () => unknown, verb = "copied") => {
                try {
                  await loadHistory()
                  // the timeline walk pages older history; a seek's gap in
                  // the middle is the data source's to close
                  await props.source.loadAll?.(sessionID())
                } catch (e) {
                  // an incomplete history must never copy as if whole
                  console.warn("[openshare] history could not be loaded fully:", e)
                  setHistoryNotice(historyFailureNotice(verb))
                  return
                }
                run()
              }
              // the narrow paged view shows ONE turn: a turn whose body is
              // not loaded must page in, or the page mounts blank
              const narrowTurn = (leader: any) => {
                if (!leader) return
                setActiveMessage(leader)
                if ((props.source.unloaded?.(sessionID()) ?? []).includes(leader.id)) pageIn(sessionID(), leader.id)
              }
              // The "bottom" landing target: the last assistant message of the
              // prompt's turn, read from the index (see turnEndMessageID)
              const turnEndOf = (promptID: string) => turnEndMessageID(props.source.index?.(sessionID()) ?? [], promptID)
              const jumpTo = (id: string, instant = false, edge: "start" | "end" = "start") => {
                if (!id) return
                if (narrow()) {
                  narrowTurn(leaderOf(turnGroups(), id))
                  return
                }
                setJumpTarget({
                  // the bottom edge lands on the turn's last message; the
                  // prompt rides along for a last message that owns no row
                  // (grouped under an earlier one) - the timeline finds the
                  // turn by it then
                  id: edge === "end" ? (turnEndOf(id) ?? id) : id,
                  turn: id,
                  edge,
                  nonce: jumpNonce++,
                  behavior: instant ? "auto" : jumpBehavior(),
                  force: instant ? false : jumpForce(),
                })
              }
              // back-to-parent lands on the spawning task call's card:
              // `id` names the assistant MESSAGE, `partID` its task part.
              // Instant: this is a position return, not a scroll trip
              const jumpToPart = (id: string, partID: string) => {
                if (!id || !partID) return
                if (narrow()) {
                  // the narrow paged view shows one turn: settle for the
                  // turn that contains the card
                  narrowTurn(leaderOf(turnGroups(), id))
                  return
                }
                setJumpTarget({ id, partID, nonce: jumpNonce++, behavior: "auto", force: false })
              }
              // session-keyed like the desktop column: a subagent switch
              // under a stale paged virtualizer clamps the carried
              // scrollTop into the shorter child transcript
              const turns = () => (
                <Show when={narrow() ? sessionID() : undefined} keyed>
                {/* KEYED on the turn id for the same reason as the focus
                    overlay: paging must mount a fresh virtualizer, not
                    re-feed a stale one */}
                <Show when={activeMessage()?.id} keyed>
                <VirtualTimeline
                  doc={pagedDocument() as any}
                  workingKnown={() => props.data.busy !== undefined}
                  sessionKey={props.source.shareID + ":" + sessionID() + ":paged-m:" + (activeMessage()?.id ?? "")}
                  reasoningMode={reasoningMode() as any}
                  shellToolDefaultOpen={false}
                  editToolDefaultOpen={false}
                  toolDefaultOpen={autoExpandOpen}
                  unloaded={() => props.source.unloaded?.(sessionID()) ?? []}
                  loadOlder={(toward, bulk) => props.source.loadOlder?.(sessionID(), toward, bulk) ?? Promise.resolve(false)}
                  timelineDetail={timelineDetail() as any}
                  anchor="start"
                  header={<div class="px-4 py-6">{title()}</div>}
                  footer={
                    <div class="px-4 pt-20 pb-8">
                      <PageFooter branding={props.source.branding()} />
                    </div>
                  }
                  class="h-full"
                />
                </Show>
                </Show>
              )

              // (diff review view removed 2026-10-25 - see DEVELOPMENT.md:
              // a true session-cumulative diff needs full file contents in
              // the share, rejected on privacy; per-edit last-wins patches
              // were pointless. wide = the transcript is the only column)
              const wide = createMemo(() => true)

              return (
                <div class="relative bg-background-stronger w-screen h-screen overflow-hidden flex flex-col">
                  <Show when={props.source.branding().backgroundUrl && props.settings.backgroundOn}>
                    <div class="osh-bg" style={{ "background-image": `url(${props.source.branding().backgroundUrl})` }} />
                  </Show>
                  {/* the chrome bar is hidden for reader: reader's own
                      SkinHeader carries the full row once (branding,
                      title, version/model/status, copy, GitHub, settings),
                      and both bars render duplicated */}
                  <Show when={props.settings.view !== "reader"}>
                  <header class="h-7 px-4 flex items-center justify-between self-stretch bg-background-base border-b border-border-weak-base relative z-30">
                    {/* the brand frame renders ONLY when there is a logo:
                        with no branding an empty bordered chip shows as a tiny
                        circle with nothing inside */}
                    <Show when={props.source.branding().logoUrl}>
                      <Show
                        when={props.source.branding().linkUrl}
                        fallback={
                          <span class="p-0.5 flex items-center rounded-md border border-border-weak-base bg-background-base">
                            <BrandMark branding={props.source.branding()} class="h-5 rounded" />
                          </span>
                        }
                      >
                        {(href) => (
                          <a href={href()} target="_blank" rel="noreferrer" class="p-0.5 flex items-center rounded-md border border-border-weak-base bg-background-base hover:border-border-strong-base" title={props.source.branding().name || ""}>
                            <BrandMark branding={props.source.branding()} class="h-5 rounded" />
                          </a>
                        )}
                      </Show>
                    </Show>
                    {/* status sits dead-center of the bar regardless of
                        siblings (the brand chip may or may not exist); in the
                        flex flow it sat far left without branding and far right
                        with ml-auto */}
                    <div class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 pointer-events-none">
                      <StatusLine status={props.source.status()} liveLost={props.source.liveLost?.()} onRefresh={props.source.refresh} />
                    </div>
                    <div class="flex items-center gap-2.5 ml-auto">
                      {/* the header search palette (prompts, responses,
                          thinking, tools) - left of copy-markdown */}
                      <SearchControl
                        sections={searchSections}
                        onJump={(sectionId) => jumpTo(sectionId)}
                        onOpen={() =>
                          loadHistory()
                            .then(() => props.source.loadAll?.(sessionID()))
                            .catch((e) => {
                              setHistoryNotice("Could not load the full history to search: " + String((e as Error)?.message ?? e))
                            })
                        }
                         unloaded={() => props.source.unloaded?.(sessionID()) ?? []}
                         sessionKey={() => sessionID()}
                       />
                      <TranscriptMenuCore
                        shareID={props.source.shareID}
                        onCopyMarkdown={() => void withHistory(() => copySessionMarkdown(props.data, sessionID()))}
                        onExport={() => void withHistory(() => downloadSessionExport(props.data as never, sessionID(), info()?.title), "exported")}
                        onSnapshot={() => downloadSnapshot(props.source.shareID, props.source.branding())}
                      />
                      <a href={OPENSHARE_REPO_URL} target="_blank" rel="noreferrer" class="text-icon-weaker-base hover:text-icon-strong-base cursor-pointer" title="Open(code)Share">
                        <Icon name="github" size="small" />
                      </a>
                      <SettingsPanel
                        settings={props.settings}
                        update={props.updateSettings}
                        branding={props.source.branding()}
                        search={props.search}
                        onSearch={props.onSearch}
                        sessionTools={sessionToolNames()}
                      />
                    </div>
                  </header>
                  </Show>
                  {/* NO select-text here: the whole-column rule made padding
                      and edges selectable, so a press at the far right (under a
                      floating overlay scrollbar thumb) started a text selection
                      UNDER the scrollbar drag. Selection stays enabled on the
                      content itself: the kit's markdown rules re-enable it per
                      block, exactly like the conversation view. */}
                  <div class="osh-content flex flex-col flex-1 min-h-0 relative z-10">
                    <Show when={props.settings.view !== "reader"}>
                    <div
                      classList={{
                        "hidden w-full flex-1 min-h-0": true,
                        "md:flex": wide(),
                        "lg:flex": !wide(),
                      }}
                    >
                        <div classList={{ "@container relative flex flex-col min-h-0 flex-1 basis-3/5 min-w-0": true }}>
                          {/* the narrow bar's slot: column flow above the
                              row (the row is items-stretch for the sidebar
                              and would stretch an in-flow bar to full
                              height - the 872px "Turn 1 of 4" page) */}
                          <Show when={userTurns().length >= NAV_MIN_TURNS}>
                            <PromptNav
                              only="narrow"
                               count={userTurns().length}
                               active={activeIndex()}
                               variant={props.settings.promptNav}
                              onSetVariant={(promptNav) => props.updateSettings({ promptNav })}
                              parentLink={parentTurn() ? { label: parentTurn()!.label, onParent: () => { const t = parentTurn()!; window.history.pushState({}, "", `/s/${props.source.shareID}${parentHash(t)}`); window.dispatchEvent(new PopStateEvent("popstate")) } } : undefined}
                              label={(i) => {
                                const t = userTurns()[i]
                                return turnLabel(t)
                              }}
                              onSelect={(i) => {
                                if (focused()) {
                                  focusTurn(i)
                                  return
                                }
                                jumpTo(userTurns()[i]?.id ?? "")
                              }}
                            />
                          </Show>
                          <div class="flex items-stretch justify-start flex-1 min-h-0 w-full">
                            {/* PromptNav: ALWAYS present with >1 prompt - the
                                sidebar column or the floating pill (one of
                                the two, never neither). Paged pages the turn,
                                continuous jumps to the user message row;
                                ctrl+click focuses the turn. */}
                            <Show when={userTurns().length >= NAV_MIN_TURNS}>
                              <PromptNav
                                only="desktop"
                                count={userTurns().length}
                                active={/* both modes: paged selection or the tracked reading position */ activeIndex()}
                                variant={props.settings.promptNav}
                                pillGhost={props.settings.pillGhost}
                                onSetPillGhost={(pillGhost) => props.updateSettings({ pillGhost })}
                                onSetVariant={(promptNav) => props.updateSettings({ promptNav })}
                                width={props.settings.turnNavWidth}
                                onResize={(turnNavWidth) => props.updateSettings({ turnNavWidth })}
                                previewLines={{ prompt: props.settings.previewPromptLines ?? 2, response: props.settings.previewResponseLines ?? 4 }}
                                onSetPreviewLines={({ prompt: previewPromptLines, response: previewResponseLines }) => props.updateSettings({ previewPromptLines, previewResponseLines })}
                                parentLink={parentTurn() ? { label: parentTurn()!.label, onParent: () => { const t = parentTurn()!; window.history.pushState({}, "", `/s/${props.source.shareID}${parentHash(t)}`); window.dispatchEvent(new PopStateEvent("popstate")) } } : undefined}
                                label={(i) => {
                                  const t = userTurns()[i]
                                  return turnLabel(t)
                                }}
                                preview={(i) => responsePreview(userTurns()[i]?.id)}
                                onFocusTurn={focusTurn}
                                focusedIndex={focused() ? focusIndex() : undefined}
                                onSelect={(i) => {
                                  // while the focus overlay is up, a plain
                                  // row click switches the focused turn (it
                                  // must DO something visible - jumping the
                                  // hidden timeline looked dead)
                                  if (focused()) {
                                    focusTurn(i)
                                    return
                                  }
                                  jumpTo(userTurns()[i]?.id ?? "")
                                }}
                              />
                            </Show>
                           {/* focus mode: the main transcript stays mounted
                               (hidden, scroll position intact - returning is
                               instant) while the focused turn renders as an
                               overlay with its own virtualized timeline.
                               UNMOUNTS at narrow: a hidden timeline's
                               zero-width measurement wedges the virtualizer
                               (offset freezes, ranges balloon, ghost rows
                               mount at collapsed positions - the resize
                               mangle); the fresh mount on widen restores
                               from the session snapshot instead */}
                             {/* keyed on the session too: main -> subagent
                                 switches the session under an un-keyed
                                 timeline, and the carried scrollTop clamps
                                 into the shorter child transcript - landing
                                 at its end and poisoning its snapshot. A
                                 fresh mount per session restores from that
                                 session's own snapshot (first visit = top) */}
                             <Show when={!narrow() ? sessionID() : undefined} keyed>
                            <div class="relative flex flex-1 min-w-0 min-h-0">
                             <div
                               class="flex flex-1 min-h-0 min-w-0"
                               style={focused() ? { visibility: "hidden" } : undefined}
                             >
                            {/* classic is continuous-only (focus mode is the
                                one-turn surface): one virtualized timeline,
                                header/footer inside the scroll flow - the
                                title scrolls away with the transcript and the
                                footer is the last thing in the session */}
                             <div class={(props.settings.centerContent ? "grow max-w-[52rem] mx-auto " : "grow ") + "h-full min-h-0 flex flex-col osh-indent"}>
                              {/* onActiveMessageChange is gated while
                                  focused: the HIDDEN main timeline still
                                  reports its active message when followLive
                                  flips at focus open, stomping the focused
                                  turn with the bottom-rest message (next
                                  disabled at overlay open, the last turn
                                  unreachable). The overlay owns the selection
                                  while up. */}
                               <VirtualTimeline
                                 doc={timelineDoc() as any}
                                 workingKnown={() => props.data.busy !== undefined}
                                 sessionKey={props.source.shareID + ":" + sessionID()}
                                 scrollTarget={jumpTarget()}
                                 onReady={(controls) => { classicTimeline = controls }}
                                  followLive={props.settings.followLive && !focused()}
                                  unloaded={() => props.source.unloaded?.(sessionID()) ?? []}
                                  loadOlder={(toward, bulk) => props.source.loadOlder?.(sessionID(), toward, bulk) ?? Promise.resolve(false)}
                                  // subagent pages open per the "subagent opens
                                  // at" setting: top pins a fresh mount to the
                                  // first row, bottom (the default end-anchor)
                                  // to the last as rows arrive; a link that
                                  // names a prompt lands on that turn instead,
                                  // and a revisit restores its saved position
                                  anchor={isSub() ? (props.settings.subagentOpen === "top" ? "start" : "end") : undefined}
                                 onActiveMessageChange={focused() ? undefined : (id) => { const leader = leaderOf(turnGroups(), id); if (leader) setActiveMessage(leader) }}
                                reasoningMode={reasoningMode() as any}
                                shellToolDefaultOpen={false}
                  editToolDefaultOpen={false}
                  toolDefaultOpen={autoExpandOpen}
              
                                timelineDetail={timelineDetail() as any}
                                header={<div class="px-6 pt-6">{title()}</div>}
                                footer={
                                  <div class="px-6 pt-8 pb-8">
                                    <Show when={searching() && filtered().length === 0}>
                                      <div class="text-12-regular text-text-weaker">no turns match.</div>
                                    </Show>
                                    <PageFooter branding={props.source.branding()} />
                                  </div>
                                }
                                class="grow min-h-0 w-full"
                              />
                              </div>
                            </div>
                            {/* the focused turn overlay: bar (back, turn count,
                                prev/next) over a single-turn virtualized
                                timeline; Esc and "back to conversation" exit.
                                KEYED on the turn id: switching turns must
                                build a fresh virtualizer - reusing the
                                instance kept the previous turn's measured
                                sizes and offset, so the new turn rendered
                                empty until a third switch (11→12 blank,
                                13→12 fine) */}
                            <Show when={focused() ? activeMessage()?.id : undefined} keyed>
                             <div data-osh-focus class="absolute inset-0 z-20 flex flex-col bg-background-stronger">
                               <div class="flex flex-wrap items-center justify-between gap-2 px-3 h-9 shrink-0 border-b border-border-weak-base text-12-regular text-text-base">
                                 <button
                                   type="button"
                                   class="flex items-center gap-1.5 h-6 px-1.5 rounded-md bg-transparent border-none cursor-pointer text-12-regular text-text-weak hover:text-text-strong hover:bg-surface-base"
                                   onClick={() => setFocused(false)}
                                 >
                                   <Icon name="arrow-left" size="small" />
                                   Back to conversation
                                 </button>
                                 <div class="flex items-center gap-2">
                                   <button
                                     type="button"
                                     aria-label="Previous turn"
                                     class="flex items-center justify-center size-6 rounded-md bg-transparent border-none cursor-pointer text-text-weak hover:text-text-strong hover:bg-surface-base disabled:opacity-40 disabled:cursor-default"
                                     disabled={focusIndex() <= 0}
                                     onClick={() => focusTurn(Math.max(0, focusIndex() - 1))}
                                   >
                                     <Icon name="chevron-left" size="small" />
                                   </button>
                                   <span class="text-12-mono text-text-weaker tabular-nums">
                                     Turn {focusIndex() + 1} of {userTurns().length}
                                   </span>
                                   <button
                                     type="button"
                                     aria-label="Next turn"
                                     class="flex items-center justify-center size-6 rounded-md bg-transparent border-none cursor-pointer text-text-weak hover:text-text-strong hover:bg-surface-base disabled:opacity-40 disabled:cursor-default"
                                     disabled={focusIndex() >= userTurns().length - 1}
                                     onClick={() => focusTurn(Math.min(userTurns().length - 1, focusIndex() + 1))}
                                   >
                                     <Icon name="chevron-right" size="small" />
                                   </button>
                                 </div>
                               </div>
                                <VirtualTimeline
                                  doc={pagedDocument() as any}
                                  workingKnown={() => props.data.busy !== undefined}
                                  sessionKey={props.source.shareID + ":" + sessionID() + ":focus:" + (activeMessage()?.id ?? "")}
                                  unloaded={() => props.source.unloaded?.(sessionID()) ?? []}
                                  loadOlder={(toward, bulk) => props.source.loadOlder?.(sessionID(), toward, bulk) ?? Promise.resolve(false)}
                                 reasoningMode={reasoningMode() as any}
                                 shellToolDefaultOpen={false}
                                 editToolDefaultOpen={false}
                                 toolDefaultOpen={autoExpandOpen}
                                  timelineDetail={timelineDetail() as any}
                                  anchor="start"
                                  header={<div class="px-6 pt-6">{title()}</div>}
                                  footer={
                                    <div class="px-6 pt-8 pb-8">
                                      <PageFooter branding={props.source.branding()} />
                                    </div>
                                  }
                                  class={(props.settings.centerContent ? "max-w-[52rem] mx-auto " : "") + "grow min-h-0 w-full osh-indent"}
                                />
                              </div>
                            </Show>
                            </div>
                         </Show>
                         </div>
                         </div>
                         </div>
                         <div class="!overflow-hidden osh-narrow-col">
                         {/* narrow-viewport nav: the "Turn N of M" bar
                             (PromptNav renders its NarrowBar under
                             900px); the desktop column's instance is
                             CSS-hidden there, so the mobile branch
                             carries its own */}
                        <Show when={userTurns().length >= NAV_MIN_TURNS}>
                          <PromptNav
                            only="narrow"
                             count={userTurns().length}
                             active={activeIndex()}
                             variant={props.settings.promptNav}
                            onSetVariant={(promptNav) => props.updateSettings({ promptNav })}
                            parentLink={parentTurn() ? { label: parentTurn()!.label, onParent: () => { const t = parentTurn()!; window.history.pushState({}, "", `/s/${props.source.shareID}${parentHash(t)}`); window.dispatchEvent(new PopStateEvent("popstate")) } } : undefined}
                            label={(i) => {
                              const t = userTurns()[i]
                              return turnLabel(t)
                            }}
                            onSelect={(i) => {
                              // the narrow branch renders the mobile paged
                              // timeline (keyed on activeMessage): selecting
                              // the turn pages it; focus affordances stay
                              // off - the overlay lives in the desktop column
                              setActiveMessage(userTurns()[i])
                            }}
                          />
                        </Show>
                        {turns()}
                      </div>
                    </Show>
                    <Show when={props.settings.view === "reader"}>
                      <ReaderView
                        data={props.data}
                        sessionID={sessionID()}
                        source={props.source}
                        settings={props.settings}
                        updateSettings={props.updateSettings}
                        search={props.search}
                        onSearch={props.onSearch}
                      />
                    </Show>
                  </div>
                </div>
              )

  }

  return (
    <>
      <Show when={info().title}>
        <Title>{props.source.title?.() && !isSub() ? props.source.title() : info().title} | {props.source.branding().name || "openshare"}</Title>
      </Show>
        <FileComponentProvider component={File}>
          <DialogProvider>
          <DataProvider
            {...mediaProps()}
            data={{
              // wire data cast to the v2 summaries - the fold guarantees
              // the fields the renderers actually read
              session: props.data.session as any,
              session_status: Object.fromEntries(props.data.session.map((s) => [s.id, sessionStatusFor(props.source.status(), props.data, s.id)])),
              session_diff: props.data.session_diff as any,
              provider: props.data.provider,
            }}
            directory={info().directory}
            sessionID={sessionID()}
            onSessionHref={(id, anchor) => subHref(props.source, id, anchor, subagentEdge(props.settings))}
            onNavigateToSession={(id, anchor) => {
              const href = subHref(props.source, id, anchor, subagentEdge(props.settings))
              if (!href) return
              scrollMemory.set(location.pathname, window.scrollY)
              window.history.pushState({}, "", href)
              window.dispatchEvent(new PopStateEvent("popstate"))
            }}
          >
            {/* a REAL component boundary: this body was an IIFE child of
                DataProvider, so any children-slot re-evaluation re-ran the
                whole body and recreated its createStore (the paged rail's
                selection reset on every click; the view body ran 3x at load).
                ClassicBody closes over SessionView memos and owns its reactive
                scope. */}
            <ClassicBody />
          </DataProvider>
          </DialogProvider>
        </FileComponentProvider>
    </>
  )
}

/** The edge of a targeted prompt's turn a subagent link lands on, from the
 * "subagent opens at" setting (bottom = the last response before the next
 * prompt, top = the prompt itself). */
const subagentEdge = (settings: OshSettings): "start" | "end" => (settings.subagentOpen === "top" ? "start" : "end")

function subHref(source: ReturnType<typeof useShareSource>, childSessionID: string, anchor?: string, edge: "start" | "end" = "start"): string | undefined {
  const d = source.data()
  if (!d) return undefined
  // no link until the child's session item exists: the route resolves an
  // unknown child back to the root, so a premature href opened the parent
  const exists = d.session.some((s) => s.id === childSessionID)
  if (!exists) return undefined
  // the session id is the stable address: the positional index is the
  // task-appearance order over the LOADED root messages, so a link built
  // at one load state pointed at a DIFFERENT subagent once history paged
  // in (and every saved/shared /N URL drifted after a re-sync)
  if (isEmbeddedShare()) {
    const hit = children(d).find((s) => s.sessionID === childSessionID)
    // the embedded form is positional and children() lists the root's
    // own subagents only: a nested one has no number to address it by
    return hit ? `#n${hit.index}${anchor ? `:${anchor}${edge === "end" ? ":end" : ""}` : ""}` : undefined
  }
  return `/s/${source.shareID}/${childSessionID}${anchor ? `#${anchor}${edge === "end" ? ":end" : ""}` : ""}`
}

// serialize the visible session to markdown (clipboard)

// minimal render path (?oshMinimal=1): providers + SessionTimeline only,
// same live data source — bisects the v2 wiring from the full chrome
function MinimalTimeline(props: { source: ReturnType<typeof useShareSource> }) {
  const d = props.source.data()
  if (!d) return <NotFound status="no data" branding={props.source.branding()} />
  const sid = d.sessionID
  const info = d.session.find((s) => s.id === sid)
  return (
      <FileComponentProvider component={File}>
        <DialogProvider>
          <DataProvider
            {...mediaProps()}
            data={{
              session: d.session as any,
              session_status: Object.fromEntries(d.session.map((s) => [s.id, sessionStatusFor(props.source.status(), d, s.id)])),
              session_diff: d.session_diff as any,
              provider: d.provider,
            }}
            directory={info?.directory}
            sessionID={sid}
          >
            <Show when={new URLSearchParams(location.search).get("oshVirtual") === "1"} fallback={
              <SessionTimeline
                document={{
                  sessionID: sid,
                  messages: visibleMessages(d, sid) as any,
                  status: sessionStatus(props.source.status()),
                  diffs: (d.session_diff[sid] ?? []) as any,
                }}
                reasoningMode="compact"
              />
            }>
              <VirtualTimeline
                doc={{ sessionID: sid, messages: visibleMessages(d, sid) as any, status: sessionStatusFor(props.source.status(), d, sid), diffs: (d.session_diff[sid] ?? []) as any }}
                workingKnown={() => d.busy !== undefined}
                sessionKey={"minimal:" + sid}
                class="h-screen w-full"
              />
            </Show>
          </DataProvider>
        </DialogProvider>
      </FileComponentProvider>
  )
}

export function App() {
  const source = useShareSource()
  const [sub, setSub] = createSignal<SubRoute | undefined>(source.sub)
  const [settings, setSettings] = createSignal<OshSettings>(readSettings())
  // ONE search query for the whole page: the palette engine (marks, scopes,
  // jump) and every skin's filter read this store. The old page-local
  // signal meant a skin's input and the palette were two unrelated
  // searches; they are the same search now.
  const search = searchQuery
  const setSearch = setSearchQuery

  // A page that shows a session whose bodies were never fetched (a subagent
  // page entered cold) gets its newest page at once - here, in the shell,
  // for EVERY view: the classic timeline's fill probe stands down when the
  // placeholder rows already overflow the view, and the skins have no
  // history machine at all. Classic child pages used to load only as a
  // side effect of the back-link lookup, which skins never run. A session
  // the index does not list counts as never fetched too: the boot frame
  // caps the indexes it carries.
  const askedFirst = new Set<string>()
  const firstFailures = new Map<string, number>()
  const [firstRetry, setFirstRetry] = createSignal(0)
  createEffect(() => {
    void source.rev()
    void firstRetry()
    const data = source.data()
    // no frame yet: the rev read re-runs this when the first one lands
    if (!data) return
    const sid = resolveSessionID(data, sub())
    if (askedFirst.has(sid) || !source.neverFetched?.(sid)) return
    askedFirst.add(sid)
    // a subagent's first page is its WHOLE session when that fits one bulk
    // page (they are short next to the root): opening at its top or bottom,
    // or on the prompt a task card names, then needs no second request
    source.loadOlder?.(sid, undefined, sid !== data.sessionID).catch(() => {
      askedFirst.delete(sid)
      // a failed first page changes no data, so nothing re-runs this on a
      // quiet share: ask again a few times, then leave it to the next frame
      const failures = (firstFailures.get(sid) ?? 0) + 1
      firstFailures.set(sid, failures)
      if (failures <= 3) setTimeout(() => setFirstRetry((n) => n + 1), 1500 * failures)
    })
  })

  // the reader's transcript offset, tracked from real scroll events so a
  // settings-driven reflow can put them back exactly where they were
  let lastTranscriptOffset: number | undefined
  let lastTranscriptNarrow = false
  // WHICH of two same-layout scrollers scrolled: the main transcript and
  // the focus overlay are both non-narrow documents, and the first match
  // in DOM order is the main one - replaying the overlay's offset into it
  // moved the transcript behind the overlay to an arbitrary position
  let lastTranscriptFocus = false
  let lastTranscriptEl: HTMLElement | undefined
  let lastPanelOffset: number | undefined
  const trackTranscriptScroll = (event: Event) => {
    const el = event.target
    if (!(el instanceof HTMLElement)) return
    if (el.dataset.transcriptScroll !== undefined) {
      lastTranscriptOffset = el.scrollTop
      // WHICH scroller the offset came from: the narrow single-turn page
      // and the desktop transcript are different documents - replaying
      // one's offset into the other lands the reader at a position from
      // the wrong document after a layout crossing
      lastTranscriptNarrow = !!el.closest(".osh-narrow-col")
      lastTranscriptFocus = !!el.closest("[data-osh-focus]")
      lastTranscriptEl = el
    } else if (el.dataset.oshPanelScroll !== undefined) lastPanelOffset = el.scrollTop
  }
  document.addEventListener("scroll", trackTranscriptScroll, true)

  const updateSettings = (patch: Partial<OshSettings>) => {
    // Settings can reflow the transcript (grouping, details, view): classic
    // reset to the top and continuous clamped to the end when the rows were
    // rebuilt (probed on the live build). Remember the offsets from real
    // scroll events and reapply them to whatever scroller exists afterwards -
    // by selector, because the element itself can be replaced. The settings
    // panel itself resets too (toggling reflows its section list) - restore
    // its scroll as well.
    const restore = () => {
      // the element that scrolled, when it survived the reflow; else the
      // scroller of the same document (narrow page / main / focus overlay)
      const sameDocument = (s: HTMLElement) => !!s.closest(".osh-narrow-col") === lastTranscriptNarrow && !!s.closest("[data-osh-focus]") === lastTranscriptFocus
      const el = lastTranscriptEl?.isConnected && sameDocument(lastTranscriptEl) ? lastTranscriptEl : [...document.querySelectorAll<HTMLElement>("[data-transcript-scroll]")].find(sameDocument)
      if (el && lastTranscriptOffset != null) el.scrollTop = lastTranscriptOffset
      const panel = document.querySelector<HTMLElement>("[data-osh-panel-scroll]")
      if (panel && lastPanelOffset != null) panel.scrollTop = lastPanelOffset
    }
    setSettings((prev) => {
      const next = { ...prev, ...patch }
      writeSettings(next)
      applySettings(next)
      // reasoning toggle: the timeline re-renders from reasoningMode
      return next
    })
    requestAnimationFrame(() => {
      restore()
      requestAnimationFrame(restore)
      setTimeout(restore, 120)
    })
  }

  // the debug reset: settings.ts wiped the cookie and applied defaults;
  // swap the live state to match (no reload)
  window.addEventListener("osh:settings-reset", (e) => {
    setSettings((e as CustomEvent<OshSettings>).detail)
  })

  // follow-live: keep the newest content visible, only when already at
  // bottom (evaluated at fire time - a fresh load starts at the top and
  // must never jump down)
  createEffect(() => {
    const rev = source.rev()
    const s = settings()
    if (!s.followLive || source.status() !== "live") return
    const atBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 80
    if (!atBottom) return
    requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight }))
  })

  // clear the boot flag once real data has rendered and settled: panels
  // born open during boot mount statically (no pour animation - the
  // layout must arrive final), and everything that mounts or toggles
  // afterwards animates normally. The folded message store is keyed by
  // sessionID (an object, not an array), so count via keys; a hard
  // fallback timer in settings.ts guarantees the flag cannot stick.
  // ONE-SHOT: the flag is gone after the first fire, and re-running the
  // O(n) count plus a fresh timer per data rev is pure waste
  let bootCleared = false
  createEffect(() => {
    if (bootCleared) return
    const d = source.data()
    if (!d) return
    const rows = Object.values(d.message ?? {}).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0)
    if (!rows) return
    bootCleared = true
    setTimeout(() => document.documentElement.removeAttribute("data-osh-boot"), 400)
  })

  // in-page navigation (popstate) re-parses the sub segment (a snapshot
  // file navigates subagent pages via `#n<N>` — its path never changes)
  window.addEventListener("popstate", () => {
    const parts = location.pathname.split("/").filter(Boolean)
    const i = parts.indexOf("s")
    // n<index> routes to the child page; n<index>:<msgID> additionally
    // anchors its paired prompt (snapshot subagent-card links)
    const hashSub = /^n(\d+)(?::.+)?$/.exec(location.hash.slice(1))
    const seg = i >= 0 ? parts[i + 2] : undefined
    const n: SubRoute | undefined = seg && /^ses_/.test(seg) ? seg : seg && /^\d+$/.test(seg) ? Number(seg) : hashSub ? Number(hashSub[1]) : undefined
    setSub(n)
    requestAnimationFrame(() => {
      const saved = scrollMemory.get(location.pathname)
      if (saved != null) window.scrollTo(0, saved)
    })
  })

  // j/k and [ ] are aliases of one prompt-nav action; the active view
  // (classic body or a skin's BaseSessionView) registers the handler
  // (src/prompt-nav.ts) - this listener only dispatches
  window.addEventListener("keydown", (e) => {
    const nav = promptNavKey(e)
    if (!nav) return
    e.preventDefault()
    if (e.key === "j" || e.key === "]") nav.next()
    else nav.prev()
  })

  // Ctrl+K opens the panel and focuses search
  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault()
      togglePanel()
      setTimeout(() => document.querySelector<HTMLInputElement>("input[placeholder^='filter']")?.focus(), 60)
    }
  })

  createEffect(() => {
    applyDocumentBranding(source.branding())
  })

  return (
    <Show when={!source.needsAuth()} fallback={<LoginCard source={source} />}>
      <Show when={new URLSearchParams(location.search).get("oshMinimal") === "1"}>
        <MinimalTimeline source={source} />
      </Show>
      <Show when={new URLSearchParams(location.search).get("oshMinimal") !== "1"}>
      <ErrorBoundary
        fallback={(error) => {
          console.error(error)
          const details = error instanceof Error ? (error.stack ?? error.message) : String(error)
          return (
            <div class="min-h-screen w-full bg-background-base text-text-base flex flex-col items-center justify-center gap-4 p-6 text-center">
              <p class="text-16-medium">Unable to render this share.</p>
              <p class="text-14-regular text-text-weaker">Check the console for more details.</p>
              <pre class="text-12-mono text-left whitespace-pre-wrap break-words w-full max-w-200 bg-background-stronger rounded-md p-4">
                {details}
              </pre>
            </div>
          )
        }}
      >
        <Show when={source.ready()} fallback={<NotFound status={source.status()} branding={source.branding()} />}>
                <FileComponentProvider component={File}>
              <DialogProvider>
                <DataProvider
                  {...mediaProps()}
                  data={{
                    session: (source.data()?.session ?? []) as any,
                    session_status: Object.fromEntries((source.data()?.session ?? []).map((s) => [s.id, sessionStatusFor(source.status(), source.data()!, s.id)])),
                    session_diff: (source.data()?.session_diff ?? {}) as any,
                    provider: (source.data()?.provider ?? { all: {}, default: {}, connected: {} }) as any,
                  }}
                  sessionID={source.data()?.sessionID ?? ""}
                  directory={source.data()?.session?.find((s: any) => s.id === source.data()?.sessionID)?.directory ?? ""}
                  onSessionHref={(id, anchor) => subHref(source, id, anchor, subagentEdge(settings()))}
                  onNavigateToSession={(id, anchor) => {
                    const href = subHref(source, id, anchor, subagentEdge(settings()))
                    if (!href) return
                    scrollMemory.set(location.pathname, window.scrollY)
                    window.history.pushState({}, "", href)
                    window.dispatchEvent(new PopStateEvent("popstate"))
                  }}
                >
                  <FullPageView source={source} settings={settings()} updateSettings={updateSettings} search={search()} onSearch={setSearch} sub={sub} />
                </DataProvider>
                <TurnInfoHost data={source.data()} />
              </DialogProvider>
            </FileComponentProvider>
              <Show when={settings().view === "classic" || settings().view === "reader"}>
          <SessionView
            data={source.data()!}
            source={source}
            settings={settings()}
            updateSettings={updateSettings}
            search={search()}
            onSearch={setSearch}
            sub={sub}
          />
          </Show>
        </Show>
      </ErrorBoundary>
      <InfoPanel data={source.data()} sessionID={source.data().sessionID} view={settings().view} source={source} />
      </Show>
    </Show>
  )
}

function LoginCard(props: { source: ReturnType<typeof useShareSource> }) {
  const [login, setLogin] = createSignal("")
  const [password, setPassword] = createSignal("")
  const b = () => props.source.branding()
  createEffect(() => {
    applyDocumentBranding(b())
  })
  const state = () => props.source.authState()
  const countdown = () => {
    const ms = state().retryAfterMs ?? 0
    if (ms <= 0) return undefined
    const s = Math.ceil(ms / 1000)
    return s > 90 ? `${Math.ceil(s / 60)} min` : `${s}s`
  }
  return (
    <div class="min-h-screen w-full bg-background-base text-text-base flex flex-col items-center justify-center gap-6 p-6">
      <Show when={b().logoUrl} fallback={<Mark class="w-12 opacity-90" />}>
        <img src={b().logoUrl} alt="" class="w-10 rounded-lg" />
      </Show>
      <div class="flex flex-col gap-3 w-full max-w-72">
        <div class="text-16-medium text-center">{b().name || "openshare"}</div>
        <Show when={b().description}>
          {(d) => <div class="text-12-regular text-text-weaker text-center -mt-2">{d()}</div>}
        </Show>
        <div class="text-12-regular text-text-weaker text-center -mt-2">re:share — this session is protected</div>
        <input
          class="openshare-input"
          placeholder="login"
          autocomplete="username"
          value={login()}
          onInput={(e) => setLogin(e.currentTarget.value)}
        />
        <input
          class="openshare-input"
          type="password"
          placeholder="password"
          autocomplete="current-password"
          value={password()}
          onInput={(e) => setPassword(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") props.source.auth(login(), password())
          }}
        />
        <Show when={state().message}>
          <div class="text-12-regular text-red-500 text-center">
            {state().message}{countdown() ? ` — retry in ${countdown()}` : ""}
          </div>
        </Show>
        <button
          class="openshare-button"
          disabled={state().busy || !!countdown()}
          onClick={() => props.source.auth(login(), password())}
        >
          {state().busy ? "checking—" : "view session"}
        </button>
      </div>
    </div>
  )
}
