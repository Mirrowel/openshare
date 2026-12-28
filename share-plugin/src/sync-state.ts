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
// lines, the dashboard's summary. None reads the clock itself; the caller
// passes `now` so a countdown re-renders without a re-read.

import { readFileSync } from "node:fs"
import { join } from "node:path"

export type SyncGov = {
  rows: number
  fair: number
  n: number
  budget: number
  bytes?: number
  /** the usage view: what today's rows went to (by the server's key
   *  class) and what asked for them (by the flush the plugin named) */
  kinds?: Record<string, number>
  triggers?: Record<string, number>
}

export type SyncServerState = {
  url: string
  /** the share's status as the engine last sent it */
  status: string
  /** a viewer has the page open (the chip's "watched" line) */
  watched: boolean
  viewers: number
  /** the host reports the share's own session working (a turn runs) */
  busy: boolean
  /** subagent sessions the host reports working right now */
  working: number
  /** the interval in force for the next change (ms); null while nothing is
   * scheduled mid-turn (turn mode with no viewer) */
  intervalMs: number | null
  lastFlushAt: number | null
  /** changes are waiting to be persisted */
  queued: boolean
  /** chunk-frames built but not sent yet */
  pending: number
  /** the server's write-governor factor (1 = not stretched) */
  pace: number
  /** live-hint interval while someone watches, else null */
  hintMs: number | null
  /** nothing is sent: paused here, or the server refuses writes */
  paused: boolean
  /** the server holds this share's writes back until this instant (ms) */
  parkUntil: number | null
  /** why: the day's row quota is gone, or the share is over its fair row share */
  park: "quota" | "fair" | null
  socket: "ws" | "http" | "down" | "connecting"
  error: string | null
  frozen: boolean
  /** frames this server refused for good (set aside, kept on disk, never
   * replayed): the share is missing their items */
  rejected: number
  /** operator numbers; present only when the socket authenticated with the
   * server's admin token (the server decides, the engine passes it on) */
  gov: SyncGov | null
}

export type SyncState = {
  v: 1
  sessionID: string
  /** epoch ms of the last change (never rewritten for a countdown) */
  at: number
  servers: SyncServerState[]
}

/** Assemble the published state; `servers` is already in display order. */
export function syncStateOf(input: { sessionID: string; servers: SyncServerState[] }, now: number): SyncState {
  return { v: 1, sessionID: input.sessionID, at: now, servers: input.servers }
}

/** The chip's dot. Red needs the user (a dead page, a refused or frozen
 * share, no way to reach the server); blue is the server's governor at
 * work (stretched intervals, or a write hold-back, which is its ceiling);
 * green is everything else. Red outranks blue. `now` makes an expired
 * hold-back count as none. */
export type Tone = "green" | "blue" | "red"
export function toneOf(state: SyncState | undefined, now = Infinity): Tone {
  if (!state || !state.servers.length) return "green"
  let blue = false
  for (const s of state.servers) {
    if (s.error || s.frozen || s.rejected > 0 || s.socket === "down" || s.status === "error") return "red"
    if (s.pace > 1.01 || (s.parkUntil && s.parkUntil > now)) blue = true
  }
  return blue ? "blue" : "green"
}

const fmtDur = (ms: number): string => {
  if (ms < 1000) return `${Math.max(0, Math.round(ms / 100)) / 10}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  return `${Math.round(ms / 60_000)}m`
}
const fmtClock = (ms: number) => new Date(ms).toISOString().slice(11, 16)
const fmtNum = (n: number) => n.toLocaleString("en-US")
/** The usage lines' words for the server's row classes and flush reasons. */
const ROW_KINDS: Record<string, string> = { content: "content", sealed: "sealed history", index: "index", skeleton: "skeleton", payloads: "payloads", control: "control", other: "other" }
const ROW_TRIGGERS: Record<string, string> = { sync: "sync", turn: "turn end", child: "child idle", settle: "settle", join: "join", connect: "connect", hint: "hint", final: "final", upkeep: "upkeep", other: "other" }
const countsLine = (counts: Record<string, number>, words: Record<string, string>) =>
  Object.entries(counts)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${words[k] ?? k} ${fmtNum(n)}`)
    .join(" · ")
const fmtFactor = (f: number) => (f < 10 ? f.toFixed(1) : String(Math.round(f)))
const fmtBytes = (n: number) => (n >= 1_048_576 ? `${(n / 1_048_576).toFixed(n >= 10_485_760 ? 0 : 1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`)

/** The one sync line for a server: what happens next and when. Nothing is
 *  scheduled while nothing waits (the interval is a rate limit on
 *  changes, not a clock), so an up-to-date share says so and names what
 *  its next change rides; a share with changes waiting counts down to the
 *  flush that carries them. */
export function syncLine(s: SyncServerState, now: number): string {
  if (s.paused) return "paused - nothing is sent"
  if (s.parkUntil && s.parkUntil > now) return s.park === "fair" ? `over today's row share - persisting again at ${fmtClock(s.parkUntil)} UTC` : `parked - server quota, back ${fmtClock(s.parkUntil)} UTC`
  if (s.intervalMs === null) return s.queued || s.pending > 0 ? "syncs at turn end" : "syncs at turn end - nothing waiting"
  const every = fmtDur(s.intervalMs)
  if (s.queued || s.pending > 0) {
    const due = s.lastFlushAt ? s.lastFlushAt + s.intervalMs : now
    return due > now ? `next sync in ${fmtDur(due - now)} - every ${every}` : `syncing now - every ${every}`
  }
  return `up to date${s.lastFlushAt ? ` - synced ${fmtDur(now - s.lastFlushAt)} ago` : " - never synced"} - the next change syncs within ${every}`
}

export type ChipLine = { text: string; tone?: Tone | "warning" | "muted" }

/** The expanded chip's rows for one server, each only when it says
 * something: a quiet share shows its sync line alone. */
export function serverLines(s: SyncServerState, now: number): ChipLine[] {
  const out: ChipLine[] = []
  if (s.status === "error") out.push({ text: "! the last turn ended in an error", tone: "red" })
  if (s.error) out.push({ text: `! ${s.error}`, tone: "red" })
  if (s.frozen) out.push({ text: "! frozen by the server - writes refused", tone: "red" })
  if (s.socket === "down") out.push({ text: "! server unreachable - retrying", tone: "red" })
  if (s.rejected > 0) out.push({ text: `! ${s.rejected} frame${s.rejected === 1 ? "" : "s"} refused by the server - the share misses its items (see the log)`, tone: "red" })
  if (s.watched) out.push({ text: `watched - ${s.viewers} viewer${s.viewers === 1 ? "" : "s"}`, tone: "green" })
  if (s.working) out.push({ text: `working: ${s.working} subagent${s.working === 1 ? "" : "s"}`, tone: "muted" })
  const held = !!(s.parkUntil && s.parkUntil > now)
  out.push({ text: syncLine(s, now), tone: s.paused ? "warning" : held || s.pace > 1.01 ? "blue" : undefined })
  if (s.watched && s.hintMs) out.push({ text: "live hints on" })
  if (s.pace > 1.01 && !held) out.push({ text: `server load x${fmtFactor(s.pace)} - sync stretched`, tone: "blue" })
  if (s.gov?.bytes) out.push({ text: `this share on the server: ${fmtBytes(s.gov.bytes)}`, tone: "muted" })
  if (s.gov) out.push({ text: `server ${fmtNum(s.gov.rows)} / ${fmtNum(s.gov.fair)} rows today - ${s.gov.n} active share${s.gov.n === 1 ? "" : "s"} - budget ${Math.round(s.gov.budget / 1000)}k` })
  // the usage view: a sync that changed something is ONE row (the content
  // row), whatever it carries; these lines say where the rest goes
  if (s.gov?.kinds && countsLine(s.gov.kinds, ROW_KINDS)) out.push({ text: `rows: ${countsLine(s.gov.kinds, ROW_KINDS)}`, tone: "muted" })
  if (s.gov?.triggers && countsLine(s.gov.triggers, ROW_TRIGGERS)) out.push({ text: `by: ${countsLine(s.gov.triggers, ROW_TRIGGERS)}`, tone: "muted" })
  return out
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Everything under the chip's header: a server label when several are
 * bound, each server's lines, or the note that nothing was published yet. */
export function chipLines(state: SyncState | undefined, now: number): ChipLine[] {
  if (!state) return [{ text: "no sync info yet - the engine publishes it on the next change", tone: "muted" }]
  const multi = state.servers.length > 1
  return state.servers.flatMap((s) => [...(multi ? [{ text: hostOf(s.url), tone: "muted" as const }] : []), ...serverLines(s, now)])
}

/** The engine's published state for a session, read once (the dialog reads
 * it when it opens). Undefined when nothing is published for the session
 * (not shared, or nothing changed yet). */
export function readSyncState(spoolDir: string, sid: string): SyncState | undefined {
  return parseSyncState(readFile(join(spoolDir, `${sid}.sync-state.json`)))
}

function readFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** A published state from its file text; undefined for anything else. */
export function parseSyncState(text: string | undefined): SyncState | undefined {
  if (text === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object") return undefined
  const s = parsed as { v?: unknown; servers?: unknown }
  if (s.v !== 1 || !Array.isArray(s.servers) || !s.servers.every((x) => x && typeof x === "object" && typeof (x as { url?: unknown }).url === "string")) return undefined
  return parsed as SyncState
}

/** The dashboard's one-line sync summary for a server block. */
export function syncSummary(s: SyncServerState | undefined, cfg: { syncMode: "live" | "turn"; debounceMs: number; unwatchedDebounceMs: number; hints: boolean }, now = Date.now()): string {
  if (!s) return "no sync info yet"
  const parts = [s.watched ? `watched · ${s.viewers} viewer${s.viewers === 1 ? "" : "s"}` : "unwatched"]
  if (s.intervalMs === null) parts.push("syncs at turn end")
  else {
    const due = s.lastFlushAt ? s.lastFlushAt + s.intervalMs : now
    parts.push(!(s.queued || s.pending > 0) ? "up to date" : due > now ? `next sync in ${fmtDur(due - now)}` : "syncing now")
    parts.push(`every ${fmtDur(s.intervalMs)}`)
  }
  if (s.paused) parts.push("paused")
  if (s.parkUntil && s.parkUntil > now) parts.push(s.park === "fair" ? "over its row share" : "parked")
  else if (s.pace > 1.01) parts.push(`stretched ×${fmtFactor(s.pace)}`)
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
    "The share server pays one stored row per sync that changed something: everything the sync carries (messages, a session's index, the share's status) rides the share's one content row. More rows go to history sealed into permanent storage, an index bucket that outgrows itself, and stored pictures. The free tier allows a fixed number of rows per day for the WHOLE server. To stay inside it:",
    `- Every share counts its own rows; today this one wrote ${fmtNum(gov.rows)} of its fair share ${fmtNum(gov.fair)} (${pct}%).`,
    `- The budget (${Math.round(gov.budget / 1000)}k rows) is split across the shares active today (${gov.n}), so one busy share cannot spend everyone's.`,
    ...(gov.kinds && countsLine(gov.kinds, ROW_KINDS) ? [`- Today's rows went to: ${countsLine(gov.kinds, ROW_KINDS)}.`] : []),
    ...(gov.triggers && countsLine(gov.triggers, ROW_TRIGGERS) ? [`- ...asked for by: ${countsLine(gov.triggers, ROW_TRIGGERS)}.`] : []),
    "- A share writing faster than its share allows is told to stretch its sync intervals (brake at once, ease back slowly); past its share with slack, its writes wait until a retry time - nothing is lost, the plugin keeps queueing and live viewers still see hints.",
    "- The row count resets at 00:00 UTC.",
    "",
    "Only the server's admin token receives these numbers; a user token never does.",
  ].join("\n")
}
