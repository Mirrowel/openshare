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
/** Pages one fill pass may pull before yielding; keeps first paint fast. */
export const FILL_PAGE_LIMIT = 3
/** Cooldown after a failed page; a reader scrolling near the top retries. */
export const HISTORY_COOLDOWN_MS = 2000

export type HistoryState =
  | { status: "inactive" }
  | { status: "idle"; filled: number }
  | { status: "loading"; reason: "fill" | "top" | "seek"; filled: number }
  | { status: "exhausted" }
  | { status: "failed"; coolingDown: boolean }

export type HistoryEvent =
  /** the cursor moved (a new page is available) or the session changed */
  | { type: "reset" }
  /** remaining unloaded count changed; `overflow` = the view is taller than its element */
  | { type: "probe"; unloaded: number; overflow: boolean }
  | { type: "scroll.top" }
  /** `needed`: the seek target is not loaded (a loaded target loads nothing) */
  | { type: "seek"; needed: boolean }
  | { type: "page.loaded"; progressed: boolean; more: boolean }
  | { type: "page.failed" }
  | { type: "cooldown.settled" }

export type HistoryEffect =
  | { type: "load"; reason: "fill" | "top" | "seek" }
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
 * - `page.failed`: cooldown; a later `scroll.top` or `seek` retries.
 */
export function transition(state: HistoryState, event: HistoryEvent): HistoryTransition {
  if (event.type === "reset") return { state: { status: "idle", filled: 0 }, effects: none }
  if (state.status === "inactive") return { state, effects: none }
  // exhausted is not terminal while the reader keeps asking: a page that
  // added nothing (a busy or failed load read as empty, before those were
  // distinguished) must not kill history loading for the mount. An
  // explicit request - the reader scrolling to the top, a nav seek -
  // revives the machine and is then handled as usual
  if (state.status === "exhausted") {
    if (event.type !== "scroll.top" && event.type !== "seek") return { state, effects: none }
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
    return { state: { status: "failed", coolingDown: true }, effects: [{ type: "cooldown.start" }] }
  }

  if (event.type === "cooldown.settled") {
    if (state.status !== "failed") return { state, effects: none }
    return { state: { status: "failed", coolingDown: false }, effects: none }
  }

  if (state.status === "loading") return { state, effects: none }
  if (state.status === "failed" && state.coolingDown) return { state, effects: none }

  if (event.type === "seek") {
    if (!event.needed) return { state, effects: none }
    return { state: { status: "loading", reason: "seek", filled: 0 }, effects: [{ type: "load", reason: "seek" }] }
  }

  if (event.type === "probe") {
    if (event.unloaded <= 0) return { state: { status: "idle", filled: 0 }, effects: none }
    if (event.overflow) {
      // the view is full: fill passes end here, the reader scrolls to ask
      return { state: { status: "idle", filled: 0 }, effects: none }
    }
    if (state.status === "failed") return { state, effects: none }
    // the fill budget: after FILL_PAGE_LIMIT pages the auto-fill stands
    // down (the banner stays; the reader's wheel-at-top or a seek resets
    // it). Without this the probe — which ignores `filled` — paged the
    // whole history into an underflowing one-turn document
    if (state.status === "idle" && state.filled >= FILL_PAGE_LIMIT) return { state, effects: none }
    const filled = state.status === "idle" ? state.filled : 0
    return { state: { status: "loading", reason: "fill", filled }, effects: [{ type: "load", reason: "fill" }] }
  }

  if (event.type === "scroll.top") {
    if (state.status === "failed" && state.coolingDown) return { state, effects: none }
    return { state: { status: "loading", reason: "top", filled: 0 }, effects: [{ type: "load", reason: "top" }] }
  }

  return { state, effects: none }
}
