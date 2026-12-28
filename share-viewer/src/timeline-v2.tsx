// Virtualized continuous timeline — the opencode desktop layout model:
//   - a row is measured ONCE, by its own ResizeObserver, when it mounts and
//     again whenever its content changes height (tool expand, rich text
//     swap); a measured height is never estimated again
//   - only rows inside the scroll window (plus a small overscan) are
//     mounted; a row outside it keeps its measured height
//   - the scroll position is anchored to CONTENT: rows arriving above the
//     reader (a history page, a live message) push the page down instead
//     of moving the row under their eyes
//   - pinned-to-end anchoring: new content follows while the reader is at
//     the end (tight epsilon — a nudge up unpins deliberately)
// Drives the vendored session-ui projection + row renderer, so rendering
// is identical to the non-virtualized timeline.
import { createVirtualizer, elementScroll } from "@tanstack/solid-virtual"
import { __OSH_VC_PATCHED, defaultRangeExtractor } from "@tanstack/virtual-core"
import { batch, createEffect, createMemo, createSignal, createRoot, on, onCleanup, onMount, untrack, Show, type JSX , For } from "solid-js"
import { createStore } from "solid-js/store"
import { createHistoryState, transition, HISTORY_COOLDOWN_MS, HISTORY_TOP_PX, HISTORY_PREFETCH_VIEWPORTS, type HistoryEvent } from "./history-loader"
import { createReactiveTimelineProjection, TimelineRow } from "@opencode/session-ui/timeline/projection"
import { armToggleAnchor, getLastToggledRowKey } from "./toggle-anchor"
import { registerSessionBusy, registerWorkingKnown } from "./working-known"
import { copyRowLink, rowKeyFromHash } from "./deep-link"
import { claimDisclosure, disclosureOwned, dismissSearchKey, engineClicking, releaseDisclosure, searchKeyDismissed, searchOwnsDisclosure } from "./search-state"
import type { ReasoningMode } from "@opencode/session-ui/timeline/projection"
import type { TimelineDetail } from "@opencode/session-ui/timeline/detail"
import { createSessionTimelineRowRenderer, type SessionUserPresentation } from "@opencode/session-ui/timeline/row"
import type { SessionDocument } from "@opencode/session-ui/document"

// distance from the bottom that still counts as "at the end" (px)
const END_EPSILON = 4
const ESTIMATE = 90

// Row height estimates by row KIND, measured on a real long session
// (collapsed rows, medians): tool cards 33, reasoning 47, prose 76, the
// turn gap 16, a user bubble 65. One flat 90 made the virtualizer
// believe ~2.5x more row existed beyond each edge than really does, so
// it mounted too few rows to fill the screen and the leading edge stayed
// blank until they were measured. The real measure replaces these on
// mount; an estimate only positions rows that are not mounted yet.
// The tests read the keys the projection actually emits: a single tool
// part's key ends in its PART id (`…:msg_x:prt_y`), while text and
// reasoning parts repeat the message id and name their type
// (`…:msg_x:msg_x:text:0`) - a rule that never matches a real key is a
// rule that silently falls back to the flat estimate.
const ESTIMATES: Array<[test: (key: string) => boolean, size: number]> = [
  [(key) => key.startsWith("turn-gap:"), 16],
  [(key) => key.startsWith("user-message:"), 65],
  // the live streaming thought row
  [(key) => key.startsWith("thinking:"), 40],
  [(key) => key.includes(":reasoning:"), 47],
  [(key) => key.startsWith("assistant-part:tool:") || /^assistant-part:part:part:[^:]+:prt_/.test(key), 33],
  [(key) => key.includes(":text:"), 76],
]
export function estimateForKey(key: string): number {
  for (const [test, size] of ESTIMATES) if (test(key)) return size
  return ESTIMATE
}

// RENDER WINDOW (a tuning knob, see the history/page budgets for the
// other one): rows are mounted for this much accumulated size beyond each
// viewport edge, so a fast wheel never reaches an edge the compositor
// can paint before the main thread mounts the next rows. Measured on a
// real long session: the old 4-row overscan left 130-205px of reserve per
// side (a 360px wheel step outran it - the blank leading edge); these
// values leave 430-1000px per side for ~20 more mounted collapsed rows.
// The side being scrolled toward gets more. The row cap bounds a window
// of many tiny rows. The first paint mounts the visible range alone (the
// core's own range with its overscan); the window opens in the frame
// after it (see windowOpen).
export const RENDER_WINDOW_VIEWPORTS = 1.5
export const RENDER_WINDOW_LEAD_VIEWPORTS = 2
export const RENDER_WINDOW_MAX_ROWS = 80

// Proof for the running page (and the layout probes) that the bundle
// resolved the VENDORED core: the stock package has no such export, and
// without the patch a history page moves the row under the reader.
if (typeof document !== "undefined") {
  document.documentElement.dataset.oshVc = __OSH_VC_PATCHED ? "patched" : "stock"
  if (!__OSH_VC_PATCHED) console.error("[openshare] @tanstack/virtual-core resolved to the stock package: history pages will not anchor")
}

// Measured row heights by key, for the page's life: per session (a row
// key means one thing in one session) and per wrap width (a height is only
// true at the width it was measured at). A remount - narrow/wide, focus
// overlay, a settings refold - lays rows out at their real sizes at once.
// On a width change the previous width's sizes stay as the fallback: a
// live re-wrap re-measures only the mounted window (~80 rows), and the
// thousand-odd unmounted rows would otherwise drop to kind estimates and
// drag the whole document out from under the reader.
type Measured = { width: number; sizes: Map<string, number>; prev: Map<string, number> }
const measuredBySession = new Map<string, Measured>()
function measuredFor(sessionKey: string, width: number): Map<string, number> {
  const known = measuredBySession.get(sessionKey)
  if (known) {
    if (Math.abs(known.width - width) > 8) {
      known.width = width
      known.prev = known.sizes
      known.sizes = new Map()
    }
    return known.sizes
  }
  const fresh: Measured = { width, sizes: new Map(), prev: new Map() }
  measuredBySession.set(sessionKey, fresh)
  while (measuredBySession.size > 12) {
    const oldest = measuredBySession.keys().next().value as string | undefined
    if (oldest === undefined) break
    measuredBySession.delete(oldest)
  }
  return fresh.sizes
}
/** A row's best known height at this width, else its height at the
 *  previous width (closer than a kind estimate), else undefined. */
function measuredOrPrev(sessionKey: string, width: number, key: string): number | undefined {
  const known = measuredBySession.get(sessionKey)
  if (!known) return undefined
  if (Math.abs(known.width - width) > 8) return known.sizes.get(key)
  return known.sizes.get(key) ?? known.prev.get(key)
}
const dropMeasured = (sessionKey: string) => measuredBySession.delete(sessionKey)

// Disclosure (open/closed tool rows) persisted per sessionKey across
// component remounts and data refolds (smart-sync: an update must never
// close what the reader opened). Bounded LRU by insertion.
const disclosureMemory = new Map<string, Record<string, boolean | undefined>>()
function readDisclosure(key: string) {
  const hit = disclosureMemory.get(key)
  if (hit) {
    disclosureMemory.delete(key)
    disclosureMemory.set(key, hit)
    return hit
  }
  return {}
}
function writeDisclosure(key: string, store: Record<string, boolean | undefined>) {
  disclosureMemory.set(key, { ...store })
  while (disclosureMemory.size > 12) {
    const oldest = disclosureMemory.keys().next().value as string | undefined
    if (oldest === undefined) break
    disclosureMemory.delete(oldest)
  }
}

// Exact restore across remounts/settings changes: tanstack snapshots the
// measured rows, and replaying the snapshot plus the scroll offset makes the
// layout identical to what the reader left. Without this a settings change
// re-measured rows, the total height shrank under the scroll position and the
// page appeared to jump (probed and confirmed on the live build).
type RowSnapshot = { index: number; key: string; start: number; size: number }
type Snapshot = {
  items: RowSnapshot[]
  offset: number
  width?: number
  atEnd?: boolean
  topKey?: string
  topDelta?: number
  /** message id of the anchor row (paging-aware restore target) */
  topMsgID?: string
  /** the oldest LOADED row at save time: a restore whose loaded set
   * grew (or shrank) above the reader cannot replay the saved pixel
   * offset — pages loaded since shifted every offset (the narrow view's
   * fill loads up to 3 pages the moment it mounts) */
  firstKey?: string
}
const snapshotMemory = new Map<string, Snapshot>()
// v4: the message gap changed (24 -> 19px, tool->tool boundaries now break
// and prose rows breathe 8px), so every row position below a boundary
// moved; v3 heights must not replay. (v3 itself: v2 snapshots carried no
// row identity, and a paged mount rarely holds the rows an old save sits
// on.) Any change to row heights or spacing bumps this.
const snapshotKey = (sessionKey: string) => `osh:vrows4:${sessionKey}`
// deep links consumed this page load (see the deep-link effect): bounded by
// the reader's own navigation, a Set of small strings
const consumedDeepLinks = new Set<string>()
// jump targets consumed by ANY timeline instance (see the scrollTarget
// effect): a target set while no timeline is mounted (back-to-parent
// navigates before the parent timeline exists) must land on the instance
// that mounts next, while a refold must NOT re-land it
const consumedJumps = new Set<number>()
// scrollbar-stable viewport width: window.innerWidth changes by the
// scrollbar's width between "content overflowing" (save time) and "fresh
// load before render" (read time), which made the width gate reject
// restores nondeterministically. Cached: estimateSize asks for it once per
// row, and a clientWidth read on a dirty layout is a forced reflow each.
let cachedWidth = 0
const viewportWidth = () => cachedWidth || (cachedWidth = document.documentElement.clientWidth)
if (typeof window !== "undefined") window.addEventListener("resize", () => { cachedWidth = 0 }, { passive: true })
function readSnapshot(sessionKey: string): Snapshot | undefined {
  const memory = snapshotMemory.get(sessionKey)
  if (memory) return memory
  try {
    const raw = sessionStorage.getItem(snapshotKey(sessionKey))
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Snapshot
    snapshotMemory.set(sessionKey, parsed)
    return parsed
  } catch {
    return undefined
  }
}
function writeSnapshot(sessionKey: string, snapshot: Snapshot) {
  snapshotMemory.set(sessionKey, snapshot)
  try {
    sessionStorage.setItem(snapshotKey(sessionKey), JSON.stringify(snapshot))
  } catch {}
}

/** The message a row key belongs to, across every row shape. undefined
 * for rows that carry none (the Activity status row; compaction-queued
 * carries an inbox id, not a message id). */
const rowMessageID = (key: string): string | undefined => {
  if (key.startsWith("user-message:")) return key.slice(13)
  if (key.startsWith("turn-gap:")) return key.slice(9)
  if (key.startsWith("turn-divider:")) return key.slice(13)
  if (key.startsWith("thinking:")) return key.slice(9)
  // error/retry rows anchor to their turn's user message (indexed,
  // seekable): leaving them unmapped dropped the restore to "none" and
  // threw the reader to the end
  const notice = /^(?:error|retry):(.+)$/.exec(key)
  if (notice) return notice[1]
  // assistant-part:<groupType>:<groupKey>, where groupKey is
  // `part:<messageID>:<partID>`, `context:<messageID>:<partID>` or
  // `message:<messageID>`
  const part = /^assistant-part:[^:]+:(?:part|context|message):([^:]+)/.exec(key)
  if (part) return part[1]
  const other = /^(?:shell|notice|turn-diff):(.+)$/.exec(key)
  return other ? other[1] : undefined
}

export function VirtualTimeline(props: {
  doc: SessionDocument
  sessionKey: string
  /** True while the share states its working set: the session's working
   *  state is then a stated fact and the vendored turn-footer rule follows
   *  it alone (see src/working-known.ts). Absent or false = unknown. */
  workingKnown?: () => boolean
  reasoningMode?: ReasoningMode
  shellToolDefaultOpen?: boolean
  editToolDefaultOpen?: boolean
  /** per-tool-name default-open (the auto-expand list); consulted before
   *  the category booleans. undefined = fall through to kit logic. */
  toolDefaultOpen?: (tool: { name: string }) => boolean | undefined
  timelineDetail?: TimelineDetail
  presentation?: Record<string, SessionUserPresentation | undefined>
  header?: JSX.Element
  footer?: JSX.Element
  class?: string
  /** "end" (default): continuous mode — start pinned to the bottom and
   * follow live content. "start": paged turns and static docs — open at
   * the top, no follow-live. */
  anchor?: "end" | "start"
  /** explicit live-follow override: false disables the pinned auto-scroll
   * (the reader navigated away on purpose); undefined falls back to the
   * anchor-derived behavior. */
  followLive?: boolean
  /** continuous-mode fast-skip: when this changes to a message id, scroll
   * to that user message's row (the rail's jump target). nonce makes
   * repeat jumps to the same message re-fire; behavior carries the
   * smooth-scroll setting (long jumps fall back to instant internally).
   * `partID` jumps to a tool part's row instead (back-to-parent), with
   * `id` naming the part's MESSAGE. */
  scrollTarget?: { id: string; nonce: number; behavior?: ScrollBehavior; force?: boolean; partID?: string; edge?: "start" | "end"; turn?: string }
  /** imperative controls handed to the parent once the virtualizer is
   * live (focus mode, hotkeys, rail jumps all scroll through this) */
  onReady?: (controls: { scrollToMessage: (id: string, edge?: "start" | "end") => void; loadAll: () => Promise<void> }) => void
  /** reports the user message currently in view (the active turn) as the
   * user scrolls — drives the title's active-turn model and the rail's
   * active marker */
  onActiveMessageChange?: (id: string) => void
  /** Paged shares: message ids of this session not loaded yet (oldest
   * first). Empty or undefined = the whole session is loaded. */
  unloaded?: () => string[]
  /** Fetch the next older page; with `toward`, the page ending at that
   * message. Resolves true when bodies arrived. `bulk` asks for the bulk
   * page budget (search, copy, export: fewer round trips off the hot path). */
  loadOlder?: (toward?: string, bulk?: boolean) => Promise<boolean>
}): JSX.Element {
  // frozen at mount: the sessionKey prop is a live getter, and during the
  // cleanup of a session switch it already evaluates to the NEW session -
  // an unmount-save through the live prop would write one session's state
  // under the next session's key
  const mountKey = props.sessionKey
  const projection = createReactiveTimelineProjection({
    // index placeholders (prompts whose body is not loaded yet) shape the
    // turn count upstream of this component and never render as rows
    sessionMessages: () => (props.doc.messages ?? []).filter((m: any) => !m?._oshUnloaded),
    status: () => props.doc.status,
    reasoningMode: () => props.reasoningMode ?? "compact",
    shellToolDefaultOpen: () => props.shellToolDefaultOpen ?? false,
    editToolDefaultOpen: () => props.editToolDefaultOpen ?? false,
    timelineDetail: props.timelineDetail && (() => props.timelineDetail!),
  })
  const [toolOpen, setToolOpen] = createStore<Record<string, boolean | undefined>>(
    // seed from the persistent disclosure map (survives remounts)
    readDisclosure(mountKey),
  )
  onCleanup(() => writeDisclosure(mountKey, toolOpen))
  // the vendored turn-footer rule asks through this whether the session's
  // working state is a stated fact here (src/working-known.ts)
  onCleanup(registerWorkingKnown(props.doc.sessionID, () => props.workingKnown?.() ?? false))
  // ...and whether its session works right now (a lone thought streams on it)
  onCleanup(registerSessionBusy(() => props.doc.status.type === "busy"))
  // document-level click capture: records the toggled row key (used by the
  // compensation predicate above); idempotent
  armToggleAnchor()
  const renderer = createSessionTimelineRowRenderer({
    sessionID: () => props.doc.sessionID,
    status: () => props.doc.status,
    projection,
    presentation: (message) => props.presentation?.[message.id],
    reasoningMode: () => props.reasoningMode ?? "compact",
    shellToolDefaultOpen: () => props.shellToolDefaultOpen ?? false,
    editToolDefaultOpen: () => props.editToolDefaultOpen ?? false,
    toolDefaultOpen: props.toolDefaultOpen,
    disclosure: {
      // precedence: a live search PRE-OPENS its hits, so a matching row is
      // already open on its first paint (never clicked at arrival); a
      // manual collapse during that search wins for that search; then the
      // user's (and engine's) stored state
      value: (key) =>
        searchKeyDismissed(key)
          ? undefined
          : searchOwnsDisclosure(key)
            ? true
            : (toolOpen[key] ?? (disclosureOwned(key) ? true : undefined)),
      set: (key, open) => {
        if (engineClicking()) {
          // the engine clicks non-derivable rows (groups, patch cards):
          // record ownership so a clear closes them
          claimDisclosure(key, open)
          setToolOpen(key, open)
          writeDisclosure(mountKey, toolOpen)
          return
        }
        if (searchOwnsDisclosure(key)) {
          // the user toggled a search-owned row: record it for THIS search
          // (a new search re-expands) instead of writing persistent state
          dismissSearchKey(key, open)
          return
        }
        if (!open) releaseDisclosure(key)
        setToolOpen(key, open)
        writeDisclosure(mountKey, toolOpen)
        // NO JS scroll compensation here, ever: tanstack's
        // shouldAdjustScrollPositionOnItemSizeChange owns the virtualized path
        // (its predicate never scrolls for growth below the fold). A JS settle
        // pins the trigger against a TRANSIENT spring-bounce delta and scrolls
        // by it, so opening a tall cluster near the top pushes the title up out
        // of reach (headless runs skip the spring and never show it).
      },
    },
    // drives per-row default-open (Tool outputs / Expanded reasoning)
    timelineDetail: props.timelineDetail && (() => props.timelineDetail!),
  })

  let scrollElement: HTMLDivElement | undefined
  const [pinned, setPinned] = createSignal(props.anchor !== "start")
  // scroll pulse: the virtualizer is not a Solid store, so effects that
  // must re-run per scroll position subscribe to this counter (bumped in
  // onScroll) instead of hoping adapter property reads are tracked
  const [scrollTick, setScrollTick] = createSignal(0)
  const rows = projection.rows
  // identity changes only when the KEY SET changes (the reference's
  // comparator): rows() is a new array on every content update, and
  // re-running the key diff per streaming token emptied the added-rows set
  // a mounting history page depends on
  const rowKeys = createMemo(
    () => (rows() ?? []).map(TimelineRow.key),
    undefined,
    { equals: (a, b) => a.length === b.length && a.every((key, i) => key === b[i]) },
  )

  // a deep link owns the initial position: replaying the last session offset
  // would snap the reader back before/after the jump (the jump lands, then the
  // restored offset overwrites scrollTop)
  const deepAtMount = !!(rowKeyFromHash(location.hash) || /^p:/.test(location.hash.slice(1)) || /^#?msg_[\w-]+(?::end)?$/.test(location.hash))
  // snapshots are all-or-nothing: the offset and the heights are a PAIR.
  // Restoring the offset without its heights plants the reader at a
  // position estimate-based layout cannot honor (tall rows born at 90px
  // get painted over until measured - the cut-off big prompt); restoring
  // heights from another wrap width mangles the layout. Same width ->
  // exact restore; different width -> fresh layout with no position
  // restore (such a mount follows live content, or starts at the top)
  const snap = deepAtMount ? undefined : readSnapshot(mountKey)
  const widthOk = snap && snap.width != null && Math.abs(snap.width - viewportWidth()) <= 8 ? snap : undefined
  // HOW this mount restores, decided before the virtualizer exists
  // (initialOffset depends on it). A paged mount holds only the newest
  // page: an old save's pixel offset was measured against a taller
  // document and must never be replayed blindly.
  //   end     — atEnd saves chase the end (the newest page IS the end)
  //   seek    — the anchor message is indexed but unloaded: one targeted
  //             page lands ON it (see fetchOlder), the gap to the newest
  //             page reconnects in the background below the reader
  //   rowland — the anchor row is loaded but the loaded set ABOVE changed
  //             since the save (the narrow view's fill loads pages the
  //             moment it mounts): every offset shifted, so the row lands
  //             by identity (restoreWhenReady), never by pixel offset
  //   assert  — the anchor row is in this mount AND the set above is
  //             unchanged: replay the offset as a bootstrap, the row
  //             assert makes the landing exact
  //   offset  — legacy/unpaged: everything is loaded, the offset is true
  //   none    — no identity and a paged share: no restore
  const unloadedAtMount = (props.unloaded ? props.unloaded() : [])
  // A view that renders its timeline on an EMPTY document (before the
  // first data arrives) cannot decide off rows that do not exist yet: the
  // unloaded list is still empty, so "the anchor is loaded" read as true
  // and the restore waited for a row no page would ever bring (the reader
  // followed the end instead). The decision then runs when rows arrive.
  let deferredRestore = false
  let restoreDecided = false
  const restoreMode: "end" | "seek" | "rowland" | "assert" | "offset" | "none" = (() => {
    if (!widthOk) return "none"
    if (rowKeys().length === 0) {
      deferredRestore = true
      return "none"
    }
    if (widthOk.atEnd) return "end"
    const msg = widthOk.topMsgID
    if (msg && unloadedAtMount.includes(msg)) return "seek"
    if (!msg) return unloadedAtMount.length > 0 ? "none" : "offset"
    // the loaded set above must match the save's, or the offset lies:
    // firstKey is the save's oldest loaded row, rowKeys()[0] the mount's
    const setAboveChanged = widthOk.firstKey != null && widthOk.firstKey !== rowKeys()[0]
    if (setAboveChanged) return "rowland"
    return "assert"
  })()
  const restored = restoreMode === "none" ? undefined : widthOk
  // The measurement cache seeds by INDEX, which is only honest when this
  // mount holds exactly the loaded set the save was taken on (assert /
  // offset). A seek/rowland/end restore loads a DIFFERENT set (a smaller
  // first page, a targeted page), so the saved indexes point at other
  // rows: seeding them hung every saved size on the wrong row and bloated
  // the document ~4x (all rows at estimates). There the sizes feed the
  // per-key estimates instead, so the document height is right wherever
  // the rows sit.
  const initialMeasurementsCache = restored && (restoreMode === "assert" || restoreMode === "offset")
    ? restored.items.map((item) => ({
        index: item.index,
        key: item.key,
        start: item.start,
        size: item.size,
        end: item.start + item.size,
        lane: 0,
      }))
    : []
  if (restored && restoreMode !== "assert" && restoreMode !== "offset") {
    const m = measuredFor(mountKey, viewportWidth())
    for (const item of restored.items) if (item.size > 0) m.set(item.key, item.size)
  }
  const snapshotKeys = new Set((restored?.items ?? []).map((item) => item.key))
  const [cacheGrace, setCacheGrace] = createSignal(!!restored && initialMeasurementsCache.length > 0)
  // height of everything that scrolls with the rows but is not a row (the
  // title block, the history banner); kept current by observers below
  const [topInset, setTopInset] = createSignal(0)
  // the render window (RENDER_WINDOW_*): the core's range widened until ~a
  // viewport of accumulated row size sits beyond each edge. The first
  // paint mounts only what is on screen (the core's range with its small
  // overscan); the reserve follows in the next frame, off the path to the
  // first content. `virtualizer` is assigned by the time the window runs
  // (the extractor is first called from the instance's own memo)
  const [windowOpen, setWindowOpen] = createSignal(false)
  const renderWindow = (range: Parameters<typeof defaultRangeExtractor>[0]) => {
    const inst = virtualizer as unknown as { scrollDirection: "forward" | "backward" | null; scrollOffset: number; scrollRect?: { height: number }; measurementsCache?: Array<{ size: number }> } | undefined
    if (!inst || range.count === 0 || range.startIndex == null || range.endIndex == null) return defaultRangeExtractor(range)
    const measurements = inst.measurementsCache
    if (!measurements || measurements.length !== range.count) return defaultRangeExtractor(range)
    const vh = inst.scrollRect?.height || scrollElement?.clientHeight || 800
    // the side being scrolled toward needs more lead than the trail
    // ("forward" is the core's name for the offset growing, i.e. the
    // reader moving DOWN into the rows below)
    const ahead = inst.scrollDirection === "forward" ? RENDER_WINDOW_LEAD_VIEWPORTS : RENDER_WINDOW_VIEWPORTS
    const behind = inst.scrollDirection === "backward" ? RENDER_WINDOW_LEAD_VIEWPORTS : RENDER_WINDOW_VIEWPORTS
    let start = range.startIndex
    let acc = 0
    while (start > 0 && acc < vh * behind && range.endIndex - start < RENDER_WINDOW_MAX_ROWS) {
      start--
      acc += measurements[start]?.size ?? ESTIMATE
    }
    let end = range.endIndex
    acc = 0
    while (end < range.count - 1 && acc < vh * ahead && end - start < RENDER_WINDOW_MAX_ROWS) {
      end++
      acc += measurements[end]?.size ?? ESTIMATE
    }
    // the window always contains the visible range plus the core's
    // overscan (a viewport of rows is far more than 4), so the plain
    // contiguous range is the answer
    const out: number[] = []
    for (let i = start; i <= end; i++) out.push(i)
    return out
  }
  // the measurement batch (see the resizeItem wrapper): while one runs,
  // scroll corrections are held and paid once at its end
  let batchDepth = 0
  let heldScroll: (() => void) | undefined

  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return rowKeys().length
    },
    getScrollElement: () => scrollElement ?? null,
    estimateSize: (index: number) => {
      const key = rowKeys()[index]
      const known = measuredOrPrev(mountKey, viewportWidth(), key)
      if (known !== undefined) return known
      // an open reasoning panel mounts at a broadly known height; the
      // generic estimate makes post-flip scroll-backs grow rows in
      // steps (scrollbar jumps "as if animating open"). Approximation
      // only: the real measure replaces it on mount
      if (key.includes(":reasoning:") && document.documentElement.dataset.oshReasoning === "open") return 420
      return estimateForKey(key)
    },
    // item positions must include the header block, or every offset the
    // virtualizer computes (jump targets, the size-change corrections)
    // lands that far off
    get scrollMargin() {
      return topInset()
    },
    // right on the FIRST render, before any scroll listener exists: a
    // restored offset (assert/offset modes only - a seek restore has no
    // honest offset yet, it waits for its page), the end for a mount
    // that follows live content, else the top. A restore decided later
    // (mounted before its data) starts at the top: a mid-page save would
    // otherwise flash the end before its page lands
    initialOffset:
      restored && (restoreMode === "assert" || restoreMode === "offset")
        ? restored.offset
        : restoreMode === "seek" || deferredRestore
          ? 0
          : props.anchor !== "start" && props.followLive !== false && !deepAtMount
            ? Number.MAX_SAFE_INTEGER
            : 0,
    overscan: 4,
    // the first paint mounts the visible range; the render window opens
    // in the next frame (onMount below). A getter: the core's memo takes
    // the function itself as a dependency, so a new one re-runs the range
    get rangeExtractor() {
      return windowOpen() ? renderWindow : defaultRangeExtractor
    },
    getItemKey: (index: number) => rowKeys()[index] ?? `row:${index}`,
    initialMeasurementsCache,
    // grace window after a snapshot restore: while on, measureElement
    // returns the SNAPSHOT size instead of reading the DOM, so the
    // instant-markdown fallback cannot override correct heights and the
    // rich parse cannot flip them back (the reload/maximize drift: every
    // flip bumps the scroll, compounding with depth, jumping at the end).
    // The snapshot was captured from the fully-rich layout at the same
    // width, so real heights EQUAL cached ones - the handoff back to live
    // measurement (first user input or 2s) moves nothing
    get useCachedMeasurements() {
      return cacheGrace()
    },
    scrollToFn: (offset, options, instance) => {
      // one scroll write per measurement batch (see the resizeItem wrapper)
      const write = () => {
        // the row host grows reactively AFTER this write, and a prepend
        // anchors by scrolling past the host's OLD height: clamped by the
        // browser (a view that could not scroll stays at 0 while the core
        // believes it moved - a blank view). Grow the host first, as
        // opencode's virtualizer does
        if (host) host.style.height = `${instance.getTotalSize()}px`
        elementScroll(offset, options, instance)
      }
      if (batchDepth > 0) heldScroll = write
      else write()
    },
  })

  // keep the reader's anchor when a row above the viewport changes size (the
  // option is a Virtualizer field, not an option in this version). NEVER
  // compensate the row the user just toggled: its growth should extend
  // downward from its own trigger (the anchor the user cares about), not push
  // the trigger up out of view.
  // Rows the LAST data change added get the strict rule: compensate while
  // ANY part of them is still below the fold. A history page mounts its rows
  // at estimates and they keep growing as deferred content lands; the stock
  // first-measure rule pays only the first step, and the rest walked the row
  // under the reader up the page.
  let addedKeys = new Set<string>()
  createEffect(
    on(
      rowKeys,
      (next, prev) => {
        const before = prev ? new Set(prev) : undefined
        addedKeys = before ? new Set(next.filter((key) => !before.has(key))) : new Set()
      },
      { defer: true },
    ),
  )
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (item.key === getLastToggledRowKey()) return false
    const fold = (instance.scrollOffset ?? 0) + ((instance as any).scrollAdjustments ?? 0)
    const measurements = (instance as any).getMeasurements() as Array<{ key: unknown; start: number; end: number }>
    if (addedKeys.has(String(item.key))) {
      // Compensate while the row ends above the reader's REFERENCE row: the
      // first row this change did not add that reaches below the fold.
      // That is the fold itself - unless the fold sits above every older
      // row. A reader who reached the very top of the loaded content has
      // the title block's tail under the viewport top, and the landing
      // page then puts NEW rows across it (the first loaded turn's prompt
      // arrives with it). Judged against the fold alone those rows span it
      // and are left alone; their re-measure moved the row the reader was
      // on by up to a row's height.
      for (const row of measurements) {
        if (row.end > fold && !addedKeys.has(String(row.key))) return item.end <= row.start
      }
      return item.end <= fold
    }
    // the stock rule: a row's FIRST measurement above the fold start always
    // counts (an estimate above the reader is wrong by definition); a later
    // re-measure counts only when the row is entirely above the fold, and
    // never while scrolling up toward it
    const first = !(virtualizer as any).itemSizeCache.has(item.key)
    if (first) return item.start < fold
    // A page just landed, and its arrival re-spaced the old leading row at
    // its TOP: no longer the transcript's first row, the reference row (the
    // first row the page did not add) gains the new-assistant-message
    // padding. That growth belongs above the reader's content - compensate
    // it like any row above the fold, or everything under it slides down by
    // the padding on every page landing. Wherever the row sits: it is under
    // the fold when the reader was just below the top, further down when
    // they were at the very top
    if (addedKeys.size > 0 && item.start >= fold) {
      for (const row of measurements) {
        if (addedKeys.has(String(row.key))) continue
        return row.key === item.key
      }
    }
    return item.end <= fold && instance.scrollDirection !== "backward"
  }

  // Measurement arrives in bursts (a page mounts, a mass flip, a resize).
  // The stock core paid each row's scroll correction as its own scrollTop
  // write and its own layout pass; v2 batches instead: collect the sizes,
  // write them all, and hold ONE scroll correction for the end.
  const resizeItem = virtualizer.resizeItem
  let pendingSizes = new Map<number, { key: string; size: number }>()
  let batchScheduled = false
  // A snapshot's heights are true at the width they were MEASURED at, and
  // the viewport can be another width by save time: the desktop timeline
  // unmounts only after the window has gone narrow. Stamping that save with
  // the narrow width made the remount at the wide width reject its own
  // exact heights and follow the end instead of restoring.
  let measuredWidth = restored?.width ?? 0
  const snapshotWidth = () => measuredWidth || viewportWidth()
  virtualizer.resizeItem = (index: number, size: number) => {
    const key = String(virtualizer.options.getItemKey(index))
    if (((virtualizer as any).itemSizeCache.get(key) ?? virtualizer.options.estimateSize(index)) === size) {
      pendingSizes.delete(index)
      return
    }
    pendingSizes.set(index, { key, size })
    if (batchScheduled) return
    batchScheduled = true
    queueMicrotask(() => {
      batchScheduled = false
      if (!pendingSizes.size) return
      const sizes = [...pendingSizes]
      pendingSizes.clear()
      batchDepth++
      try {
        // one reactive update per batch: each resizeItem notifies, and
        // unbatched that re-ran the row-position effect for the whole
        // window once per row
        batch(() => {
          for (const [at, value] of sizes) {
            // the range may have moved under an entry while it waited
            if (String(virtualizer.options.getItemKey(at)) !== value.key) continue
            resizeItem(at, value.size)
            measuredWidth = viewportWidth()
            measuredFor(mountKey, measuredWidth).set(value.key, value.size)
          }
          // inside the batch, so whatever reacts to the new sizes reads
          // the corrected offset
          const write = heldScroll
          heldScroll = undefined
          write?.()
        })
      } finally {
        batchDepth--
      }
    })
  }

  // restore-path detachers (end-chase, row-assert) register here: they
  // arm inside a queueMicrotask, which has NO solid owner, so an
  // onCleanup there silently no-ops and the listeners leak on unmount
  const restoreCleanups: Array<() => void> = []
  // USER INPUT OWNS THE SCROLL. A programmatic jump arms the vendored
  // core's scrollState reconcile for up to 5s (it re-seeks its target on
  // every rAF while measurements shift — a reader who wheeled away after
  // a nav click gets pulled back to the clicked turn for seconds), a
  // seek landing retries through rAF, and a deep link settles on timers.
  // One token cancels them all at the first DIRECT input.
  let seekToken = 0
  // a deliberate jump (nav click, back-to-parent, hash) outranks the
  // snapshot restore: the restore's microtask arms AFTER the jump fires
  // (popstate: the remount queues the restore, then the jump consumes
  // the target), so it must stand down or it replays a stale offset over
  // the jump's landing
  let deliberateJumpAt = -1e9
  const userOwnsScroll = () => {
    // the core's reconcile reads scrollState first thing next frame: null
    // ends it without another write
    ;(virtualizer as any).scrollState = null
    seekToken++
    pendingSeek = undefined
  }
  // the snapshot grace's ender (assigned by the scroller ref); a mass flip
  // ends the grace before it re-measures
  let endGraceFn: (() => void) | undefined
  // while a flip's anchor glue owns the scroll position, live follow stands
  // down (the two would fight over the same frames)
  let glueUntil = 0
  onCleanup(() => {
    for (const fn of restoreCleanups) {
      try { fn() } catch {}
    }
    restoreCleanups.length = 0
  })

  // Cached-measurement handoff: the stock measureElement returns the CACHE
  // entry for any direct call while one exists, and the ResizeObserver
  // fires only on an actual height change. A row whose height changed
  // while measurement was frozen (snapshot grace: a tool saved expanded,
  // collapsed on reload) keeps the snapshot size forever. At grace end,
  // invalidate exactly the rows whose cache entry disagrees with the DOM:
  // matching entries survive untouched, so nothing estimates and nothing
  // jiggles.
  const convergeRow = (entry: RowEntry) => {
    const { el, inner } = entry
    if (!inner.isConnected || el.dataset.index === undefined) return
    const v = virtualizer as any
    const index = Number(el.dataset.index)
    if (!Number.isFinite(index)) return
    // STALE-INDEX GUARD: the index must still resolve to this row's key
    // (after an insertion it maps to a different item)
    if (virtualizer.options.getItemKey(index) !== el.dataset.rowKey) return
    const key = el.dataset.rowKey as string
    const cached = v.itemSizeCache.get(key) as number | undefined
    if (cached === undefined) {
      // no snapshot size for this row: it mounted under the grace without
      // one and the core answered from the estimate. Measure it live, or
      // it sits at its estimate - clipped - until it leaves the window
      // (a no-op while the grace still holds)
      if (!cacheGrace()) virtualizer.measureElement(inner)
      return
    }
    if (Math.abs(cached - inner.offsetHeight) <= 1) return
    v.itemSizeCache.delete(key)
    virtualizer.measureElement(inner)
  }

  // scroll to a user message's row by id — shared by the scrollTarget
  // prop (reactive jumps) and the onReady controls (imperative calls).
  // Long smooth jumps fall back to instant: tanstack animates scrollTop
  // over estimate-based offsets and measurement corrections mid-flight
  // stutter badly across thousands of pixels.
  // A deliberate jump outranks everything still steering the viewport: a
  // restore asserting its row, and an EARLIER seek whose page is still in
  // flight (it would land later and yank the reader back to a target they
  // left). Every jump path starts here, loaded target or not.
  const supersedeSteering = () => {
    seekToken++
    pendingSeek = undefined
    for (const cancel of restoreCleanups.splice(0)) {
      try { cancel() } catch {}
    }
  }

  /** The last row of the turn a prompt row starts: the row before the
   * next prompt, skipping the gap spacer that belongs to that next turn.
   * A row that is not a prompt is already a turn's row: it is its own end. */
  const turnEndIndex = (rows: Array<unknown>, idx: number): number => {
    if ((rows[idx] as any)?._tag !== "UserMessage") return idx
    let end = idx
    for (let i = idx + 1; i < rows.length; i++) {
      if ((rows[i] as any)?._tag === "UserMessage") break
      if (!String(TimelineRow.key(rows[i] as any)).startsWith("turn-gap:")) end = i
    }
    return end
  }

  /** Jump to a message. With `edge: "end"` the landing row is the LAST row
   * of the message's turn; `turnID` (the turn's prompt) is the fallback
   * when `id` names a message that owns no row of its own (grouped under
   * an earlier message, or a notice) - the turn is then found by its
   * prompt. An unloaded target arms a seek: one page lands on it. */
  const scrollToMessage = (id: string, behavior?: ScrollBehavior, force?: boolean, edge: "start" | "end" = "start", turnID?: string) => {
    const rows = projection.rows()
    let idx = rows.findIndex((row) => {
      const k = String((row as any)?._tag === "UserMessage" ? `user-message:${(row as any).userMessageID}` : "")
      return k === `user-message:${id}`
    })
    // the "end" edge of a message that is not a prompt: the last row of
    // that message is the landing row
    if (idx < 0 && edge === "end") {
      idx = rows.findLastIndex((row) => {
        const k = String(TimelineRow.key(row as any))
        return rowMessageID(k) === id && !k.startsWith("turn-gap:")
      })
    }
    // no row of its own (grouped, or a notice): the turn found by its prompt
    if (idx < 0 && edge === "end" && turnID) {
      idx = rows.findIndex((row) => (row as any)?._tag === "UserMessage" && (row as any).userMessageID === turnID)
    }
    if (idx < 0) {
      // a turn whose body is not loaded: page toward it; the jump lands
      // when its row arrives (see fetchOlder). A page that follows the
      // end (a subagent page) must stop following for this landing, or the
      // chase drags the reader to the end the moment the page's rows grow
      const unloaded = unloadedIds()
      const toward = unloaded.includes(id) ? id : turnID !== undefined && unloaded.includes(turnID) ? turnID : undefined
      if (toward !== undefined && props.loadOlder) {
        deliberateJumpAt = performance.now()
        supersedeSteering()
        setPinned(false)
        pendingSeek = { id: toward, turnID, behavior, force, edge, token: seekToken }
        runHistory({ type: "seek", needed: true })
      }
      return
    }
    if (!scrollElement) return
    deliberateJumpAt = performance.now()
    supersedeSteering()
    let how = behavior
    if (how === "smooth" && !force) {
      // Neighbor-aware smoothing: smooth is for adjacent-turn moves (j/k,
      // rail stepping) measured from the ACTIVE turn - the first visible
      // row is a half-cut row that can belong to the previous turn, which
      // made the same jump smooth in one direction and instant in the
      // other. A far jump (search hit, palette, rail click across the
      // session) animating past dozens of turns was the "smooth scroll is
      // broken" report - snap instead. `force` (the smooth-scroll "always"
      // setting) keeps smooth regardless.
      try {
        const rank = userTurnRank(idx)
        const hereRank = lastActive !== undefined ? userTurnRankOfId(lastActive) : userTurnRank(virtualizer.getVirtualItems()[0]?.index ?? 0)
        const offset = virtualizer.getOffsetForIndex?.(idx, "start")
        const far = offset != null && scrollElement && Math.abs(offset[0] - scrollElement.scrollTop) > scrollElement.clientHeight * 4
        if (far || Math.abs(rank - hereRank) > 1) how = "auto"
      } catch {}
    }
    // a deliberate jump announces its turn immediately - the scroll spy
    // only corrects after the scroll settles (it cannot see intermediate
    // turns during an instant jump)
    const target = rows[idx] as any
    if (target?._tag === "UserMessage" && props.onActiveMessageChange) props.onActiveMessageChange(target.userMessageID)
    // tanstack's own offset math (estimate-based); an instant landing is
    // then corrected to the row's real position (see convergeOnRow)
    const landIdx = edge === "end" ? turnEndIndex(rows, idx) : idx
    virtualizer.scrollToIndex(landIdx, { align: edge === "end" ? "end" : "start", behavior: how })
    if (how !== "smooth") convergeOnRow(String(TimelineRow.key(rows[landIdx] as any)), edge === "end" ? "end" : "start")
  }

  // which turn (0-based user-message rank) a row index belongs to
  const userTurnRank = (idx: number): number => {
    const rows = projection.rows()
    let rank = -1
    for (let i = 0; i <= Math.min(idx, rows.length - 1); i++) {
      if ((rows[i] as any)?._tag === "UserMessage") rank++
    }
    return rank
  }

  // the row index of a tool PART (the AssistantPart group carrying it).
  // A grouped row carries `refs` (plural); a single-part row carries
  // `ref` — the projection emits both shapes
  const partRowIndex = (partID: string) =>
    projection.rows().findIndex((row) => {
      if ((row as any)?._tag !== "AssistantPart") return false
      const g = (row as any).group
      if (Array.isArray(g?.refs)) return g.refs.some((r: any) => r.partID === partID)
      return g?.ref?.partID === partID
    })

  // back-to-parent: jump to the SPAWNING TASK CALL's row, not the turn's
  // prompt. Pages toward the message when its group is not loaded (the
  // seek lands the card, see fetchOlder). Instant by design - the reader
  // asked to come back to the card, not to watch the page glide
  const scrollToPart = (messageID: string, partID: string) => {
    const idx = partRowIndex(partID)
    if (idx < 0) {
      if (unloadedIds().includes(messageID) && props.loadOlder) {
        deliberateJumpAt = performance.now()
        supersedeSteering()
        // an end-following page must stop following for this landing too
        // (see scrollToMessage)
        setPinned(false)
        pendingSeek = { id: messageID, partID, token: seekToken }
        runHistory({ type: "seek", needed: true })
      }
      return
    }
    if (!scrollElement) return
    deliberateJumpAt = performance.now()
    supersedeSteering()
    landOnPart(idx, partID)
  }
  /** Land a part jump so the CARD is what the reader sees: the row can be
   * taller than the viewport (a long assistant group), and aligning the
   * row's top can leave the card far below - or out of view entirely.
   * The core's post-scrollToIndex reconcile holds the ROW while the
   * landing measurements settle; only then does the card adjustment take
   * over (clearing the reconcile, which would otherwise pull back to the
   * row top). Direct input cancels (the token). */
  const landOnPart = (idx: number, partID?: string) => {
    virtualizer.scrollToIndex(idx, { align: "start", behavior: "auto" })
    const row = projection.rows()[idx]
    const key = row ? TimelineRow.key(row as never) : undefined
    if (!key) return
    const token = seekToken
    const t0 = performance.now()
    let settled = false
    const adjust = () => {
      const el = scrollElement
      if (!el || settled || token !== seekToken) return
      const t = performance.now() - t0
      if (t >= 2100) return
      requestAnimationFrame(adjust)
      const rowEl = el.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`)
      // a grouped row carries SEVERAL task cards: the card whose part-id
      // list names the target part, else the first (a single-part row)
      let card: HTMLElement | null = null
      if (partID && rowEl) {
        const holders = [...rowEl.querySelectorAll<HTMLElement>("[data-timeline-part-ids]")]
        for (const h of holders) {
          const ids = (h.dataset.timelinePartIds ?? "").split(",")
          if (ids.includes(partID)) {
            card = h.querySelector<HTMLElement>('[data-component="task-tool-card"]')
            break
          }
        }
      }
      card ??= rowEl?.querySelector<HTMLElement>('[data-component="task-tool-card"]') ?? null
      // the first ~450ms belong to the core's reconcile (measurement
      // settling): an adjustment made against estimate geometry is wrong
      // the moment the real heights land
      if (!card || t < 450) return
      const delta = card.getBoundingClientRect().top - el.getBoundingClientRect().top - 80
      if (Math.abs(delta) > 24) {
        ;(virtualizer as any).scrollState = null
        el.scrollTop += delta
      } else if (t > 900) settled = true
    }
    requestAnimationFrame(adjust)
  }

  // the rank of a user-message id (its position among the turns)
  const userTurnRankOfId = (id: string): number => {
    const rows = projection.rows()
    let rank = -1
    for (const row of rows as any[]) {
      if (row?._tag !== "UserMessage") continue
      rank++
      if (row.userMessageID === id) break
    }
    return rank
  }

  // continuous-mode fast-skip: jump to a user message row (or a tool
  // part's row, for back-to-parent). Consumed by NONCE: the effect also
  // runs when rows materialize (a history page landing re-ran the old
  // effect through scrollToMessage's rows() read and re-issued the LAST
  // jump, yanking a reader who had scrolled away back to the nav-clicked
  // turn). A target set while no timeline was mounted (back-to-parent
  // navigates, THEN the parent timeline mounts) still lands: the nonce
  // is consumed here, not by signal timing
  createEffect(() => {
    const target = props.scrollTarget
    if (!target) return
    if (consumedJumps.has(target.nonce)) return
    consumedJumps.add(target.nonce)
    while (consumedJumps.size > 64) {
      const first = consumedJumps.values().next().value as number | undefined
      if (first === undefined) break
      consumedJumps.delete(first)
    }
    untrack(() => {
      if (target.partID) scrollToPart(target.id, target.partID)
      else scrollToMessage(target.id, target.behavior, target.force, target.edge ?? "start", target.turn)
    })
  })

  // A mass disclosure flip (settings.ts) changes the height of EVERY tool
  // and reasoning row, and only the window is mounted: rows outside it
  // would remount at their pre-flip size. Forget the measured heights with
  // the flip - they re-measure as rows mount, and the stock first-measure
  // rule keeps unmeasured rows above the reader from moving them.
  const onFlip = () => {
    // the flip invalidates every snapshot height: end the measurement
    // grace now, or the re-measure below answers from the emptied cache
    // and the mounted rows stay at their estimates
    endGraceFn?.()
    // capture the reader's anchor BEFORE the flip reflows everything: rows
    // above the viewport fall back to estimates at once, so the anchor row
    // is put back under the reader in the same frame
    const anchor = visualTopRow(true)
    glueUntil = performance.now() + 2700
    const anchorIndex = anchor.index !== undefined && Number.isFinite(anchor.index) ? anchor.index : undefined
    const anchorKey = anchor.key
    // the row keeps ITS offset, not the viewport top: aligning a partly
    // scrolled row nudged the reader by up to a row on every flip
    const anchorDelta = anchor.delta
    requestAnimationFrame(() => {
      if (!rowEls.size) return
      dropMeasured(mountKey)
      virtualizer.measure()
      // measure() reset every size to an estimate, and the observer will
      // not re-fire for a mounted row whose content height did not change
      // with the flip: read the mounted rows again directly (unmounted
      // ones stay estimated and measure on return)
      queueMicrotask(() => {
        for (const entry of rowEls.values()) virtualizer.measureElement(entry.inner)
      })
      if (anchorIndex === undefined || !anchorKey) return
      let cancelled = false
      const onWheel = () => { cancelled = true }
      const onPointer = () => { cancelled = true }
      const onKey = () => { cancelled = true }
      window.addEventListener("wheel", onWheel, { passive: true })
      window.addEventListener("pointerdown", onPointer, { passive: true })
      window.addEventListener("keydown", onKey, { passive: true })
      // GLUE, not a late pin: re-pinning after the cascade shows the
      // reader a drift-then-snap. Hold the anchor row at the viewport
      // top every frame through the whole reflow instead - the position
      // never visibly moves. scrollToIndex is only a bootstrap for an
      // anchor that lost its element (estimate sums alone land wrong)
      const t0 = performance.now()
      let bootstrapped = false
      const detach = () => {
        window.removeEventListener("wheel", onWheel)
        window.removeEventListener("pointerdown", onPointer)
        window.removeEventListener("keydown", onKey)
      }
      const glue = () => {
        if (cancelled) {
          detach()
          return
        }
        const el = rowEls.get(anchorKey!)?.el
        if (el && el.isConnected && scrollElement) {
          const delta = el.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top - anchorDelta
          if (Math.abs(delta) > 1) scrollElement.scrollTop += delta
        } else if (!bootstrapped && performance.now() - t0 > 250 && scrollElement) {
          bootstrapped = true
          virtualizer.scrollToIndex(anchorIndex, { behavior: "auto", align: "start" })
        }
        if (performance.now() - t0 < 2600) requestAnimationFrame(glue)
        else detach()
      }
      requestAnimationFrame(glue)
    })
  }
  window.addEventListener("osh-flip", onFlip)
  onCleanup(() => window.removeEventListener("osh-flip", onFlip))

  // imperative controls for the parent (focus mode, hotkeys, rail)
  onMount(() => {
    props.onReady?.({ scrollToMessage: (id, edge) => scrollToMessage(id, undefined, false, edge), loadAll: loadAllHistory })
    // in the frame AFTER the one that paints the first content (see
    // renderWindow): a callback of this frame's own would still run before
    // that paint
    requestAnimationFrame(() => requestAnimationFrame(() => setWindowOpen(true)))
    const el = scrollElement
    if (!el) return
    // the offset is seeded at creation (initialOffset) and every scroll
    // event reaches the virtualizer's own listener from here on. One sync
    // covers the only writer that can precede both: the browser restoring
    // a scroll position of its own before this component existed
    const v = virtualizer as any
    if (el.scrollTop > 0 && v.scrollOffset !== Number.MAX_SAFE_INTEGER && Math.abs((v.scrollOffset ?? 0) - el.scrollTop) > 0.5) {
      v.scrollOffset = el.scrollTop
      v.maybeNotify?.()
    }
    // scrollMargin is the real distance between the scroller's top and the
    // first row. The title block rewraps (fonts, width) and the history
    // banner comes and goes, so it is observed, not assumed
    let lastInset: number | undefined
    const syncInset = () => {
      const next = host && el.contains(host) ? host.offsetTop : 0
      // the first observation only initializes: the rows sit relative to
      // the host either way, so nothing moves when the margin first becomes
      // known - compensating it shifted a restored reader down by the
      // header height
      const delta = lastInset === undefined ? 0 : next - lastInset
      lastInset = next
      setTopInset(next)
      // An inset change moves the host (normal flow) AND every row's
      // scroll coordinate (the core's measurements start at the margin).
      // Refresh the core's items for the new margin at once, so row tops
      // re-render in the same task (top = start - margin stays equal), and
      // carry the reader by the delta: the row under their eyes keeps its
      // place. Done synchronously and in this order - a microtask scroll
      // write raced the core's own writes and lost.
      if (Math.abs(delta) > 0.5) {
        ;(virtualizer as any).maybeNotify?.()
        if (el.scrollTop > 0) {
          el.scrollTop += delta
          // the core's own scroll writes are ABSOLUTE, computed from its
          // tracked offset: a correction queued in the same frame (rows
          // measuring in after a page landing) would otherwise write the
          // pre-compensation offset back and undo this
          const v = virtualizer as any
          if (v.scrollOffset !== Number.MAX_SAFE_INTEGER) {
            v.scrollOffset = el.scrollTop
            v.maybeNotify?.()
          }
        }
      }
    }
    const insetObserver = new ResizeObserver(syncInset)
    const watchAbove = () => {
      insetObserver.disconnect()
      insetObserver.observe(el)
      for (let node = host?.previousElementSibling; node; node = node.previousElementSibling) insetObserver.observe(node)
      syncInset()
    }
    const childWatcher = new MutationObserver(watchAbove)
    childWatcher.observe(el, { childList: true })
    watchAbove()
    // userOwnsScroll fires on every direct input on the transcript: the
    // listeners live for the component's lifetime (cancelling a seek is
    // cheap; seeking without them was the yank)
    el.addEventListener("wheel", userOwnsScroll, { passive: true })
    el.addEventListener("pointerdown", userOwnsScroll, { passive: true })
    el.addEventListener("touchstart", userOwnsScroll, { passive: true })
    const ownsKey = (e: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) userOwnsScroll()
    }
    window.addEventListener("keydown", ownsKey)
    onCleanup(() => {
      insetObserver.disconnect()
      childWatcher.disconnect()
      el.removeEventListener("wheel", userOwnsScroll)
      el.removeEventListener("pointerdown", userOwnsScroll)
      el.removeEventListener("touchstart", userOwnsScroll)
      window.removeEventListener("keydown", ownsKey)
    })
  })

  // ---- deep links (see src/deep-link.ts) --------------------------------
  // A row's projection key is the anchor. Jumping scrolls the row into view,
  // opens a collapsed row, and flashes it so the target is unmistakable.
  const jumpToRowKey = (key: string): boolean => {
    const rows = projection.rows()
    const idx = rows.findIndex((row) => TimelineRow.key(row as never) === key)
    if (idx < 0 || !scrollElement) {
      // a link into history that is indexed but not loaded (a copied row
      // link to an older page): page toward its message and land on the
      // row when it arrives, the way a nav jump to an unloaded turn does.
      // Answered as handled: the seek owns the landing from here, and
      // re-arming it on every refold would supersede its own page
      const msg = rowMessageID(key)
      if (scrollElement && msg && unloadedIds().includes(msg) && props.loadOlder) {
        deliberateJumpAt = performance.now()
        supersedeSteering()
        pendingSeek = { id: msg, restoreKey: key, restoreDelta: 0, token: seekToken, behavior: "auto", force: true }
        runHistory({ type: "seek", needed: true })
        return true
      }
      // nothing to act on (a stale link): steering stays untouched - this
      // runs again on every refold while the hash stays unresolved
      return false
    }
    deliberateJumpAt = performance.now()
    supersedeSteering()
    const offset = virtualizer.getOffsetForIndex?.(idx, "start")
    if (offset) scrollElement.scrollTop = offset[0]
    // Measurement settles after the first paint (rows below/above were
    // estimates), which can shift the target. Re-assert the position from
    // the MEASURED offset a few times until it holds — unless the reader
    // scrolls (the token cancels the chain with everything else).
    const token = seekToken
    const settle = (n: number) => {
      setTimeout(() => {
        if (!scrollElement || token !== seekToken) return
        const next = virtualizer.getOffsetForIndex?.(idx, "start")
        if (next && Math.abs(next[0] - scrollElement.scrollTop) > 4) scrollElement.scrollTop = next[0]
        if (n > 0) settle(n - 1)
      }, 220)
    }
    settle(4)
    // the row mounts a few frames after the scroll (tanstack re-windows),
    // so retry the reveal until it exists
    let tries = 0
    const reveal = () => {
      const el = host?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`)
      if (!el && tries++ < 20) {
        requestAnimationFrame(reveal)
        return
      }
      if (!el) return
      // a collapsed row would hide the very content the link promises -
      // open it when the row owns a disclosure trigger
      const trigger = el.querySelector<HTMLElement>('button[data-slot="collapsible-trigger"]')
      if (trigger && trigger.getAttribute("aria-expanded") === "false") trigger.click()
      el.classList.add("osh-deep-flash")
      setTimeout(() => el.classList.remove("osh-deep-flash"), 3600)
    }
    requestAnimationFrame(reveal)
    return true
  }

  let deepHash = ""
  createEffect(() => {
    // re-run when rows materialize (data arrival) and on hash changes.
    // Once per page load per hash: a widen remount (narrow -> desktop
    // unmounts this component) re-runs the effect, and re-jumping would
    // snap a reader who scrolled away back to the link target; a real
    // navigation or reload (fresh module state) jumps again
    const rows = projection.rows()
    const key = rowKeyFromHash(location.hash)
    if (!key || rows.length === 0) return
    if (deepHash === location.hash) return
    if (consumedDeepLinks.has(mountKey + location.hash)) {
      deepHash = location.hash
      return
    }
    if (jumpToRowKey(key)) {
      deepHash = location.hash
      consumedDeepLinks.add(mountKey + location.hash)
    }
  })
  onMount(() => {
    const onHash = () => {
      deepHash = ""
      const key = rowKeyFromHash(location.hash)
      if (key) jumpToRowKey(key)
    }
    window.addEventListener("hashchange", onHash)
    onCleanup(() => window.removeEventListener("hashchange", onHash))
  })

  // deep-link affordance: ctrl+click a message copies its link. No floating
  // button: a fixed chip pinned to the scroller edge flickers between
  // clickable and not while the pointer crosses it, and it covers content.
  // Holding Ctrl outlines message bodies so it is findable. Ctrl+click a
  // MESSAGE copies a link to where it starts: rows are finer than messages
  // (an assistant message is many part rows) and gap/spacer rows carry no
  // content, so both the outline and the copy resolve through the message's
  // first content row.
  const messageStartKey = (row: HTMLElement): string | undefined => {
    const key = row.dataset.rowKey ?? ""
    if (!key || !row.innerText.trim()) return undefined
    const marker = row.querySelector("[data-message-id]")?.getAttribute("data-message-id")
    const id = marker ?? key.match(/msg_[A-Za-z0-9]+/)?.[0]
    if (!id) return undefined
    if (key.startsWith("user-message:")) return key
    const host = row.closest("[data-transcript-content]") ?? document
    const first = [...host.querySelectorAll<HTMLElement>("[data-row-key]")].find(
      (el) => (el.dataset.rowKey ?? "").includes(id) && el.innerText.trim(),
    )
    return first?.dataset.rowKey
  }
  const onLinkClick = (event: MouseEvent) => {
    if (!event.ctrlKey) return
    const row = (event.target as Element | null)?.closest<HTMLElement>("[data-row-key]")
    if (!row) return
    const key = messageStartKey(row)
    if (!key) return
    event.preventDefault()
    event.stopPropagation()
    void copyRowLink(key)
  }
  // reveal the gesture: while Ctrl is held, one box per MESSAGE marks the
  // link targets. Rows are absolutely positioned by the virtualizer, so a
  // message's parts cannot share a CSS box; the boxes are computed from the
  // rendered rows and repainted on scroll.
  const [linkBoxes, setLinkBoxes] = createSignal<Array<{ id: string; top: number; height: number }>>([])
  const refreshLinkBoxes = () => {
    const sc = scrollElement
    if (!sc || !document.documentElement.hasAttribute("data-osh-linkmode")) return
    const base = sc.getBoundingClientRect()
    const groups = new Map<string, { top: number; bottom: number }>()
    for (const row of sc.querySelectorAll<HTMLElement>("[data-row-key]")) {
      const key = row.dataset.rowKey ?? ""
      if (!key.startsWith("user-message:") && !key.startsWith("assistant-part:")) continue
      if (!row.innerText.trim()) continue
      const id = key.match(/msg_[A-Za-z0-9]+/)?.[0]
      if (!id) continue
      const r = row.getBoundingClientRect()
      const top = r.top - base.top + sc.scrollTop
      const bottom = r.bottom - base.top + sc.scrollTop
      const g = groups.get(id)
      if (!g) groups.set(id, { top, bottom })
      else {
        g.top = Math.min(g.top, top)
        g.bottom = Math.max(g.bottom, bottom)
      }
    }
    setLinkBoxes([...groups].map(([id, g]) => ({ id, top: Math.round(g.top), height: Math.round(g.bottom - g.top) })))
  }
  onMount(() => {
    const root = document.documentElement
    const down = (e: KeyboardEvent) => {
      if (e.key !== "Control") return
      root.setAttribute("data-osh-linkmode", "")
      requestAnimationFrame(refreshLinkBoxes)
    }
    const up = (e: KeyboardEvent) => {
      if (e.key !== "Control") return
      root.removeAttribute("data-osh-linkmode")
      setLinkBoxes([])
    }
    const blur = () => {
      root.removeAttribute("data-osh-linkmode")
      setLinkBoxes([])
    }
    window.addEventListener("keydown", down)
    window.addEventListener("keyup", up)
    window.addEventListener("blur", blur)
    onCleanup(() => {
      window.removeEventListener("keydown", down)
      window.removeEventListener("keyup", up)
      window.removeEventListener("blur", blur)
      blur()
    })
  })
  // pin state: at end → pinned (follows new content); nudge up → unpinned
  let anchorFrame = 0
  const onScroll = () => {
    const el = scrollElement
    if (!el) return
    // keep the virtualizer's tracked offset equal to the REAL scrollTop:
    // its own scroll listener can die across hidden phases, and a stale
    // offset freezes the rendered range to the wrong window
    const v = virtualizer as any
    if (v.scrollOffset != null && Math.abs((v.scrollOffset as number) - el.scrollTop) > 0.5) {
      v.scrollOffset = el.scrollTop
      v.maybeNotify?.()
    }
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= END_EPSILON
    if (atEnd !== pinned()) setPinned(atEnd)
    setScrollTick((n) => n + 1)
    // keep the unmount anchor current: the debounced save never fires
    // during a continuous gesture (trackpad inertia outlasts its 200ms),
    // and the unmount save pairs the CURRENT offset with whatever row was
    // cached last - a stale row there pulled the reader back on return.
    // One sweep per frame at most: scroll events arrive several per frame
    // and the sweep reads every mounted row's rect
    if (!anchorFrame) {
      anchorFrame = requestAnimationFrame(() => {
        anchorFrame = 0
        const now = visualTopAnchor()
        if (now.key) lastAnchor = now
      })
    }
    saveSnapshot()
  }

  // debounced snapshot of measured rows + offset (restores exact layout)
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  // last anchor captured while rows were alive: solid runs cleanups LIFO,
  // so the row-dispose cleanup (registered later) runs BEFORE the unmount
  // save below and visualTopAnchor() would find no rows - cache the anchor
  // on every save and reuse it at unmount
  let lastAnchor: { key?: string; delta: number } = { delta: 0 }
  const anchorPayload = () => {
    const a = visualTopAnchor()
    if (a.key) lastAnchor = a
    const topMsgID = lastAnchor.key ? rowMessageID(lastAnchor.key) : undefined
    return {
      ...(lastAnchor.key ? { topKey: lastAnchor.key, topDelta: lastAnchor.delta } : {}),
      // the paging-aware restore target: the message the anchor row
      // belongs to, seekable through the session index
      ...(topMsgID ? { topMsgID } : {}),
      // the loaded-set identity: with a changed set above, the offset is
      // untrustworthy and the restore lands by row instead
      firstKey: rowKeys()[0],
    }
  }
  const saveSnapshot = () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      const el = scrollElement
      if (!el) return
      writeSnapshot(mountKey, {
        items: virtualizer.takeSnapshot() as Snapshot["items"],
        offset: el.scrollTop,
        width: snapshotWidth(),
        // a bottom-clamped offset carries clamp error into the anchor
        // delta (the "lands a bit below" reload residue); at-end restores
        // pin to the end instead of asserting a row. Tolerance is loose:
        // the clamp can land while content is mid-measure, leaving the
        // saved position a few dozen px above the then-current end
        atEnd: el.scrollHeight - el.scrollTop - el.clientHeight <= 48,
        ...anchorPayload(),
      })
    }, 200)
  }

  // width changes need NO manual heal here: rows keep natural heights and
  // tanstack's per-row ResizeObserver re-measures each one as its content
  // re-wraps (probed: layout is coherent immediately after resize). The
  // one thing rows cannot heal is a REMOUNT replaying heights measured at
  // another width - that is what the snapshot width-gate above prevents.
  // A manual clear+measure here actively broke the layout: it reset the
  // already-corrected per-row measurements back to estimates, which read
  // as gapped/overlapping rows until the next scroll-settle sweep
  // re-measured them.

  // follow new content while pinned, but never on the first run when a
  // restored offset exists (that would snap a returning reader to the end)
  let lastCount = 0
  let lastTotal = 0
  createEffect(() => {
    const count = rowKeys().length
    // growth counts, not only additions: a streaming row grows in place
    // (no new row), and a count-only trigger left a pinned reader at the
    // row's top while the new tokens ran off-screen, then jumped
    const total = virtualizer.getTotalSize()
    const grew = count > lastCount || total > lastTotal
    const first = lastCount === 0
    lastCount = count
    lastTotal = total
    if (first && restored) return
    if (props.followLive === false) return
    if (performance.now() < glueUntil) return
    // a toggle is the reader acting on a row, not new content: its growth
    // extends downward from the trigger (the predicate's own exception)
    if (getLastToggledRowKey()) return
    if (!grew || !pinned() || count === 0 || !scrollElement) return
    queueMicrotask(() => {
      const el = scrollElement
      if (el && pinned()) el.scrollTop = el.scrollHeight
    })
  })

  // ---- older history (paged shares) --------------------------------------
  // The reader never sees a page: older rows stream in above the viewport
  // while the row under their eyes stays put. Triggers: a view too short
  // to scroll (fill), scroll near the top, a jump toward an unloaded turn.
  let history = createHistoryState()
  const [historyLoading, setHistoryLoading] = createSignal(false)
  let pendingSeek: { id: string; turnID?: string; behavior?: ScrollBehavior; force?: boolean; restoreKey?: string; restoreDelta?: number; partID?: string; edge?: "start" | "end"; token: number } | undefined
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined
  const unloadedIds = () => (props.unloaded ? props.unloaded() : [])
  // The banner sits IN THE FLOW above the rows, so removing it changes the
  // scroll margin. It goes away in the same flush as the last page's rows,
  // whose anchor write already lands on the new inset: hiding it right
  // then made the inset observer compensate a second time and shifted the
  // reader down by the banner's height. Hide it two frames later, as the
  // plain inset change that observer is written for.
  const [bannerShown, setBannerShown] = createSignal(false)
  let bannerShownGen = 0
  createEffect(() => {
    const gen = ++bannerShownGen
    if (props.unloaded && unloadedIds().length > 0) {
      setBannerShown(true)
      return
    }
    // the generation check does what cancelling the outer frame could not:
    // a hide scheduled before a NEW page came due must not fire under it
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (gen === bannerShownGen) setBannerShown(false)
    }))
  })
  const runHistory = (event: HistoryEvent) => {
    const t = transition(history, event)
    history = t.state
    setHistoryLoading(history.status === "loading")
    for (const fx of t.effects) {
      if (fx.type === "cooldown.start") {
        if (cooldownTimer) clearTimeout(cooldownTimer)
        cooldownTimer = setTimeout(() => {
          runHistory({ type: "cooldown.settled" })
          // a seek that arrived during the failed load (or replaced the
          // failed one) could not be heard over the cooldown: ask again
          if (pendingSeek && history.status !== "loading") runHistory({ type: "seek", needed: true })
        }, HISTORY_COOLDOWN_MS)
        continue
      }
      void fetchOlder(fx.reason)
    }
  }
  const probeHistory = () => {
    const el = scrollElement
    if (!el) return
    runHistory({ type: "probe", unloaded: unloadedIds().length, overflow: el.scrollHeight > el.clientHeight + HISTORY_TOP_PX })
  }
  // The machine starts ONCE per mount (this component is keyed per
  // session, so a session switch is a fresh mount): resetting per page
  // landing zeroed the fill counter every time, so a fill pass never
  // reached FILL_PAGE_LIMIT and a short view paged in the whole history.
  // A pending restore-seek (the snapshot restore) drives the first load
  // instead of the fill probe, and the reader is detached from the end
  // while it waits for its page.
  if (restoreMode === "seek" && widthOk?.topMsgID) {
    pendingSeek = { id: widthOk.topMsgID, restoreKey: widthOk.topKey, restoreDelta: widthOk.topDelta, token: seekToken }
    setPinned(false)
  }
  /** Glue the view to the end through the measurement cascade that follows
   * an end restore (the chase is idempotent while scrollHeight is stable).
   * ANY direct input cancels it - a wheel-only cancel let touch swipes,
   * scrollbar drags and arrow keys get yanked back to the bottom on the
   * next timer tick. Independent of follow-live: this restores a saved
   * position, it does not follow new content. */
  const chaseEnd = (el: HTMLElement) => {
    const chase = () => {
      try {
        el.scrollTop = el.scrollHeight
        ;(virtualizer as any).scrollOffset = el.scrollTop
        ;(virtualizer as any).maybeNotify?.()
      } catch {}
      // each write lands at the end by construction; a scroll event between
      // two of them found the view short of it and unpinned the reader,
      // which left live follow off once the chase was over
      if (el.scrollHeight - el.scrollTop - el.clientHeight <= END_EPSILON) setPinned(true)
    }
    chase()
    const timers = [600, 1400, 2600, 4200].map((ms) => setTimeout(chase, ms))
    const cancel = () => {
      for (const t of timers) clearTimeout(t)
      el.removeEventListener("wheel", cancel)
      el.removeEventListener("touchstart", cancel)
      el.removeEventListener("pointerdown", cancel)
      window.removeEventListener("keydown", keyCancel)
    }
    const keyCancel = (e: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) cancel()
    }
    el.addEventListener("wheel", cancel, { passive: true })
    el.addEventListener("touchstart", cancel, { passive: true })
    el.addEventListener("pointerdown", cancel, { passive: true })
    window.addEventListener("keydown", keyCancel)
    restoreCleanups.push(cancel)
  }
  if (deferredRestore) {
    // mounted before the first data: decide once the rows exist (see the
    // restoreMode note). The anchor is either unloaded (one targeted page
    // lands on it, as a mount-time seek would) or loaded (it lands by
    // identity); an at-end save pins to the end explicitly - a start-
    // anchored or non-following mount would otherwise sit at the top
    createEffect(
      on(
        rowKeys,
        (keys) => {
          if (!keys.length || !widthOk || restoreDecided) return
          restoreDecided = true
          const msg = widthOk.topMsgID
          const atEnd = !!widthOk.atEnd
          if (!atEnd && msg && (props.unloaded ? props.unloaded() : []).includes(msg)) {
            pendingSeek = { id: msg, restoreKey: widthOk.topKey, restoreDelta: widthOk.topDelta, token: seekToken }
            setPinned(false)
          } else if (!atEnd && widthOk.topKey) {
            queueMicrotask(() => restoreWhenReady(widthOk.topKey!, widthOk.topDelta ?? 0, 4200))
          } else if (atEnd) {
            setPinned(true)
            queueMicrotask(() => {
              if (scrollElement) chaseEnd(scrollElement)
            })
          }
          queueMicrotask(() => {
            history = { status: "idle", filled: 0 }
            if (pendingSeek) runHistory({ type: "seek", needed: true })
            else probeHistory()
          })
        },
        { defer: true },
      ),
    )
  } else {
    queueMicrotask(() => {
      history = { status: "idle", filled: 0 }
      if (pendingSeek) runHistory({ type: "seek", needed: true })
      else probeHistory()
    })
  }
  // a seek lands on the turn the reader asked for once its row exists;
  // scrollToIndex keeps reconciling its target while the jumped rows mount
  // and measure, so the prompt lands (and stays) at the viewport top. The
  // token cancels the landing the moment the reader takes the scroll back.
  // The token is the one ARMED WITH THE SEEK, not the one live at landing
  // time: input during the network await must kill the landing too (the
  // landing helpers run after the await).
  const seekWhenReady = (id: string, armed = seekToken, edge: "start" | "end" = "start", turnID?: string) => {
    const token = armed
    let tries = 0
    const attempt = () => {
      if (token !== seekToken) return
      const rows = projection.rows()
      let idx = rows.findIndex((row) => (row as any)?._tag === "UserMessage" && (row as any).userMessageID === id)
      if (idx < 0 && edge === "end") {
        idx = rows.findLastIndex((row) => {
          const k = String(TimelineRow.key(row as any))
          return rowMessageID(k) === id && !k.startsWith("turn-gap:")
        })
      }
      if (idx < 0 && edge === "end" && turnID) {
        idx = rows.findIndex((row) => (row as any)?._tag === "UserMessage" && (row as any).userMessageID === turnID)
      }
      if (idx < 0) {
        if (++tries < 120) requestAnimationFrame(attempt)
        return
      }
      const landIdx = edge === "end" ? turnEndIndex(rows, idx) : idx
      virtualizer.scrollToIndex(landIdx, { align: edge === "end" ? "end" : "start", behavior: "auto" })
      convergeOnRow(String(TimelineRow.key(rows[landIdx] as any)), edge === "end" ? "end" : "start", token)
    }
    requestAnimationFrame(attempt)
  }
  // a PART seek (back-to-parent) lands once the task call's row exists
  const partWhenReady = (partID: string, armed = seekToken) => {
    const token = armed
    let tries = 0
    const attempt = () => {
      if (token !== seekToken) return
      const idx = partRowIndex(partID)
      if (idx < 0) {
        if (++tries < 120) requestAnimationFrame(attempt)
        return
      }
      landOnPart(idx, partID)
    }
    requestAnimationFrame(attempt)
  }
  // a RESTORE seek lands on the saved ROW (any shape, not only prompts):
  // the offset write is direct (scrollToIndex would arm the core's
  // 5-second reconcile and fight the row assert), the row top lands at
  // the saved delta from the viewport top, and holdRow carries it through
  // the measurement cascade
  const restoreWhenReady = (key: string, delta: number, holdMs = 2600, armed = seekToken) => {
    const token = armed
    let tries = 0
    const attempt = () => {
      if (token !== seekToken || !scrollElement) return
      const idx = projection.rows().findIndex((row) => TimelineRow.key(row as never) === key)
      if (idx < 0) {
        if (++tries < 120) requestAnimationFrame(attempt)
        return
      }
      const offset = virtualizer.getOffsetForIndex?.(idx, "start")
      if (offset) scrollElement.scrollTop = offset[0] - delta
      holdRow(key, delta, holdMs)
    }
    requestAnimationFrame(attempt)
  }
  /** Hold a row at `delta` from the viewport top through the measurement
   * cascade that follows a landing or a restore: saved heights can
   * disagree with the live DOM (estimate-poisoned slots), and asserting
   * the ROW — never an offset — survives refolds. Bounded; any direct
   * input detaches it. */
  const holdRow = (key: string, delta: number, ms: number) => {
    const el = scrollElement
    if (!el) return
    let cancelled = false
    const detach = () => {
      cancelled = true
      el.removeEventListener("wheel", onIn)
      el.removeEventListener("touchstart", onIn)
      el.removeEventListener("pointerdown", onIn)
      window.removeEventListener("keydown", keyCancel)
      // a hold that ended has no steering left to cancel: leave the cancel
      // list, which otherwise keeps one dead closure per hold (a resize
      // burst opens one each)
      const at = restoreCleanups.indexOf(detach)
      if (at >= 0) restoreCleanups.splice(at, 1)
    }
    const onIn = () => detach()
    const keyCancel = (e: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) detach()
    }
    el.addEventListener("wheel", onIn, { passive: true })
    el.addEventListener("touchstart", onIn, { passive: true })
    el.addEventListener("pointerdown", onIn, { passive: true })
    window.addEventListener("keydown", keyCancel)
    const t0 = performance.now()
    const assertRow = () => {
      if (cancelled) return
      // a deliberate jump that landed AFTER this hold armed (back-to-parent
      // through a remount) owns the position: the hold was re-pinning the
      // row the reader left, 400px from the card they asked for
      if (deliberateJumpAt > t0) {
        detach()
        return
      }
      // a row outside the mounted window has no element to assert; the
      // loop simply waits for it to mount (the virtualizer brings it in
      // as the offset bootstrap lands) or gives up at the window's end
      const entry = rowEls.get(key)
      if (entry?.el?.isConnected) {
        const d = entry.el.getBoundingClientRect().top - (el.getBoundingClientRect().top + delta)
        if (Math.abs(d) > 1) el.scrollTop += d
      }
      if (performance.now() - t0 < ms) requestAnimationFrame(assertRow)
      else detach()
    }
    requestAnimationFrame(assertRow)
    restoreCleanups.push(detach)
  }
  /** Land a jump on its row exactly. `scrollToIndex` works from ESTIMATES
   * for rows that were never mounted; on a long session that lands far
   * from the target (a 56-message subagent: 4,462px past its content, in
   * blank space). Once the target is mounted its real position is the
   * truth: correct the scroll by it and hold the row through the cascade.
   * Until then, the mounted row nearest the target carries the estimates'
   * error where it sits: step by that and look again. Bounded; direct input
   * (the token) ends it. */
  const convergeOnRow = (key: string, align: "start" | "end", armed = seekToken) => {
    const el = scrollElement
    if (!el) return
    let tries = 0
    const step = () => {
      if (armed !== seekToken || !el.isConnected) return
      const target = rowEls.get(key)
      if (target?.el?.isConnected) {
        const r = target.el.getBoundingClientRect()
        const want = align === "end" ? el.clientHeight - r.height : 0
        const d = r.top - el.getBoundingClientRect().top - want
        // the core's own post-jump reconcile re-targets the ESTIMATED
        // offset every frame; it would pull the view back into the blank
        const core = virtualizer as any
        if (Math.abs(d) > 1) {
          core.scrollState = null
          el.scrollTop += d
          core.scrollOffset = el.scrollTop
          core.maybeNotify?.()
        }
        // a long report keeps growing while its markdown parses: hold the
        // row until it has settled (any direct input lets go at once)
        holdRow(key, want, 6000)
        return
      }
      if (++tries > 40) return
      let best: { err: number; dist: number } | undefined
      const targetIdx = rowKeys().indexOf(key)
      const hostTop = host?.getBoundingClientRect().top ?? 0
      for (const [k, entry] of rowEls) {
        if (!entry.el.isConnected) continue
        const idx = Number(entry.el.dataset.index)
        const dist = Math.abs(idx - targetIdx)
        if (best && dist >= best.dist) continue
        const err = entry.el.getBoundingClientRect().top - hostTop - (parseFloat(entry.el.style.top) || 0)
        best = { err, dist }
      }
      // the nearest mounted row sits on the window's edge toward the
      // target; its error moves the window that much closer
      if (best && Math.abs(best.err) > 2) el.scrollTop += best.err
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }
  // RESIZE ANCHOR: a viewport re-wrap re-measures only the mounted rows
  // above the fold, and the core's size-change rule declines the
  // correction while the last scroll direction is backward - so the row
  // under the reader crept to a neighbour on every resize. Capture the
  // visual top row when the resize burst starts and hold it once the
  // burst settles (the same glue a disclosure flip uses - never
  // virtualizer.measure(), which resets every row to an estimate).
  let resizeAnchor: { key: string; delta: number } | undefined
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  const onResize = () => {
    if (!scrollElement) return
    if (!resizeAnchor) {
      const a = visualTopAnchor()
      if (a.key !== undefined) resizeAnchor = { key: a.key, delta: a.delta }
    }
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined
      const a = resizeAnchor
      resizeAnchor = undefined
      if (a && scrollElement) holdRow(a.key, a.delta, 700)
    }, 160)
  }
  window.addEventListener("resize", onResize, { passive: true })
  onCleanup(() => {
    if (resizeTimer) clearTimeout(resizeTimer)
    window.removeEventListener("resize", onResize)
  })
  // Nothing here restores or chooses a position. Rows arriving above the
  // viewport are anchored by the core (the vendored patch): the row at the
  // viewport top stays there, the older page appears above it, and the next
  // scroll up reads it. That holds at the very top too - the reader's first
  // row stays under their eyes instead of being thrown to the far end of
  // the page they asked for.
  const fetchOlder = async (_reason: "fill" | "top" | "seek" | "prefetch") => {
    if (!props.loadOlder) return
    const oldestBefore = rowKeys()[0]
    const seek = pendingSeek
    // a deliberate jump while the page was in flight outranks the glue below
    const token = seekToken
    try {
      // "already in flight" is not a result: another loader (the shell's
      // first-page fetch on a cold subagent page, the palette's walk, a
      // second timeline) holds the session, so this request waits for its
      // page and asks again. Reporting it as a page that added nothing
      // told the machine "no more history" while pages were streaming in
      let arrived: boolean | void
      for (let attempt = 0; ; attempt++) {
        try {
          arrived = await props.loadOlder(seek?.id)
          break
        } catch (e) {
          if (attempt >= 200 || !/in flight/.test(String((e as Error)?.message ?? e))) throw e
          await new Promise((r) => setTimeout(r, 100))
        }
      }
      // the promise resolves true/false; accept either boolean or void
      // (the loadOlder signature: boolean | undefined)
      const progressed = arrived === true || rowKeys()[0] !== oldestBefore
      if (seek) {
        // the rows a seek jumped over fill in behind it: the data source
        // runs the gap fill in the background, inserting below the reader
        // Clear ONLY this seek: a NEWER seek (a second nav click during the
        // load) replaced pendingSeek, and clearing it dropped that click
        // on the floor while the older target landed
        if (pendingSeek === seek) pendingSeek = undefined
        // superseded: direct input bumped the token, or a newer seek took
        // the slot. Landing this one would yank the reader to a target
        // they left (or to the older of two clicks)
        if (seek.token !== seekToken || (pendingSeek !== undefined && pendingSeek !== seek)) {
          runHistory({ type: "page.loaded", progressed, more: unloadedIds().length > 0 })
          if (pendingSeek) runHistory({ type: "seek", needed: true })
          return
        }
        runHistory({ type: "page.loaded", progressed, more: unloadedIds().length > 0 })
        if (seek.restoreKey !== undefined) restoreWhenReady(seek.restoreKey, seek.restoreDelta ?? 0, 2600, seek.token)
        else if (seek.partID) partWhenReady(seek.partID, seek.token)
        else seekWhenReady(seek.id, seek.token, seek.edge, seek.turnID)
      } else {
        // a reader who stood at the end keeps it: the page lands above them
        // while the first page's rows may still be mounting, and the anchor
        // write that holds their row then reads as a scroll away from the
        // end (it unpinned them, and live follow stopped for good). Read
        // before the write: a scroll event has not told on it yet
        const keepEnd = progressed && token === seekToken && pinned() && props.followLive !== false
        runHistory({ type: "page.loaded", progressed, more: unloadedIds().length > 0 })
        if (keepEnd && scrollElement) chaseEnd(scrollElement)
        if (history.status === "idle" && unloadedIds().length > 0) probeHistory()
      }
      // a seek that arrived while this page was loading re-arms now: the
      // transition had to ignore it (status was loading)
      if (pendingSeek) runHistory({ type: "seek", needed: true })
    } catch {
      // a failed seek must not sit armed: a later page load would retry
      // the stale jump (and block the machine's seek handling while the
      // cooldown runs). Clear only THIS seek - a newer click that took the
      // slot during the load keeps it
      if (seek && pendingSeek === seek) pendingSeek = undefined
      runHistory({ type: "page.failed" })
      if (pendingSeek) runHistory({ type: "seek", needed: true })
    }
  }
  createEffect(on(scrollTick, () => {
    const el = scrollElement
    if (!el || unloadedIds().length === 0) return
    // the distance that matters is to the LOADED TOP, not to the top of
    // the scroller: the title block and the banner sit above the rows
    const toTop = el.scrollTop - topInset()
    if (toTop <= HISTORY_TOP_PX && el.scrollHeight > el.clientHeight + HISTORY_TOP_PX) runHistory({ type: "scroll.top" })
    // out of view: the next page starts while the reader is still
    // viewports away from the loaded top (the machine keeps one in flight).
    // Not for a reader standing at the end: on a loaded view under 2.5
    // viewports the end lies inside that distance, and the follow writes
    // of a fresh open then asked for a page nobody had scrolled for
    else if (toTop <= el.clientHeight * HISTORY_PREFETCH_VIEWPORTS && el.scrollHeight - el.scrollTop - el.clientHeight > END_EPSILON) runHistory({ type: "scroll.near" })
  }))
  // Already AT the top and wheeling up: no scroll event can report that
  // (the position cannot change), so the wheel itself asks. One page per
  // gesture - a momentum flick keeps emitting wheel events, and each must
  // not pull another page.
  onMount(() => {
    const el = scrollElement
    if (!el) return
    let lastWheel = 0
    let armed = false
    const onWheel = (event: WheelEvent) => {
      if (performance.now() - lastWheel > 200) armed = true
      lastWheel = performance.now()
      // a horizontal event (trackpad sideways, shift-wheel) says nothing
      // about the gesture's direction: ignore it, do not disarm
      if (event.deltaY === 0) return
      if (event.deltaY > 0) {
        // a gesture that starts downward never asks for history, however
        // it ends: down-then-up near the top is a scroll, not a request
        armed = false
        return
      }
      // wheeling up is a deliberate detach from the end; the scroll event
      // that follows is too late to do it (a growth step landing in between
      // pulled a pinned reader straight back). Only for the transcript
      // itself: a wheel inside a card's own scroller moves no transcript
      if (!(event.target as Element | null)?.closest?.("[data-osh-scroll]")) setPinned(false)
      if (!armed) return
      armed = false
      if (el.scrollTop - topInset() > HISTORY_TOP_PX || unloadedIds().length === 0) return
      // a view too short to scroll is the fill pass's job
      if (el.scrollHeight <= el.clientHeight + HISTORY_TOP_PX) return
      runHistory({ type: "scroll.top" })
    }
    el.addEventListener("wheel", onWheel, { passive: true })
    onCleanup(() => el.removeEventListener("wheel", onWheel))
  })
  onCleanup(() => {
    if (cooldownTimer) clearTimeout(cooldownTimer)
  })
  /** Bring in the whole remaining history, one page at a time (search,
   * copy, export). Rows stream in above the reader, anchored by the core.
   * Ends when a page adds nothing. */
  const loadAllHistory = async (): Promise<void> => {
    let failures = 0
    for (let i = 0; i < 5000 && props.loadOlder; i++) {
      const oldestBefore = rowKeys()[0]
      let ok = false
      try {
        // the bulk budget: this walk is a bulk reader's (the palette is
        // open), so chunk-sized pages only double the round trips
        ok = await props.loadOlder(undefined, true)
      } catch (e) {
        // "busy" (a fill page in flight) waits and retries; a failed
        // page retries a bounded number of times before the walk gives up
        if (/in flight/.test(String((e as Error)?.message ?? e))) {
          await new Promise((r) => setTimeout(r, 60))
          i--
          continue
        }
        if (++failures >= 5) return
        await new Promise((r) => setTimeout(r, 400))
        i--
        continue
      }
      failures = 0
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      if (!ok || rowKeys()[0] === oldestBefore) return
    }
  }

  onCleanup(() => {
    if (saveTimer) clearTimeout(saveTimer)
    if (anchorFrame) cancelAnimationFrame(anchorFrame)
    // every landing loop, settle chain and hold checks this token: bumping
    // it here ends them all at unmount instead of letting them run out
    // their windows against a detached element
    seekToken++
    const el = scrollElement
    if (el && el.scrollHeight > 0) {
      // same shape as the scroll-path save: the read gate rejects
      // width-less snapshots, so an unmount-save without width threw the
      // good scroll-save away and the next mount restored from stale data.
      // The viewport is already narrow here while the heights are the wide
      // layout's: stamped with the measured width, not the viewport's.
      // anchorPayload carries topMsgID (the paging-aware restore target):
      // without it a remount fell to "none" and lost the position
      writeSnapshot(mountKey, {
        items: virtualizer.takeSnapshot() as Snapshot["items"],
        offset: el.scrollTop,
        width: snapshotWidth(),
        atEnd: el.scrollHeight - el.scrollTop - el.clientHeight <= 48,
        // cached anchor: rows are already disposed by the LIFO cleanup
        // order, so visualTopAnchor() would read nothing here
        ...anchorPayload(),
      })
    }
  })

  const items = virtualizer.getVirtualItems()

  // active turn tracking: the turn whose content spans the viewport CENTER
  // is "the turn you are reading" - a turn is its prompt AND its responses,
  // so the switch to the next turn happens when the center passes that
  // turn's prompt, not the viewport top. The title's model and the rail's
  // marker follow it. Emits only on change.
  // Resolved from the virtualizer's FULL measurement cache, not the
  // mounted window: during an instant jump the window teleports and the
  // turns it flew over are never mounted, so a window-based spy skipped
  // them (progress 1 -> 4, never 2/3). With full measurements every turn
  // boundary is visible even unmounted.
  // The prompt rows are collected ONCE per data change; the spy itself
  // finds the turn at the viewport center by binary search over the
  // virtualizer's ascending positions, so a scroll event costs a dozen
  // reads instead of a walk over every row.
  const promptRows = createMemo(() => {
    const rows = projection.rows()
    const out: Array<{ id: string; index: number }> = []
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] as any
      if (row?._tag === "UserMessage") out.push({ id: row.userMessageID, index: i })
    }
    return out
  })
  let lastActive: string | undefined
  createEffect(() => {
    if (!props.onActiveMessageChange) return
    void scrollTick()
    const prompts = promptRows()
    const el = scrollElement
    const scrollTop = el?.scrollTop ?? 0
    // item offsets already sit in scroll coordinates (scrollMargin covers
    // the header block), so the boundary positions compare directly
    const center = scrollTop + (el?.clientHeight ?? 0) / 2
    const cache = (virtualizer as any).measurementsCache as Array<{ start: number }> | undefined
    // unmeasured tail (estimates only) has no position yet: never at or
    // above the center
    const startOf = (p: { index: number }) => {
      const start = cache?.[p.index]?.start
      return start !== undefined ? start : Number.POSITIVE_INFINITY
    }
    // the last prompt at or above the center, else the first prompt
    let low = 0
    let high = prompts.length - 1
    let found = -1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (startOf(prompts[mid]) <= center) {
        found = mid
        low = mid + 1
      } else high = mid - 1
    }
    let current = found >= 0 ? prompts[found].id : prompts[0]?.id
    const last = prompts.length ? prompts[prompts.length - 1].id : ""
    // end of page: the last turn's prompt can never reach the center (not
    // enough content below it), so bottom-rest means the last turn.
    // Computed from the element - pinned()'s pre-scroll initial state
    // cannot be trusted here.
    const atEnd = !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= END_EPSILON
    if (atEnd && last) current = last
    if (current && current !== lastActive) {
      lastActive = current
      props.onActiveMessageChange(current)
    }
  })

  // ROW CACHE (smart-sync): one component + DOM node pair per row key,
  // created in its own root and REUSED while the row stays in the scroll
  // window. A data update repositions rows and lets the reactive row
  // accessor update content IN PLACE - it never remounts a row that still
  // exists, so open tools, expanded bodies and scroll anchors survive
  // every sync. Rows outside the window (plus overscan) are NOT mounted:
  // kept alive, they held stale positions under grown painted heights and
  // were measured outside the virtualizer's range. Their measured height
  // survives in the measured map, so a remount lays them out at their real
  // size at once.
  //
  // A row is a BOX the virtualizer sizes, clipped to it, around an inner
  // element of natural height that the virtualizer observes: whatever a
  // row paints - a tool body outgrowing its slot, a pour animation
  // mid-flight, a shadow-root file card - stays inside its box and can
  // never paint over its neighbours.
  let host: HTMLDivElement | undefined
  type RowEntry = { el: HTMLDivElement; inner: HTMLDivElement; dispose: () => void }
  const rowEls = new Map<string, RowEntry>()
  let releaseScheduled = false
  const disposeRow = (key: string, entry: RowEntry) => {
    // keyboard focus must not fall to <body> when its row leaves the
    // window: the scroller takes it, so PageDown and the arrow keys keep
    // scrolling the transcript
    if (entry.el.contains(document.activeElement)) scrollElement?.focus({ preventScroll: true })
    entry.el.remove()
    entry.dispose()
    rowEls.delete(key)
    // release the row's observer: the stock core forgets a node only when
    // told, or when its observer reports it disconnected
    if (releaseScheduled) return
    releaseScheduled = true
    queueMicrotask(() => {
      releaseScheduled = false
      virtualizer.measureElement(null)
    })
  }

  // the visual-first row intersecting the viewport top, in VISUAL order
  // (rowEls is creation-ordered; DOM/map order reads a wrong row), plus
  // its signed offset from the viewport top. Used as the snapshot's
  // position anchor: heights saved alongside it can carry estimate-
  // poisoned slots, and a pixels-only restore then lands on the wrong row;
  // restoring BY ROW + DELTA is immune to that and reproduces partially-
  // scrolled positions exactly (a cut row's top belongs above the fold).
  // Shared by the snapshot anchor and the flip's pre-capture; the flip
  // additionally needs the row's virtualizer index, so it passes withIndex
  const visualTopRow = (withIndex = false): { key?: string; delta: number; index?: number } => {
    const el = scrollElement
    if (!el) return { delta: 0 }
    const top = el.getBoundingClientRect().top
    const candidates = [...rowEls.values()]
      .map((entry) => ({ el: entry.el, r: entry.el.getBoundingClientRect() }))
      .filter((x) => x.r.height > 0 && x.r.bottom > top + 4)
      .sort((a, b) => a.r.top - b.r.top)
    const first = candidates[0]
    if (!first) return { delta: 0 }
    const idx = withIndex && first.el.dataset.index !== undefined ? Number(first.el.dataset.index) : undefined
    return { key: first.el.dataset.rowKey, delta: Math.round(first.r.top - top), index: idx }
  }
  const visualTopAnchor = (): { key?: string; delta: number } => {
    const { key, delta } = visualTopRow()
    return { key, delta }
  }

  createEffect(() => {
    const vis = items
    const h = host
    if (!h) return
    const margin = virtualizer.options.scrollMargin
    const inWindow = new Set<string>()
    for (const item of vis) {
      const key = String(item.key)
      inWindow.add(key)
      let entry = rowEls.get(key)
      if (!entry) {
        const [dispose, el, inner] = createRoot((dispose) => {
          const inner = (
            <div
              data-index={String(item.index)}
              ref={(el) => {
                // the first measure rides the observer's own initial
                // delivery; a detached node must never register (it would
                // report 0 and poison the size cache)
                queueMicrotask(() => {
                  if (!el.isConnected) return
                  // a row the snapshot holds no size for is not covered by
                  // the grace (nothing to hold): measure it live, or it
                  // sits at its estimate - clipped - until it leaves the
                  // window
                  if (cacheGrace() && !snapshotKeys.has(key)) {
                    const index = Number(el.dataset.index)
                    if (Number.isInteger(index)) virtualizer.resizeItem(index, el.getBoundingClientRect().height)
                    return
                  }
                  virtualizer.measureElement(el)
                })
              }}
            >
              {/* reactive like the kit's own Row memo: re-reads the CURRENT
                  projection per update without remounting this row. Falls
                  back to the last known row object for the tick between a
                  deletion and the prune effect. A row whose key has not
                  landed in rowByKey yet (session swap: the virtualizer's
                  items can carry a new key before the projection memo
                  publishes) renders a zero-impact TurnGap for that tick; a NULL
                  row throws inside the renderer's TimelineRow.key Match
                  ("exhaustive: absurd") and kills the page on subagent pages. */}
              {(() => {
                let last: unknown = null
                return (
                  <renderer.Row
                    row={() => ((last = projection.rowByKey().get(key) ?? last) ?? new TimelineRow.TurnGap({ userMessageID: key })) as never}
                  />
                )
              })()}
            </div>
          ) as HTMLDivElement
          const node = (
            <div
              data-row-key={key}
              // rows that mount during a mass-disclosure flip (virtualizer
              // growth while hundreds of panels re-open) snap open with
              // the rest of the off-screen rows - see settings.ts
              // markMassDisclosureFlip
              class={document.documentElement.hasAttribute("data-osh-flip") ? "osh-snap-row" : undefined}
              style={{
                position: "absolute",
                top: "0",
                left: "0",
                width: "100%",
                overflow: "clip",
                "overflow-clip-margin": "5px",
              }}
            >
              {inner}
            </div>
          ) as HTMLDivElement
          return [dispose, node, inner] as const
        })
        entry = { el, inner, dispose }
        rowEls.set(key, entry)
        h.appendChild(el)
      }
      entry.el.dataset.index = String(item.index)
      entry.inner.dataset.index = String(item.index)
      entry.el.style.top = `${item.start - margin}px`
      entry.el.style.height = `${item.size}px`
    }
    // every row outside the window leaves the DOM: it has no item to
    // measure against and no true position
    for (const [key, entry] of rowEls) {
      if (!inWindow.has(key)) disposeRow(key, entry)
    }
  })

  // rows removed from the projection (undo/revert tombstones) dispose
  // cleanly - their reactive roots must not linger
  createEffect(() => {
    const live = new Set(rowKeys())
    for (const [key, entry] of rowEls) {
      if (live.has(key)) continue
      disposeRow(key, entry)
    }
  })
  onCleanup(() => {
    for (const entry of rowEls.values()) entry.dispose()
    rowEls.clear()
  })

  return (
    <div
      class={props.class}
      ref={(el) => {
        scrollElement = el
        if (!el) return
        // programmatically focusable: the row-focus rescue in disposeRow
        el.tabIndex = -1
        // end the measurement grace on DIRECT user input (never on
        // programmatic scroll events - the cascade itself emits those) or
        // after 2s, whichever first. Wired for EVERY restored mount,
        // including one whose saved offset is 0: the grace freezes
        // measurement at snapshot sizes, and a grace that never ends
        // freezes streaming rows at their estimates forever
        if (restored) {
          const endGrace = () => {
            if (!cacheGrace()) return
            setCacheGrace(false)
            // hand the cached measurements over to live ones: rows whose
            // height changed while grace held (disclosure lost on reload)
            // keep stale sizes otherwise - measureElement returns the
            // cache entry for direct calls, and RO never fires without a
            // height change. Rows mounting later measure live.
            for (const entry of rowEls.values()) convergeRow(entry)
          }
          endGraceFn = endGrace
          const graceTimer = setTimeout(endGrace, 2000)
          const inputEnds = () => {
            clearTimeout(graceTimer)
            endGrace()
          }
          el.addEventListener("wheel", inputEnds, { once: true, passive: true })
          el.addEventListener("touchstart", inputEnds, { once: true, passive: true })
          el.addEventListener("pointerdown", inputEnds, { once: true, passive: true })
          const onKey = (e: KeyboardEvent) => {
            if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) {
              inputEnds()
              window.removeEventListener("keydown", onKey)
            }
          }
          window.addEventListener("keydown", onKey)
          onCleanup(() => {
            clearTimeout(graceTimer)
            window.removeEventListener("keydown", onKey)
          })
        }
        if (!restored) return
        if (restoreMode === "seek") {
          // the mount-init armed the restore seek; fetchOlder lands the
          // saved row when its page arrives. Nothing to replay here — the
          // old save's pixel offset describes a taller document
          return
        }
        if (restoreMode === "rowland") {
          // the anchor row is loaded but the set above it changed since
          // the save (pages loaded under another layout's fill): the
          // saved offset is meaningless against this document, so the ROW
          // lands by identity. Held longer than an assert restore: the
          // rows above still carry estimates (fast-wheel drops), and
          // their late measurements keep shifting the layout after a
          // short hold released the row 107px off
          queueMicrotask(() => {
            // a deliberate jump fired during the navigation flush, BEFORE
            // this microtask armed: it owns the position (same rule as the
            // offset replay below)
            if (performance.now() - deliberateJumpAt < 2000) return
            if (restored.topKey) restoreWhenReady(restored.topKey, restored.topDelta ?? 0, 4200)
          })
          return
        }
        if (!restored.offset) return
        // replay the saved position once the snapshot's heights are in place
        queueMicrotask(() => {
          // a deliberate jump (back-to-parent through a remount, a hash
          // jump racing the mount) already owns the position: it fired
          // during the navigation flush, BEFORE this microtask armed, and
          // replaying the snapshot over it clobbered the landing
          if (performance.now() - deliberateJumpAt < 2000) return
          el.scrollTop = restored.offset
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight <= END_EPSILON)
          if (restoreMode === "end") {
            // end-pinned restores stay glued to the end
            if (el) chaseEnd(el)
          } else if (restored.topKey) {
            // the saved heights can disagree with the real DOM (estimate-
            // poisoned slots from a mass flip); the offset alone then
            // restores to the wrong row. holdRow asserts the saved ROW +
            // its saved delta against the live element - with honest
            // heights the correction is 0
            holdRow(restored.topKey, restored.topDelta ?? 0, 1800)
          }
        })
      }}
      onScroll={(event) => {
        onScroll()
        if (document.documentElement.hasAttribute("data-osh-linkmode")) requestAnimationFrame(refreshLinkBoxes)
      }}
      onClick={onLinkClick}
      data-transcript-scroll
      data-osh-gutter
      style={{ "overflow-y": "auto", "min-height": "0", position: "relative", display: "flex", "flex-direction": "column" }}
    >
      {/* header/footer live in the scroll flow (normal flow, not absolute):
          the title scrolls away with the transcript. The scroller is a
          flex column and the content row grows, so the footer lands at
          the real bottom even when the transcript is shorter than the
          viewport (focus mode on a small turn) — and long transcripts
          overflow exactly as before, the explicit height is the flex
          base size. */}
      <Show when={props.header}>{props.header}</Show>
      <Show when={bannerShown()}>
        <div data-osh-older class="osh-older" aria-live="polite">
          <Show when={historyLoading() || !props.unloaded || unloadedIds().length === 0} fallback={`${unloadedIds().length} earlier messages · scroll up to load`}>
            loading earlier messages…
          </Show>
        </div>
      </Show>
      <div
        ref={(el) => (host = el)}
        data-transcript-content
        style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", width: "100%", flex: "1 0 auto" }}
      />
      <Show when={props.footer}>{props.footer}</Show>
      {/* ctrl-held link targets: one box per message, never per part */}
      <Show when={linkBoxes().length > 0}>
        <div class="osh-link-overlay" aria-hidden="true">
          <For each={linkBoxes()}>
            {(box) => <div class="osh-link-box" style={{ top: `${box.top}px`, height: `${box.height}px` }} />}
          </For>
        </div>
      </Show>
    </div>
  )
}
