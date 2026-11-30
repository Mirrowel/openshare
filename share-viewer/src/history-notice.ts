// Bulk readers (copy, export, search) load a paged session's whole
// history first. When that load fails the reader must hear it: a
// transcript copied around a failed page reads as whole and is not.
import { createSignal } from "solid-js"
import type { useShareSource } from "./data-source"

type HistorySource = Pick<ReturnType<typeof useShareSource>, "loadAll">

/** The pending notice (a failed history load); views render it near the
 *  action that caused it and clear it with `clearHistoryNotice`. */
const [historyNotice, setHistoryNotice] = createSignal<string | undefined>()
export { historyNotice, setHistoryNotice }
export const clearHistoryNotice = () => setHistoryNotice(undefined)

/** The notice for a history load that failed before `verb` could happen
 *  ("copied", "exported"): the action was skipped, nothing was truncated. */
export const historyFailureNotice = (verb = "copied") => `Could not load the full history - nothing was ${verb}. Try again.`

/** Load every remaining body of a session. Resolves true when the history
 *  is complete; on a failed load posts the notice and resolves false, so
 *  the caller skips the copy/export instead of truncating it. */
export async function loadHistoryFirst(source: HistorySource, sessionID: string, verb = "copied"): Promise<boolean> {
  try {
    await source.loadAll?.(sessionID)
    return true
  } catch (e) {
    console.warn("[openshare] history could not be loaded fully:", e)
    setHistoryNotice(historyFailureNotice(verb))
    return false
  }
}
