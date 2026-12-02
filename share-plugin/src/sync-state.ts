// Sync state the engine publishes for the TUI (sidebar chip + dialog).
//
// The TUI process cannot reach the engine's memory, and the session
// metadata it does read is coalesced over half a minute. This is the live
// channel for the facts that move minute to minute: one small JSON file
// per session under the spool root, rewritten only when its content
// changes (the engine's publishSyncState). Every number in it comes from
// frames the server already sends (acks, init-ok) or from local state, so
// showing it costs a share server nothing.
//
// The pure readers at the bottom run in the TUI: the chip's tone and its
// expanded lines. toneOf/lineFor never read the clock themselves; the
// caller passes `now` so a countdown re-renders without a re-read.

import { readFileSync } from "node:fs"
import { join } from "node:path"

export type SyncGov = { rows: number; fair: number; n: number; budget: number }

export type SyncServerState = {
  url: string
  /** the share's status as the engine last sent it */
  status: string
  mode: "live" | "turn"
  watched: boolean
  viewers: number
  /** persistence interval in force right now (ms); null when nothing is
   * scheduled mid-turn (turn mode with no viewer) */
  intervalMs: number | null
  /** the configured interval the cadence rests on (watched or unwatched) */
  baseMs: number
  lastFlushAt: number | null
  /** changes are waiting to be persisted */
  queued: boolean
  /** chunk-frames built but not sent yet */
  pending: number
  /** the server's write-governor factor (1 = not stretched) */
  pace: number
  /** live-hint interval while someone watches, else null */
  hintMs: number | null
  paused: boolean
  /** the server's daily write quota is gone until this instant (ms), else null */
  quotaUntil: number | null
  socket: "ws" | "http" | "down" | "connecting"
  error: string | null
  frozen: boolean
  rev: number
  /** operator numbers; present only when the socket authenticated with the
   * server's admin token (the server decides, the engine passes it on) */
  gov: SyncGov | null
}

export type SyncState = {
  v: 1
  sessionID: string
  status: string
  busy: boolean
  /** epoch ms of the last change (not rewritten for a countdown) */
  at: number
  servers: SyncServerState[]
}

/** Assemble the published state; `servers` is already in display order. */
export function syncStateOf(input: { sessionID: string; status: string; busy: boolean; servers: SyncServerState[] }, now: number): SyncState {
  return { v: 1, sessionID: input.sessionID, status: input.status, busy: input.busy, at: now, servers: input.servers }
}

/** The chip's dot. Red needs the user (a dead page, a refused or frozen
 * share, no way to reach the server); blue is the server's governor at
 * work (stretched intervals, or the quota park that is its ceiling);
 * green is everything else. Red outranks blue. */
export type Tone = "green" | "blue" | "red"
export function toneOf(state: SyncState | undefined): Tone {
  if (!state || !state.servers.length) return "green"
  let blue = false
  for (const s of state.servers) {
    if (s.error || s.frozen || s.socket === "down" || s.status === "error") return "red"
    if (s.pace > 1.01 || s.quotaUntil) blue = true
  }
  return blue ? "blue" : "green"
}

const fmtDur = (ms: number): string => {
  if (ms < 1000) return `${Math.max(0, Math.round(ms / 100)) / 10}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  return `${Math.round(ms / 60_000)}m`
}

/** The one sync line for a server: what happens next and when. */
export function syncLine(s: SyncServerState, now: number): string {
  if (s.paused) return "paused - nothing is sent"
  if (s.quotaUntil && s.quotaUntil > now) return `parked - server quota, back ${new Date(s.quotaUntil).toISOString().slice(11, 16)} UTC`
  if (s.intervalMs === null) return s.queued ? "syncs at turn end" : "syncs at turn end - nothing waiting"
  if (s.queued || s.pending > 0) {
    const due = s.lastFlushAt ? s.lastFlushAt + s.intervalMs : now
    return due > now ? `next sync in ${fmtDur(due - now)} - every ${fmtDur(s.intervalMs)}` : `syncing now - every ${fmtDur(s.intervalMs)}`
  }
  return `last sync ${s.lastFlushAt ? fmtDur(now - s.lastFlushAt) + " ago" : "never"} - every ${fmtDur(s.intervalMs)}`
}

/** The expanded chip's rows for one server, each only when it says
 * something: a quiet share shows its sync line alone. */
export function serverLines(s: SyncServerState, now: number): Array<{ text: string; tone?: Tone | "warning" }> {
  const out: Array<{ text: string; tone?: Tone | "warning" }> = []
  if (s.error) out.push({ text: `! ${s.error}`, tone: "red" })
  if (s.frozen) out.push({ text: "! frozen by the server - writes refused", tone: "red" })
  if (s.socket === "down") out.push({ text: "! server unreachable - retrying", tone: "red" })
  if (s.watched) out.push({ text: `watched - ${s.viewers} viewer${s.viewers === 1 ? "" : "s"}`, tone: "green" })
  out.push({ text: syncLine(s, now), tone: s.quotaUntil || s.pace > 1.01 ? "blue" : undefined })
  if (s.watched && s.hintMs) out.push({ text: "live hints on" })
  if (s.pace > 1.01 && !(s.quotaUntil && s.quotaUntil > now)) out.push({ text: `server load x${s.pace < 10 ? s.pace.toFixed(1) : Math.round(s.pace)} - sync stretched`, tone: "blue" })
  if (s.gov) out.push({ text: `server ${s.gov.rows.toLocaleString()} / ${s.gov.fair.toLocaleString()} rows today - ${s.gov.n} active share${s.gov.n === 1 ? "" : "s"} - budget ${Math.round(s.gov.budget / 1000)}k` })
  return out
}

/** True when the file on disk is one this build can read. */
export function isSyncState(v: unknown): v is SyncState {
  return !!v && typeof v === "object" && (v as { v?: unknown }).v === 1 && Array.isArray((v as { servers?: unknown }).servers)
}

/** The engine's published state for a session, read once (the dialog reads
 * it when it opens; the chip polls it). Undefined when the engine has not
 * published anything for the session (not shared, or nothing changed yet). */
export function readSyncState(spoolDir: string, sid: string): SyncState | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(spoolDir, `${sid}.sync-state.json`), "utf8"))
  } catch {
    return undefined
  }
  return isSyncState(parsed) ? parsed : undefined
}

/** The dashboard's one-line sync summary for a server block. */
export function syncSummary(s: SyncServerState | undefined, cfg: { syncMode: "live" | "turn"; debounceMs: number; unwatchedDebounceMs: number; hints: boolean }): string {
  if (!s) return "no sync info yet"
  const parts = [s.watched ? `watched · ${s.viewers} viewer${s.viewers === 1 ? "" : "s"}` : "unwatched"]
  parts.push(s.intervalMs === null ? "syncs at turn end" : `every ${fmtDur(s.intervalMs)}`)
  if (s.paused) parts.push("paused")
  if (s.quotaUntil) parts.push("parked")
  else if (s.pace > 1.01) parts.push(`stretched ×${s.pace < 10 ? s.pace.toFixed(1) : Math.round(s.pace)}`)
  return parts.join(" · ")
}

/** The help page behind the dashboard's Sync row. */
export function SYNC_HELP(cfg: { syncMode: "live" | "turn"; debounceMs: number; unwatchedDebounceMs: number; hints: boolean; hintMs: number }): string {
  return [
    "## How this share syncs",
    "",
    `Mode: ${cfg.syncMode}. ${cfg.syncMode === "turn" ? "Nothing is written mid-turn while nobody watches; the turn lands whole at its end." : "Changes persist on the interval below."}`,
    `Watched (a viewer has the page open): every ${fmtDur(cfg.debounceMs)}. A viewer arriving flushes at once, so the page is current the moment someone looks.`,
    `Unwatched: every ${fmtDur(cfg.unwatchedDebounceMs)}. Ten seconds after the last viewer leaves, the cadence falls back to this.`,
    cfg.hints ? `Live hints: on, every ${fmtDur(cfg.hintMs)} while someone watches (never stored, no server writes).` : "Live hints: off - the page moves only on syncs.",
    "",
    "Turn end, opencode exit, pause/unpause and a viewer arriving always flush immediately, whatever the interval.",
    "Under server load the governor stretches these intervals (the chip turns blue); the page still looks live through hints.",
  ].join("\n")
}

/** The help page behind the dashboard's Server budget row (admins only). */
export function GOV_HELP(gov: SyncGov): string {
  const pct = gov.fair > 0 ? Math.min(999, Math.round((gov.rows / gov.fair) * 100)) : 0
  return [
    "## Server write budget",
    "",
    "The share server pays one stored row per changed item per sync (a message, a session index, the share's meta) and its free tier allows a fixed number of rows per day for the WHOLE server. To stay inside it:",
    `- Every share counts its own rows; today this one wrote ${gov.rows.toLocaleString()} of its fair share ${gov.fair.toLocaleString()} (${pct}%).`,
    `- The budget (${Math.round(gov.budget / 1000)}k rows) is split across the shares active today (${gov.n}), so one busy share cannot spend everyone's.`,
    "- A share writing faster than its share allows is told to stretch its sync intervals (brake at once, ease back slowly); past its share with slack, its writes wait until a retry time - nothing is lost, the plugin keeps queueing and live viewers still see hints.",
    "- The row resets at 00:00 UTC.",
    "",
    "Only the server's admin token receives these numbers; a user token never does.",
  ].join("\n")
}
