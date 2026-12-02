/** @jsxImportSource @opentui/solid */

// OpenShare share chip on the OpenCode v2 TUI: one claim appended to the
// host's `sidebar.footer` slot (the v1 host renders the same state into
// `sidebar_title`, sidebar.tsx; the state itself lives in chip-state.ts).
// The claim is global - one render per session the host shows - and its
// input carries the session id; the binding is read from the host's
// reactive session store, so the chip updates the moment the server plugin
// writes it.
//
// Same slot contract as v1: the payload must be box-rooted with text nodes
// as string-only leaves (see sidebar.tsx).

import type { JSX } from "@opentui/solid"
import { chipState, copyShareLink } from "./chip-state.js"
import type { SessionInfo } from "./core.js"
import { pickThemeToken, type V2TuiContext } from "./v2-types.js"

export function createV2SidebarChip(context: V2TuiContext, opts?: { onShareCommand?: () => void }): () => void {
  const slot = context.ui.slot
  if (!slot) return () => undefined
  try {
    return slot({
      append: "sidebar.footer",
      // the host mounts `render` as a component (createComponent): it runs
      // once, so every store read must sit inside a tracked expression
      render: (props: { sessionID: string }): JSX.Element => {
        const sid = () => (typeof props?.sessionID === "string" ? props.sessionID : "")
        const chip = () =>
          chipState(sid() && context.data?.session ? (context.data.session.get(sid()) as unknown as SessionInfo | undefined) : undefined, sid())
        const fg = () => (chip().anyGone ? pickThemeToken(context.theme, "text", "feedback", "error", "default") : pickThemeToken(context.theme, "text", "feedback", "success", "default")) as string | undefined
        const defaultFg = () => context.theme.text.default as string | undefined
        // a verified-gone share opens the share manager instead of copying
        // a dead link; otherwise the click copies the link
        const click = async () => {
          const state = chip()
          if (state.anyGone) {
            opts?.onShareCommand?.()
            return
          }
          const url = state.url
          if (!url) return
          const copied = await copyShareLink(url)
          try {
            context.ui.toast.show({ title: "OpenShare", message: copied ? `Share link copied: ${url}` : `Share link: ${url}`, variant: copied ? "success" : "info", duration: 6000 })
          } catch {}
        }
        return (
          <box flexDirection="column" paddingLeft={1}>
            {chip().status ? (
              <box onMouseDown={click}>
                <text fg={fg() ?? defaultFg()}>{chip().label}</text>
              </box>
            ) : null}
          </box>
        )
      },
    })
  } catch {
    // an older beta without the slot tree: no chip
    return () => undefined
  }
}
