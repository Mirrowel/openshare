/** @jsxImportSource @opentui/solid */

// OpenShare share chip on the OpenCode v2 TUI: one claim appended to the
// host's `sidebar.footer` slot (the v1 host renders the same state into
// `sidebar_title`, sidebar.tsx; the state itself lives in chip-state.ts).
// The claim is global - one render per session the host shows - and its
// input carries the session id; the binding is read from the host's
// reactive session store, so the chip updates the moment the server plugin
// writes it.
//
// Collapsible like the v1 chip, sharing its per-session memory, clock and
// colors (sidebar.tsx): the dot's tone is toneOf (green normal, blue = the
// server's governor at work, red = a problem, warning = paused), the arrow
// is its own click target, and the expanded block reads the engine's
// sync-state file.
//
// Same slot contract as v1: the payload must be box-rooted with text nodes
// as string-only leaves (a <span> may restyle a glyph).

import type { JSX } from "@opentui/solid"
import { For } from "solid-js"
import { join } from "node:path"
import { chipState, copyShareLink } from "./chip-state.js"
import { chipClock, chipMemory, chipSpoolRoot, dotColor, lineColor, readChipState, setChipSpoolRoot, toggleChip, type ChipTheme } from "./sidebar.js"
import { chipLines } from "./sync-state.js"
import type { SessionInfo } from "./core.js"
import { pickThemeToken, type V2TuiContext } from "./v2-types.js"

export function createV2SidebarChip(context: V2TuiContext, opts?: { onShareCommand?: () => void; spoolDir?: string }): () => void {
  const slot = context.ui.slot
  if (!slot) return () => undefined
  if (opts?.spoolDir) setChipSpoolRoot(opts.spoolDir)
  try {
    return slot({
      append: "sidebar.footer",
      // the host mounts `render` as a component (createComponent): it runs
      // once, so every store read must sit inside a tracked expression
      render: (props: { sessionID: string }): JSX.Element => {
        const sid = () => (typeof props?.sessionID === "string" ? props.sessionID : "")
        const chip = () =>
          chipState(sid() && context.data?.session ? (context.data.session.get(sid()) as unknown as SessionInfo | undefined) : undefined, sid())
        const token = (...path: string[]) => pickThemeToken(context.theme, ...path, "default") as string | undefined
        const theme = (): ChipTheme => ({
          text: token("text"),
          textMuted: token("text", "muted"),
          success: token("text", "feedback", "success"),
          error: token("text", "feedback", "error"),
          warning: token("text", "feedback", "warning"),
          info: token("text", "feedback", "info"),
        })
        const mem = () => (chip().status && sid() ? chipMemory(sid()) : undefined)
        // the open flag is the per-session one (the v1 chip shares it)
        const openState = () => mem()?.open[0]() ?? false
        const state = () => {
          const m = mem()
          if (!m) return undefined
          readChipState(m, join(chipSpoolRoot(), `${sid()}.sync-state.json`))
          return m.state[0]()
        }
        const lines = () => chipLines(state(), chipClock())
        // a verified-gone share opens the share manager instead of copying
        // a dead link; otherwise the click copies the link
        const click = async () => {
          const c = chip()
          if (c.anyGone) {
            opts?.onShareCommand?.()
            return
          }
          const url = c.url
          if (!url) return
          const copied = await copyShareLink(url)
          try {
            context.ui.toast.show({ title: "OpenShare", message: copied ? `Share link copied: ${url}` : `Share link: ${url}`, variant: copied ? "success" : "info", duration: 3500 })
          } catch {}
        }
        return (
          <box flexDirection="column" paddingLeft={1}>
            {chip().status ? (
              <box flexDirection="row">
                <box onMouseDown={click}>
                  <text fg={theme().text}>
                    <span style={{ fg: dotColor(state(), chip().anyGone, theme()) }}>{chip().anyGone ? "⊘" : "●"}</span> {chip().label}
                  </text>
                </box>
                {mem() ? (
                  <box onMouseDown={() => toggleChip(sid())}>
                    <text fg={theme().textMuted}>{openState() ? " ▾" : " ▸"}</text>
                  </box>
                ) : null}
              </box>
            ) : null}
            {mem() && openState() ? (
              <box flexDirection="column" paddingLeft={2}>
                <For each={lines()}>{(l) => <text fg={lineColor(l.tone, theme())}>{l.text}</text>}</For>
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
