// Which sessions' working state the share states exactly, and whether the
// timeline's session works right now. The plugin's host reports the working
// set and the server carries it on every envelope; where it exists, "this
// session works right now" is a fact and not something to infer from the
// last message (closed between two replies of one turn). The vendored
// turn-footer rule reads it through one global: vendored files cannot
// import from src/.
import type { Accessor } from "solid-js"

type Known = (sessionID: string) => boolean
type Stack = Accessor<boolean>[]

const known = new Map<string, Stack>()
const busy: Stack = []

/** Stack an accessor and return its pop. More than one timeline can be
 *  mounted for a session at a time (the classic view keeps its main
 *  timeline mounted, hidden, while the focus overlay shows another): the
 *  newest answers, and the one below it is back when it leaves. A single
 *  slot lost that: the overlay's leaving took the main timeline's answer
 *  with it, and the end footer flashed again on the main view. */
const stack = (list: Stack, value: Accessor<boolean>) => {
  list.push(value)
  return () => {
    const at = list.indexOf(value)
    if (at >= 0) list.splice(at, 1)
  }
}

/** Publish one timeline's answer for whether its session's working state
 *  is a stated fact here; returns the cleanup. */
export function registerWorkingKnown(sessionID: string, exact: Accessor<boolean>): () => void {
  let list = known.get(sessionID)
  if (!list) known.set(sessionID, (list = []))
  return stack(list, exact)
}

/** Publish a timeline's answer for whether its session works right now
 *  (the vendored lone-thought rule asks); returns the cleanup. */
export function registerSessionBusy(working: Accessor<boolean>): () => void {
  return stack(busy, working)
}

const global = globalThis as { __oshWorkingKnown?: Known; __oshSessionBusy?: () => boolean }
global.__oshWorkingKnown = (sessionID) => known.get(sessionID)?.at(-1)?.() ?? false
// no timeline mounted (a skin that renders the kit without one): unknown,
// and the vendored rule lets the message alone decide
global.__oshSessionBusy = () => busy.at(-1)?.() ?? true
