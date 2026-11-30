// The view registry (views-SDK phase 3: single-source registration).
// A view is a full-page reading instrument for the same session data.
// Views register here ONCE: the entry carries the id (from the skin), the
// label, the visual mark, the paged capability, and any view-scoped
// settings - no VIEW_MARKS table, no triple id, no shared-file edits when
// a view adds a setting.
import type { JSX } from "solid-js"
import type { ShareData, SessionLite } from "../fold"
import type { useShareSource } from "../data-source"
import type { OshSettings } from "../settings"
import type { Skin } from "./base-view"
import { BaseSessionView } from "./base-view"

// classic + reader live in the standard chrome (not BaseSessionView
// skins in the registry sense) but still need entries for the selector,
// the paged capability and their view-scoped settings
export type ViewProps = {
  data: ShareData
  sessionID: string
  source: ReturnType<typeof useShareSource>
  settings: OshSettings
  updateSettings: (patch: Partial<OshSettings>) => void
  search: string
  onSearch: (v: string) => void
  /** the header search palette trigger, built by BaseSessionView - skins
   *  render it in their masthead action row */
  searchControl?: JSX.Element
}

/** a view-scoped setting, rendered automatically by the settings panel
 *  when this view is active. `key` is an OshSettings field the view owns;
 *  `showWhen` gates visibility on another boolean key being true. */
export type ViewSettingDef =
  | { kind: "switch"; key: string; label: string; hint?: string }
  | { kind: "segmented"; key: string; label: string; hint?: string; showWhen?: string; options: { id: string; label: string }[] }

export type ViewEntry = {
  id: string
  label: string
  component: (props: ViewProps) => JSX.Element
  /** the selector-grid glyph (was the VIEW_MARKS table) */
  mark?: string
  /** false = this view is continuous-only (a stream metaphor with no
   *  meaningful "one prompt at a time" page): the settings panel hides the
   *  paged/continuous toggle for it and it never renders the prompt rail.
   *  Some views are always continuous, and the option to enable paging should
   *  not even be shown. */
  paged?: boolean
  /** view-scoped settings (rendered in the settings panel when active) */
  settings?: ViewSettingDef[]
  /** how many user turns the view needs before its prompt nav mounts
   *  (sidebar/pill). Default 2: a single-prompt session needs no
   *  turn switcher. Views that want the nav on every session (the
   *  conversation view always shows its TurnNav) override to 1 */
  navMinTurns?: number
  /** opt into the SDK code surface: markdown code blocks, the pre tool
   *  surface and file/diff card bodies all take the --osh-code-* tint
   *  (see app.css). Off by default - views keep their current surfaces */
  codeSurface?: boolean
}
/** apply/clear the code-surface attribute for the ACTIVE view; the
 *  standalone conversation entry applies it itself */
export function applyCodeSurface(on: boolean) {
  if (on) document.documentElement.dataset.oshCodeSurface = ""
  else delete document.documentElement.dataset.oshCodeSurface
}

// the settings panel lists the two core views flat, then every other view
// behind a collapsible "more views" group (classic + conversation receive
// the newest reading features first; the rest are maintained but may lag -
// see the viewer README). Order here is picker order; PRIMARY_VIEWS is the
// split.
export const PRIMARY_VIEWS = ["classic", "conversation"]
export const VIEW_OPTIONS: { id: string; label: string }[] = [
  { id: "classic", label: "classic" },
  { id: "conversation", label: "conversation" },
  { id: "reader", label: "reader" },
]

// view-scoped settings for the chrome-mounted views (registered views
// carry theirs on their entries; see registerView)
export const VIEW_SETTINGS: Record<string, ViewSettingDef[]> = {
  classic: [
    // grouping is GLOBAL now: the transcript section's off/custom/all
    // lever + the "collapse these" checklist (classic and conversation
    // both read it through timelineDetail)
  ],
}

// full-page views (classic and reader live in the standard chrome)
export const VIEWS: ViewEntry[] = []

export function registerView(entry: ViewEntry) {
  if (VIEWS.some((v) => v.id === entry.id)) return
  VIEWS.push(entry)
  VIEW_SETTINGS[entry.id] = entry.settings ?? []
  const opt = VIEW_OPTIONS.find((o) => o.id === entry.id)
  if (!opt) VIEW_OPTIONS.push({ id: entry.id, label: entry.label })
}

/** register a SKIN as a view: the entry derives its id from the skin and
 *  the component is the standard BaseSessionView mount - one declaration
 *  per view, no wrapper boilerplate */
export function registerSkin(skin: Skin, extra: { label: string; mark?: string; paged?: boolean; settings?: ViewSettingDef[]; codeSurface?: boolean; navMinTurns?: number }) {
  registerView({
    id: skin.id,
    label: extra.label,
    mark: extra.mark,
    paged: extra.paged,
    settings: extra.settings,
    codeSurface: extra.codeSurface,
    navMinTurns: extra.navMinTurns,
    component: (props) => <BaseSessionView {...props} skin={skin} navMinTurns={extra.navMinTurns} />,
  })
}

export function findView(id: string): ViewEntry | undefined {
  return VIEWS.find((v) => v.id === id)
}

/** the selector glyph for a view (entries carry theirs; classic/reader
 *  keep their literal marks here) */
const CHROME_MARKS: Record<string, string> = { classic: "▣", reader: "≡" }
export function viewMark(id: string): string {
  return findView(id)?.mark ?? CHROME_MARKS[id] ?? (findView(id)?.label ?? id)[0]
}


/** does this view support paged mode? (classic/reader do; registered views
 *  declare it via ViewEntry.paged, default true) */
export function viewSupportsPaged(id: string): boolean {
  // classic is continuous + focus mode only: no paged toggle, focus mode is
  // the one-turn surface
  if (id === "classic") return false
  if (id === "reader") return true
  const v = VIEWS.find((x) => x.id === id)
  return v?.paged !== false
}

// which session a route renders (main or subagent). A session-id route
// (`/s/<share>/ses_...`) resolves by identity and never moves: against the
// session item, which the first frame always carries - never against
// children(), whose membership depends on which root messages are loaded
// (a cold child URL whose spawning call sits in unloaded history must
// still open that child). The legacy numeric route (`/s/<share>/3`)
// resolves against children(), whose order is task-appearance over the
// LOADED root messages and so drifts as history pages land - kept only so
// old links land somewhere. Shared with the classic chrome so every view
// lands on the same session
export function resolveSubSession(data: ShareData, sub: SubRoute | undefined): { sessionID: string; session: SessionLite } | undefined {
  if (sub == null) return undefined
  if (typeof sub === "string") {
    // any session of this share's TREE: a subagent can itself spawn one,
    // and a grandchild's parentID names the child, not the root
    if (sub === data.sessionID) return undefined
    const byId = new Map<string, SessionLite>()
    for (const s of data.session) if (s.id) byId.set(s.id, s)
    const s = byId.get(sub)
    if (!s) return undefined
    let cursor: SessionLite | undefined = s
    for (let hops = 0; hops < 16 && cursor?.parentID && cursor.parentID !== data.sessionID; hops++) cursor = byId.get(cursor.parentID)
    return cursor?.parentID === data.sessionID ? { sessionID: sub, session: s } : undefined
  }
  const hit = children(data).find((s) => s.index === sub)
  return hit ? { sessionID: hit.sessionID, session: hit.session } : undefined
}

export function resolveSessionID(data: ShareData, sub: SubRoute | undefined): string {
  return resolveSubSession(data, sub)?.sessionID ?? data.sessionID
}

import { children } from "../fold"
import type { SubRoute } from "../data-source"
import { terminalSkin } from "./terminal"
import { casefileSkin } from "./casefile"
import { blueprintSkin } from "./blueprint"
import { cinemaSkin } from "./cinema"
import { timelineSkin } from "./timeline"
import { letterpressSkin } from "./letterpress"
import { atlasSkin } from "./atlas"
import { teletypeSkin } from "./teletype"
import { groveSkin } from "./grove"
import { ConversationView } from "./conversation"

// the second CORE view (conversation-view PR): its own layout - not a
// BaseSessionView skin - so it registers directly. Continuous-only:
// focus mode is its one-turn surface, the paged toggle stays hidden.
registerView({
  id: "conversation",
  label: "conversation",
  mark: "▥",
  paged: false,
  component: (props) => <ConversationView {...props} />,
})

registerSkin(terminalSkin, { label: "terminal", mark: "❯" })
registerSkin(casefileSkin, { label: "casefile", mark: "◫" })
registerSkin(blueprintSkin, { label: "blueprint", mark: "⊞" })
registerSkin(cinemaSkin, { label: "cinema", mark: "⬒" })
registerSkin(timelineSkin, { label: "timeline", mark: "⋮" })
registerSkin(letterpressSkin, { label: "letterpress", mark: "A" })
registerSkin(atlasSkin, { label: "atlas", mark: "△" })
registerSkin(teletypeSkin, { label: "teletype", mark: "≣" })
registerSkin(groveSkin, {
  label: "grove",
  mark: "❧",
  settings: [
    { kind: "segmented", key: "groveThinking", label: "Thinking", hint: "thinking sits with the tools on the left; flip it to the reading column", options: [{ id: "left", label: "left, with tools" }, { id: "right", label: "right, with prompts" }] },
  ],
})
