/** @jsxImportSource @opentui/solid */

// OpenShare sidebar chip: rendered into the `sidebar_title` slot
// (single_winner mode — our render replaces the default title block, so it
// re-renders the session title and appends the share state). The share
// state reads the live session store, so the chip updates the moment the
// server plugin writes the binding. The v2 host renders the same state
// into its `sidebar.footer` slot (sidebar-v2.tsx); both share chip-state.ts.
//
// SLOT CONTRACT: (1) @opentui/core SlotRenderer is called as (ctx, props),
// CONTEXT FIRST. (2) The payload MUST be box-rooted: a text root with text
// children is not hostable through the slot machinery
// ("TextNodeRenderable only accepts strings..." on embed). Every proven
// consumer returns box-rooted trees (opencode's own default children,
// magic-context's sidebar, the host's slot self-test); text nodes stay
// LEAVES here, string content only.

import type { JSX } from "@opentui/solid"
import { chipState, copyShareLink } from "./chip-state.js"
import type { SessionInfo } from "./core.js"
import type { TuiPluginApi, TuiSlotContext } from "@opencode-ai/plugin/tui"
/** value -> `kind:preview` so the log shows TYPES (the crash was a type bug) */
export function dbg(v: unknown, depth = 0): string {
  const t = typeof v
  if (v === null) return "null"
  if (t === "string") return `str(${(v as string).length}):${JSON.stringify((v as string).slice(0, 60))}`
  if (t === "number" || t === "boolean" || t === "bigint") return `${t}:${String(v)}`
  if (t === "undefined") return "undef"
  if (t === "function") return `fn:${(v as { name?: string }).name || "anon"}`
  if (Array.isArray(v)) return `arr[${v.length}]:[${v.slice(0, 6).map((x) => dbg(x, depth + 1)).join(",")}]`
  if (depth >= 3) return "obj:…"
  try {
    const keys = Object.keys(v as object)
    return `obj{${keys.slice(0, 8).join(",")}}` + (depth < 2 ? `{${keys.slice(0, 8).map((k) => `${k}=${dbg((v as Record<string, unknown>)[k], depth + 1)}`).join(",")}}` : "")
  } catch {
    return "obj:?}"
  }
}

/** no-op: the TUI debug log file was a crash-hunt aid and must not write
 * to temp any more (owner request 2026-10-21) */
export function dbgLog(_line: string): void {}

type SidebarTitleProps = {
  session_id: string
  title: string
  share_url?: string
}

export function createSidebarSlot(api: TuiPluginApi, opts?: { onShareCommand?: () => void }) {
  return {
    slots: {
      sidebar_title: (ctx: TuiSlotContext, props: SidebarTitleProps): JSX.Element => {
        try {
          const sid = typeof props?.session_id === "string" ? props.session_id : ""
          const title = String(props?.title ?? "") || "Session"
          const session = sid ? (api.state.session.get(sid) as unknown as SessionInfo | undefined) : undefined
          const chip = chipState(session, sid)
          const theme = ctx?.theme?.current ?? api.theme.current

          // chip on its own line under the title (takes the blank line that
          // separated the title block from the context blocks); clicking it
          // copies the share link — proven pattern: onMouseDown on a box.
          // A verified-gone share renders dim (⊘) and clicking opens the
          // share manager (verify + gone modal) instead of a dead copy.
          const copyLink = async () => {
            if (chip.anyGone) {
              opts?.onShareCommand?.()
              return
            }
            const url = chip.url
            if (!url) return
            const copied = await copyShareLink(url)
            try {
              api.ui.toast({ variant: copied ? "success" : "info", title: "OpenShare", message: copied ? `Share link copied: ${url}` : `Share link: ${url}`, duration: 6000 })
            } catch {}
          }
          const fg = chip.anyGone ? theme.error : theme.success
          const el = (
            <box flexDirection="column" paddingRight={1}>
              <text fg={theme.text}>{title}</text>
              {chip.status ? (
                <box onMouseDown={copyLink}>
                  <text fg={fg}>{chip.label}</text>
                </box>
              ) : null}
            </box>
          )
          return el
        } catch (error) {
          throw error
        }
      },
    },
  }
}
