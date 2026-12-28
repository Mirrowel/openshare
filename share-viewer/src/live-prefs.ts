// Viewer settings a VENDORED component reads while it renders. Vendored
// files cannot import from src/, so a component publishes a setting's
// live value here and the vendor reads it through one global; reading it
// inside a memo or an effect keeps that computation reactive.
import type { Accessor } from "solid-js"

type Pref = Accessor<string | undefined>
const prefs = new Map<string, Pref[]>()

/** Publish a setting's live value under its name; returns the cleanup.
 *  More than one view can publish at once (the narrow and the wide
 *  layout): the newest answers, and the one below it is back when it
 *  leaves. */
export function registerLivePref(name: string, value: Pref): () => void {
  const list = prefs.get(name) ?? []
  list.push(value)
  prefs.set(name, list)
  return () => {
    const at = list.indexOf(value)
    if (at >= 0) list.splice(at, 1)
  }
}

;(globalThis as { __oshLivePref?: (name: string) => string | undefined }).__oshLivePref = (name) => prefs.get(name)?.at(-1)?.()
