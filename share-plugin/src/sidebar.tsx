/** @jsxImportSource @opentui/solid */

// OpenShare sidebar chip: rendered into the `sidebar_title` slot
// (single_winner mode — our render replaces the default title block, so it
// re-renders the session title and appends the share state). The share
// state reads the live session store, so the chip updates the moment the
// server plugin writes the binding. The v2 host renders the same state
// into its `sidebar.footer` slot (sidebar-v2.tsx); both share chip-state.ts.
//
// COLLAPSIBLE (collapsed by default): the text is the dot + "re:share —
// click to copy link"; the arrow on its right is its own click target and
// expands the block under it (watched, the sync timer, server load, the
// quota park, problems, the operator line). The dot's tone is toneOf:
// green = normal, blue = the server's governor at work, red = a problem
// that needs the user.
//
// SYNC STATE comes from a file the engine writes next to its spool (one
// per session, content-compared - see sync-state.ts). The slot function
// runs inside the host's reactive scope and may run again on every store
// change, so everything stateful lives at module level: one signal per
// session for the open flag, one per session for the last read state, and
// a single 1s ticker that re-reads the files of sessions with a chip on
// screen and advances the clock the countdowns render from. Nothing is
// created per run, so nothing leaks per run.
//
// SLOT CONTRACT: (1) @opentui/core SlotRenderer is called as (ctx, props),
// CONTEXT FIRST. (2) The payload MUST be box-rooted: a text root with text
// children is not hostable through the slot machinery
// ("TextNodeRenderable only accepts strings..." on embed). Every proven
// consumer returns box-rooted trees (opencode's own default children,
// magic-context's sidebar, the host's slot self-test); text nodes stay
// LEAVES here (string content, or a <span> that only restyles a glyph, as
// the host's own footer status does).

import type { JSX } from "@opentui/solid"
import { createSignal, For } from "solid-js"
import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { chipState, copyShareLink } from "./chip-state.js"
import { loadConfig, moduleDir, spoolDirFor } from "./config.js"
import { chipLines, parseSyncState, toneOf, type SyncState } from "./sync-state.js"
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

// ---- per-session chip state (module level, see the header) --------------
type ChipMem = { open: ReturnType<typeof createSignal<boolean>>; state: ReturnType<typeof createSignal<SyncState | undefined>>; stamp: string; seenAt: number; gone: boolean }
const mem = new Map<string, ChipMem>()
/** An entry is dropped once its sync-state file is gone (the engine deletes
 * it on close and unshare) AND nothing rendered the chip for this long: a
 * chip on screen is never pruned, and the map follows the sessions that
 * still have a sync state instead of accumulating every session viewed. */
const CHIP_TTL_MS = 60_000
const POLL_MS = 1000
const [now, setNow] = createSignal(Date.now())
let ticker: ReturnType<typeof setInterval> | null = null

const memoryOf = (sid: string): ChipMem => {
  let m = mem.get(sid)
  if (!m) {
    m = { open: createSignal(false), state: createSignal<SyncState | undefined>(undefined), stamp: "", seenAt: 0, gone: false }
    mem.set(sid, m)
  }
  m.seenAt = Date.now()
  if (!ticker) {
    ticker = setInterval(tick, POLL_MS)
    // a ticker of its own must never hold the process open (a CLI run that
    // still renders a slot, the reactivity smoke)
    ticker.unref?.()
  }
  return m
}
/** The v2 chip (sidebar-v2.tsx) shares the per-session memory and the clock. */
export const chipMemory = memoryOf
export const chipClock = now

const readState = (m: ChipMem, path: string) => {
  try {
    const stamp = String(statSync(path).mtimeMs)
    if (stamp === m.stamp) return
    const text = readFileSync(path, "utf8")
    // only a file that PARSED counts as read: a torn or foreign body keeps
    // the last good state and is retried on the next tick
    const parsed = parseSyncState(text)
    if (!parsed) {
      m.stamp = ""
      return
    }
    m.stamp = stamp
    m.gone = false
    m.state[1](parsed)
  } catch (e) {
    m.stamp = ""
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      m.gone = true
      m.state[1](undefined)
    }
  }
}
export const readChipState = readState

/** The arrow's click: flips the session's open flag (shared by both chips). */
export function toggleChip(sid: string) {
  const m = memoryOf(sid)
  m.open[1](!m.open[0]())
}

function tick() {
  setNow(Date.now())
  const cutoff = Date.now() - CHIP_TTL_MS
  const root = spoolRoot
  for (const [sid, m] of mem) {
    if (m.gone && m.seenAt < cutoff) {
      mem.delete(sid)
      continue
    }
    readState(m, join(root, `${sid}.sync-state.json`))
  }
  if (!mem.size && ticker) {
    clearInterval(ticker)
    ticker = null
  }
}

let spoolRoot = spoolDirFor(loadConfig(moduleDir()))
/** Test seam and a config reload: where the engine's sync-state files live. */
export function setChipSpoolRoot(dir: string | undefined) {
  spoolRoot = dir ?? spoolDirFor(loadConfig(moduleDir()))
}
export const chipSpoolRoot = () => spoolRoot

export type ChipTheme = { text: string | undefined; textMuted: string | undefined; success: string | undefined; error: string | undefined; warning: string | undefined; info: string | undefined }

/** The dot's color: red outranks the paused warning (a frozen or dead
 * server must not hide behind a pause on another one), then blue, green. */
export function dotColor(state: SyncState | undefined, anyGone: boolean, theme: ChipTheme): string | undefined {
  if (anyGone) return theme.error
  const servers = state?.servers ?? []
  if (toneOf(state, now()) === "red") return theme.error
  if (servers.some((s) => s.paused)) return theme.warning
  return toneOf(state, now()) === "blue" ? theme.info : theme.success
}

export function lineColor(tone: string | undefined, theme: ChipTheme): string | undefined {
  return tone === "red" ? theme.error : tone === "blue" ? theme.info : tone === "warning" ? theme.warning : tone === "green" ? theme.success : theme.textMuted
}

export function createSidebarSlot(api: TuiPluginApi, opts?: { onShareCommand?: () => void; spoolDir?: string }) {
  if (opts?.spoolDir) setChipSpoolRoot(opts.spoolDir)
  return {
    slots: {
      sidebar_title: (ctx: TuiSlotContext, props: SidebarTitleProps): JSX.Element => {
        try {
          const sid = typeof props?.session_id === "string" ? props.session_id : ""
          const title = String(props?.title ?? "") || "Session"
          const session = sid ? (api.state.session.get(sid) as unknown as SessionInfo | undefined) : undefined
          const chip = chipState(session, sid)
          const theme = (ctx?.theme?.current ?? api.theme.current) as unknown as ChipTheme

          // chip on its own line under the title (takes the blank line that
          // separated the title block from the context blocks); clicking its
          // text copies the share link — proven pattern: onMouseDown on a
          // box. A verified-gone share renders dim (⊘) and clicking it opens
          // the share manager (verify + gone modal) instead of a dead copy.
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
          const m = chip.status && sid ? memoryOf(sid) : undefined
          if (m) readState(m, join(spoolRoot, `${sid}.sync-state.json`))
          const open = m ? m.open[0] : () => false
          const state = m ? m.state[0] : () => undefined
          const lines = () => chipLines(state(), now())
          const el = (
            <box flexDirection="column" paddingRight={1}>
              <text fg={theme.text}>{title}</text>
              {chip.status ? (
                <box flexDirection="row">
                  <box onMouseDown={copyLink}>
                    <text fg={chip.anyGone ? theme.error : theme.text}>
                      <span style={{ fg: dotColor(state(), chip.anyGone, theme) }}>{chip.anyGone ? "⊘" : "●"}</span> {chip.label}
                    </text>
                  </box>
                  {m ? (
                    <box onMouseDown={() => toggleChip(sid)}>
                      <text fg={theme.textMuted}>{open() ? " ▾" : " ▸"}</text>
                    </box>
                  ) : null}
                </box>
              ) : null}
              {m && open() ? (
                <box flexDirection="column" paddingLeft={2}>
                  <For each={lines()}>{(l) => <text fg={lineColor(l.tone, theme)}>{l.text}</text>}</For>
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

