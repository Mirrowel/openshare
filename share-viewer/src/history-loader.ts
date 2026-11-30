// Older-history loading for a paged session, as a state machine.
//
// A paged share arrives newest-first: the first frame carries the tail of
// the session and a cursor. Older pages are fetched when the reader needs
// them — scrolled near the top, a view too short to overflow, or a seek
// toward a message that is not loaded — never up front, so a long session
// opens as fast as a short one.
//
// Pure: the owner of the DOM feeds events in and performs the effects.

export const HISTORY_TOP_PX = 200
/** Start the next page when the reader is this many viewports from the
 *  loaded top, so history arrives before it is reached (one page in
 *  flight; the hard trigger above still fires at the very top). */
export const HISTORY_PREFETCH_VIEWPORTS = 1.5
/** Pages one fill pass may pull before yielding; keeps first paint fast. */
export const FILL_PAGE_LIMIT = 3
/** Cooldown after a failed page; a reader scrolling near the top retries. */
export const HISTORY_COOLDOWN_MS = 2000

export type HistoryState =
  | { status: "inactive" }
  | { status: "idle"; filled: number }
  /** `failures`: consecutive failed loads behind this one (0 on a fresh request) */
  | { status: "loading"; reason: "fill" | "top" | "seek" | "prefetch"; filled: number; failures: number }
  | { status: "exhausted" }
  /** `wasFill`: the failed load was a fill (an underflowing view cannot ask by scrolling) */
  | { status: "failed"; coolingDown: boolean; failures: number; wasFill: boolean }

/** A failed fill retries itself this many times after its cooldown; past
 *  it only an explicit request (scroll to top, a seek, a near scroll)
 *  retries, so a dead server never turns the machine into a request loop. */
export const FILL_AUTO_RETRIES = 3

export type HistoryEvent =
  /** the cursor moved (a new page is available) or the session changed */
  | { type: "reset" }
  /** remaining unloaded count changed; `overflow` = the view is taller than its element */
  | { type: "probe"; unloaded: number; overflow: boolean }
  | { type: "scroll.top" }
  /** the reader is approaching the loaded top (within the prefetch
   *  distance): the next page starts out of view */
  | { type: "scroll.near" }
  /** `needed`: the seek target is not loaded (a loaded target loads nothing) */
  | { type: "seek"; needed: boolean }
  | { type: "page.loaded"; progressed: boolean; more: boolean }
  | { type: "page.failed" }
  | { type: "cooldown.settled" }

export type HistoryEffect =
  | { type: "load"; reason: "fill" | "top" | "seek" | "prefetch" }
  | { type: "cooldown.start" }

export type HistoryTransition = { state: HistoryState; effects: readonly HistoryEffect[] }

const none: readonly HistoryEffect[] = []

export function createHistoryState(): HistoryState {
  return { status: "inactive" }
}

/**
 * Decide the next state and effects for an event.
 *
 * - `probe`: a short view (no overflow) keeps pulling pages while any
 *   remain, up to FILL_PAGE_LIMIT per pass; a full view stays idle.
 * - `scroll.top`: a detached reader near the top asks for one page.
 * - `seek`: pages toward a target regardless of scroll position.
 * - `page.loaded`: a page that moved the oldest loaded message continues
 *   a fill pass; one that added nothing means the cursor is not advancing,
 *   so paging stops instead of looping.
 * - `page.failed`: cooldown; a later `scroll.top`, `scroll.near`, `probe`
 *   or `seek` retries (a failed fill retries itself, see FILL_AUTO_RETRIES).
 */
export function transition(state: HistoryState, event: HistoryEvent): HistoryTransition {
  if (event.type === "reset") return { state: { status: "idle", filled: 0 }, effects: none }
  if (state.status === "inactive") return { state, effects: none }
  // exhausted is not terminal while the reader keeps asking: a page that
  // added nothing (a server that answers with rows the reader already
  // has) must not kill history loading for the mount. An explicit request
  // - the reader scrolling to the top, approaching the loaded top, a nav
  // seek - revives the machine and is then handled as usual
  if (state.status === "exhausted") {
    if (event.type !== "scroll.top" && event.type !== "scroll.near" && event.type !== "seek") return { state, effects: none }
    state = { status: "idle", filled: 0 }
  }

  if (event.type === "page.loaded") {
    if (state.status !== "loading") return { state, effects: none }
    if (!event.more || !event.progressed) return { state: { status: "exhausted" }, effects: none }
    if (state.reason === "fill") {
      // filled counts FILL pages this idle period; the probe re-issues
      // loads while the view underflows, so the counter is the ONLY bound
      // (without it a one-turn narrow document paged the whole history)
      const filled = state.filled + 1
      return { state: { status: "idle", filled }, effects: none }
    }
    return { state: { status: "idle", filled: state.filled }, effects: none }
  }

  if (event.type === "page.failed") {
    if (state.status !== "loading") return { state, effects: none }
    return { state: { status: "failed", coolingDown: true, failures: state.failures + 1, wasFill: state.reason === "fill" }, effects: [{ type: "cooldown.start" }] }
  }

  if (event.type === "cooldown.settled") {
    if (state.status !== "failed" || !state.coolingDown) return { state, effects: none }
    // an underflowing view has no scroll to ask with: a failed fill
    // retries itself once the cooldown is over, bounded by FILL_AUTO_RETRIES
    if (state.wasFill && state.failures <= FILL_AUTO_RETRIES) {
      return { state: { status: "loading", reason: "fill", filled: 0, failures: state.failures }, effects: [{ type: "load", reason: "fill" }] }
    }
    return { state: { status: "failed", coolingDown: false, failures: state.failures, wasFill: state.wasFill }, effects: none }
  }

  if (state.status === "loading") return { state, effects: none }
  if (state.status === "failed" && state.coolingDown) return { state, effects: none }
  // a settled failure takes the next request like an idle machine: the
  // comment on HISTORY_COOLDOWN_MS promises that a reader scrolling near
  // the top retries, and a probe must too - a short view has no other way
  // to ask

  if (event.type === "seek") {
    if (!event.needed) return { state, effects: none }
    return { state: { status: "loading", reason: "seek", filled: 0, failures: 0 }, effects: [{ type: "load", reason: "seek" }] }
  }

  if (event.type === "probe") {
    if (event.unloaded <= 0) return { state: { status: "idle", filled: 0 }, effects: none }
    if (event.overflow) {
      // the view is full: fill passes end here, the reader scrolls to ask
      return { state: { status: "idle", filled: 0 }, effects: none }
    }
    // a settled failure retries here too (see the note above)
    // the fill budget: after FILL_PAGE_LIMIT pages the auto-fill stands
    // down (the banner stays; the reader's wheel-at-top or a seek resets
    // it). Without this the probe — which ignores `filled` — paged the
    // whole history into an underflowing one-turn document
    if (state.status === "idle" && state.filled >= FILL_PAGE_LIMIT) return { state, effects: none }
    const filled = state.status === "idle" ? state.filled : 0
    // a probe's retry keeps the failure count, so the auto-retry bound
    // still holds across probe-triggered retries
    const failures = state.status === "failed" ? state.failures : 0
    return { state: { status: "loading", reason: "fill", filled, failures }, effects: [{ type: "load", reason: "fill" }] }
  }

  if (event.type === "scroll.near") {
    // an idle machine prefetches one page; a page already in flight (or
    // a failed one cooling down) is left alone - the hard top trigger
    // still fires when the reader actually reaches the top
    return { state: { status: "loading", reason: "prefetch", filled: 0, failures: 0 }, effects: [{ type: "load", reason: "prefetch" }] }
  }

  if (event.type === "scroll.top") {
    return { state: { status: "loading", reason: "top", filled: 0, failures: 0 }, effects: [{ type: "load", reason: "top" }] }
  }

  return { state, effects: none }
}
