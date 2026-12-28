// Open(code)Share — the forwarding engine.
//
// Design contract (unchanged from the original single file):
//  - Dumb forwarder: it forwards events, never diffs. Delivery reliability
//    = ack + retain-until-acked disk spool (temporary buffer, replayed on
//    reconnect) + the share binding persisted INSIDE opencode (session
//    metadata) so recovery never depends on the spool.
//  - One share per MAIN session; child sessions (session info.parentID)
//    route into the parent's share. (message info.parentID is the
//    replied-to message — NOT a subagent marker.)
//  - Status = last signal: busy -> live; idle -> completed, or error if
//    any part error / retry was seen. Always resumable.
//  - Model label: config template ($Provider/$Model placeholders,
//    literals as-is, "" hides) resolved from the user message's actual
//    model; rides every user message (robust, free).
//  - Optional read auth: authLogin/authPassword are sent on create AND
//    attach (resume retroactively applies/updates credentials; empty on
//    attach REMOVES protection — an intentional owner action).
//  - Mismatch protocol: attach refused / share gone / worker rev below
//    our acked rev -> fresh create (never merge into a bad base); nacked
//    or dropped frames -> spool replay; stale extras -> left for the
//    next prompt's keyed merge to correct. All logged loudly.
//  - Undo needs nothing here: opencode publishes info.revert on the
//    session item; the viewer hides the reverted range while it is set.
//
// Share modes:
//  - "all": every session shares from its first event (the CI shape —
//    behavior identical to the original single-file plugin).
//  - "manual": sessions stay dormant until metadata.openshare.enabled is
//    set on the MAIN session (the TUI /share flow). Activation runs a
//    full backfill (session tree, messages, parts, models, diff) through
//    the same keyed queue, so a share started mid-session is complete.
//    Clearing the flag (or deleting the key) deletes the share — the
//    same path as session.deleted.
//
// Session metadata shape (metadata.openshare):
//  - all-mode binding: { id, secret, rev, url }
//  - manual-mode:      { id, secret, rev, url, enabled: true, opts? }
//    opts: { ttlHours?, authLogin?, authPassword?, modelLabel? } optional
//    per-session overrides (capture at activation; modelLabel applies
//    immediately, the rest at create/attach).
//  - The plugin strips this key from everything it syncs — the write
//    secret must never reach viewers.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { createHash, randomBytes } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { METADATA_KEY, DEFAULTS, configHomePath, configSourceMap, deleteShareOverrides, loadConfig, resolveShareMode, spoolDirFor, URL_FILE_NONE, resolveServer, saveServerToken, saveShareOverrides, type ShareConfig, type ShareMode, type ServerEntry } from "./config.js"
import { resolveFor } from "./share-settings.js"
import { syncStateOf, type SyncGov, type SyncServerState } from "./sync-state.js"
import { pairPromptID, promptChanged, type PairMsg } from "./task-pairing.js"
import { CONTRACT_VERSION, cursorFor, isV2NativeMessage, itemTombstone, messageTombstone, normalizeV1Diff, normalizeV1Message } from "./contract.js"
import { isV2Page, walkMessagePages } from "./backfill-pages.js"
import { attachmentChunks, withoutKnown, SYNC_FRAME_BYTES, SYNC_FRAME_ITEMS, SYNC_HTTP_BYTES, chunkedFrames } from "./sync-frames.js"
import { queueBindingWrite } from "./binding-queue.js"
import { activeRules, holdSecretTail, redactItem, type RedactionHit } from "./redact.js"
import { installWireCapture, onWireRequest, WIRE_HEADER } from "./wire-capture.js"
import { normalizeWireTools, scanWireRequest, type WireRequest } from "./wire-request.js"
import { ATTACHMENT_TYPE } from "./attachments.js"
import { ImageShrinker } from "./images.js"

// --- minimal structural types (hand-written: the standalone bundle must
// not depend on the plugin SDK at runtime; shapes verified against
// opencode 1.18.x) --------------------------------------------------------

export type SessionModel = { providerID?: string; modelID?: string }
export type SessionInfo = {
  id: string
  parentID?: string
  title?: string
  time?: Record<string, unknown>
  metadata?: Record<string, unknown>
  [key: string]: unknown
}
export type MessageInfo = {
  id: string
  sessionID: string
  role?: string
  model?: SessionModel
  [key: string]: unknown
}
export type PartInfo = {
  id: string
  messageID: string
  sessionID: string
  state?: { status?: string; [key: string]: unknown }
  [key: string]: unknown
}

export type ShareEvent =
  | { type: "session.created" | "session.updated"; sessionID: string; info: SessionInfo }
  | { type: "session.status"; sessionID: string; status: { type: string } }
  | { type: "message.updated"; sessionID: string; info: MessageInfo }
  | { type: "message.part.updated"; sessionID: string; part: PartInfo }
  | { type: "session.diff"; sessionID: string; diff: unknown }
  | { type: "session.deleted"; sessionID: string }

export type SessionOpts = {
  ttlHours?: number
  authLogin?: string
  authPassword?: string
  modelLabel?: string
  /** Sticky custom share title: set = the page keeps this title and ignores
   * session renames; unset = the live session title auto-syncs. */
  title?: string
  /** Per-share pause: stop syncing (the spool keeps queueing for backfill)
   * while the server keeps the page on its last status. */
  paused?: boolean
}

type Binding = { id: string; secret: string; rev: number; url: string }

/** One chunk-frame a remote holds until the server acks it. `seal` marks
 * the last chunk of a session backfill: the server empties its write
 * window after applying it. */
/** `raw` marks a frame built while its remote's capability was still
 *  unknown (its handshake had not answered): it holds the flush's ORIGINAL
 *  items and becomes the frames that server takes once the handshake did
 *  (see materialize). */
type PendingFrame = { items: unknown[]; status: string; seq?: number; wire?: string; sent?: boolean; seal?: true; raw?: true; busy?: string[]; why?: string }

/** Unanswered sends of ONE frame in a row before it is set aside. */
const FRAME_STRIKES = 3

/** One server's transport state within a session's fan-out: its share,
 * socket handshake, spooled frames and socket policy are independent of
 * every other server's. Content comes from the shared session queue. */
type RemoteState = {
  url: string
  shareId: string | null
  secret: string | null
  ackedRev: number
  ws: WebSocket | null
  wsReady: boolean
  connecting: boolean
  socketSeq: number
  initTimer: ReturnType<typeof setTimeout> | null
  initWasAttach: boolean
  /** an attach in flight is an opts re-sync, not a (re)connect */
  resync?: boolean
  /** viewers the server reports on this share (ack/init/viewers frames) */
  viewers: number
  /** live mode: a viewer has the share open (held through a 10s grace
   * after the last one leaves, so a reconnecting viewer never flips the
   * cadence). Persistence rides debounceMs; unwatched rides
   * unwatchedDebounceMs, or nothing at all in turn mode. */
  watched: boolean
  unwatchTimer: ReturnType<typeof setTimeout> | null
  /** chunks built for a remote whose interval has not elapsed yet: sent
   * by this timer, or by the next flush that finds the remote due */
  holdTimer: ReturnType<typeof setTimeout> | null
  lastFlushAt: number
  /** the next flush sends regardless of the interval (a viewer just arrived) */
  forceNext: boolean
  /** the server's daily write quota is exhausted: park until it resets */
  quotaRemote?: boolean
  /** the share is past its fair share of the day's row budget: no
   * persisted flush until the server's retry (hints keep flowing) */
  fairRemote?: boolean
  fairTimer: ReturnType<typeof setTimeout> | null
  quotaTimer: ReturnType<typeof setTimeout> | null
  /** live hints: running frame number per persisted rev, and a viewer
   * that joined while the share was live waits on a whole-item snapshot */
  hseq: number
  snapshotNext: boolean
  /** the emission this remote last received; behind hintEmits = it missed
   * hints while its flush was in flight */
  hintSeen: number
  /** the server's viewer-attach counter (a rewinding viewer rejoins
   * without changing the count; the counter still moves) */
  joins: number
  /** the id a CREATE will open its socket on (minted client-side: one
   * socket per share, on the share's own object, so the id precedes the
   * connection); dropped when the server refuses it as taken */
  pendingId: string | null
  /** what this server last reported for the pause gate (init-ok / ack):
   * the engine's gate is the union over remotes - see reconcilePause */
  serverPaused: boolean | undefined
  backoff: number
  /** deferred backoff reset: released after 30s of socket stability or a
   * second acked sync — never right after init (init-then-drop servers
   * would cycle at 1/s otherwise) */
  backoffResetTimer: ReturnType<typeof setTimeout> | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  intentionalClose: boolean
  connectQueued: boolean
  /** identity dead-end for THIS server (frozen owner, unenrollable
   * private server): stop reconnecting it; other servers unaffected. */
  authBlocked: boolean
  pending: PendingFrame[] // chunk-frames awaiting ack (spool; wire = prebuilt frame string)
  /** frames the server refused for good on this remote: set aside, kept
   * on disk next to the queue, never replayed (see setAside) */
  rejected: number
  /** a frame is sent and unanswered: when the timer fires the socket is
   * treated as lost (reconnect, replay). No server sits on a frame for
   * long: the heaviest measured takes seconds */
  ackTimer: ReturnType<typeof setTimeout> | null
  /** unanswered or unclassified-refused sends per frame seq. Keyed by
   * seq, not held on the frame: every reconnect reloads the queue from
   * disk and with it new frame objects. An ack retires its frame's
   * entry; at FRAME_STRIKES the frame is set aside. */
  strikes: Map<number, number>
  frozenRemote?: boolean // server froze the owner mid-session: stop writing
  /** The server answered a write with "share paused". A standing state,
   * not a fault: nothing is logged or reconnected, and the local pause
   * logic (spool keeps queueing, unpause drains) owns the recovery. */
  pausedRemote?: boolean
  warnedNoGate?: boolean // B2: one-shot "requested gate missing" warning sent
  spoolAppendFailed?: boolean // last append errored: memory-only frame exists
  spoolSaveTimer: ReturnType<typeof setTimeout> | null // debounced ack-path spool rewrite
  authWaiter?: (() => void) | undefined // frame-auth handshake resolver
  announced: boolean
  settleTimer: ReturnType<typeof setTimeout> | null
  idleDropTimer: ReturnType<typeof setTimeout> | null
  /** attach refused on credential grounds: do NOT auto-recreate; the TUI
    * offers copy-debug / share-new / don't-share (headless: share-new). */
  collided: string | null
  /** operator numbers the server attaches to acks for an admin token */
  gov?: SyncGov
  /** epoch ms the quota park ends at, while parked */
  quotaUntil?: number
  /** the server resolves `media:` references (its handshake said so): a
   *  message too large for the item cap sends its payloads as items */
  atts?: boolean
  /** attachment hashes the server holds (its handshake lists them, every
   *  acked chunk adds its own): never sent again */
  attsKnown?: Set<string>
}

type SessionState = {
  sid: string
  client: ClientApi | undefined
  queue: Map<string, unknown> // key -> item (not yet sent)
  /** pictures of the queue are being re-encoded; the flush runs when they are ready,
   *  forced if any flush asked for it meanwhile */
  shrinking?: Promise<unknown> | undefined
  shrinkForce?: boolean
  timer: ReturnType<typeof setTimeout> | null
  metaTimer: ReturnType<typeof setTimeout> | null
  completedTimer: ReturnType<typeof setTimeout> | null
  lastFlushAt: number
  statusEpoch: number
  remotes: Map<string, RemoteState> // url -> transport state (fan-out)
  status: string
  /** a turn is running (host said busy, no idle since): only then does
   * new content ride the cadence; an event on a settled session is a
   * user's or the host's action and lands at once */
  busy: boolean
  /** subagent sessions the host reports working right now (their status
   * events route to the parent's state); each rides every frame as part
   * of the share's working set */
  busyKids: Set<string>
  /** subagents already running when the engine met the share (a plugin
   * restart inside a turn): the host republishes no busy for work that is
   * already under way, so the status map read at activation is the only
   * word on them until they idle */
  hostBusy: Set<string>
  badSignal: boolean
  lastSentStatus: string | null
  /** the working set the last frame built named, joined: a change in it
   * alone is a frame too */
  lastSentBusy: string
  /** the working set last told to watched viewers by hint */
  hintBusyKey: string
  /** the next flush that carries items ends a session backfill: its last
   * chunk tells the server to seal (the window then holds the whole
   * backfill). Set when a backfill queued items; a flush with no items
   * leaves it for the next one */
  sealNext: boolean
  closed: boolean
  /** last create/attach refusal reason surfaced to the TUI (cleared on a
   * successful init-ok); rides the session binding so /share failures can
   * say WHY instead of a generic timeout */
  lastError: string | null
  /** server/token policy clamped our requested TTL: {requested, effective} */
  ttlClamped: { requested: number; effective: number } | null
  binding: Record<string, unknown> | null // mirrors what was written into session metadata (v2 map)
  bindingQueried: boolean
  /** per-session server opt-outs (TUI "stop sharing here" / "leave as-is"):
   * the engine never (re)creates remotes for these urls on this session */
  optOuts: Set<string>
  // manual-mode bookkeeping
  opts: SessionOpts | undefined
  /** per-share pause flag (resolved from the share-settings tier at
   * activation and on every opts change) */
  paused: boolean
  /** the "frames queued under pause" line printed once per pause */
  pausedParkLogged: boolean
  /** Live hints (never persisted): message items changed since the last
   * persist, their content as of the last hint, and the deltas not yet
   * sent. Active only while a remote is watched (hintOn). */
  hintOn: boolean
  /** the hint timer's current interval (follows the governor's advice) */
  hintMs: number
  hintTimer: ReturnType<typeof setInterval> | null
  /** the TUI's sync-state file: last body written (content-compared) */
  lastSyncState?: string
  syncStateTimer: ReturnType<typeof setTimeout> | null
  syncStateWarned?: boolean
  hintItems: Map<string, unknown>
  hintDirty: Set<string>
  hintByMsg: Map<string, string>
  hintBase: Map<string, string>
  /** v1 token deltas landed since the last hint tick, by message: the
   * merged parts grow per token, the message is normalized (and passes
   * the trust pass) once per tick, not per token. */
  hintDelta: Map<string, string>
  /** counts hint emissions: a remote that missed one (its flush was in
   * flight) gets a snapshot when its ack arrives */
  hintEmits: number
  /** when the owner's own settings last set the pause gate (applyOpts):
   * the server reconcile stands down for PAUSE_LOCAL_GRACE_MS after it */
  pausedChangedAt: number
  /** slow probe while parked: the server pushes nothing to the plugin's
   * socket, so this is how a parked engine learns of an out-of-band
   * unpause (the ack carries the pause state) */
  parkedProbe: ReturnType<typeof setInterval> | null
  activated: boolean
  wroteBinding: boolean
  /** any remote completed a handshake — used to detect LATER creates
   * (fan-out adds, post-mismatch recreates) which need a history backfill */
  everConnected: boolean
  /** contract v2 merge state: v1 hosts stream parts separately; the v2
   * item embeds content, so the engine holds the assembled view per
   * message and re-emits the normalized whole on every update */
  merged: Map<string, { info?: Record<string, unknown>; parts: Map<string, Record<string, unknown>> }>
  /** content hash of the LAST item enqueued per key: identical re-feeds
   * (v2 hosts re-sync the whole transcript on every refresh; unchanged
   * session info on every session.updated) are skipped instead of being
   * flushed to every remote, bumping rev and re-folding every viewer.
   * Cleared on activation — re-activation re-backfills by design. */
  sentHash: Map<string, string>
}

type Message = { info?: Record<string, unknown>; parts?: Record<string, unknown>[] }

/** Server-authoritative socket policy (WS init ack + /health). */
/** The server's write governor advice for one share (tools/pace.mjs): the
 * plugin stretches its own base intervals by `factor`, inside the
 * server's ceilings; `hintMs` is the floor the server's REQUEST budget
 * puts under the hint interval (0 = none), so hints slow first and
 * persistence follows only the row factor. Factor 1 = no advice. */
type Pace = { factor: number; liveMaxMs: number; unwatchedMaxMs: number; hintMaxMs: number; hintMs: number }

const NO_PACE: Pace = { factor: 1, liveMaxMs: Infinity, unwatchedMaxMs: Infinity, hintMaxMs: Infinity, hintMs: 0 }

type ServerPolicy = {
  mode: "persistent" | "turn"
  turnGraceMs: number
  idleDropMs: number
  finalizeAfterMs: number
  debounceMinMs: number
  debounceMaxMs: number
  completedDelayMaxMs: number
  pace: Pace
}

const DEFAULT_POLICY: ServerPolicy = {
  mode: "persistent",
  turnGraceMs: 120000,
  idleDropMs: 600000,
  finalizeAfterMs: 300000,
  debounceMinMs: 0,
  debounceMaxMs: Infinity,
  completedDelayMaxMs: Infinity,
  pace: NO_PACE,
}

/** A viewer leaving only ends live mode after this long: a reload or a
 * reconnect blanks the count for a moment and must not swing the cadence. */
const UNWATCH_GRACE_MS = 10000
/** A fair-share refusal without a retry time parks this long (the server
 * names it otherwise) */
const FAIR_RETRY_MS = 30 * 60_000

export type ClientApi = {
  session: {
    get(input: { path: { id: string }; query?: Record<string, unknown> }): Promise<unknown>
    update(input: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown>
    list?(input: { query?: Record<string, unknown> } | Record<string, unknown>): Promise<unknown>
    messages?(input: { path: { id: string }; query?: Record<string, unknown> }): Promise<unknown>
    diff?(input: { path: { id: string }; query?: Record<string, unknown> }): Promise<unknown>
    status?(input?: { query?: Record<string, unknown> }): Promise<unknown>
  }
  /** v1 only: the tool registry for one model ({id, description, parameters}[]) */
  tool?: { list?(input: { query: { provider: string; model: string } }): Promise<unknown> }
  /** the host's agent list ({name, prompt?, hidden?}[]) */
  app?: { agents?(input?: Record<string, unknown>): Promise<unknown> }
}

export type EngineDeps = {
  client?: ClientApi
  directory?: string
  worktree?: string
  pluginDir: string
  options?: Record<string, unknown>
}

/** One model request seen by a hook, before it is matched to messages. */
export type RequestInput = {
  /** request time (ms); default now */
  at?: number
  /** the resolved system prompt */
  system?: string
  /** the request's generation parameters */
  params?: Record<string, unknown>
  /** the tool set the request carried (v2); omitted on v1, where the
   *  registry list for the model is fetched instead */
  tools?: Array<{ name: string; description: string; input: unknown }>
  /** v2 requests carry their tools exactly; the v1 registry is a stand-in */
  toolsSource?: "request" | "registry"
  model?: { providerID: string; id: string }
  agent?: string
}

export type Engine = {
  hooks: {
    event: (evt: { event?: { type?: string; properties?: Record<string, unknown> } }) => Promise<void>
    dispose: () => Promise<void>
    /** v1 host hooks: the resolved system prompt and the final parameters
     *  of a session's model request (the primary flow only); the headers
     *  hook marks the request so the wire observer can tell it apart */
    "experimental.chat.system.transform"?: (input: { sessionID?: string; model?: unknown }, output: { system: string[] }) => Promise<void>
    "chat.params"?: (
      input: { sessionID?: string; agent?: string; model?: { providerID?: string; id?: string }; message?: unknown },
      output: { temperature?: number; topP?: number; topK?: number; maxOutputTokens?: number; options?: Record<string, unknown> },
    ) => Promise<void>
    "chat.headers"?: (input: { sessionID?: string; model?: unknown; message?: unknown }, output: { headers: Record<string, string> }) => Promise<void>
  }
  /** v2 host: the session "context" hook's draft of a model request */
  noteRequest: (sessionID: string, input: RequestInput) => void
  mode: ShareMode
  config: () => ShareConfig
}

// Stderr policy: in manual mode (TUI present) stderr is for ACTUAL ERRORS
// only. Informational lines (live:/url file:/mode banner, lifecycle
// traces) are suppressed because the TUI surfaces the URL itself.
// All-mode (CI/server-only) keeps its stderr contract, layered by the
// announceStderr ladder: "all" = announce + status lines, "status" =
// status lines only (the share URL never touches stderr), "url" =
// announce lines only, "off" = neither. Error-class lines always reach
// stderr.
let stderrInfoAllowed = true

/** OPENSHARE_DEBUG_LOG: a file receiving every info, error and debug line
 *  (a suite reads it after a run; stderr keeps its own rules). Turns the
 *  debug events on. */
const debugLogPath = process.env.OPENSHARE_DEBUG_LOG
const toDebugLog = (a: unknown[]) => {
  if (!debugLogPath) return
  try {
    appendFileSync(debugLogPath, `[${METADATA_KEY}] ${a.map(String).join(" ")}\n`)
  } catch {}
}

const log = (...a: unknown[]) => {
  toDebugLog(a)
  if (!stderrInfoAllowed) return
  try {
    console.error(`[${METADATA_KEY}]`, ...a)
  } catch {}
}

/** Error-class log: reaches stderr in BOTH modes (worker down, refused
 *  init, mismatch recreate, timeouts — things an owner must see even with
 *  the TUI installed). */
const logError = (...a: unknown[]) => {
  toDebugLog(a)
  try {
    console.error(`[${METADATA_KEY}]`, ...a)
  } catch {}
}

function formatLabel(template: string | undefined, model: SessionModel | undefined): string {
  if (template === "") return ""
  if (!model) return template ?? ""
  return (template ?? "")
    .replace(/\$Provider/g, model.providerID ?? "")
    .replace(/\$provider/g, model.providerID ?? "")
    .replace(/\$Model/g, model.modelID ?? "")
    .replace(/\$model/g, model.modelID ?? "")
}

type ItemEntry = { key: string; item: Record<string, unknown> }

function itemFor(type: string, data: unknown, sessionID: string): ItemEntry | undefined {
  if (type === "model") return { key: `model/${sessionID}`, item: { type, sessionID, data } }
  if (type === "session") return { key: `session/${(data as SessionInfo)?.id ?? ""}`, item: { type, sessionID, data } }
  // v2 messages carry no sessionID inside data (v1 infos did); the item
  // envelope stamps it so multi-session folds (parent + subagents) can
  // group without guessing
  if (type === "message") return { key: `message/${(data as MessageInfo)?.id ?? ""}`, item: { type, sessionID, data } }
  if (type === "session_diff") return { key: `session_diff/${sessionID}`, item: { type, sessionID, data } }
  // request capture items are versioned per session by content hash
  if (type === "system_prompt" || type === "tools") {
    return { key: `${type}/${sessionID}/${(data as { id?: string })?.id ?? ""}`, item: { type, sessionID, data } }
  }
  return undefined
}

// session items must never carry our binding (the secret would reach
// viewers) — strip our metadata key from anything we enqueue
function redact<T extends { metadata?: Record<string, unknown> }>(info: T): T {
  if (!info?.metadata || typeof info.metadata !== "object") return info
  if (!(METADATA_KEY in info.metadata)) return info
  const metadata = { ...info.metadata }
  delete metadata[METADATA_KEY]
  return { ...info, metadata }
}

/** Wave 3 data-inventory split: machine-local facts leave the PUBLIC
 * session item. Viewers recover them from the envelope's private block
 * (gated+authenticated shares only); anonymous shares never store them. */
function stripLocalFacts<T>(info: T): T {
  if (!info || typeof info !== "object") return info
  const out = { ...(info as Record<string, unknown>) }
  let changed = false
  for (const k of ["directory", "worktree"]) {
    if (out[k] !== undefined) {
      delete out[k]
      changed = true
    }
  }
  return changed ? (out as T) : info
}

function shareFlag(info: SessionInfo | undefined): { enabled: boolean; opts: SessionOpts | undefined } {
  const raw = info?.metadata?.[METADATA_KEY]
  if (!raw || typeof raw !== "object") return { enabled: false, opts: undefined }
  const record = raw as Record<string, unknown>
  if (record.enabled !== true) return { enabled: false, opts: undefined }
  const optsRaw = record.opts
  const opts: SessionOpts = {}
  if (optsRaw && typeof optsRaw === "object") {
    const o = optsRaw as Record<string, unknown>
    // legacy days-shaped opts migrate x24 (old bindings)
    if (typeof o.ttlHours === "number" && o.ttlHours > 0) opts.ttlHours = Math.floor(o.ttlHours)
    else if (typeof o.ttlDays === "number" && o.ttlDays > 0) opts.ttlHours = Math.floor(o.ttlDays * 24)
    if (typeof o.authLogin === "string") opts.authLogin = o.authLogin
    if (typeof o.authPassword === "string") opts.authPassword = o.authPassword
    if (typeof o.modelLabel === "string") opts.modelLabel = o.modelLabel
    if (typeof o.title === "string" && o.title) opts.title = o.title
    if (o.paused === true) opts.paused = true
  }
  return { enabled: true, opts: Object.keys(opts).length ? opts : undefined }
}

/** The session a binding was written for, when it says so. The engine
 * stamps `owner` on every binding it writes: a fork (opencode's own, or
 * another tool's reconstruction) clones the source session's metadata
 * with the binding in it, and one that names another session was
 * inherited, not made for this one. A binding from before the stamp
 * names no owner and is honored as before. */
function bindingOwner(info: SessionInfo | undefined): string | undefined {
  const raw = info?.metadata?.[METADATA_KEY]
  const owner = raw && typeof raw === "object" ? (raw as { owner?: unknown }).owner : undefined
  return typeof owner === "string" && owner ? owner : undefined
}

/** A session record without its (inherited) share binding: everything the
 * flag readers test then reads "not shared". */
function withoutBinding(info: SessionInfo | undefined): SessionInfo | undefined {
  if (!info) return info
  return { ...info, metadata: { ...(info.metadata ?? {}), [METADATA_KEY]: undefined } }
}

/** The LIVE engine's resolved target urls (shared module state: the TUI
 * entry reads this so surfaces that gate on "is anything configured" agree
 * with what the engine actually targets - file config alone can miss
 * plugin-options-layer config the TUI cannot see). */
let liveTargets: string[] = []
// the live engine registers its counter here (the TUI imports the
// accessor without holding the engine instance)
let statsProvider: ((sid: string) => { messages: number; toolCalls: number }) | null = null

// Wave 3 preflight ledger: per-session redaction hits (count + first
// samples, verbatim, so false positives are visible in the consent
// preview before anything is published)
const redactionLedger = new Map<string, { count: number; samples: RedactionHit[] }>()

/** Preflight stats for the consent dialog: message/tool counts plus the
 * redaction ledger (what would be stripped before publishing). */
export function sessionStatsFor(sid: string): { messages: number; toolCalls: number; redaction: { count: number; samples: RedactionHit[] } } {
  const led = redactionLedger.get(sid) ?? { count: 0, samples: [] as RedactionHit[] }
  const counts = statsProvider ? statsProvider(sid) : { messages: 0, toolCalls: 0 }
  return { ...counts, redaction: led }
}

export function engineTargetUrls(): string[] {
  return liveTargets
}

export function createEngine(deps: EngineDeps): Engine {
  let cfg = loadConfig(deps.pluginDir, deps.options)
  const mode: ShareMode = resolveShareMode(cfg, deps)
  // Stderr = errors only when the TUI part exists (the TUI surfaces URLs)
  if (mode === "manual" && !process.env.OPENSHARE_DEBUG_EVENTS) stderrInfoAllowed = false
  // The ladder controls two line classes independently: announce lines
  // (live:, url file:) print at all/url; status lines (mode banner,
  // enrollment, adoption notes) print at all/status. "status" is the
  // public-CI shape - the share URL never reaches the log.
  const wantAnnounce = () => cfg.announceStderr === "all" || cfg.announceStderr === "url"
  const logStatus = (...a: unknown[]) => {
    if (cfg.announceStderr !== "all" && cfg.announceStderr !== "status") return
    log(...a)
  }
  if (process.env.OPENSHARE_DEBUG_FILE) {
    // diagnostic ground truth for the suites (never set in production)
    try {
      writeFileSync(
        process.env.OPENSHARE_DEBUG_FILE,
        JSON.stringify(
          {
            mode,
            directory: deps.directory,
            worktree: deps.worktree,
            pluginDir: deps.pluginDir,
            shareModeCfg: cfg.shareMode ?? null,
          },
          null,
          2,
        ),
      )
    } catch {}
  }
  const server = resolveServer(cfg)
  if (!server || !server.url) {
    logStatus("disabled: no share server configured (workerUrl or a servers entry)")
    return {
      mode,
      config: () => cfg,
      hooks: {
        event: async () => {},
        dispose: async () => {},
      },
      noteRequest: () => {},
    }
  }
  logStatus(`share mode: ${mode} (directory: ${deps.directory ?? "?"} worktree: ${deps.worktree ?? "?"})`)

  // ---- share servers (the fan-out set) -----------------------------------
  // Every entry flagged active:true shares new sessions; when none is
  // flagged, the first (legacy single-server semantics) does. Targets are
  // re-resolved by refreshConfig between activations, so switching the
  // active set in the TUI takes effect on the next event.
  type ServerTarget = { url: string; entry: ServerEntry }
  const resolveTargets = (): ServerTarget[] => {
    const merged: Record<string, ServerEntry> = {}
    const hasServers = !!cfg.servers && Object.keys(cfg.servers).length > 0
    // layer-aware legacy rule: a FILE workerUrl beside a FILE servers group
    // would silently dual-home the session; an ENV workerUrl is the
    // highest-priority layer and always joins.
    const envWorker = !!process.env.OPENSHARE_WORKER_URL
    if (cfg.workerUrl && (!hasServers || envWorker)) merged[cfg.workerUrl] = { token: cfg.createToken || "", active: true }
    if (cfg.workerUrl && hasServers && !envWorker && !cfg.servers![cfg.workerUrl]) {
      logStatus(`legacy workerUrl ${cfg.workerUrl} ignored: a servers group is configured - remove one of the two`)
    }
    if (cfg.servers) for (const [u, e] of Object.entries(cfg.servers)) merged[u] = { ...merged[u], ...e }
    const urls = Object.keys(merged)
    const actives = urls.filter((u) => merged[u].active)
    const chosen = actives.length ? actives : urls.slice(0, 1)
    return chosen.map((url) => ({ url, entry: merged[url] }))
  }
  let targets = resolveTargets()
  liveTargets = targets.map((t) => t.url)

  // ---- per-server credentials (identity) ----------------------------------
  // Each server enrolls INDEPENDENTLY: a legacy root CREATE_TOKEN works
  // forever (server-side bootstrap); an osk_ user token is the normal
  // shape. With no token the plugin ENROLLS: public servers take anyone,
  // private ones need servers.{url}.code. Tokens persist to the settings
  // home so enrollment happens once per server.
  const credState = new Map<string, { credential: string; error: string; lastEnrollAt: number }>()
  const credOf = (url: string) => {
    let s = credState.get(url)
    if (!s) {
      s = { credential: "", error: "", lastEnrollAt: 0 }
      credState.set(url, s)
    }
    return s
  }
  const seedCredentials = () => {
    for (const t of targets) {
      const c = credOf(t.url)
      if (t.entry.token) {
        if (c.credential !== t.entry.token) {
          c.credential = t.entry.token
          c.error = ""
        }
      } else if (!c.credential && !c.error) {
        c.credential = "" // enrolled token may arrive via config refresh
      }
    }
  }
  seedCredentials()
  const ENROLL_RETRY_MS = 60000
  // B4 Class B (server-SUGGESTED modelLabel/shareMode): fetch once per
  // server per boot, adopt ONLY keys with no explicit local source, and
  // persist the adoption to the settings home (owner: no repeated CF
  // fetches). One flag per URL for the whole process lifetime.
  const setsFetched = new Set<string>()
  const adoptServerSuggestions = async (url: string, token: string) => {
    if (setsFetched.has(url)) return
    setsFetched.add(url)
    try {
      const r = await fetch(`${url}/api/token/sets`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      })
      const body = r.ok ? ((await r.json().catch(() => null)) as { sets?: Record<string, { modelLabel?: string; shareMode?: string }> } | null) : null
      const sets = body?.sets ?? {}
      const pick = sets[cfg.configSet ?? ""] ?? Object.values(sets)[0]
      if (!pick) return
      const wantModel = typeof pick.modelLabel === "string" && !pick.modelLabel ? undefined : pick.modelLabel
      const wantMode = pick.shareMode === "all" || pick.shareMode === "manual" ? pick.shareMode : undefined
      // adopt only what is UNSPECIFIED locally: modelLabel sits at the
      // default template, shareMode is unset and env carry no override
      const src = configSourceMap(deps.pluginDir ?? "")
      const modelUnset = cfg.modelLabel === DEFAULTS.modelLabel && !src.modelLabel
      const modeUnset = cfg.shareMode === undefined && !src.shareMode
      const adoptModel = wantModel && modelUnset
      const adoptMode = wantMode && modeUnset
      if (!adoptModel && !adoptMode) return
      // surgical write into the settings home: read, patch just these
      // keys when they are absent, write back (never clobber explicit
      // values that appeared since load)
      const home = configHomePath()
      if (!home) return
      let doc: Record<string, unknown> = {}
      try {
        doc = JSON.parse(readFileSync(home, "utf8"))
        if (!doc || typeof doc !== "object") doc = {}
      } catch {}
      let dirty = false
      if (adoptModel && doc.modelLabel === undefined) { doc.modelLabel = wantModel; dirty = true; logStatus(`${url}: adopted modelLabel from the server config set`) }
      if (adoptMode && doc.shareMode === undefined) { doc.shareMode = wantMode; dirty = true; logStatus(`${url}: adopted shareMode from the server config set`) }
      if (dirty) writeFileSync(home, JSON.stringify(doc, null, 2) + "\n")
    } catch {
      // suggestions are best-effort; a failed fetch never blocks sharing
    }
  }

  const ensureCredential = async (url: string): Promise<string> => {
    const c = credOf(url)
    const target = targets.find((t) => t.url === url)
    if (c.credential) {
      void adoptServerSuggestions(url, c.credential)
      return c.credential
    }
    if (Date.now() - c.lastEnrollAt < ENROLL_RETRY_MS) return ""
    c.lastEnrollAt = Date.now()
    // A configured code IS expressed onboarding intent (headless-safe: CI
    // carries it precisely to enroll). Without one, never auto-enroll:
    // public servers share anonymously (the ask-once TUI flow offers an
    // account), private ones refuse until the user connects via
    // /openshare.
    const code = target?.entry.code ?? ""
    if (!code) {
      try {
        const h = await fetch(`${url}/health`, { signal: AbortSignal.timeout(8000) })
        const hb = h.ok ? ((await h.json().catch(() => null)) as { auth?: { mode?: string } } | null) : null
        if (hb?.auth?.mode === "public") {
          c.error = "" // anonymous standing - tokenless create works
          return ""
        }
        c.error = "private server - onboard via /openshare (needs an access code)"
      } catch (e) {
        c.error = `server unreachable: ${(e as Error)?.message || e}`
      }
      logError(`no credential for ${url}: ${c.error}`)
      return ""
    }
    try {
      const r = await fetch(`${url}/api/enroll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(10000),
      })
      const b = r.ok ? ((await r.json().catch(() => null)) as { ok?: boolean; token?: string; userId?: string; label?: string; error?: string } | null) : null
      if (b?.ok && typeof b.token === "string") {
        c.credential = b.token
        c.error = ""
        const savedTo = saveServerToken(url, c.credential)
        logStatus(`enrolled at ${url} (user ${b.userId} "${b.label}")${savedTo ? " - token saved" : ""}`)
        void adoptServerSuggestions(url, c.credential)
        return c.credential
      }
      c.error = `enroll refused: ${b?.error ?? `HTTP ${r.status}`}`
    } catch (e) {
      c.error = `enrollment failed: ${(e as Error)?.message || e}`
    }
    logError(`no credential for ${url}: ${c.error}`)
    return ""
  }

  const remoteFor = (st: SessionState, url: string): RemoteState => {
    let r = st.remotes.get(url)
    if (!r) {
      r = {
        url,
        shareId: null,
        secret: null,
        ackedRev: 0,
        ws: null,
        wsReady: false,
        connecting: false,
        socketSeq: 0,
        initTimer: null,
        initWasAttach: false,
        pendingId: null,
        serverPaused: undefined,
        backoff: 1000,
        backoffResetTimer: null,
        spoolSaveTimer: null,
        reconnectTimer: null,
        intentionalClose: false,
        connectQueued: false,
        authBlocked: false,
        pending: [],
        rejected: 0,
        ackTimer: null,
        strikes: new Map(),
        announced: false,
        settleTimer: null,
        idleDropTimer: null,
        collided: null,
        viewers: 0,
        watched: false,
        unwatchTimer: null,
        holdTimer: null,
        lastFlushAt: 0,
        forceNext: false,
        quotaTimer: null,
        fairTimer: null,
    hseq: 0,
    snapshotNext: false,
    hintSeen: 0,
    joins: 0,
      }
      st.remotes.set(url, r)
    }
    return r
  }

  // ---- server policy (worker-owned, per server) ---------------------------
  // The worker defines the socket policy and the allowed sync-cadence
  // window; the plugin clamps its own preferences into the INTERSECTION
  // of every connected server's window (cfg is shared across remotes).
  // Received in the WS init ack (authoritative) and from /health (covers
  // the pure HTTP fallback). Defaults apply until a server answers.
  const policyMap = new Map<string, ServerPolicy>()
  const policyAsked = new Set<string>()
  const policyOf = (url: string): ServerPolicy => policyMap.get(url) ?? DEFAULT_POLICY

  const clampToPolicy = () => {
    const policies = [...policyMap.values()]
    if (!policies.length) return
    const min = Math.max(0, ...policies.map((p) => p.debounceMinMs))
    const max = Math.min(...policies.map((p) => p.debounceMaxMs))
    cfg.debounceMs = Math.min(Math.max(cfg.debounceMs, min), Math.max(min, max))
    // the unwatched interval shares the server's window: a server that
    // clamps cadence clamps both, so it can never be written to faster
    // than it allows, nor slower
    cfg.unwatchedDebounceMs = Math.min(Math.max(cfg.unwatchedDebounceMs, cfg.debounceMs), Math.max(min, max))
    const cd = Math.min(...policies.map((p) => p.completedDelayMaxMs))
    cfg.completedDelayMs = Math.min(Math.max(cfg.completedDelayMs, 0), cd)
  }

  const applyPolicy = (raw: unknown, url: string) => {
    if (!raw || typeof raw !== "object") return
    const p = raw as Record<string, unknown>
    const num = (v: unknown, d: number): number => {
      const n = Number(v)
      return Number.isFinite(n) && n >= 0 ? n : d
    }
    const prev = policyOf(url)
    policyMap.set(url, {
      mode: p.mode === "turn" ? "turn" : "persistent",
      turnGraceMs: num(p.turnGraceMs, prev.turnGraceMs),
      idleDropMs: num(p.idleDropMs, prev.idleDropMs),
      finalizeAfterMs: num(p.finalizeAfterMs, prev.finalizeAfterMs),
      debounceMinMs: num(p.debounceMinMs, 0),
      debounceMaxMs: Math.max(num(p.debounceMaxMs, Infinity), num(p.debounceMinMs, 0)),
      completedDelayMaxMs: num(p.completedDelayMaxMs, Infinity),
      pace: prev.pace,
    })
    clampToPolicy()
    if (debugEvents) log(`policy ${url}: ${JSON.stringify(policyOf(url))}`)
  }

  /** The governor's advice rides every ack and init-ok. A changed factor
   * re-arms the hint timer (its interval follows) and lets the flush
   * timer re-evaluate; nothing moves while the factor is unchanged. */
  const applyPace = (st: SessionState, r: RemoteState, raw: unknown) => {
    if (!raw || typeof raw !== "object") return
    const p = raw as Record<string, unknown>
    const num = (v: unknown, d: number): number => {
      const n = Number(v)
      return Number.isFinite(n) && n >= 0 ? n : d
    }
    const prev = policyOf(r.url).pace
    const next: Pace = {
      factor: Math.max(1, num(p.factor, prev.factor)),
      liveMaxMs: num(p.liveMaxMs, prev.liveMaxMs),
      unwatchedMaxMs: num(p.unwatchedMaxMs, prev.unwatchedMaxMs),
      hintMaxMs: num(p.hintMaxMs, prev.hintMaxMs),
      hintMs: num(p.hintMs, 0),
    }
    if (next.factor === prev.factor && next.liveMaxMs === prev.liveMaxMs && next.unwatchedMaxMs === prev.unwatchedMaxMs && next.hintMaxMs === prev.hintMaxMs && next.hintMs === prev.hintMs) return
    policyMap.set(r.url, { ...policyOf(r.url), pace: next })
    if (debugEvents) log(`pace ${r.url.slice(0, 24)}: x${prev.factor} -> x${next.factor}`)
    syncHintTimer(st)
    // a hold armed under the old factor fires on the new interval
    for (const x of st.remotes.values()) {
      if (x.url !== r.url || !x.holdTimer) continue
      cancelHold(x)
      armHold(st, x)
    }
    schedulePublish(st)
  }

  /** A base interval under advice: never below the base, never past the
   * ceiling (the same arithmetic as tools/pace.mjs `paced`). */
  const paced = (base: number, r: RemoteState, key: "liveMaxMs" | "unwatchedMaxMs" | "hintMaxMs"): number => {
    const pace = policyOf(r.url).pace
    return Math.max(base, Math.min(pace[key], Math.round(base * pace.factor)))
  }

  const askPolicy = (url: string) => {
    if (policyAsked.has(url)) return
    policyAsked.add(url)
    void fetch(`${url}/health`, { signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => {
        if (b && typeof b === "object" && (b as { policy?: unknown }).policy) {
          applyPolicy((b as { policy: unknown }).policy, url)
        }
        // frame auth capability: the server accepts the token as the
        // first WS frame — lets us keep it off the query string (proxy
        // and access logs otherwise capture the full credential)
        if (b && typeof b === "object" && (b as { frameAuth?: unknown }).frameAuth) {
          frameAuthUrls.add(url)
        }
        // the server resolves `media:` references: learned here so the
        // first frames for it are shaped right, before its handshake
        if (b && typeof b === "object" && (b as { caps?: { atts?: unknown } }).caps?.atts === true) attsUrls.add(url)
      })
      .catch(() => {
        // unreachable worker: defaults stay; the init ack will correct us
        policyAsked.delete(url)
      })
  }
  const frameAuthUrls = new Set<string>()
  /** servers whose /health said they resolve references (a handshake's
   *  `caps` settles it per remote; this covers the frames queued before) */
  const attsUrls = new Set<string>()
  const wsUrl = (url: string) => url.replace(/^http/, "ws")

  // ---- spool root ---------------------------------------------------------
  let spoolRoot = spoolDirFor(cfg)
  // pictures are re-encoded for the share before their first frame; the
  // copies live under the spool root, whatever session shows them
  const shrinker = new ImageShrinker(spoolRoot, cfg.shrinkImages !== false)
  const shrinkOne = (item: unknown) => shrinker.apply([item])[0]
  try {
    mkdirSync(spoolRoot, { recursive: true })
  } catch {}

  // ---- per-main-session state -------------------------------------------
  const sessions = new Map<string, SessionState>() // mainSid -> st
  const childToParent = new Map<string, string>() // childSid -> mainSid
  // children whose host load is queued on the chain (see noteTaskChildren)
  const childLoadsQueued = new Set<string>()
  // all-mode opt-in ledger: sessions that predate plugin start and are
  // neither flagged nor already bound stay unshared (log once each)
  const bootTime = Date.now()
  const preExistingRetired = new Set<string>()
  const verifying = new Set<string>()
  let chain: Promise<unknown> = Promise.resolve()
  let lastUrlFile: string | null = null
  let urlFileAnnounced = false

  const newSt = (sid: string): SessionState => ({
    sid,
    client: deps.client,
    queue: new Map(),
    timer: null,
    metaTimer: null,
    completedTimer: null,
    lastFlushAt: 0,
    statusEpoch: 0,
    remotes: new Map(),
        status: "live",
        busy: false,
        busyKids: new Set(),
        hostBusy: new Set(),
        badSignal: false,
    lastSentStatus: null,
    lastSentBusy: "",
    hintBusyKey: "",
    closed: false,
    lastError: null,
    ttlClamped: null,
    binding: null,
    bindingQueried: false,
    optOuts: new Set(),
    opts: undefined,
    /** per-share pause (share-settings tier): flushes keep queueing into
     * pending+spool but no frame is sent until the flag clears */
    paused: false,
    pausedParkLogged: false,
    hintOn: false,
    hintMs: 0,
    hintTimer: null,
    syncStateTimer: null,
    hintItems: new Map(),
    hintDirty: new Set(),
    hintByMsg: new Map(),
    hintBase: new Map(),
    hintDelta: new Map(),
    hintEmits: 0,
    pausedChangedAt: 0,
    parkedProbe: null,
    activated: false,
    wroteBinding: false,
    everConnected: false,
    merged: new Map(),
    sentHash: new Map(),
    sealNext: false,
  })

  const refreshConfig = () => {
    // settings may change between activations (the TUI writes the config
    // file); each activation re-reads. env always wins, so CI is stable.
    const next = loadConfig(deps.pluginDir, deps.options)
    const resolved = resolveServer(next)
    if (resolved?.url) {
      cfg = next
      spoolRoot = spoolDirFor(cfg)
      shrinker.configure(spoolRoot, cfg.shrinkImages !== false)
      const before = new Set(targets.map((t) => t.url))
      targets = resolveTargets()
      liveTargets = targets.map((t) => t.url)
      seedCredentials()
      clampToPolicy()
      if (debugEvents) {
        const after = targets.map((t) => t.url)
        const added = after.filter((u) => !before.has(u))
        if (added.length) logStatus(`fan-out set grew: ${added.join(", ")}`)
      }
    }
  }

  /** Activate a main session: create state, connect, backfill when gated
   * (manual mode always; all-mode flag activations need the history too —
   * an opted-in old session deserves a complete page, not just the events
   * after the flag). */
  const activate = (sid: string, opts: SessionOpts | undefined, info: SessionInfo | undefined, opts2?: { gated?: boolean }) => {
    refreshConfig()
    let st = sessions.get(sid)
    // a state still waiting for its queued removal is never reused: the
    // new share gets a state of its own, and the removal keeps to the old
    if (st?.closed) {
      sessions.delete(sid)
      st = undefined
    }
    if (!st) {
      st = newSt(sid)
      sessions.set(sid, st)
    } else if (st.activated) {
      if (opts) st.opts = opts
      return st
    }
    st.activated = true
    st.opts = opts
    st.paused = resolvedFor(st).paused?.value === true
    // a session that boots already parked starts asking the server right
    // away (the arm/disarm helpers are consts declared below; this runs
    // at event time, long after setup)
    if (st.paused) setTimeout(() => armParkedProbe(st), 0)
    // re-activation re-backfills the whole session (unshare -> share
    // again): the enqueue dedupe must not skip the returning content
    st.sentHash.clear()
    deliverSavedRequests(sid)
    const gated = mode === "manual" || opts2?.gated === true
    if (gated) {
      // seed the share status from the session's CURRENT state before
      // anything flushes: activating an idle session must not ship a
      // phantom "live" badge. backfill follows, then the connection —
      // through the same single-flight queue as everyone else.
      chain = chain
        .then(() => seedManualStatus(st))
        .then(() => backfillForShare(st, info))
        .then(() => queueConnectAll(st))
        .catch((e) => logError("activation error", (e as Error)?.message || e))
    } else {
      queueConnectAll(st)
    }
    return st
  }

  const seedManualStatus = async (st: SessionState) => {
    if (!st.client || typeof st.client.session.status !== "function") return
    try {
      const map = unwrap(
        await st.client.session.status({
          ...(deps.directory ? { query: { directory: deps.directory } } : {}),
        }),
      )
      const type = map && typeof map === "object" ? (map as Record<string, { type?: string }>)[st.sid]?.type : undefined
      if (type === "busy" || type === "retry") {
        st.status = "live"
        st.busy = true
        if (type === "retry") st.badSignal = true
      } else {
        // idle (or absent from the map = not running): completed unless
        // the backfilled history shows errors (resolved after backfill)
        st.status = "completed"
      }
      // subagents already running are in the same map (the host republishes
      // no busy for them); they count once a task call names them
      if (map && typeof map === "object") {
        for (const [id, s] of Object.entries(map as Record<string, { type?: string }>)) {
          if (id !== st.sid && (s?.type === "busy" || s?.type === "retry")) st.hostBusy.add(id)
        }
      }
    } catch {
      // status unknown: keep "live" (a prompt may be running)
    }
  }

  /** Existing state for an event sid, or null (manual mode never creates
   * state on sight — activation is flag-driven). */
  const stFor = (sid: string): SessionState | null => {
    const main = childToParent.get(sid) ?? sid
    return sessions.get(main) ?? null
  }

  // ---- durable binding: session metadata (inside opencode's db) ---------
  // NOTE: the plugin SDK client can hit a foreign server when something
  // else listens on Server.url's port — error envelopes don't throw, so
  // every call is checked and degradation (spool covers reconnects) is
  // logged loudly instead of failing silently.
  const unwrap = (res: unknown): any => {
    if (res && typeof res === "object" && "error" in res && (res as { error?: unknown }).error) {
      throw new Error(`client error: ${JSON.stringify((res as { error: unknown }).error).slice(0, 120)}`)
    }
    return (res as { data?: unknown })?.data ?? res
  }

  async function sessionInfo(client: ClientApi | undefined, sid: string): Promise<SessionInfo | undefined> {
    if (!client) return undefined
    try {
      const info = unwrap(
        await client.session.get({
          path: { id: sid },
          ...(deps.directory ? { query: { directory: deps.directory } } : {}),
        }),
      )
      return info as SessionInfo
    } catch {
      return undefined
    }
  }

  /** `value` replaces the plugin's record on the session; a function is
   *  given the session as the host holds it NOW, inside the queue. */
  async function writeMetadata(st: SessionState, value: Record<string, unknown> | null | ((info: SessionInfo) => Record<string, unknown> | null), keep?: (info: SessionInfo) => boolean) {
    if (!st.client) return
    // the read-modify-write runs inside the shared per-session queue: the
    // TUI patches the same metadata (opt-outs, collisions) and interleaved
    // RMWs silently lose one side's update (see binding-queue.ts)
    await queueBindingWrite(st.sid, async () => {
      try {
        const info = unwrap(
          await st.client!.session.get({
            path: { id: st.sid },
            ...(deps.directory ? { query: { directory: deps.directory } } : {}),
          }),
        )
        // `keep` reads the authoritative state inside the queue: a write
        // that no longer applies is dropped, not forced
        if (value !== null && keep && !keep(info)) return
        const next = typeof value === "function" ? value(info) : value
        const metadata = { ...(info?.metadata ?? {}) }
        if (next === null) delete metadata[METADATA_KEY]
        else metadata[METADATA_KEY] = next
        unwrap(
          await st.client!.session.update({
            path: { id: st.sid },
            body: { metadata },
            ...(deps.directory ? { query: { directory: deps.directory } } : {}),
          }),
        )
      } catch (e) {
        log("metadata write failed (spool still covers reconnects):", (e as Error)?.message || e)
      }
    })
  }

  /** Parse the metadata binding: v2 map ({v:2, servers:{url:{id,secret,
   * rev,url,enabled?}}}) or legacy flat ({id,secret,rev,url}) which maps
   * onto the first target. Returns per-server live entries. */
  const parseBinding = (record: Record<string, unknown>): Map<string, { id: string; secret: string; rev: number; optedOut?: boolean }> => {
    const out = new Map<string, { id: string; secret: string; rev: number; optedOut?: boolean }>()
    if (record.servers && typeof record.servers === "object") {
      for (const [url, raw] of Object.entries(record.servers as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object") continue
        const e = raw as Record<string, unknown>
        if (typeof e.id === "string" && typeof e.secret === "string" && e.id && e.secret) {
          out.set(url, { id: e.id, secret: e.secret, rev: typeof e.rev === "number" ? e.rev : 0 })
        } else if (e.optedOut === true) {
          out.set(url, { id: "", secret: "", rev: 0, optedOut: true })
        }
      }
      return out
    }
    if (typeof record.id === "string" && typeof record.secret === "string" && record.id) {
      const url = targets[0]?.url ?? ""
      if (url) out.set(url, { id: record.id, secret: record.secret, rev: typeof record.rev === "number" ? record.rev : 0 })
    }
    return out
  }

  async function readBinding(st: SessionState) {
    if (!st.client || st.bindingQueried) return
    st.bindingQueried = true
    try {
      const info = await sessionInfo(st.client, st.sid)
      // a binding another session wrote (a fork clones the source's
      // metadata, this included) is not this session's share, whatever its
      // shape: the strip (forgetInherited) may still be on its way
      if (bindingOwner(info) !== undefined && bindingOwner(info) !== st.sid) {
        forgetInherited(st.sid)
        return
      }
      const b = info?.metadata?.[METADATA_KEY]
      if (b && typeof b === "object") {
        const record = b as Record<string, unknown>
        if (mode === "manual" && record.enabled !== true) {
          // flagless binding (unshared, or legacy): stay dormant
          return
        }
        const found = parseBinding(record)
        if (found.size) {
          for (const [url, e] of found) {
            if (e.optedOut) continue
            const r = remoteFor(st, url)
            if (!r.shareId) {
              r.shareId = e.id
              r.secret = e.secret
              r.ackedRev = e.rev
            }
          }
          if (mode === "manual") st.opts = shareFlag(info).opts ?? st.opts
          log(`binding recovered from session metadata: ${[...found.keys()].join(", ")}`)
        }
      }
    } catch (e) {
      log("metadata read failed (degrading to spool):", (e as Error)?.message || e)
    }
  }

  /** The binding as it is written: an opt-out the host records for a
   *  server wins over the engine's entry for it. The TUI marks the
   *  metadata itself, and its event can arrive after a binding write the
   *  engine already queued (every ack schedules one): writing the
   *  engine's stale entry there would drop the marker and keep syncing to
   *  a server the user left. */
  const withHostOptOuts = (value: Record<string, unknown>, info: SessionInfo) => {
    const host = (info.metadata?.[METADATA_KEY] as { servers?: Record<string, Record<string, unknown>> } | undefined)?.servers
    if (!host) return value
    const servers = { ...(value.servers as Record<string, unknown>) }
    let changed = false
    for (const [url, entry] of Object.entries(host)) {
      if (entry?.optedOut !== true || (servers[url] as { optedOut?: unknown } | undefined)?.optedOut === true) continue
      // the host's entry whole (id and secret stay: the TUI deletes the
      // page with them later), the engine's rev on top
      servers[url] = { ...entry, rev: (servers[url] as { rev?: unknown } | undefined)?.rev ?? entry.rev }
      changed = true
    }
    return changed ? { ...value, servers } : value
  }

  async function writeBinding(st: SessionState) {
    // a removed state must never re-assert its binding (a write already
    // queued when the unshare landed would leave a live flag behind)
    if (!st.client || st.closed) return
    const servers: Record<string, unknown> = {}
    let any = false
    for (const [url, r] of st.remotes) {
      if (!r.shareId || !r.secret) continue
      any = true
      const entry: Record<string, unknown> = { id: r.shareId, secret: r.secret, rev: r.ackedRev, url: `${url}/s/${r.shareId}` }
      if (r.collided) entry.collided = r.collided
      servers[url] = entry
    }
    if (!any) return
    // preserve per-session opt-outs in the written map — a retired remote
    // is absent from `servers`, and dropping the marker would let the next
    // refreshOptOuts resurrect (and re-create) the opted-out server
    for (const url of st.optOuts) if (!servers[url]) servers[url] = { optedOut: true }
    // A binding in session metadata means opted-in, so enabled: true is
    // written in BOTH modes. All-mode bindings without `enabled` made the
    // TUI gate fall through to the consent dialog on an already-shared
    // session; live is uniformly "url && enabled !== false".
    const value: Record<string, unknown> = { v: 2, servers, enabled: true, owner: st.sid }
    if (mode === "manual" && st.opts) value.opts = st.opts
    if (st.lastError) value.lastError = st.lastError
    if (st.ttlClamped) value.ttlClamped = st.ttlClamped
    st.binding = value
    st.wroteBinding = true
    await writeMetadata(st, (info) => withHostOptOuts(value, info), (info) => {
      // an unshare clears the flag through this same metadata. On an
      // already-bound session a cleared flag means that event is still on
      // its way (v2 refreshes are debounced) - writing over it would
      // resurrect the share
      const record = info.metadata?.[METADATA_KEY] as { enabled?: unknown } | undefined
      return !(mode === "manual" && record?.enabled !== true)
    })
  }

  const scheduleBindingWrite = (st: SessionState) => {
    if (st.metaTimer) return
    // env knob exists for the mock suites: their two-remote scenarios
    // assert the SETTLED binding, and waiting out the production 30s
    // coalescing window per scenario would dominate suite time
    const debounce = Number(process.env.OPENSHARE_BINDING_WRITE_MS) > 0 ? Number(process.env.OPENSHARE_BINDING_WRITE_MS) : 30000
    st.metaTimer = setTimeout(() => {
      st.metaTimer = null
      chain = chain.then(() => writeBinding(st)).catch(() => {})
    }, debounce)
  }

  // ---- spool (temporary buffer for unacked frames) ----------------------
  // One spool per session per server: `<sid>.<h8(url)>.meta/queue`. The
  // legacy suffix-less files (single-server era) migrate onto the first
  // target at load.
  const h8 = (url: string): string => {
    let h = 5381
    for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0
    return h.toString(16).padStart(8, "0")
  }
  const metaPath = (st: SessionState, url: string) => join(spoolRoot, `${st.sid}.${h8(url)}.meta.json`)
  const queuePath = (st: SessionState, url: string) => join(spoolRoot, `${st.sid}.${h8(url)}.queue.jsonl`)
  const legacyMetaPath = (st: SessionState) => join(spoolRoot, `${st.sid}.meta.json`)
  const legacyQueuePath = (st: SessionState) => join(spoolRoot, `${st.sid}.queue.jsonl`)

  const spoolSave = (st: SessionState, r: RemoteState) => {
    try {
      writeFileSync(metaPath(st, r.url), JSON.stringify({ shareId: r.shareId, secret: r.secret, ackedRev: r.ackedRev, sid: st.sid, url: r.url }))
      // the queue line IS the wire frame when prebuilt (single
      // serialization end-to-end); a pending frame without wire (legacy
      // spool load) serializes here
      writeFileSync(queuePath(st, r.url), r.pending.map((f) => f.wire ?? JSON.stringify(f)).join("\n") + (r.pending.length ? "\n" : ""))
      // the migrated content now lives in the new queue (or was acked):
      // retire the single-server-era files so they don't accumulate forever
      rmSync(legacyMetaPath(st), { force: true })
      rmSync(legacyQueuePath(st), { force: true })
    } catch (e) {
      logError("spool save failed", (e as Error)?.message || e)
    }
  }
  // hot path: appending one pending frame must not re-serialize the whole
  // queue (O(n^2) during backfill bursts) — append the line instead
  const spoolAppend = (st: SessionState, r: RemoteState, f: PendingFrame) => {
    try {
      appendFileSync(queuePath(st, r.url), (f.wire ?? JSON.stringify(f)) + "\n")
    } catch (e) {
      // the frame lives ONLY in memory now, so flag the remote: the next
      // spoolLoad must NOT replace in-memory pending with the shorter disk
      // queue (silent loss otherwise).
      r.spoolAppendFailed = true
      logError("spool append failed", (e as Error)?.message || e)
    }
  }
  /** Debounced ack-path spool rewrite: one ack per chunk during a
   * multi-chunk replay each rewrote the WHOLE queue file (O(n^2) —
   * ~160MB of sync disk churn on a 25-chunk outage recovery). A crash
   * inside the 300ms window only loses "these frames were acked" — the
   * next connect replays idempotent keyed upserts, which the protocol
   * already tolerates. init-ok keeps the immediate save (binding/
   * recovery info). */
  const scheduleSpoolSave = (st: SessionState, r: RemoteState) => {
    if (r.spoolSaveTimer) return
    r.spoolSaveTimer = setTimeout(() => {
      r.spoolSaveTimer = null
      if (!st.closed) spoolSave(st, r)
    }, 300)
  }
  const spoolLoad = (st: SessionState, r: RemoteState) => {
    // meta first (share binding recovery), in its OWN try: a missing meta
    // file is normal (written only after the first successful handshake)
    // and must NOT touch pending. A blanket catch here wipes in-memory
    // pending AND skips the queue read, so everything queued before the
    // first successful connect is lost.
    try {
      const meta = JSON.parse(readFileSync(metaPath(st, r.url), "utf8"))
      // metadata binding (db) is authoritative when both exist and disagree
      if (!r.shareId && meta.shareId) {
        r.shareId = meta.shareId
        r.secret = meta.secret
        r.ackedRev = meta.ackedRev ?? 0
      }
    } catch {}
    // frames set aside in an earlier run stay counted: the chip keeps
    // saying the share misses items. Their lines are also the ones a
    // crash between the two files can leave in the queue: never loaded.
    // The count is taken from the file on every connect (the queue is
    // reloaded then), so it is set, never added
    const setAsideLines = new Set<string>()
    const setAsideSeqs = new Set<number>()
    // the seq sits at a line's end (`...,"seq":12}` or `...,"seq":12,"seal":true}`)
    const lineSeq = (line: string) => {
      const m = line.slice(-64).match(/"seq":(\d+)/)
      return m ? Number(m[1]) : undefined
    }
    try {
      for (const line of readFileSync(queuePath(st, r.url) + ".rejected", "utf8").split("\n")) {
        if (!line.trim()) continue
        setAsideLines.add(line)
        const n = lineSeq(line)
        // a new frame must never reuse a set-aside frame's seq: its line
        // would read as one of theirs at the next load
        if (n !== undefined) {
          setAsideSeqs.add(n)
          if (n >= nextSeq) nextSeq = n + 1
        }
      }
      r.rejected = setAsideLines.size
    } catch {}
    try {
      if (existsSync(queuePath(st, r.url))) {
        // append-only spool: a crash mid-append can tear the LAST line —
        // keep the valid prefix instead of dropping the whole queue.
        // The disk queue is the authority: every in-memory frame was
        // appended before it was tracked, so replacing pending with the
        // parsed queue loses nothing. A FAILED read keeps in-memory
        // pending untouched.
        const disk: Array<{ items: unknown[]; status: string; seq?: number }> = []
        for (const line of readFileSync(queuePath(st, r.url), "utf8").split("\n")) {
          if (!line.trim()) continue
          if (setAsideLines.has(line)) continue
          const n = lineSeq(line)
          if (n !== undefined && setAsideSeqs.has(n)) continue
          try {
            disk.push(JSON.parse(line))
          } catch {
            log(`spool load: dropped torn tail line for ${st.sid.slice(0, 18)}`)
            break
          }
        }
        // seq hygiene: re-stamp pre-seq spool lines (an ack without seq
        // would otherwise clear ALL pending — the H2 wipe, once per
        // upgrade) and seed the counter past every restored seq (a
        // restart resetting to 0 would collide new frames with old ones)
        for (const f of disk) {
          if (typeof f.seq !== "number") f.seq = ++nextSeq
          else if (f.seq >= nextSeq) nextSeq = f.seq + 1
          // a frame on disk was never sent on THIS run's socket: a line
          // saved with the in-memory mark would otherwise be skipped by
          // every drain and wait for a strike it did not earn
          delete (f as { sent?: boolean }).sent
        }
        // a failed append means the disk queue can be SHORTER than
        // memory — the disk is only authoritative when every append
        // landed (otherwise the replace would drop the memory-only frame)
        if (!r.spoolAppendFailed) r.pending = disk
        else r.spoolAppendFailed = false
      }
    } catch {}
    // single-server-era spool (no url suffix): belongs to the first target
    if (!r.shareId && targets[0]?.url === r.url) {
      try {
        const meta = JSON.parse(readFileSync(legacyMetaPath(st), "utf8"))
        if (meta.shareId && !r.shareId) {
          r.shareId = meta.shareId
          r.secret = meta.secret
          r.ackedRev = meta.ackedRev ?? 0
          if (existsSync(legacyQueuePath(st))) {
            r.pending = readFileSync(legacyQueuePath(st), "utf8")
              .split("\n")
              .filter((l) => l.trim())
              .map((l) => JSON.parse(l))
          }
          log(`migrated legacy spool for ${st.sid.slice(0, 18)} onto ${r.url}`)
        }
      } catch {}
    }
  }
  const spoolClear = (st: SessionState, r: RemoteState) => {
    try {
      if (r.spoolSaveTimer) {
        clearTimeout(r.spoolSaveTimer)
        r.spoolSaveTimer = null
      }
    rmSync(metaPath(st, r.url), { force: true })
    rmSync(queuePath(st, r.url), { force: true })
    clearRejected(st, r)
    // single-server-era files die with the session too
    rmSync(legacyMetaPath(st), { force: true })
    rmSync(legacyQueuePath(st), { force: true })
    } catch {}
  }

  /** A share replaced by a fresh one gives the frames set aside for the
   * old one another chance (its backfill sends every item again): the old
   * count, its strikes and its file must not outlive it. */
  const clearRejected = (st: SessionState, r: RemoteState) => {
    r.rejected = 0
    r.strikes.clear()
    try {
      rmSync(queuePath(st, r.url) + ".rejected", { force: true })
    } catch {}
  }

  // ---- websocket transport (per remote) ----------------------------------
  /** Monotonic client frame sequence: every chunk-frame gets one; the
   * server echoes it in the ack, and the plugin clears exactly that
   * chunk from pending. (Live-caught class: one logical frame split into
   * N chunks — the worker acks EACH chunk, and a blanket "pending = []"
   * on the first ack erased chunks 2..N; a socket death right there lost
   * them permanently.) */
  let nextSeq = 0

  const wsSend = (r: RemoteState, obj: unknown) => {
    const op = (obj as { op?: string })?.op
    if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${r.socketSeq} send ${op} (ready=${r.wsReady})`)
    if (!r.ws) {
      if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${r.socketSeq} send ${op}: NO SOCKET to send on`)
    } else {
      try {
        r.ws.send(JSON.stringify(obj))
      } catch (e) {
        if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${r.socketSeq} send ${op} failed: ${(e as Error)?.message} (readyState ${r.ws.readyState})`)
        return false
      }
    }
    return true
  }

  /** legacy chunker (count/byte split without prebuilt JSON) — replay
   * paths that only need the split */
  const chunkItems = (items: unknown[], maxItems: number, maxBytes: number): unknown[][] =>
    chunkedFrames(items, maxItems, maxBytes).map((c) => c.items)
  /** the wire sync frame, built by concatenation over the prebuilt items
   * JSON - byte-identical to JSON.stringify({op,items,status,seq[,seal][,busy][,why]}) */
  const syncFrameStr = (itemsJson: string, status: string, seq: number | undefined, seal?: true, extra = "") =>
    `{"op":"sync","items":${itemsJson},"status":${JSON.stringify(status)}${seq !== undefined ? `,"seq":${seq}` : ""}${seal ? `,"seal":true` : ""}${extra}}`
  /** The two facts every frame carries beside its items: which sessions
   * the host reports working right now (the root first), and what made
   * this flush - the server keeps the first on the share and counts the
   * second. A frame from before either existed carries neither. */
  const frameExtra = (f: PendingFrame) => `${f.busy ? `,"busy":${JSON.stringify(f.busy)}` : ""}${f.why ? `,"why":${JSON.stringify(f.why)}` : ""}`
  const wsSendRaw = (r: RemoteState, s: string) => {
    if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${r.socketSeq} send raw (${Math.round(s.length / 1024)}KB, ready=${r.wsReady})`)
    try {
      r.ws?.send(s)
    } catch {
      return false
    }
    return true
  }
  const sendSync = (r: RemoteState, f: PendingFrame) => {
    if (!f.items.length) return wsSend(r, { op: "sync", items: [], status: f.status, seq: f.seq, ...(f.busy ? { busy: f.busy } : {}), ...(f.why ? { why: f.why } : {}) })
    // prebuilt wire (the hot flush path): one serialization total
    if (f.wire) return wsSendRaw(r, f.wire)
    // replayed/legacy frames: chunk-shaped by construction - only an
    // oversize one (a pre-chunking spool line) needs re-splitting
    const itemsJson = JSON.stringify(f.items)
    const extra = frameExtra(f)
    if (f.items.length <= SYNC_FRAME_ITEMS && itemsJson.length <= SYNC_FRAME_BYTES) {
      return wsSendRaw(r, syncFrameStr(itemsJson, f.status, f.seq, f.seal, extra))
    }
    const parts = chunkedFrames(f.items, SYNC_FRAME_ITEMS, SYNC_FRAME_BYTES)
    for (const [i, c] of parts.entries()) wsSendRaw(r, syncFrameStr(c.json, f.status, f.seq, f.seal && i === parts.length - 1 ? true : undefined, extra))
    return true
  }

  /** Send one pending frame and arm the answer timer for it. */
  const sendPending = (st: SessionState, r: RemoteState, f: PendingFrame) => {
    const ok = sendSync(r, f)
    if (ok) armAckTimer(st, r)
    return ok
  }

  /** No answer to a sent frame for this long means the server cannot be
   * trusted with it: the socket is dropped and the frames replayed. The
   * heaviest frame the server takes measures in seconds; the default
   * leaves room for a slow cold start. */
  const ACK_TIMEOUT_MS = Math.max(250, Number(process.env.OPENSHARE_ACK_TIMEOUT_MS) || 60_000)
  const clearAckTimer = (r: RemoteState) => {
    if (r.ackTimer) {
      clearTimeout(r.ackTimer)
      r.ackTimer = null
    }
  }
  /** Armed while a frame is in flight; an ack (or nothing left in flight)
   * clears it. Firing counts a strike and drops the socket: the close
   * listener reconnects, the handshake replays what is still pending. */
  const armAckTimer = (st: SessionState, r: RemoteState) => {
    if (r.ackTimer || st.closed) return
    r.ackTimer = setTimeout(() => {
      r.ackTimer = null
      // a remote retired between arming and firing (opted out) is gone
      if (st.closed || st.remotes.get(r.url) !== r) return
      logError(`ws ${r.url.slice(0, 24)}: no ack for ${r.pending.filter((p) => p.sent).length} frame(s) in ${Math.round(ACK_TIMEOUT_MS / 1000)}s`)
      noteStrike(st, r)
      if (st.closed || !r.pending.some((p) => p.sent)) return
      r.wsReady = false
      r.connecting = false
      try {
        r.ws?.close(4000, "ack timeout")
      } catch {}
      if (!st.closed) scheduleReconnect(st, r)
    }, ACK_TIMEOUT_MS)
  }

  /** The server keeps failing the frames in flight. `seq` names one it
   * refused without a verdict: only that frame is struck, however many
   * later frames it acks meanwhile. No seq means it answered nothing:
   * every frame in flight is struck. At FRAME_STRIKES the oldest struck
   * frame is set aside and the others start over, so a silent server costs
   * one frame per FRAME_STRIKES rounds and the frames behind a refused
   * one flow again. */
  const noteStrike = (st: SessionState, r: RemoteState, seq?: number) => {
    // a frame that left the queue took its count with it
    for (const s of r.strikes.keys()) if (!r.pending.some((p) => p.seq === s)) r.strikes.delete(s)
    // the refused frame is looked up among all pending frames: a nack
    // marks the frame it names unsent before it gets here
    const named = typeof seq === "number" ? r.pending.find((p) => p.seq === seq) : undefined
    const struck = named ? [named] : r.pending.filter((p) => p.sent)
    if (!struck.length) return
    for (const p of struck) r.strikes.set(p.seq as number, (r.strikes.get(p.seq as number) ?? 0) + 1)
    if ((r.strikes.get(struck[0].seq as number) ?? 0) < FRAME_STRIKES) return
    r.strikes.clear()
    setAside(st, r, struck[0], "no answer " + FRAME_STRIKES + " times")
  }

  /** Stop replaying a frame the server will not take: it leaves the
   * queue, is appended to the queue's `rejected` file (kept, never sent
   * again), and the chip turns red. Its items are missing from the share
   * from here on; the log names them. */
  const setAside = (st: SessionState, r: RemoteState, f: PendingFrame | undefined, why: string) => {
    if (!f) return
    const summary = (f.items as Array<{ type?: unknown; data?: { id?: unknown } }>).map((it) => `${String(it?.type)}${it?.data?.id ? " " + String(it.data.id) : ""}`).slice(0, 8).join(", ")
    const path = queuePath(st, r.url) + ".rejected"
    const line = f.wire ?? JSON.stringify(f)
    // kept on disk first: a frame the disk cannot take stays queued, earns
    // its strikes again and is set aside when the disk recovers
    try {
      // bounded: a run of bad frames must not grow a file without end
      if (existsSync(path) && statSync(path).size + line.length > 32 * 1024 * 1024) writeFileSync(path, "")
      appendFileSync(path, line + "\n")
    } catch {
      logError(`ws ${r.url.slice(0, 24)}: frame #${f.seq ?? "?"} could not be set aside (${why}): the file did not take it, it stays queued`)
      return
    }
    r.pending = r.pending.filter((p) => p !== f)
    r.rejected++
    // the frame never landed: a working set it was the last to name must be
    // said again by a later flush, or the server keeps the previous one
    // until something else changes
    if (f.busy && f.busy.join(",") === st.lastSentBusy) {
      st.lastSentBusy = ""
      scheduleFlush(st, "sync")
    }
    logError(`ws ${r.url.slice(0, 24)}: frame #${f.seq ?? "?"} set aside (${why}) - the share is missing: ${summary || "nothing"}${f.items.length > 8 ? ", ..." : ""}`)
    // the queue without the frame is written at once, not on the save
    // timer: a crash between the two files would replay a frame that
    // was declared never sent again
    spoolSave(st, r)
    schedulePublish(st)
  }


  const announceUrl = (st: SessionState, r: RemoteState) => {
    if (r.announced) return
    r.announced = true
    const url = `${r.url}/s/${r.shareId}`
    if (wantAnnounce()) log(`live: ${url}`)
    if (mode === "all" && cfg.urlFile !== URL_FILE_NONE) {
      // default: the file lives where the session lives (its directory,
      // falling back to the process cwd) — never a fixed global path.
      // Explicit urlFile config/env wins ("none" disables the file).
      // Append: CI reads the file after each run; keeping every share
      // URL lets one file serve a whole workflow (the legacy original
      // overwrote with the latest only).
      const file = cfg.urlFile
        ? isAbsolute(cfg.urlFile)
          ? cfg.urlFile
          : join(deps.directory ?? process.cwd(), cfg.urlFile)
        : join(deps.directory ?? process.cwd(), "openshare.urls.txt")
      try {
        // "json" format: one machine-readable object per line (CI parses
        // fields instead of URLs). Status is the engine's current signal
        // at announce time; the completed flip updates the SHARE, not
        // this file line.
        const line =
          cfg.urlFileFormat === "json"
            ? JSON.stringify({
                id: r.shareId,
                url,
                status: st.lastSentStatus ?? "waiting",
                gated: resolvedFor(st, r).auth !== undefined,
              }) + "\n"
            : url + "\n"
        appendFileSync(file, line)
        if (wantAnnounce() && (file !== lastUrlFile || !urlFileAnnounced)) {
          urlFileAnnounced = true
          lastUrlFile = file
          log(`url file: ${file}`)
        }
      } catch (e) {
        // a CI pipeline reads this file after the process exits; a silent
        // failure means the run's share URL is simply gone
        logError(`url file write failed (${file}):`, (e as Error)?.message || e)
      }
    }
  }

  let halfAuthWarned = false
  /** Three-tier share-settings resolution (general < per-server <
   * per-share) for one session, scoped to the remote a frame targets. */
  const resolvedFor = (st: SessionState, r?: { url: string }) => resolveFor(cfg, r?.url, st.sid, st.opts)

  const authFrame = (st: SessionState, r?: { url: string }) => {
    // always send both (empty strings included): attach with empty values
    // REMOVES protection - an intentional owner action. Tiers resolve as a
    // pair-unit; a half pair anywhere means "no gate" server-side.
    const res = resolvedFor(st, r)
    if (res.auth) return { authLogin: res.auth.value.login, authPassword: res.auth.value.password }
    if (res.authHalfPair && !halfAuthWarned) {
      halfAuthWarned = true
      logError("read auth needs BOTH a login and a password - gate disabled until fixed")
    }
    return { authLogin: "", authPassword: "" }
  }

  const ttlFor = (st: SessionState, r?: { url: string }) => resolvedFor(st, r).ttlHours?.value ?? cfg.ttlHours

  /** The init-create frame for one remote: resolved TTL + read-auth (tiers
   * scoped to this server), sticky custom title when set, config-set and
   * meta labels. Shared by every create site so they cannot drift. */
  const createInit = (st: SessionState, r: { url: string }) => {
    const res = resolvedFor(st, r)
    return {
      op: "init" as const,
      create: {
        sessionID: st.sid,
        ttlHours: ttlFor(st, r),
        ...authFrame(st, r),
        ...(res.title ? { title: res.title.value } : {}),
        // a share born while the local tier says paused is born PAUSED:
        // a live one would read as an out-of-band unpause at the next
        // probe and drain what the pause was holding
        ...(res.paused?.value === true ? { paused: true } : {}),
        ...(cfg.configSet ? { set: cfg.configSet } : {}),
        ...(metaFor() ? { meta: metaFor() } : {}),
      },
    }
  }

  // free-form labels for team directories/admin listings: ${NAME} refs
  // resolve from the process env at send time; unresolved refs stay
  // literal (visible beats silently-empty). Cached env lookup, max 20
  // keys/500 chars per value (config loader caps the same).
  const metaFor = (): Record<string, string> | undefined => {
    if (!cfg.meta || typeof cfg.meta !== "object") return undefined
    const out: Record<string, string> = {}
    let n = 0
    for (const [k, v] of Object.entries(cfg.meta)) {
      if (n >= 20) break
      out[k] = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => process.env[name] ?? m)
      n++
    }
    return Object.keys(out).length ? out : undefined
  }

  /** Apply a metadata opts update. On a CHANGED opts set for a session with
   * live sockets, re-send the attach frame over each open socket: the
   * worker's attach path applies read-auth retroactively (rotating viewer
   * tokens on change) and now also honors an explicit ttlHours override -
   * so settings heal immediately instead of waiting for a reconnect.
   * Re-attach is idempotent (no once-guard on init; earlySyncs empty at
   * steady state) and revalidates the token. */
  const applyOpts = (st: SessionState, opts: SessionOpts | undefined) => {
    if (!opts) return
    const prev = st.opts ? JSON.stringify(st.opts) : ""
    const wasPaused = st.paused
    st.opts = opts
    const nextPaused = resolvedFor(st).paused?.value === true
    if (nextPaused !== st.paused) {
      st.pausedChangedAt = Date.now()
      // a local change outranks what the servers said BEFORE it: only
      // answers received from here on may outvote it (after the grace).
      // A remote whose socket is down would otherwise keep a stale
      // serverPaused=true vetoing every later unpause
      for (const r of st.remotes.values()) r.serverPaused = undefined
    }
    st.paused = nextPaused
    schedulePublish(st)
    // the gate transition is handled BEFORE the opts-unchanged
    // short-circuit: the resolved pause can change through the config
    // tier while the binding opts stay identical, and that path used to
    // skip the arm/disarm and the drain of what the pause parked
    if (wasPaused && !st.paused) {
      st.pausedParkLogged = false
      disarmParkedProbe(st)
      for (const r of st.remotes.values()) r.pausedRemote = false
      drainRemotes(st)
    } else if (!wasPaused && st.paused) {
      armParkedProbe(st)
    }
    if (prev === JSON.stringify(opts)) return
    for (const [url, r] of st.remotes) {
      if (!r.shareId || !r.secret || !r.wsReady) continue
      if (st.paused) continue // paused remotes get nothing pushed; unpause drains
      const attach: Record<string, unknown> = { id: r.shareId, secret: r.secret, ...authFrame(st, r) }
      const ttl = resolvedFor(st, r).ttlHours?.value
      if (ttl) attach.ttlHours = ttl
      // an opts re-sync over a create-born socket is not a server joining
      // the session: no fan-out backfill behind it
      r.resync = true
      const sent = wsSend(r, { op: "init", attach })
      if (sent) logStatus(`opts re-synced to ${url.slice(0, 24)}${ttl ? ` (ttl ${ttl}h)` : ""}`)
    }
  }

  /** Best-effort cleanup of a share we are about to abandon (refused
   * attach, mismatch recreate). Prevents husk litter; failures are fine —
   * the TTL sweeper collects strays eventually. */
  const deleteAbandoned = (r: RemoteState) => {
    const id = r.shareId
    const secret = r.secret
    if (!id || !secret) return
    void fetch(`${r.url}/api/share/${id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret }),
      signal: AbortSignal.timeout(8000),
      }).catch(() => {})
  }

  /** Replace this remote's share with a fresh one on a NEW socket: the
   * share id is bound to its object, so a create can never ride the
   * socket of the share it replaces. Abandons the old husk when we still
   * hold its secret (nothing to abandon on a refused create), then lets
   * the connect queue mint an id and open. */
  const recreateOnNewSocket = (st: SessionState, r: RemoteState) => {
    deleteAbandoned(r)
    r.shareId = null
    r.secret = null
    // the share that did not hold leaves no recovery file either: the
    // next connect reads that file, and would attach to the dead share
    // again instead of creating the fresh one
    try {
      rmSync(metaPath(st, r.url), { force: true })
    } catch {}
    r.ackedRev = 0
    clearRejected(st, r)
    r.pendingId = null
    r.initWasAttach = false
    r.resync = false
    // the fresh share holds no attachment yet
    r.attsKnown = r.atts ? new Set<string>() : undefined
    r.connecting = false
    r.wsReady = false
    r.intentionalClose = true
    r.socketSeq += 1 // the old socket's frames are dead from here
    try {
      r.ws?.close(4000, "recreate")
    } catch {}
    r.ws = null
    if (!st.closed) queueConnect(st, r)
  }

  /** Single-flight connect queuing: multiple paths (activation, event
   * reconnect, backfill chain) may want a socket before any connect has
   * STARTED. The connecting flag alone guards execution, not the queue,
   * and double connects create duplicate shares and init storms (one
   * create per socket). */
  const queueConnect = (st: SessionState, r: RemoteState) => {
    if (st.closed || r.connectQueued || r.connecting || r.authBlocked || r.collided) return
    r.connectQueued = true
    chain = chain
      .then(() => {
        r.connectQueued = false
        return connect(st, r)
      })
      .catch((e) => logError("connect error", (e as Error)?.message || e))
  }

  /** Connect every target (activation, resume) — remotes materialize from
   * targets ∪ binding (a share bound on a no-longer-active server keeps
   * receiving updates until explicitly unshared there). Opted-out servers
   * (this session) are skipped entirely. */
  const queueConnectAll = (st: SessionState) => {
    if (st.closed) return
    for (const t of targets) {
      if (st.optOuts.has(t.url)) continue
      queueConnect(st, remoteFor(st, t.url))
    }
    for (const r of st.remotes.values()) {
      if (st.optOuts.has(r.url)) continue
      queueConnect(st, r)
    }
  }

  /** Re-read the session's binding map for per-server opt-outs (written by
   * the TUI: "stop sharing here" deletes the share then opts out; "leave
   * as-is" just opts out). Live remotes for newly opted-out servers are
   * retired — the share keeps living server-side until its TTL.
   * Also resolves collisions the TUI answered: entry removed → re-arm the
   * remote (fresh create + backfill) unless opted out. */
  const refreshOptOuts = async (st: SessionState) => {
    if (!st.client) return
    try {
      const info = await sessionInfo(st.client, st.sid)
      const raw = info?.metadata?.[METADATA_KEY]
      if (!raw || typeof raw !== "object") return
      const servers = (raw as Record<string, unknown>).servers
      if (!servers || typeof servers !== "object") return
      const entryUrls = new Set<string>()
      for (const [url, e] of Object.entries(servers as Record<string, unknown>)) {
        entryUrls.add(url)
        const out = !!(e && typeof e === "object" && (e as Record<string, unknown>).optedOut === true)
        if (out) st.optOuts.add(url)
        else st.optOuts.delete(url)
      }
      // retire remotes that just got opted out (socket closed; spool
      // dropped — the share is out of our hands by the TUI's choice)
      for (const url of [...st.optOuts]) {
        const r = st.remotes.get(url)
        if (!r) continue
        if (debugEvents) log(`remote ${url.slice(0, 24)} opted out for ${st.sid.slice(0, 18)} - retiring`)
        r.intentionalClose = true
        try {
          r.ws?.close(1000, "opted out")
        } catch {}
        spoolClear(st, r)
        st.remotes.delete(url)
      }
      // collisions resolved by the TUI: the binding entry for the server
      // was removed - re-arm unless the same patch also opted out
      for (const r of [...st.remotes.values()]) {
        if (!r.collided || st.optOuts.has(r.url)) continue
        if (entryUrls.has(r.url)) continue
        if (debugEvents) log(`collision on ${r.url.slice(0, 24)} resolved - re-arming`)
        r.collided = null
        r.shareId = null
        r.secret = null
        r.ackedRev = 0
        r.pending = []
        clearRejected(st, r)
        r.announced = false
        queueConnect(st, r)
      }
      // re-share after "leave as-is": the entry kept its id/secret and the
      // opt-out marker is gone - re-arm a remote that ATTACHES the same
      // page (same URL), then backfill so the frozen gap catches up
      // (dedupe hashes describe the OLD remote set, not this revival)
      let rearmed = false
      for (const [url, e] of Object.entries(servers as Record<string, unknown>)) {
        if (st.optOuts.has(url) || st.remotes.has(url)) continue
        const ee = e as Record<string, unknown>
        if (typeof ee.id !== "string" || typeof ee.secret !== "string" || !ee.id) continue
        const r = remoteFor(st, url)
        r.shareId = ee.id
        r.secret = ee.secret
        r.ackedRev = typeof ee.rev === "number" ? ee.rev : 0
        log(`re-share: re-arming ${url.slice(0, 24)} on share ${ee.id}`)
        queueConnect(st, r)
        rearmed = true
      }
      if (rearmed) {
        st.sentHash.clear()
        chain = chain.then(() => backfillForShare(st)).catch((e) => logError("re-share backfill error", (e as Error)?.message || e))
      }
    } catch {}
  }

  const connect = async (st: SessionState, r: RemoteState) => {
    if (st.closed || r.connecting || r.authBlocked || r.collided) return
    // "connecting" spans the WHOLE handshake: socket open plus init ack.
    // It is cleared only on init-ok, socket death or the init timeout. An
    // event arriving mid-handshake must NEVER spawn a second socket: the
    // old connect() returned after merely SENDING init, a second socket
    // raced it, and the loser's late init-ok poisoned the winner's state
    // (duplicate shares, mismatch storms, empty pages).
    r.connecting = true
    r.socketSeq += 1
    const seq = r.socketSeq
    // supersede any previous socket: its frames are dead to us now
    if (r.ws) {
      const old = r.ws
      if (debugEvents) log(`ws ${r.url.slice(0, 24)}: superseding socket #${seq - 1} (readyState ${old.readyState})`)
      try {
        old.close(4000, "superseded")
      } catch {}
    }
    try {
      await readBinding(st)
      spoolLoad(st, r)
      askPolicy(r.url)
      // was this socket's init an ATTACH (resume) or a CREATE? A create
      // ack legitimately starts at rev 0, so the mismatch guard is for
      // attaches only. Applying it to a create spawns a fresh husk share
      // with the content dropped.
      r.initWasAttach = !!(r.shareId && r.secret)
      if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${seq} opening (${r.initWasAttach ? `attach ${r.shareId}` : "create"})`)
      // creates need a credential (enrolls on demand — first contact with
      // a server); attaches ride the share secret alone when tokenless
      const cred = credOf(r.url)
      const token = r.initWasAttach ? cred.credential : cred.credential || (await ensureCredential(r.url))
      if (!r.initWasAttach && !token && cred.error) {
        // the server is reachable but enrollment is impossible (private,
        // no valid code / enroll refused). A tokenless create would just
        // be refused in a loop — block this remote, surface once.
        r.authBlocked = true
        r.connecting = false
        r.ws = null
        logError(`sharing to ${r.url} disabled (no credential): ${cred.error}`)
        return
      }
      // frame auth: when the server advertises it, keep the token off the
      // URL (query strings land in proxy/access logs). The auth frame
      // rides the socket in order — the server sets its identity before
      // our init arrives. Old servers fall back to ?token=.
      const useFrameAuth = !!token && frameAuthUrls.has(r.url)
      // the share id is ours to mint: a create opens ITS socket (one
      // socket per share, on the share's own object), so the id exists
      // before the connection does
      const shareId = r.initWasAttach ? r.shareId : (r.pendingId ??= randomBytes(16).toString("hex"))
      const ws = new WebSocket(`${wsUrl(r.url)}/api/share/${shareId}/ws?role=plugin${useFrameAuth ? "" : `&token=${encodeURIComponent(token ?? "")}`}`)
      r.ws = ws
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("ws open timeout")), 15000)
        ws.addEventListener("open", () => {
          clearTimeout(t)
          resolve(undefined)
        }, { once: true })
        ws.addEventListener("error", () => {
          clearTimeout(t)
          reject(new Error("ws open error"))
        }, { once: true })
      })
      ws.addEventListener("message", (ev) => {
        // stale sockets never touch live state (defense in depth: even a
        // superseded socket that still delivers frames is dropped here)
        if (seq !== r.socketSeq) {
          if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${seq} dropped a frame: socket superseded (now #${r.socketSeq})`)
          return
        }
        let frame
        try {
          frame = JSON.parse((ev as MessageEvent).data as string)
        } catch {
          return
        }
        handleFrame(st, r, frame).catch((e) => logError("frame error", (e as Error)?.message || e))
      })
      ws.addEventListener("close", (ev) => {
        if (debugEvents) log(`ws ${r.url.slice(0, 24)} #${seq} closed (${(ev as CloseEvent).code})${seq !== r.socketSeq ? " stale" : ""}`)
        if (seq !== r.socketSeq) return
        r.wsReady = false
        r.connecting = false
        clearAckTimer(r)
        // frames the closed socket never answered are still unanswered: a
        // deliberate drop (turn mode) waits for the next event to
        // reconnect, but a server that stays silent must still be counted,
        // so their timer starts over here. Not for a remote the owner just
        // opted out of: its socket closes too, and nothing may bring it back
        if (r.pending.some((p) => p.sent) && !st.closed && st.remotes.get(r.url) === r && !st.optOuts.has(r.url)) armAckTimer(st, r)
        schedulePublish(st)
        // a deliberate turn-mode drop must not trigger the reconnect
        // backoff loop — the next event reconnects on demand
        if (r.intentionalClose) {
          r.intentionalClose = false
          return
        }
        if (!st.closed) scheduleReconnect(st, r)
      })

      if (useFrameAuth) {
        wsSend(r, { op: "auth", token })
        // the auth and init frames can interleave in the worker's
        // concurrent webSocketMessage invocations — wait for the authed
        // ack before authenticating anything (timeout -> fall back to a
        // query-token reconnect)
        const authed = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), 3000)
          r.authWaiter = () => {
            clearTimeout(t)
            resolve(true)
          }
        })
        r.authWaiter = undefined
        if (!authed) {
          logError(`ws ${r.url.slice(0, 24)}: frame-auth ack timeout - reconnecting with query token`)
          frameAuthUrls.delete(r.url)
          try {
            ws.close(4000, "auth timeout")
          } catch {}
          if (!st.closed) scheduleReconnect(st, r)
          return
        }
      }

      if (r.initWasAttach) {
        wsSend(r, { op: "init", attach: { id: r.shareId, secret: r.secret, ...authFrame(st, r) } })
      } else {
        wsSend(r, createInit(st, r))
      }

      // handshake deadline: init sent but no ack (silent worker death)
      // — close, let the close listener reconnect us
      r.initTimer = setTimeout(() => {
        if (seq !== r.socketSeq) return
        logError(`ws ${r.url.slice(0, 24)} #${seq} init ack timeout`)
        r.connecting = false
        try {
          ws.close(4000, "init timeout")
        } catch {}
        if (!st.closed) scheduleReconnect(st, r)
      }, 20000)
    } catch (e) {
      r.connecting = false
      logError("socket failed:", (e as Error)?.message || e, "- falling back to HTTP, will retry")
      r.wsReady = false
      void flushViaHttp(st, r).catch(() => {})
      scheduleReconnect(st, r)
      return
    }
  }

  const scheduleReconnect = (st: SessionState, r: RemoteState) => {
    if (st.closed || r.reconnectTimer) return
    schedulePublish(st)
    // jitter (±20%) so fan-out remotes and multiple sessions never sync
    // their retry storms onto the same second
    const wait = Math.max(250, Math.round(r.backoff * (0.8 + Math.random() * 0.4)))
    r.backoff = Math.min(r.backoff * 2, 60000)
    r.reconnectTimer = setTimeout(() => {
      r.reconnectTimer = null
      queueConnect(st, r)
    }, wait)
  }

  // ---- turn-scoped socket lifecycle (server policy "turn") ---------------
  const dropSocket = (st: SessionState, r: RemoteState, why: string) => {
    if (debugEvents) log(`turn: drop socket (${why}) ${r.url.slice(0, 24)} sid=${st.sid.slice(0, 18)}`)
    r.wsReady = false
    r.intentionalClose = true
    try {
      r.ws?.close(1000, why)
    } catch {}
    r.ws = null
  }

  const cancelSettleDrop = (r: RemoteState) => {
    if (r.settleTimer) {
      clearTimeout(r.settleTimer)
      r.settleTimer = null
    }
  }

  const armSettleDrop = (st: SessionState) => {
    for (const r of st.remotes.values()) {
      const p = policyOf(r.url)
      if (p.mode !== "turn" || p.turnGraceMs <= 0) continue
      // turn-mode persistence needs the socket up between turns: it is
      // the plugin's presence, and a viewer arriving wakes the share
      // through it
      if (cfg.syncMode === "turn") continue
      cancelSettleDrop(r)
      r.settleTimer = setTimeout(() => {
        r.settleTimer = null
        if (st.closed || !r.ws) return
        dropSocket(st, r, "turn end")
      }, p.turnGraceMs)
    }
  }

  const armIdleDrop = (st: SessionState) => {
    for (const r of st.remotes.values()) {
      const p = policyOf(r.url)
      if (p.mode !== "turn" || p.idleDropMs <= 0) continue
      if (cfg.syncMode === "turn") continue
      if (r.idleDropTimer) clearTimeout(r.idleDropTimer)
      r.idleDropTimer = setTimeout(() => {
        r.idleDropTimer = null
        if (st.closed || !r.ws) return
        // no signal for idleDropMs (incl. hosts that never emit idle):
        // drop; the next event reconnects and the spool replays the gap
        dropSocket(st, r, "idle timeout")
      }, p.idleDropMs)
    }
  }

  /** Any activity: the turn is alive — cancel the settle drop, reset the
   * no-signal fallback timer (per server). */
  const touch = (st: SessionState) => {
    for (const r of st.remotes.values()) cancelSettleDrop(r)
    armIdleDrop(st)
  }

  /** An event arrived with no live socket (post-drop or post-fallback):
   * reconnect now — the queue rides the normal flush path afterwards.
   * Target-set refresh is throttled (config files on disk per event would
   * be heavy); 5s catches TUI server switches quickly enough. */
  let lastTargetsCheck = 0
  const ensureConnected = (st: SessionState) => {
    if (st.closed) return
    if (Date.now() - lastTargetsCheck > 5000) {
      lastTargetsCheck = Date.now()
      refreshConfig()
    }
    for (const t of targets) {
      if (st.optOuts.has(t.url)) continue
      const r = remoteFor(st, t.url)
      if (r.connecting || r.reconnectTimer || r.wsReady || r.authBlocked || r.collided) continue
      queueConnect(st, r)
    }
    for (const r of st.remotes.values()) {
      if (st.optOuts.has(r.url)) continue
      if (r.connecting || r.reconnectTimer || r.wsReady || r.authBlocked || r.collided) continue
      queueConnect(st, r)
    }
  }

  /** How long a local pause change outranks the server's answer: the TUI
   * writes the config tier and the binding, then PATCHes the server; an
   * ack that predates that PATCH must not revert the owner's action. */
  const PAUSE_LOCAL_GRACE_MS = 15000
  /** The server is the source of truth for the pause gate. The gate lives
   * in three places (the server's meta, the session binding's opts, the
   * config's shares{} tier) and the TUI writes all three - but a pause
   * cleared out-of-band (the osh console, a raw PATCH) leaves the plugin
   * parked forever: every flush goes to pending, every init-ok replay is
   * skipped, and the share silently freezes while the page says "live".
   * The server reports its state on every init-ok and every ack; on
   * disagreement the server wins in BOTH directions (a server-side pause
   * parks us too - safer than streaming into a 423 loop), and the
   * correction persists so the TUI shows the truth.
   *
   * ONE exception: a RECENT local change is the owner acting right now
   * (the TUI writes local first, PATCHes second, and that PATCH may still
   * be in flight) - a stale server answer must not undo it. The grace
   * window bounds how long a local change is trusted over the server;
   * after it the server wins again (the PATCH landed, or failed). */
  const reconcilePause = (st: SessionState, r: RemoteState, serverPaused: unknown, via: "init-ok" | "ack") => {
    if (typeof serverPaused !== "boolean") return
    // remember what THIS server said: with several servers the gate is a
    // union - parked while ANY server still reports paused - so one
    // server's answer never unparks the engine against another's
    r.serverPaused = serverPaused
    const anyPaused = [...st.remotes.values()].some((x) => x.serverPaused === true)
    // server-side-only pause (a nack parked this remote while the local
    // tiers say live): the probe reports the lift - nothing to reconcile
    // in the local gate, but the standing refusal is over and the parked
    // frames must go
    if (!anyPaused && r.pausedRemote && !st.paused) {
      r.pausedRemote = false
      disarmParkedProbe(st)
      drainRemotes(st)
      return
    }
    const nextPaused = anyPaused
    if (nextPaused === st.paused) return
    if (Date.now() - st.pausedChangedAt < PAUSE_LOCAL_GRACE_MS) return
    const wasPaused = st.paused
    st.paused = nextPaused
    if (!nextPaused) {
      st.pausedParkLogged = false
      disarmParkedProbe(st)
      // a server-side pause nack no longer stands
      r.pausedRemote = false
    } else {
      armParkedProbe(st)
    }
    if (st.opts) {
      if (nextPaused) (st.opts as Record<string, unknown>).paused = true
      else delete (st.opts as Record<string, unknown>).paused
    }
    try {
      saveShareOverrides(st.sid, { paused: nextPaused ? true : undefined })
    } catch {}
    // IMMEDIATE, not debounced: the binding mirror is re-read by applyOpts
    // on the next session.updated, and a stale `paused:true` sitting there
    // for the 30s debounce re-parked the engine after every reconcile
    chain = chain.then(() => writeBinding(st)).catch(() => {})
    logStatus(`pause state reconciled from ${r.url.slice(0, 24)} (${via}): ${wasPaused ? "paused" : "live"} -> ${nextPaused ? "paused" : "live"}`)
    // an unpause drains what the pause parked (the init-ok path drains
    // itself right after; the ack path has no such step)
    if (wasPaused && !st.paused && via === "ack") drainRemotes(st)
  }

  /** The server's viewer count for this remote's share: every ack and
   * init carries it, and a change pushes its own frame. A viewer arriving
   * on an unwatched share brings it current at once (the next scheduled
   * flush pulled forward, nothing extra); the last one leaving ends live
   * mode only after a grace, so a reload never swings the cadence. */
  /** The server's viewer announcement. `joins` is its viewer-attach
   * counter: a viewer that rewinds (closes and re-wires) rejoins without
   * moving the count, and it still needs its snapshot. Without the
   * counter (an older server) a rising count stands in for a join. */
  const setViewers = (st: SessionState, r: RemoteState, n: number, joins?: number) => {
    const count = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0
    const joined = typeof joins === "number" ? joins > r.joins : count > r.viewers
    if (typeof joins === "number") r.joins = joins
    // the server announces on every attach and every socket event: a count
    // that did not move and nobody joining changes nothing (no snapshot,
    // no flush, no timer)
    if (count === r.viewers && !joined) return
    r.viewers = count
    schedulePublish(st)
    if (count > 0) {
      if (r.unwatchTimer) {
        clearTimeout(r.unwatchTimer)
        r.unwatchTimer = null
      }
      const wasWatched = r.watched
      r.watched = true
      if (!wasWatched) {
        cancelHold(r)
        r.forceNext = true
        st.hintOn = cfg.hints
        syncHintTimer(st)
        if (st.queue.size) {
          chain = chain
            .then(() => {
              flush(st, false, "join")
            })
            .catch((e) => logError("viewer flush error", (e as Error)?.message || e))
        } else if (r.pending.some((f) => !f.sent)) {
          // held chunks, nothing new queued: they leave now
          chain = chain.then(() => sendUnsent(st, r)).catch((e) => logError("viewer flush error", (e as Error)?.message || e))
        }
        if (st.queue.size) scheduleFlush(st)
      } else if (joined) {
        // another viewer joined a share that is already live: the next
        // hint carries everything changed since the last persist, whole
        r.snapshotNext = true
      }
      return
    }
    if (!r.watched || r.unwatchTimer) return
    r.unwatchTimer = setTimeout(() => {
      r.unwatchTimer = null
      r.watched = false
      schedulePublish(st)
      if (debugEvents) log(`viewers: 0 on ${r.url.slice(0, 24)} - unwatched cadence`)
      if (st.closed) return
      st.hintOn = cfg.hints && [...st.remotes.values()].some((x) => x.watched)
      syncHintTimer(st)
      // anything the live interval would have sent soon keeps its place:
      // the hold timer takes over from the last flush
      if (st.queue.size) scheduleFlush(st)
      else armHold(st, r)
    }, UNWATCH_GRACE_MS)
  }

  /** The share is past its fair share of the server's row budget for
   * today: nothing is persisted for this remote until the retry (the
   * server names when), while the spool keeps queueing and live hints
   * keep flowing (they write no rows). */
  const parkFair = (st: SessionState, r: RemoteState, retryMs: number) => {
    if (r.fairRemote) return
    r.fairRemote = true
    cancelHold(r)
    r.quotaUntil = Date.now() + Math.max(1000, retryMs)
    schedulePublish(st)
    logStatus(`over today's row share on ${r.url.slice(0, 24)} - persisting again in ${Math.round(retryMs / 60000)} min (live view unaffected)`)
    r.fairTimer = setTimeout(() => {
      r.fairTimer = null
      if (st.closed) return
      r.fairRemote = false
      r.quotaUntil = undefined
      schedulePublish(st)
      // the frames built during the park are spooled and unsent: they
      // leave now, on the remote's own cadence from here
      if (r.wsReady) sendUnsent(st, r)
      else if (r.pending.some((f) => !f.sent)) scheduleFlush(st)
    }, Math.max(1000, retryMs))
  }

  /** The server's daily write quota is gone until it resets (00:00 UTC,
   * with a margin for a late reset): park the remote, keep queueing, and
   * reconnect after the reset (the handshake replays the backlog). */
  const parkQuota = (st: SessionState, r: RemoteState) => {
    if (r.quotaRemote) return
    r.quotaRemote = true
    cancelHold(r)
    const reset = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1)
    const wait = Math.max(1000, reset - Date.now() + 60000)
    r.quotaUntil = Date.now() + wait
    schedulePublish(st)
    logError(`${r.url}: daily write quota exhausted on the server - parked until it resets (${Math.round(wait / 60000)} min)`)
    r.quotaTimer = setTimeout(() => {
      r.quotaTimer = null
      r.quotaRemote = false
      r.quotaUntil = undefined
      schedulePublish(st)
      if (st.closed) return
      // the socket is likely dead too: reconnect, the handshake replays
      r.wsReady = false
      try { r.ws?.close(4000, "quota reset") } catch {}
      queueConnect(st, r)
    }, wait)
  }

  // every frame can move the published facts (an ack's viewers, a nack's
  // pause or freeze, a refused handshake): one funnel, content-compared
  const handleFrame = async (st: SessionState, r: RemoteState, frame: Record<string, unknown>) => {
    // a state on its way out (unshared, deleted, disposed) acts on nothing
    // any more: an init-ok that landed after the removal re-saved a dead
    // share's recovery file and replayed frames into that share
    if (st.closed) return
    try {
      await handleFrameInner(st, r, frame)
    } finally {
      schedulePublish(st)
    }
  }

  const handleFrameInner = async (st: SessionState, r: RemoteState, frame: Record<string, unknown>) => {
    if (frame.op === "viewers") {
      setViewers(st, r, Number(frame.n), typeof frame.joins === "number" ? Number(frame.joins) : undefined)
      return
    }
    if (frame.op === "authed") {
      // frame-auth handshake ack: release the init (the auth and init
      // frames can interleave server-side — webSocketMessage invocations
      // run concurrently — so the init must WAIT for this, else it
      // authenticates as anonymous/tokenless)
      r.authWaiter?.()
      r.authWaiter = undefined
      return
    }
    if (frame.op === "init") {
      if (!frame.ok) {
        const err = String(frame.error ?? "")
        if (/frozen/i.test(err)) {
          // owner frozen: every control path is severed server-side.
          // Re-enrolling would orphan the shares - surface and stop.
          r.authBlocked = true
          st.lastError = `share frozen by the hoster (owner frozen) - contact the server admin`
          scheduleBindingWrite(st)
          logError(`${r.url}: share frozen by the hoster (owner frozen) - edits refused; contact the server admin`)
          try {
            r.ws?.close(4000, "frozen")
          } catch {}
          return
        }
        if (/forbidden|bad secret/i.test(err) && r.initWasAttach && r.secret) {
          // COLLISION: the binding's secret no longer opens this share and
          // the socket token doesn't own it either (share recreated by a
          // later run? host-side restore?). Auto-recreating could dupe a
          // share someone else now owns — stop, mark, let the TUI offer
          // copy-debug / share-on-new / don't-share (headless: share-new).
          r.collided = err
          r.connecting = false
          logError(`${r.url}: attach refused (${err}) - credential collision on share ${r.shareId}; not auto-recreating`)
          try {
            r.ws?.close(4000, "collision")
          } catch {}
          // persist the collision into the binding so the TUI can offer
          // the choice; writeBinding marks collided remotes
          st.wroteBinding = false
          chain = chain.then(() => writeBinding(st)).catch(() => {})
          // headless (all-mode): resolve as "share on a new share"
          if (mode === "all") resolveCollision(st, r)
          return
        }
        if (/token|credential/i.test(err) && !r.initWasAttach) {
          // our token was rejected (revoked/expired): drop it, re-enroll
          // (60s-gated; public server or a fresh code), reconnect. A
          // legacy root token never lands here.
          const cred = credOf(r.url)
          if (cred.credential) {
            cred.credential = ""
            logError(`${r.url}: server rejected our token - re-enrolling`)
          }
          try {
            r.ws?.close(4000, "auth")
          } catch {}
          r.connecting = false
          if (!st.closed) queueConnect(st, r)
          return
        }
        // share swept / removed / revoked: start fresh, never merge into a
        // bad base (mismatch protocol). Content REPLAYS to the new share,
        // and pending is never dropped on a reset: dropping it leaves the
        // recreate as a husk with the title and zero messages.
        if (/limit|too many|rate|max shares|unavailable/i.test(err)) {
          // quota/429 ("max shares reached", "daily create limit", the
          // anonymous caps): an immediate re-init on the same socket is a
          // hot loop against the server - back off through the normal
          // reconnect cadence instead
          st.lastError = `create refused: ${frame.error ?? "rate limited"}`
          scheduleBindingWrite(st)
          logError(`${r.url}: create refused:`, frame.error, "- retrying with backoff")
          r.connecting = false
          try {
            r.ws?.close(4000, "rate limited")
          } catch {}
          if (!st.closed) scheduleReconnect(st, r)
          return
        }
        if (/exists/i.test(err) && !r.initWasAttach) {
          // our minted id is taken (collision, or a takeover attempt the
          // server refused): mint another, on a new socket
          r.pendingId = null
          recreateOnNewSocket(st, r)
          return
        }
        logError(`${r.url}: init refused:`, frame.error, `(share ${r.shareId ?? "?"}, session ${st.sid})`, "- creating fresh share")
        st.lastError = `init refused: ${frame.error ?? "unknown"}`
        scheduleBindingWrite(st)
        recreateOnNewSocket(st, r)
        return
      }
      if (r.initWasAttach && typeof frame.rev === "number" && frame.rev < r.ackedRev) {
        // worker lost data behind our back (ATTACH only: a create ack
        // legitimately starts at rev 0, and misreading that as data loss
        // spawns a fresh husk)
        logError(`${r.url}: mismatch: worker rev ${frame.rev} < acked ${r.ackedRev} - recreating`)
        recreateOnNewSocket(st, r)
        return
      }
      const wasFanoutCreate = !r.initWasAttach && st.everConnected && !r.resync
      r.resync = false
      const shareChanged = !!frame.id && frame.id !== r.shareId
      if (shareChanged) r.announced = false
      r.shareId = (frame.id as string) ?? r.shareId
      r.secret = (frame.secret as string) ?? r.secret
      r.ackedRev = (frame.rev as number) ?? 0
      r.wsReady = true
      r.connecting = false
      schedulePublish(st)
      // initWasAttach stays for the socket's life: it says whether THIS
      // socket was opened for an attach, which is what separates an
      // opts re-sync from a server joining a live session (fan-out)
      r.collided = null
      // a successful handshake proves write access: an admin unfreeze
      // revives the remote from here (frozenRemote is otherwise sticky)
      if (r.frozenRemote && !frame.error) r.frozenRemote = false
      if (r.initTimer) {
        clearTimeout(r.initTimer)
        r.initTimer = null
      }
      // a fresh handshake leaves on its next flush whatever the cadence:
      // the backlog (and a fan-out join's backfill) must not sit out an
      // unwatched interval
      r.forceNext = true
      // backoff reset is DEFERRED until the socket proves stable: a server
      // that accepts init then immediately drops would otherwise reconnect
      // once per second per session-server pair. Stability means 30s alive
      // (socket still ready, no reconnect pending) or a second acked sync.
      if (r.backoffResetTimer) clearTimeout(r.backoffResetTimer)
      r.backoffResetTimer = setTimeout(() => {
        r.backoffResetTimer = null
        if (r.wsReady && !r.reconnectTimer) r.backoff = 1000
      }, 30000)
      st.everConnected = true
      if (frame.policy) {
        applyPolicy(frame.policy, r.url)
        applyPace(st, r, frame.pace)
        noteGov(r, frame.gov)
        schedulePublish(st)
      }
      r.intentionalClose = false
      touch(st)
      // PAUSE RECONCILIATION runs at every handshake AND every ack (see
      // reconcilePause): a steady-state socket never re-inits, so the ack
      // is the only place a long-running engine learns of an out-of-band
      // unpause.
      reconcilePause(st, r, frame.paused, "init-ok")
      if (frame.viewers !== undefined) {
        // the handshake restates the counters: a reconnect, not a viewer join
        if (typeof frame.joins === "number") r.joins = Number(frame.joins)
        setViewers(st, r, Number(frame.viewers))
      }
      // a server that resolves references says so and lists what it holds
      r.atts = (frame.caps as { atts?: unknown } | undefined)?.atts === true
      if (r.atts) attsUrls.add(r.url)
      r.attsKnown = r.atts ? new Set((Array.isArray(frame.atts) ? frame.atts : []).map((entry) => String((entry as unknown[])[0]))) : undefined
      // the ack carries the RESOLVED ttl: surface a server/token clamp to
      // the binding once, and a successful handshake clears any stale
      // refusal reason the TUI may be showing
      const ackTtl = typeof frame.ttlHours === "number" ? frame.ttlHours : (typeof frame.ttlDays === "number" ? frame.ttlDays * 24 : undefined)
      if (typeof ackTtl === "number") {
        const wanted = ttlFor(st, r)
        const clamp = wanted != null && ackTtl !== wanted ? { requested: wanted, effective: ackTtl } : null
        if (JSON.stringify(clamp) !== JSON.stringify(st.ttlClamped)) {
          st.ttlClamped = clamp
          scheduleBindingWrite(st)
        }
      }
      if (st.lastError) {
        st.lastError = null
        scheduleBindingWrite(st)
      }
      // ack-level gate assurance (B2): we asked for a gate (both fields
      // set) but the server reports none - the page is actually public.
      // Once per remote; the next init-ok re-checks after a fix.
      const wantedGate = resolvedFor(st, r).auth !== undefined
      if (wantedGate && frame.auth === false && !r.warnedNoGate) {
        r.warnedNoGate = true
        logError(`${r.url}: read auth requested but the page has NO gate - check the server's auth handling`)
      } else if (frame.auth === true) {
        r.warnedNoGate = false
      }
      // Wave 3 pmeta: machine-local facts (directory/worktree) ride their
      // OWN tiny sync once per init-ok, only to remotes we hold a
      // credential for - anonymous (ownerless) shares never store them.
      // Server-side they land in the private block, readable with share
      // auth. Idempotent upsert; rides no shared frame so fan-out
      // remotes with mixed identity each get exactly their due.
      if (credOf(r.url).credential && !st.paused) {
        // (not while paused: the write would be refused 423 and re-arm
        // the pausedRemote flag right before the pending replay decision)
        const priv: Record<string, string> = {}
        const dir = (deps.directory ?? "") as string
        if (dir) priv.directory = dir
        if (deps.worktree) priv.worktree = String(deps.worktree)
        // the sharer's home lets the server mask absolute paths as ~/...
        try {
          priv.home = homedir()
        } catch {}
        if (Object.keys(priv).length) {
          const seq = ++nextSeq
          wsSend(r, { op: "sync", items: [{ type: "pmeta", sessionID: st.sid, data: priv }], status: undefined, seq })
        }
      }
      announceUrl(st, r)
      // first binding write is immediate (the TUI waits on the URL in
      // session metadata); ack-driven rev updates stay debounced
      if (!st.wroteBinding) {
        chain = chain.then(() => writeBinding(st)).catch(() => {})
      } else {
        scheduleBindingWrite(st)
      }
      spoolSave(st, r)
      if (r.pending.length) {
        // this socket is new: frames replayed on it get a whole answer
        // window, not what was left of the closed one's
        clearAckTimer(r)
        // the handshake just said what this server takes: frames held
        // for that answer take their shape now
        if (r.pending.some((f) => f.raw)) materialize(st, r)
        // paused: pending stays queued (unpause drains) — the reconnect
        // must not empty it behind the flush loop's back. A server-side
        // pause (nack) the local setting does not know about is the same
        // standing refusal: replaying it would only re-nack. So are the
        // other parks: their clear is what sends again
        if (!st.paused && !r.pausedRemote && !r.fairRemote && !r.frozenRemote && !r.quotaRemote) {
          // sent, and marked so: a replayed frame is in flight like any
          // other (the answer timer's strike count and a later flush read
          // the mark)
          for (const f of r.pending) {
            f.sent = true
            sendPending(st, r, f)
          }
        }
      } else if (st.queue.size) {
        flush(st, false, "connect")
      }
      if (wasFanoutCreate) {
        // a server joined an ALREADY-live session (fan-out add, or a
        // post-mismatch recreate): its fresh share needs the full history,
        // and backfill is keyed-idempotent while other servers simply
        // re-upsert. The enqueue dedupe must step aside here: those hashes
        // say "already entered the machinery", but the NEW remote received
        // none of it, so a deduped join backfills nothing and the joined
        // share stays empty.
        st.sentHash.clear()
        chain = chain.then(() => backfillForShare(st)).catch((e) => logError("fan-out backfill error", (e as Error)?.message || e))
      }
      return
    }
    if (frame.op === "ack") {
      // a PROBE ack (the parked plugin's "still paused?" question) carries
      // the pause state and nothing else happened: reconcile the gate and
      // touch nothing - no rev advance, no write-landed bookkeeping
      if (frame.probe === true) {
        reconcilePause(st, r, frame.paused, "ack")
        return
      }
      // the server answered: the answer timer starts over (re-armed only
      // while other frames are in flight)
      clearAckTimer(r)
      r.ackedRev = (frame.rev as number) ?? r.ackedRev
      if (frame.viewers !== undefined) setViewers(st, r, Number(frame.viewers), typeof frame.joins === "number" ? Number(frame.joins) : undefined)
      applyPace(st, r, frame.pace)
      noteGov(r, frame.gov)
      // payloads the server swept (nothing shows them any more): it no
      // longer holds them, so a later message may send them again
      if (r.attsKnown && Array.isArray(frame.attsGone)) for (const hash of frame.attsGone as string[]) r.attsKnown.delete(hash)
      schedulePublish(st)
      // a write landed: the share is writable again
      r.pausedRemote = false
      // a second acked sync also proves the socket stable — release the
      // backoff reset timer early (complements the 30s-alive timer)
      if (r.backoffResetTimer) {
        clearTimeout(r.backoffResetTimer)
        r.backoffResetTimer = null
        r.backoff = 1000
      }
      // seq-scoped retirement: an ack identifies the chunk it applied.
      // An ack WITHOUT seq = old server: legacy clear-all (correct there —
      // old servers acked the whole pending batch together).
      if (typeof frame.seq === "number") {
        // the server now holds every attachment this chunk carried
        if (r.attsKnown) {
          const landed = r.pending.find((p) => p.seq === frame.seq)
          if (landed) for (const it of landed.items as Array<{ type?: string; data?: { hash?: unknown } }>) if (it?.type === ATTACHMENT_TYPE && typeof it.data?.hash === "string") r.attsKnown.add(it.data.hash)
        }
        r.pending = r.pending.filter((p) => p.seq !== frame.seq)
      } else {
        r.pending = []
      }
      if (r.pending.some((p) => p.sent)) armAckTimer(st, r)
      // hints went out while this remote had a frame in flight: its
      // viewers missed them, so the next emission is a whole-item snapshot
      if (!r.pending.length && r.hintSeen !== st.hintEmits) r.snapshotNext = true
      // a steady-state socket learns an out-of-band pause change here and
      // nowhere else (it never re-inits). AFTER the seq retirement: the
      // reconcile may drain pending, and the chunk this ack just applied
      // must not be re-sent
      reconcilePause(st, r, frame.paused, "ack")
      scheduleSpoolSave(st, r)
      scheduleBindingWrite(st)
      return
    }
    if (frame.op === "nack" || frame.op === "error") {
      const errText = String(frame.error ?? "")
      // a nack is an answer: the frame it names was not taken and is not
      // in flight any more, whatever the server says about it below (an
      // unpause, a retry or a viewer join sends it again)
      if (frame.op === "nack") {
        const named = typeof frame.seq === "number" ? r.pending.find((p) => p.seq === frame.seq) : undefined
        if (named) named.sent = false
        clearAckTimer(r)
        if (r.pending.some((p) => p.sent)) armAckTimer(st, r)
      }
      // a final refusal names the frame the server will never take: set
      // it aside at once. Its items stay missing from the share; the
      // frames behind it flow again on the next replay
      if (frame.fatal === true && typeof frame.seq === "number") {
        setAside(st, r, r.pending.find((p) => p.seq === frame.seq), `server refused it: ${frame.reason ?? errText}`)
        scheduleSpoolSave(st, r)
        if (!r.pending.some((p) => p.sent)) clearAckTimer(r)
        return
      }
      if (frame.op === "nack") {
        // classify: the share dying server-side under a live socket
        // (sweeper TTL, admin delete, purge) surfaces as nacks — the
        // socket is "healthy" so nothing else recovers it. Same reset as
        // the init-refused path: fresh create + content replay.
        if (/not found|gone/i.test(errText)) {
              logError(`${r.url}: share vanished server-side (nack: ${errText}) - recreating`)
              deleteAbandoned(r)
              r.shareId = null
              r.secret = null
              r.ackedRev = 0
              r.wsReady = false
              clearRejected(st, r)
              try {
                r.ws?.close(4000, "share gone")
              } catch {}
          if (!st.closed) queueConnect(st, r)
          return
        }
        if (/paused/i.test(errText)) {
          // the share is paused (owner's own setting, or the server admin):
          // writes are refused until it resumes. Like a freeze, stop
          // sending and keep the spool — but this is a normal standing
          // state, not a fault, so nothing is logged and no reconnect is
          // scheduled. Unpause clears the flag here and drains. A pause
          // the LOCAL tiers do not know about (server-side only) has no
          // local gate to lift it: arm the probe so this engine learns
          // when the server lifts the pause.
          r.pausedRemote = true
          if (!st.paused) armParkedProbe(st)
          return
        }
        if (frame.fair === true) {
          parkFair(st, r, Number(frame.retryMs) || FAIR_RETRY_MS)
          return
        }
        if (/quota/i.test(errText) || frame.quota === true) {
          // the server's daily write quota is exhausted: every write
          // fails until it resets, so retrying (or reconnecting) burns
          // the night away. Park until the reset, then replay.
          parkQuota(st, r)
          return
        }
        if (/frozen/i.test(errText)) {
          // owner frozen mid-session: every write is refused. Stop
          // spooling NEW frames for this remote (unbounded growth) but
          // KEEP what's already queued — an unfreeze revives the remote
          // on the next successful handshake (init-ok clears the flag)
          // and the backlog replays from there.
          r.frozenRemote = true
          logError(`${r.url}: share frozen by the hoster - edits refused; contact the server admin`)
          return
        }
      }
      logError(`${r.url}: worker refused frame:`, JSON.stringify(frame).slice(0, 200))
      // nothing classifies this refusal, so it is not a standing state:
      // count it on the frame it names (a server that keeps doing it loses
      // that frame, see noteStrike) and force a reconnect - init attach
      // replays what is pending. Without the reconnect a refused frame
      // would sit "sent" and unanswered until the next unrelated drop
      noteStrike(st, r, typeof frame.seq === "number" ? frame.seq : undefined)
      if (r.wsReady && !st.closed) {
        r.wsReady = false
        try {
          r.ws?.close()
        } catch {}
        scheduleReconnect(st, r)
      }
    }
  }

  /** Collision resolution "share on a new share": forget the dead binding
   * entry for this server (debug info logged first), delete the husk if
   * we still can, and reconnect — the create path makes a fresh share and
   * the fan-out backfill fills it. */
  const resolveCollision = (st: SessionState, r: RemoteState) => {
    logError(`collision debug: server=${r.url} share=${r.shareId} rev=${r.ackedRev} sid=${st.sid}`)
    deleteAbandoned(r)
    r.collided = null
    r.shareId = null
    r.secret = null
    r.ackedRev = 0
    r.pending = []
    r.announced = false
    r.attsKnown = r.atts ? new Set<string>() : undefined
    queueConnect(st, r)
  }

  // ---- flush -------------------------------------------------------------
  /** What made a flush; the frame carries it so the server can count its
   * rows by trigger. */
  type FlushWhy = "sync" | "turn" | "child" | "settle" | "join" | "connect" | "hint" | "final"
  /** The share's working set: the root while its own turn runs, then
   * every tracked subagent the host reports working (by its status
   * events, or by the status map read at activation). */
  const busyOf = (st: SessionState): string[] => {
    const out = st.busy ? [st.sid] : []
    for (const id of st.busyKids) if (childToParent.get(id) === st.sid) out.push(id)
    for (const id of st.hostBusy) if (childToParent.get(id) === st.sid && !out.includes(id)) out.push(id)
    return out
  }

  const frameFrom = (st: SessionState, why: FlushWhy) => {
    // stamps run at frame time: the whole family's data is indexed by now
    // (child prompts are created during the task call, well inside the
    // flush debounce), and any re-enqueued message lands in this frame
    stampsPass(st)
    flushDurable()
    // token deltas only note their message; normalize them NOW, so a
    // flush that no hint tick ran for yet (a viewer's join in turn mode,
    // the first mid-turn persist) carries the text as written so far
    // instead of the part's last whole update
    rebuildHinted(st)
    const items = Array.from(st.queue.values())
    st.queue.clear()
    // a message the hint stream grew past its queued snapshot (v1 token
    // deltas) persists as grown: the viewer's live text never shrinks at
    // a flush, and a flush mid-turn carries the text as written so far
    for (let i = 0; i < items.length; i++) {
      const o = items[i] as { type?: string; data?: { id?: string } }
      if (o?.type !== "message" || typeof o.data?.id !== "string") continue
      const grown = st.hintItems.get(st.hintByMsg.get(o.data.id) ?? "")
      if (grown && grown !== o) items[i] = grown
    }
    hintRebase(st, items)
    const statusChanged = st.status !== st.lastSentStatus
    // the working set is part of what a frame says: a subagent starting or
    // stopping with no content of its own is a frame too, or the viewer's
    // "who is working" waits for the next message (and the server's stored
    // set keeps a finished subagent until one lands)
    const busy = busyOf(st)
    const busyKey = busy.join(",")
    const busyChanged = busyKey !== st.lastSentBusy
    if (!items.length && !statusChanged && !busyChanged) {
      if (debugEvents) log(`flush skip (no items, status ${st.status}==${st.lastSentStatus})`)
      return null
    }
    st.lastSentStatus = st.status
    st.lastSentBusy = busyKey
    if (debugEvents) {
      const kinds = new Map<string, number>()
      for (const it of items) {
        const type = String((it as { type?: unknown }).type)
        kinds.set(type, (kinds.get(type) ?? 0) + 1)
      }
      log(`frame: ${items.length} items (${[...kinds].map(([type, n]) => (n > 1 ? `${type}x${n}` : type)).join(", ")}), status ${st.status}`)
    }
    // The frame keeps its ORIGINAL items. A message too large for the item
    // cap sends its payloads as attachment items ahead of it, but only to
    // the servers that resolve them; every other server gets it without
    // the payloads that overflowed it (text and tool calls intact, the
    // picture missing, never half a picture). Which server gets which is
    // decided per remote in the flush, once that remote said what it takes.
    return { items, status: st.status, busy, why }
  }

  /** What a server takes, as far as the engine knows: its handshake's
   *  word first, else what its /health said; undefined until either
   *  answered, and frames for it are held until then. */
  const attsOf = (r: RemoteState): boolean | undefined => r.atts ?? (attsUrls.has(r.url) ? true : undefined)

  /** A frame held while its remote's capability was unknown becomes the
   *  frames that server takes (an unknown server takes plain frames: see
   *  attachmentChunks). */
  const materialize = (st: SessionState, r: RemoteState) => {
    const out: PendingFrame[] = []
    for (const f of r.pending) {
      if (!f.raw) {
        out.push(f)
        continue
      }
      const own = withoutKnown(r.attsKnown, attachmentChunks(f.items, attsOf(r) === true, shrinkOne))
      if (!own.length) out.push({ items: [] as unknown[], status: f.status, seq: ++nextSeq, busy: f.busy, why: f.why })
      for (const [ci, c] of own.entries()) {
        const seq = ++nextSeq
        const seal = f.seal && ci === own.length - 1 ? (true as const) : undefined
        const shaped: PendingFrame = { items: c.items, status: f.status, seq, seal, busy: f.busy, why: f.why }
        shaped.wire = syncFrameStr(c.json, f.status, seq, seal, frameExtra(shaped))
        out.push(shaped)
      }
    }
    r.pending = out
    spoolSave(st, r)
  }

  // returns a promise when the frame goes out via HTTP (the dispose path
  // awaits it: an unawaited fetch dies with the exiting process and the
  // final status never lands, leaving the share stuck on "live")
  /** Persistence interval for one remote: a viewer has the share open ->
   * the live interval; otherwise the unwatched interval, or nothing at
   * all mid-turn in turn mode (the turn-end flush is the only write).
   * Each stretches by the server's governor advice (see applyPace). */
  const intervalFor = (r: RemoteState): number => {
    if (r.watched) return paced(cfg.debounceMs, r, "liveMaxMs")
    return cfg.syncMode === "turn" ? Infinity : paced(cfg.unwatchedDebounceMs, r, "unwatchedMaxMs")
  }

  /** The interval an event rides: a running turn's stream leaves on the
   * remote's own cadence; an event on a settled session (a revert, a
   * rename) rides the live interval for every remote, whatever the
   * cadence, so it lands within it. */
  const eventInterval = (st: SessionState, r: RemoteState) => (st.busy ? intervalFor(r) : paced(cfg.debounceMs, r, "liveMaxMs"))

  const remoteDue = (st: SessionState, r: RemoteState) => r.forceNext || Date.now() - r.lastFlushAt >= eventInterval(st, r)

  const cancelHold = (r: RemoteState) => {
    if (r.holdTimer) {
      clearTimeout(r.holdTimer)
      r.holdTimer = null
    }
  }

  /** Send the chunks a remote holds but has not sent yet (an earlier flush
   * built them while the remote's interval was still running). A parked
   * remote (the owner's pause, or a server that paused, froze or rationed
   * it) sends nothing until the park clears: the clear is what sends. */
  const sendUnsent = (st: SessionState, r: RemoteState) => {
    if (!r.wsReady || st.paused || r.pausedRemote || r.fairRemote || r.frozenRemote || r.quotaRemote) return
    // the handshake answered since frames were held for it: shape them now
    if (r.pending.some((f) => f.raw)) materialize(st, r)
    r.lastFlushAt = Date.now()
    r.forceNext = false
    for (const f of r.pending) {
      if (f.sent) continue
      f.sent = true
      sendPending(st, r, f)
    }
  }

  const armHold = (st: SessionState, r: RemoteState) => {
    const wait = eventInterval(st, r) - (Date.now() - r.lastFlushAt)
    if (!Number.isFinite(wait) || r.holdTimer) return
    r.holdTimer = setTimeout(() => {
      r.holdTimer = null
      chain = chain
        .then(() => {
          if (!st.closed && !st.paused && !r.frozenRemote && !r.quotaRemote && !r.fairRemote) sendUnsent(st, r)
        })
        .catch((e) => logError("hold flush error", (e as Error)?.message || e))
    }, Math.max(0, wait))
  }

  const flush = (st: SessionState, force = false, why: FlushWhy = "sync"): Promise<unknown> | undefined => {
    if (st.closed) return
    // a picture without its smaller copy yet is encoded first, once; the
    // queue keeps everything until then and the flush runs again
    if (shrinker.active) {
      if (st.shrinking) {
        st.shrinkForce = st.shrinkForce || force
        return st.shrinking
      }
      const pending = shrinker.pending(st.queue.values())
      if (pending.length) {
        st.shrinkForce = force
        const again = () => {
          const forced = st.shrinkForce
          st.shrinking = undefined
          st.shrinkForce = false
          return flush(st, forced, why)
        }
        const run = shrinker.ensure(pending).then(again, again)
        st.shrinking = run
        return run
      }
    }
    const f = frameFrom(st, why)
    if (!f) return
    // fan out to every remote; each carries its own pending copy and acks
    // independently. Remotes mid-handshake or auth-blocked just buffer.
    // PENDING IS CHUNK-SHAPED (seq-tagged): one logical frame becomes N
    // chunk-frames, so a partial ack can never erase unsent chunks (a
    // chunk-1 ack followed by socket death used to drop chunks 2..N).
    // one set of frames per capability (see chunksFor), built once and
    // shared by every remote that takes it; a remote whose handshake has
    // not answered yet holds the originals until it does
    const variants = new Map<boolean, Array<{ items: unknown[]; json: string }>>()
    const forRemote = (atts: boolean, r: RemoteState) => {
      let own = variants.get(atts)
      if (!own) variants.set(atts, (own = attachmentChunks(f.items, atts, shrinkOne)))
      // what THIS server already holds comes out per server: two servers
      // with the same capability rarely hold the same payloads
      return r.attsKnown?.size ? withoutKnown(r.attsKnown, own) : own
    }
    let httpWork: Promise<unknown> | undefined
    let sealed = false
    for (const r of st.remotes.values()) {
      if (r.frozenRemote || r.quotaRemote) continue // refused server-side; stop spooling
      const atts = attsOf(r)
      const own = f.items.length && atts === undefined ? undefined : forRemote(atts === true, r)
      if (own === undefined) {
        // the handshake has not said what this server takes: hold the
        // flush's originals whole and shape them when it answers
        const seq = ++nextSeq
        const seal = st.sealNext ? (true as const) : undefined
        if (seal) sealed = true
        const held: PendingFrame = { items: f.items, status: f.status, seq, seal, raw: true, busy: f.busy, why: f.why }
        r.pending.push(held)
        spoolAppend(st, r, held)
      } else if (own.length) {
        // the last chunk of the flush that drains a session backfill
        // tells the server to seal (its window then holds the whole
        // backfill); a flush without items leaves the mark for the next one
        const sealAt = st.sealNext ? own.length - 1 : -1
        if (sealAt >= 0) sealed = true
        for (const [ci, c] of own.entries()) {
          const seq = ++nextSeq
          const seal = ci === sealAt ? (true as const) : undefined
          const cf: PendingFrame = { items: c.items, status: f.status, seq, seal, busy: f.busy, why: f.why }
          cf.wire = syncFrameStr(c.json, f.status, seq, seal, frameExtra(cf))
          r.pending.push(cf)
          spoolAppend(st, r, cf)
        }
      } else {
        // status-only frame (empty items): one chunk-less frame
        const seq = ++nextSeq
        const cf: PendingFrame = { items: [] as unknown[], status: f.status, seq, busy: f.busy, why: f.why }
        r.pending.push(cf)
        spoolAppend(st, r, cf)
      }
      // never send syncs before the init ack: the share object knows
      // nothing of this socket until OUR init completes, and a racing
      // sync dies as "not attached", losing whole turns on post-drop
      // reconnects. The init-ok handler flushes pending itself.
      // A remote parked past its fair share holds its chunks spooled: they
      // leave when the server's retry comes (parkFair).
      if (r.fairRemote) continue
      // PAUSED sessions stop here: pending+spool keep accumulating, no
      // frame leaves the machine until the pause clears (then drainRemotes).
      if (st.paused) {
        // say it ONCE per pause: a parked engine with frames queued is the
        // one state a reader cannot see from the page ("live" there, frozen
        // data here) - the pause must be visible where the sharer looks
        if (!st.pausedParkLogged) {
          st.pausedParkLogged = true
          logStatus(`paused - ${r.pending.length} frame(s) queued, syncing resumes on unpause`)
        }
        continue
      }
      if (r.ws && !r.wsReady) continue
      // each remote leaves on its own interval: chunks built for a remote
      // that is not due yet wait in its pending (spooled) for its hold
      // timer or the next flush that finds it due. A forced flush (turn
      // end, dispose) sends everything a remote holds.
      if (!force && !remoteDue(st, r)) {
        armHold(st, r)
        continue
      }
      cancelHold(r)
      if (r.wsReady) {
        sendUnsent(st, r)
        continue
      }
      r.lastFlushAt = Date.now()
      const viaHttp = flushViaHttp(st, r)
      if (viaHttp) httpWork = (httpWork ?? Promise.resolve()).then(() => viaHttp)
    }
    if (sealed) st.sealNext = false
    if (st.remotes.size) st.lastFlushAt = Date.now()
    schedulePublish(st)
    // the HTTP work runs detached from the flush chain (one dead server
    // must not stall the fan-out); dispose awaits its own final flush
    if (httpWork) void httpWork.catch((e) => logError("http flush error", (e as Error)?.message || e))
    return httpWork
  }

  /** Client-side key derivation mirroring the server's itemKey — used only
   * for deduping the HTTP fallback batch (keyed upserts: the LAST item
   * for a key wins, matching apply() semantics). */
  const httpDedupeKey = (it: unknown): string | null => {
    if (!it || typeof it !== "object") return null
    const o = it as { type?: string; data?: { id?: string; messageID?: string; sessionID?: string }; sessionID?: string }
    switch (o.type) {
      case "session": return "session/" + (o.data?.id ?? "")
      case "session_diff": return "session_diff/" + (o.sessionID ?? o.data?.sessionID ?? "")
      case "message": return "message/" + (o.data?.id ?? "")
      case "part": return "part/" + (o.data?.messageID ?? "") + "/" + (o.data?.id ?? "")
      case "model": return "model/" + (o.sessionID ?? o.data?.sessionID ?? "")
      // keyed, so the HTTP fallback (keyed items first) sends an
      // attachment ahead of the message that references it
      case "attachment": return "att/" + ((o.data as { hash?: string } | undefined)?.hash ?? "")
      default: return null
    }
  }

  const flushViaHttp = async (st: SessionState, r: RemoteState) => {
    if (!r.shareId || !r.pending.length) return
    // a frame held for this server's handshake takes its shape now (over
    // HTTP the server's /health said what it takes)
    if (r.pending.some((f) => f.raw)) materialize(st, r)
    // ALL pending frames, merged (keyed upserts, later wins). Sending only
    // the last frame dropped every earlier batch's items whenever the HTTP
    // fallback carried more than one, losing content on reconnect paths.
    // DEDUPE BY KEY before chunking: a streaming message appearing in k
    // pending frames shipped k copies (up to 25x on a replay burst), and
    // every duplicate cost a server row-write plus a rebroadcast frame.
    const byKey = new Map<string, unknown>()
    const unkeyed: unknown[] = []
    let status: string | undefined
    const sentSeqs = new Set<number>()
    let seal = false
    let busy: string[] | undefined
    let why: string | undefined
    for (const f of r.pending) {
      for (const it of f.items as unknown[]) {
        const k = httpDedupeKey(it)
        if (k) byKey.set(k, it)
        else unkeyed.push(it)
      }
      if (f.status) status = f.status
      if (typeof f.seq === "number") sentSeqs.add(f.seq)
      if (f.seal) seal = true
      if (f.busy) busy = f.busy
      if (f.why) why = f.why
    }
    const items = [...byKey.values(), ...unkeyed]
    const cred = credOf(r.url)
    // chunked like WS frames: one unbounded body is a whole-backlog
    // bomb after a mid-backfill socket drop (backfill = full history).
    // Failure stops the loop with pending intact — replaying already-
    // applied chunks is idempotent.
    // status-only frames (items empty, e.g. the terminal completed
    // flush in HTTP-only mode) still need ONE request or the status
    // never lands (the share stays "live" forever)
    const chunks = items.length ? chunkItems(items, SYNC_FRAME_ITEMS, SYNC_HTTP_BYTES) : [[]]
    for (const [ci, chunk] of chunks.entries()) {
      const res = await fetch(`${r.url}/api/share/${r.shareId}/sync`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cred.credential ? { authorization: `Bearer ${cred.credential}` } : {}) },
        body: JSON.stringify({ secret: r.secret ?? "", data: chunk, status, ...(seal && ci === chunks.length - 1 ? { seal: true } : {}), ...(busy ? { busy } : {}), ...(why ? { why } : {}) }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => null)
      if (!res || !res.ok) {
        // the fair-share refusal rides HTTP too (worker parity with the nack)
        if (res?.status === 429) {
          const body = (await res.json().catch(() => ({}))) as { fair?: boolean; retryMs?: number }
          if (body.fair === true) parkFair(st, r, Number(body.retryMs) || FAIR_RETRY_MS)
        }
        // a refusal the request's own shape causes is final for it (the
        // socket's `fatal` nack, over HTTP). This request carries many
        // frames merged, so the frames go again one by one: the ones the
        // server takes land, only the ones it still refuses are set
        // aside. A timeout or a 5xx says nothing about the frames: they stay
        if (res && (res.status === 400 || res.status === 413)) {
          const body = (await res.json().catch(() => ({}))) as { fatal?: boolean; reason?: string }
          if (body.fatal === true) {
            const headers = { "content-type": "application/json", ...(cred.credential ? { authorization: `Bearer ${cred.credential}` } : {}) }
            for (const f of [...r.pending]) {
              if (!sentSeqs.has(f.seq as number)) continue
              const one = await fetch(`${r.url}/api/share/${r.shareId}/sync`, { method: "POST", headers, body: JSON.stringify({ secret: r.secret ?? "", data: f.items, status: f.status, ...(f.seal ? { seal: true } : {}), ...(f.busy ? { busy: f.busy } : {}), ...(f.why ? { why: f.why } : {}) }), signal: AbortSignal.timeout(15000) }).catch(() => null)
              const answer = (one?.ok ? await one.json().catch(() => ({})) : {}) as { rev?: number; pace?: unknown; attsGone?: string[] }
              if (one?.ok) {
                r.ackedRev = answer.rev ?? r.ackedRev
                if (r.attsKnown && Array.isArray(answer.attsGone)) for (const hash of answer.attsGone) r.attsKnown.delete(hash)
                applyPace(st, r, answer.pace)
                r.pending = r.pending.filter((p) => p !== f)
              } else if (one && (one.status === 400 || one.status === 413)) setAside(st, r, f, `server refused the frame: ${body.reason ?? one.status}`)
            }
            scheduleSpoolSave(st, r)
            schedulePublish(st)
          }
        }
        return
      }
      const body = (await res.json().catch(() => ({}))) as { rev?: number; pace?: unknown; gov?: unknown; attsGone?: string[] }
      r.ackedRev = body.rev ?? r.ackedRev
      // payloads the server swept: it no longer holds them
      if (r.attsKnown && Array.isArray(body.attsGone)) for (const hash of body.attsGone) r.attsKnown.delete(hash)
      // the HTTP path authenticates with the share secret, never as the
      // admin: its acks carry no operator numbers
      applyPace(st, r, body.pace)
      schedulePublish(st)
    }
    // retire EXACTLY what this run sent: a concurrent flush may have
    // queued new frames while our fetches were in flight (the HTTP work
    // is deliberately detached from the flush chain) — a blanket clear
    // would erase them before anything transmitted them
    r.pending = r.pending.filter((p) => !sentSeqs.has(p.seq as number))
    // the server now holds every payload this run carried
    if (r.attsKnown) for (const it of items as Array<{ type?: string; data?: { hash?: string } }>) if (it?.type === ATTACHMENT_TYPE && typeof it.data?.hash === "string") r.attsKnown.add(it.data.hash)
    scheduleSpoolSave(st, r)
  }

  /** Unpause: push everything the pause (or a down socket) queued. Same
   * send paths flush uses — WS when ready, HTTP fallback otherwise — so a
   * pause/backfill cycle is exactly a long disconnect/reconnect. */
  const drainRemotes = (st: SessionState) => {
    if (st.closed) return
    let httpWork: Promise<unknown> | undefined
    for (const r of st.remotes.values()) {
      if (!r.pending.length || r.fairRemote) continue
      if (r.wsReady) {
        sendUnsent(st, r)
        continue
      }
      const viaHttp = flushViaHttp(st, r)
      if (viaHttp) httpWork = (httpWork ?? Promise.resolve()).then(() => viaHttp)
    }
    if (httpWork) void httpWork.catch((e) => logError("unpause drain error", (e)?.message || e))
  }

  /** A parked engine sends nothing, and the server pushes nothing to the
   * plugin's socket (its status frames reach viewers only) - so an
   * out-of-band unpause would go unnoticed until the next reconnect.
   * While parked, a slow status-less empty sync asks the server; its ack
   * carries the pause state and the ack handler reconciles (an empty sync
   * is not refused by the pause gate: it carries no data and no status). */
  const PARKED_PROBE_MS = Math.max(1000, Number(process.env.OPENSHARE_PARKED_PROBE_MS) || 30000)
  const syncPaused = (st: SessionState) => {
    for (const r of st.remotes.values()) {
      if (r.frozenRemote || r.quotaRemote || r.fairRemote) continue
      if (!r.shareId || !r.secret) continue
      // turn-mode drops the socket after a turn settles: a probe into a
      // closed socket asks nobody. Reconnect (the init-ok ack carries the
      // pause state too, so the reconnect itself is the probe)
      if (!r.wsReady) {
        if (!r.connecting && !r.reconnectTimer) queueConnect(st, r)
        continue
      }
      const seq = ++nextSeq
      wsSend(r, { op: "sync", items: [], status: undefined, seq })
    }
  }
  const armParkedProbe = (st: SessionState) => {
    if (st.parkedProbe || st.closed) return
    st.parkedProbe = setInterval(() => syncPaused(st), PARKED_PROBE_MS)
    if (debugEvents) log(`parked probe armed sid=${st.sid.slice(0, 18)}`)
  }
  const disarmParkedProbe = (st: SessionState) => {
    if (!st.parkedProbe) return
    clearInterval(st.parkedProbe)
    st.parkedProbe = null
  }

  const scheduleFlush = (st: SessionState, why: FlushWhy = "sync") => {
    if (st.timer) return
    // sync interval is a rate limit anchored at the PREVIOUS flush: an
    // event arriving after the interval already elapsed flushes
    // immediately; one arriving right after a flush waits the remainder.
    // The very first batch flushes as soon as it exists (a viewer that
    // just opened the link sees the opening prompt fast). Every remote
    // leaves on its own interval, so the timer fires when the earliest
    // one is due; the others get their hold timers from the flush. A
    // remote that is never due mid-turn (turn mode, unwatched) schedules
    // nothing: the turn-end flush is its write. An event on a SETTLED
    // session (a revert, a rename, a compaction) is not a turn's stream:
    // it rides the live interval for every remote, whatever the cadence.
    let wait = Infinity
    for (const r of st.remotes.values()) {
      if (r.frozenRemote || r.quotaRemote || r.fairRemote) continue
      const w = r.forceNext ? 0 : eventInterval(st, r) - (Date.now() - r.lastFlushAt)
      if (w < wait) wait = w
    }
    if (!Number.isFinite(wait)) return
    schedulePublish(st)
    st.timer = setTimeout(() => {
      st.timer = null
      if (debugEvents) log(`flush timer fired sid=${st.sid.slice(0, 18)} queue=${st.queue.size} remotes=${st.remotes.size}`)
      // NOTE: the flush's HTTP-fallback promise is deliberately NOT
      // chained — one black-holing server (15s timeout per chunk) must
      // not stall every other remote's flushes behind it. Dispose awaits
      // its own final flush explicitly.
      chain = chain
        .then(() => {
          flush(st, false, why)
        })
        .catch((e) => logError("flush error", (e as Error)?.message || e))
    }, Math.max(0, wait))
  }

  const homeDir = (() => { try { return homedir() } catch { return "" } })()
  const userPatterns = (cfg as { redact?: { patterns?: unknown } }).redact?.patterns
  const redactionRules = activeRules(userPatterns)

  // ---- task-spawned children ----------------------------------------------
  const inheritedCleared = new Set<string>()
  /** Take another session's binding off this one (see bindingOwner): the
   * read-modify-write runs inside the session's binding queue like every
   * metadata write, and only a record that still names another owner is
   * touched (an explicit share that landed first keeps its own record). */
  const forgetInherited = (sid: string) => {
    if (inheritedCleared.has(sid)) return
    inheritedCleared.add(sid)
    const client = deps.client
    if (!client) return
    const query = deps.directory ? { query: { directory: deps.directory } } : {}
    chain = chain
      .then(() =>
        queueBindingWrite(sid, async () => {
          const info = unwrap(await client.session.get({ path: { id: sid }, ...query })) as SessionInfo | undefined
          const owner = bindingOwner(info)
          if (owner === undefined || owner === sid) return
          const metadata = { ...(info?.metadata ?? {}) }
          delete metadata[METADATA_KEY]
          unwrap(await client.session.update({ path: { id: sid }, body: { metadata }, ...query }))
          log(`share binding inherited from another session removed from ${sid.slice(0, 18)}`)
        }),
      )
      .catch((e) => log("inherited binding not removed:", (e as Error)?.message || e))
  }
  // A child session belongs to the share ONLY when a task/subagent tool
  // call in the parent names it (`state.metadata.sessionID`, stamped by
  // both hosts). Any other session with this parent's id - the Magic
  // Context dreamer's own short-lived sessions, anything a plugin spawns
  // - is external to the conversation: it has no card, no call, and no
  // place on the page. Those used to be shared on sight (95 of 104
  // "subagents" on one share were dream sessions).
  // Ordering-proof: the call part names the child at the latest when the
  // child's first content is already in the host DB, so confirmation
  // (re)loads the child's messages from the host instead of buffering
  // live events.
  const noteTaskChildren = (st: SessionState, item: { data?: unknown }) => {
    const content = (item.data as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return
    for (const c of content) {
      const part = c as { type?: string; tool?: string; name?: string; state?: { metadata?: { sessionID?: unknown; sessionId?: unknown } } } | null
      if (!part || part.type !== "tool") continue
      if (part.tool !== "task" && part.tool !== "subagent" && part.name !== "task" && part.name !== "subagent") continue
      const child = part.state?.metadata?.sessionID ?? part.state?.metadata?.sessionId
      if (typeof child !== "string" || !child) continue
      if (childToParent.get(child) === st.sid) continue
      childToParent.set(child, st.sid)
      // the child's requests were captured under its own id while it had no
      // state to deliver through: now that it routes to the parent's share,
      // its saved prompt and tool set can go out
      deliverSavedRequests(child)
      // the child's content is not on the share yet: load it from the host
      // (detached - enqueue is synchronous and on the hot path). Recorded
      // so the activation backfill's own child pass skips it: both used
      // to walk every freshly confirmed child, fetching its pages twice
      childLoadsQueued.add(child)
      chain = chain
        .then(() => {
          childLoadsQueued.delete(child)
          return loadTaskChild(st, child)
        })
        .catch((e) => logError("task child load error", (e as Error)?.message || e))
    }
  }

  const loadTaskChild = async (st: SessionState, child: string) => {
    const client = st.client
    if (!client || st.closed) return
    try {
      const info = await sessionInfo(client, child)
      if (info) enqueue(st, itemFor("session", stripLocalFacts(redact(info)), child))
      await backfillSession(st, client, child, info)
    } catch (e) {
      log("task child backfill failed:", (e as Error)?.message || e)
    }
  }

  /** The trust pass every item crosses before ANY transport (persisted
   * frames and live hints alike): redaction on UNGATED shares only (a
   * gated share is private from casual observers already; the server
   * owner sees content either way until encryption lands). The light
   * path transform applies regardless. Zero-copy when nothing matches. */
  const redactEntry = (st: SessionState, entry: ItemEntry): ItemEntry => {
    // per-server auth tiers can diverge: one ungated destination means
    // the content leaves redacted (every-remote-gated to skip). Before
    // any remote exists the tiers alone decide.
    const gated = st.remotes.size
      ? [...st.remotes.values()].every((r) => resolvedFor(st, r).auth !== undefined)
      : resolvedFor(st).auth !== undefined
    const pass = redactItem(entry.item, { rules: redactionRules, home: homeDir, enabled: !gated })
    if (pass.hits.length) {
      const led = redactionLedger.get(st.sid) ?? { count: 0, samples: [] as RedactionHit[] }
      led.count += pass.hits.length
      for (const hit of pass.hits) {
        if (led.samples.length < 5 && !led.samples.some((x) => x.kind === hit.kind)) led.samples.push(hit)
      }
      redactionLedger.set(st.sid, led)
    }
    return pass.item !== entry.item ? { ...entry, item: pass.item as typeof entry.item } : entry
  }

  const enqueue = (st: SessionState, entry: ItemEntry | undefined) => {
    if (!st || !entry) return
    // a task/subagent call names the child it spawned: that is the ONLY
    // thing that makes a child session part of this share (see
    // confirmTaskChild). Runs before the dedupe: a re-fed message still
    // confirms, and confirming is idempotent
    if (entry.item.type === "message") noteTaskChildren(st, entry.item)
    // content dedupe at the machinery boundary: an identical re-feed has
    // either entered the queue already or been flushed into every remote's
    // pending/spool, and the per-remote delivery machinery owns it from
    // there. Re-sending it bumps rev, rewrites storage and re-folds every
    // viewer for nothing. This is the engine-side home dedupe belongs in:
    // an adapter-side cache can be poisoned while the session is still
    // dormant, and then the flag-time content is skipped.
    let h: string
    try {
      // the host bumps time.updated on every metadata write, the engine's
      // own binding writes included: re-sending the session item for that
      // alone would ack into the next binding write, forever
      const data = entry.item.data as { time?: Record<string, unknown> } | undefined
      const hashed = entry.item.type === "session" && data?.time ? { ...entry.item, data: { ...data, time: { ...data.time, updated: undefined } } } : entry.item
      h = createHash("sha256").update(JSON.stringify(hashed)).digest("hex")
    } catch {
      h = ""
    }
    if (h && st.sentHash.get(entry.key) === h) {
      if (debugEvents) log(`enqueue dedupe ${entry.item.type} ${entry.key.slice(0, 40)}`)
      // a message the hint stream holds no base for yet (hints were off
      // when it last landed) joins it now, unchanged: a later stream delta
      // grows it from there
      if (st.hintOn && entry.item.type === "message" && !st.hintItems.has(entry.key)) trackHint(st, redactEntry(st, entry))
      return
    }
    if (h) st.sentHash.set(entry.key, h)
    entry = redactEntry(st, entry)
    trackHint(st, entry)
    st.queue.set(entry.key, entry.item)
    indexMessage(entry)
    if (debugEvents) log(`enqueue sid=${st.sid.slice(0, 18)} ${entry.item.type} queue=${st.queue.size}`)
    touch(st)
    ensureConnected(st)
    scheduleFlush(st)
  }

  // ---- live hints ----------------------------------------------------------
  // Never persisted, never acked: while a viewer has the share open, what
  // changed since the previous hint travels as small as it can. A part
  // that only grew in its text travels as the suffix; a new or otherwise
  // changed part travels alone (by content index: v1 text parts carry no
  // id after normalization); anything else (a new message, a finished
  // one, a non-message item) travels whole. Every hint names the persisted
  // rev it extends and the base it was cut from: a viewer applies it only
  // while it holds that rev, and a suffix only onto exactly the text it
  // continues. A remote whose flush is in flight receives no hint (its
  // viewers do not hold the base yet); once its ack lands it either
  // continues from the flushed content or, if hints went out meanwhile,
  // gets a whole-item snapshot.
  //
  // Recipients hold exactly the persisted rev (no frame in flight), so
  // the base every diff is cut from is "the last flush" for all of them.

  /** Hint frame byte cap: one inbound socket message, parseable in one
   * go on the server's per-invocation CPU budget. */
  const HINT_BYTES = 64 * 1024
  /** The relay drops hint frames past 300k: an entry that could never
   * arrive is persisted instead of hinted. */
  const HINT_ENTRY_MAX = 256 * 1024

  /** Track a message item for the hint stream and for flushes: a flush
   * substitutes the newest tracked copy for the queued snapshot (a grown
   * snapshot or a later whole item), so a whole item always replaces what
   * was tracked, hints on or off. Only the dirty set needs hints on. */
  const trackHint = (st: SessionState, entry: ItemEntry | undefined) => {
    if (!entry || entry.item.type !== "message") return
    st.hintItems.set(entry.key, entry.item)
    const mid = (entry.item.data as { id?: unknown } | undefined)?.id
    if (typeof mid === "string") st.hintByMsg.set(mid, entry.key)
    if (st.hintOn) st.hintDirty.add(entry.key)
  }

  /** v1 token delta: the part's text grows in place. The merged part
   * always grows (a flush mid-turn then persists the text as written so
   * far, not the last whole-part update); the message is only noted here
   * and normalized once before the next hint tick or flush, not per
   * token. Noted whether or not anyone watches: a viewer's join flush is
   * the first flush of an unwatched turn, and it must carry the text
   * streamed before the join. */
  const ingestDelta = (st: SessionState, sid: string, p: Record<string, unknown>) => {
    const messageID = typeof p.messageID === "string" ? p.messageID : ""
    const partID = typeof p.partID === "string" ? p.partID : ""
    const e = st.merged.get(messageID)
    const part = e?.parts.get(partID)
    const delta = typeof p.delta === "string" ? p.delta : ""
    if (!e?.info || !part || !delta || p.field !== "text" || typeof part.text !== "string") return
    part.text += delta
    st.hintDelta.set(messageID, sid)
  }

  /** v2 stream delta (`session.text.delta` / `session.reasoning.delta`,
   * forwarded by the v2 adapter): the streaming message's n-th text or
   * reasoning part grows in place on the hint side. The newest-page
   * refresh lands the authoritative message in the queue; until then the
   * grown copy is what viewers read and what a mid-turn flush persists. */
  const ingestV2Delta = (st: SessionState, sid: string, p: Record<string, unknown>) => {
    if (!st.hintOn) return
    const messageID = typeof p.messageID === "string" ? p.messageID : ""
    const delta = typeof p.delta === "string" ? p.delta : ""
    const kind = p.kind === "reasoning" ? "reasoning" : "text"
    const ordinal = Number(p.ordinal)
    const key = st.hintByMsg.get(messageID)
    const cur = key ? (st.hintItems.get(key) as { type?: string; data?: { content?: unknown } } | undefined) : undefined
    const content = cur?.data?.content
    if (!key || !cur || !delta || !Number.isInteger(ordinal) || ordinal < 0 || !Array.isArray(content)) return
    let seen = -1
    let grown = false
    const next = content.map((part) => {
      const cp = part as { type?: string; text?: unknown }
      if (!grown && cp?.type === kind) {
        seen++
        if (seen === ordinal && typeof cp.text === "string") {
          grown = true
          return { ...cp, text: holdSecretTail(cp.text + delta) }
        }
      }
      return part
    })
    if (!grown) return
    const entry = redactEntry(st, { key, item: { ...cur, data: { ...cur.data, content: next } } } as ItemEntry)
    st.hintItems.set(key, entry.item)
    st.hintDirty.add(key)
  }

  /** Bring the delta-grown messages up to date (one normalization and
   * trust pass per tick or flush and message). The grown snapshot rides
   * the next flush as that message (frameFrom substitutes it), hints on
   * or off; only the hint stream's dirty set depends on hints being on. */
  const rebuildHinted = (st: SessionState) => {
    if (!st.hintDelta.size) return
    const due = [...st.hintDelta]
    st.hintDelta.clear()
    for (const [mid, sid] of due) {
      const e = st.merged.get(mid)
      if (!e?.info) continue
      const res = normalizeV1Message(e.info, [...e.parts.values()])
      if (!res || !("message" in res)) continue
      const message = res.message as { content?: unknown }
      // a tail that may be the start of a secret waits for the next tokens
      if (Array.isArray(message.content)) {
        message.content = message.content.map((part) => {
          const cp = part as { type?: string; text?: unknown }
          return (cp?.type === "text" || cp?.type === "reasoning") && typeof cp.text === "string" ? { ...cp, text: holdSecretTail(cp.text) } : part
        })
      }
      const entry = itemFor("message", res.message as Record<string, unknown>, sid)
      if (!entry) continue
      const clean = redactEntry(st, entry)
      st.hintItems.set(clean.key, clean.item)
      st.hintByMsg.set(mid, clean.key)
      if (st.hintOn) st.hintDirty.add(clean.key)
    }
  }

  /** What moved between two versions of one message: per-part upserts and
   * text suffixes, or null when the change is not part-level (a field
   * outside the part list, parts removed, reordered or replaced: send it
   * whole). Parts are addressed by content index; an id, when the part has
   * one, must agree with the viewer's at that index. */
  const hintDiff = (base: Record<string, unknown>, cur: Record<string, unknown>, sid: string): { parts: unknown[]; appends: unknown[] } | null => {
    const mid = (cur.data as { id?: unknown } | undefined)?.id
    const bd = base.data as { content?: unknown } | undefined
    const cd = cur.data as { content?: unknown } | undefined
    if (typeof mid !== "string" || !Array.isArray(bd?.content) || !Array.isArray(cd?.content)) return null
    const bc = bd.content as Record<string, unknown>[]
    const cc = cd.content as Record<string, unknown>[]
    if (bc.length > cc.length) return null
    const strip = (o: Record<string, unknown>) => JSON.stringify({ ...o, data: { ...(o.data as Record<string, unknown>), content: undefined } })
    if (strip(base) !== strip(cur)) return null
    const parts: unknown[] = []
    const appends: unknown[] = []
    for (let i = 0; i < cc.length; i++) {
      const cp = cc[i]
      const bp = bc[i]
      if (bp === undefined) {
        parts.push({ m: mid, i, s: sid, p: cp })
        continue
      }
      if (bp?.id !== undefined && bp.id !== cp?.id) return null
      if (JSON.stringify(cp) === JSON.stringify(bp)) continue
      const bt = bp?.text
      const ct = cp?.text
      const grew = typeof bt === "string" && typeof ct === "string" && ct.length > bt.length && ct.startsWith(bt)
      if (grew) {
        const { text: _ct, ...crest } = cp
        const { text: _bt, ...brest } = bp
        if (JSON.stringify(crest) === JSON.stringify(brest)) {
          // `at` = the text length this suffix continues from
          appends.push({ m: mid, i, ...(cp.id !== undefined ? { p: cp.id } : {}), f: "text", t: ct.slice(bt.length), at: bt.length })
          continue
        }
      }
      parts.push({ m: mid, i, s: sid, p: cp })
    }
    return { parts, appends }
  }

  /** Remotes whose viewers hold exactly the persisted rev: watched, a
   * viewer actually attached (the unwatch grace keeps the cadence, not the
   * hints), nothing in flight, and writable. */
  const hintRecipients = (st: SessionState) =>
    st.paused ? [] : [...st.remotes.values()].filter((r) => r.watched && r.viewers > 0 && r.wsReady && !r.pending.length && !r.pausedRemote && !r.frozenRemote && !r.quotaRemote)

  /** The working set as a hint frame's last field. Hints are never stored,
   * so a watched viewer learns who is working the moment it changes; the
   * stored set follows at the next sync (hints extend the persisted state,
   * this field rides along without being part of what a sync rebases). */
  const hintBusy = (st: SessionState) => `"busy":${JSON.stringify(busyOf(st))}`

  const emitHints = (st: SessionState) => {
    if (st.closed) return
    const live = hintRecipients(st)
    if (!live.length) return
    rebuildHinted(st)
    // a viewer joined a share that was already live (or a remote's ack
    // landed after hints went out): everything tracked goes out whole
    // (idempotent for the viewers that already hold it)
    const snapshot = live.some((r) => r.snapshotNext)
    const entries: string[] = []
    let tooBig = false
    for (const key of snapshot ? [...st.hintItems.keys()] : [...st.hintDirty]) {
      const cur = st.hintItems.get(key)
      if (!cur) continue
      const json = JSON.stringify(cur)
      const base = st.hintBase.get(key)
      if (base === json) continue
      const diff = base === undefined || snapshot ? null : hintDiff(JSON.parse(base), cur as Record<string, unknown>, (cur as { sessionID?: string }).sessionID ?? "")
      if (!diff) {
        if (json.length > HINT_ENTRY_MAX) {
          tooBig = true
          continue
        }
        entries.push(JSON.stringify({ i: cur }))
      } else {
        const pack = [...diff.parts.map((p) => JSON.stringify({ p })), ...diff.appends.map((a) => JSON.stringify({ a }))]
        if (pack.some((e) => e.length > HINT_ENTRY_MAX)) {
          tooBig = true
          continue
        }
        entries.push(...pack)
      }
      st.hintBase.set(key, json)
    }
    st.hintDirty.clear()
    for (const r of live) r.snapshotNext = false
    if (tooBig) {
      // what cannot be hinted is persisted: the flush re-bases every
      // viewer on it, and the ack re-opens the hint stream past it
      for (const r of live) r.forceNext = true
      chain = chain.then(() => flush(st, false, "hint")).catch((e) => logError("hint overflow flush error", (e as Error)?.message || e))
      if (!entries.length) return
    }
    if (!entries.length) {
      if (!snapshot) return
      // nothing changed since the last persist: an empty snapshot still
      // opens the newcomer's stream
      for (const r of live) wsSendRaw(r, `{"op":"hint","rev":${r.ackedRev},"hseq":${(r.hseq += 1)},"snapshot":true,"e":[],${hintBusy(st)}}`)
      st.hintEmits++
      for (const r of live) r.hintSeen = st.hintEmits
      return
    }
    const frames: string[][] = []
    let pack: string[] = []
    let size = 0
    for (const e of entries) {
      if (size + e.length > HINT_BYTES && pack.length) {
        frames.push(pack)
        pack = []
        size = 0
      }
      pack.push(e)
      size += e.length + 1
    }
    if (pack.length) frames.push(pack)
    if (debugEvents) log(`hints: ${entries.length} entries in ${frames.length} frame(s)${snapshot ? " (snapshot)" : ""}`)
    st.hintEmits++
    for (const r of live) {
      r.hintSeen = st.hintEmits
      for (const f of frames) {
        r.hseq += 1
        wsSendRaw(r, `{"op":"hint","rev":${r.ackedRev},"hseq":${r.hseq}${snapshot ? ',"snapshot":true' : ""},"e":[${f.join(",")}],${hintBusy(st)}}`)
      }
    }
  }

  /** Hints flow only while someone watches and the user wants them: the
   * timer is the one per-session cost of live mode, and it stops with the
   * last viewer. */
  const syncHintTimer = (st: SessionState) => {
    // the interval follows the slowest advice among the watched remotes;
    // the request budget's floor applies to hints alone
    const wantMs = Math.max(...[...st.remotes.values()].filter((r) => r.watched).map((r) => Math.max(policyOf(r.url).pace.hintMs, paced(cfg.hintMs, r, "hintMaxMs"))))
    const want = cfg.hints && st.hintOn && [...st.remotes.values()].some((r) => r.watched) && !st.closed
    if (want && st.hintTimer && st.hintMs !== wantMs) {
      clearInterval(st.hintTimer)
      st.hintTimer = null
    }
    if (want && !st.hintTimer) {
      st.hintMs = wantMs
      st.hintTimer = setInterval(() => emitHints(st), wantMs)
    } else if (!want && st.hintTimer) {
      clearInterval(st.hintTimer)
      st.hintTimer = null
      // nobody is listening: the stream re-bases on the next flush
      st.hintItems.clear()
      st.hintDirty.clear()
      st.hintByMsg.clear()
      st.hintBase.clear()
      st.hintDelta.clear()
    }
  }

  /** A persist re-bases the hint stream: what it wrote is the viewers'
   * new truth. A message the hints grew past its queued snapshot rides
   * the frame as grown (frameFrom substitutes it), so the viewer's text
   * never shrinks at a flush; one that moved on since stays tracked and
   * diffs from the flushed content. */
  const hintRebase = (st: SessionState, items: unknown[]) => {
    for (const it of items) {
      const o = it as { type?: string; data?: { id?: string } }
      if (o?.type !== "message" || typeof o.data?.id !== "string") continue
      const key = st.hintByMsg.get(o.data.id)
      if (!key) continue
      if (st.hintItems.get(key) === it) {
        st.hintItems.delete(key)
        st.hintDirty.delete(key)
        st.hintBase.delete(key)
      } else {
        st.hintBase.set(key, JSON.stringify(it))
      }
    }
  }

  // ---- sync state for the TUI ---------------------------------------------
  /** The chip's live channel (sync-state.ts): one JSON file per session
   * under the spool root, rewritten only when its content changes.
   * Nothing here talks to the server: the numbers come from frames the
   * server already answers (acks, init-ok) and from local state, so
   * showing them costs a share server nothing. */
  const SYNC_STATE_MS = 200
  const syncStatePath = (st: SessionState) => join(spoolRoot, `${st.sid}.sync-state.json`)
  const syncStateBody = (st: SessionState): string => {
    const servers: SyncServerState[] = [...st.remotes.values()].map((r) => {
      // the same interval the flush scheduler uses (null = nothing is
      // scheduled mid-turn), so the chip's countdown never disagrees with it
      const event = eventInterval(st, r)
      // a socket object that is neither ready nor connecting is a dead one
      // waiting out its reconnect backoff; no object at all is the HTTP
      // path (or a deliberate turn-mode drop)
      const socket = r.wsReady ? "ws" : r.connecting ? "connecting" : r.ws ? "down" : "http"
      const parkUntil = r.quotaUntil ?? null
      return {
        url: r.url,
        status: st.status,
        watched: r.viewers > 0,
        viewers: r.viewers,
        busy: st.busy,
        working: busyOf(st).filter((id) => id !== st.sid).length,
        intervalMs: Number.isFinite(event) ? event : null,
        lastFlushAt: r.lastFlushAt || null,
        queued: st.queue.size > 0,
        pending: r.pending.filter((f) => !f.sent).length,
        pace: policyOf(r.url).pace.factor,
        hintMs: st.hintOn && cfg.hints ? st.hintMs : null,
        paused: !!st.paused || !!r.pausedRemote,
        parkUntil,
        park: !parkUntil ? null : r.fairRemote ? "fair" : "quota",
        socket: socket as "ws" | "http" | "down" | "connecting",
        error: r.collided ?? st.lastError ?? null,
        frozen: !!r.frozenRemote,
        rejected: r.rejected,
        gov: r.gov ?? null,
      }
    })
    return JSON.stringify(syncStateOf({ sessionID: st.sid, servers }, 0))
  }
  const publishSyncState = (st: SessionState) => {
    if (st.closed) return
    let body: string
    try {
      body = syncStateBody(st)
    } catch {
      return
    }
    if (body === st.lastSyncState) return
    try {
      mkdirSync(spoolRoot, { recursive: true })
      // written beside the real file and renamed over it: the TUI's 1s
      // poller never reads a half-written body
      const path = syncStatePath(st)
      writeFileSync(`${path}.tmp`, JSON.stringify({ ...JSON.parse(body), at: Date.now() }))
      renameSync(`${path}.tmp`, path)
      st.lastSyncState = body
    } catch (e) {
      if (!st.syncStateWarned) {
        st.syncStateWarned = true
        logError("sync state file not written (the TUI shows stale sync info):", (e as Error)?.message || e)
      }
    }
  }
  /** A change in the working set is told to watched viewers at once, on a
   * hint of its own: the next content hint would carry it too, but a
   * subagent starting or stopping often comes with no text for a while */
  const emitBusyHint = (st: SessionState) => {
    if (st.closed) return
    const key = busyOf(st).join(",")
    if (key === st.hintBusyKey) return
    st.hintBusyKey = key
    const live = hintRecipients(st)
    if (!live.length) return
    for (const r of live) wsSendRaw(r, `{"op":"hint","rev":${r.ackedRev},"hseq":${(r.hseq += 1)},"e":[],${hintBusy(st)}}`)
    st.hintEmits++
    for (const r of live) r.hintSeen = st.hintEmits
  }

  const schedulePublish = (st: SessionState) => {
    emitBusyHint(st)
    if (st.closed || st.syncStateTimer) return
    st.syncStateTimer = setTimeout(() => {
      st.syncStateTimer = null
      publishSyncState(st)
    }, SYNC_STATE_MS)
  }
  const clearSyncState = (st: SessionState) => {
    if (st.syncStateTimer) {
      clearTimeout(st.syncStateTimer)
      st.syncStateTimer = null
    }
    try {
      rmSync(syncStatePath(st), { force: true })
    } catch {}
  }
  /** The operator numbers ride a socket ack/init-ok the server already
   * sends; present only when that socket authenticated with the admin
   * token, so an ack without them (the token changed) clears the old ones. */
  const noteGov = (r: RemoteState, raw: unknown) => {
    const g = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
    const counts = (x: unknown) =>
      x && typeof x === "object"
        ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]))
        : undefined
    const kinds = counts(g?.kinds)
    const triggers = counts(g?.triggers)
    const gov: SyncGov = {
      rows: Number(g?.rows) || 0,
      fair: Number(g?.fair) || 0,
      n: Number(g?.n) || 1,
      budget: Number(g?.budget) || 0,
      ...(Number(g?.bytes) > 0 ? { bytes: Number(g?.bytes) } : {}),
      ...(kinds && Object.keys(kinds).length ? { kinds } : {}),
      ...(triggers && Object.keys(triggers).length ? { triggers } : {}),
    }
    r.gov = g && (gov.rows || gov.fair || gov.budget) ? gov : undefined
  }
  // Wave 3 preflight counts: the module-level accessor delegates here
  statsProvider = (sid: string) => {
    const st = sessions.get(sid)
    let messages = 0
    let toolCalls = 0
    if (st) {
      for (const [, merged] of st.merged) {
        messages++
        const content = (merged as { content?: unknown }).content
        if (Array.isArray(content)) toolCalls += content.filter((c: unknown) => !!c && (c as { type?: string }).type === "tool").length
      }
      for (const it of st.queue.values()) {
        if ((it as { type?: string })?.type === "message") messages++
      }
    }
    return { messages, toolCalls }
  }

  // ---- authoritative stamps ----------------------------------------------
  // The viewer renders stamped facts and never re-derives them (owner
  // directive). Both stamps are computed at frame time across the whole
  // share family - the engine sees every session of the family regardless
  // of host generation, so this is the only place with the full picture.

  type IndexedMessage = {
    sid: string
    role: string
    agent?: string
    created: number
    data: Record<string, unknown>
  }
  const msgIndex = new Map<string, IndexedMessage>() // `${sid}:${messageID}`
  /** message ids tombstoned this run: stampsPass must never re-upsert an
   * undone message. dropMergedMessage removes the merged entry but msgIndex
   * keeps the corpse, so a neighboring-segment change recomputes its
   * stamps and reEnqueueMessage resurrects the deleted turn server-side. */
  const tombstoned = new Set<string>()

  const indexMessage = (entry: ItemEntry) => {
    if (entry.item.type !== "message") return
    const d = entry.item.data as Record<string, any> | undefined
    if (!d || typeof d.id !== "string") return
    const role = String(d.type ?? "")
    if (role !== "user" && role !== "assistant") return
    const key = `${entry.item.sessionID}:${d.id}`
    const prev = msgIndex.get(key)
    msgIndex.set(key, {
      sid: String(entry.item.sessionID ?? ""),
      role: role as string,
      agent:
        role === "assistant"
          ? typeof d.agent === "string"
            ? d.agent
            : prev?.agent
          : typeof d.metadata?.agent === "string"
            ? d.metadata.agent
            : prev?.agent,
      created: Number(d.time?.created ?? prev?.created ?? 0),
      data: d as Record<string, unknown>,
    })
  }

  const sessionStateOf = (sid: string): SessionState | undefined =>
    sessions.get(childToParent.get(sid) ?? sid)

  const reEnqueueMessage = (m: IndexedMessage) => {
    // tombstone guard: an undone message stays dead even if a stamp pass
    // recomputes its segment metadata
    if (tombstoned.has(`${m.sid}:${m.data.id}`)) return
    const st = sessionStateOf(m.sid)
    if (st) enqueue(st, itemFor("message", m.data, m.sid))
  }

  /** segment agent for a user prompt: the prompt's own recorded agent (v1
   * hosts stamp it on every user message), else the first assistant
   * response inside the segment (v2 hosts); undefined when neither names
   * one. */
  const segmentAgent = (ordered: IndexedMessage[], at: number): string | undefined => {
    const own = ordered[at]?.agent
    if (own) return own
    for (let i = at + 1; i < ordered.length; i++) {
      if (ordered[i].role === "assistant" && ordered[i].agent) return ordered[i].agent
      if (ordered[i].role === "user") break // next segment already began
    }
    return undefined
  }

  /** user messages whose segment runs a DIFFERENT agent than the previous
   * segment carry metadata.agentSwitch = <agent> - the viewer renders the
   * transition chip from the stamp alone. */
  const stampAgentSwitches = (bySession: Map<string, IndexedMessage[]>) => {
    for (const [, list] of bySession) {
      list.sort((a, b) => a.created - b.created)
      const users = list.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i >= 0)
      let prev: string | undefined
      for (let k = 0; k < users.length; k++) {
        const agent = segmentAgent(list, users[k])
        const d = list[users[k]].data as Record<string, any>
        const want = k > 0 && agent && prev && agent !== prev ? agent : undefined
        // only touch metadata when the stamp actually CHANGES: a blanket
        // `d.metadata ??= {}` pollutes every user message (including the
        // host's live objects on v2 pass-through) with an empty metadata
        // object, which re-emits the message once per refresh and churns
        // rev per feed.
        if (want !== (d.metadata?.agentSwitch as string | undefined)) {
          if (want) {
            const meta = (d.metadata ??= {}) as Record<string, unknown>
            meta.agentSwitch = want
          } else if (d.metadata) {
            delete d.metadata.agentSwitch
          }
          reEnqueueMessage(list[users[k]])
        }
        if (agent) prev = agent
      }
    }
  }

  /** task/subagent tool calls get metadata.agent = the agent that actually
   * ran for THAT call: the child's first prompt created at/after the call
   * started (v1 prompts carry the agent; v2 resolves via the response).
   * Rank-free pairing - a resumed child's second call lands on its second
   * prompt by construction time. */
  const stampTaskAgents = (bySession: Map<string, IndexedMessage[]>) => {
    for (const list of bySession.values()) list.sort((a, b) => a.created - b.created)
    for (const m of msgIndex.values()) {
      if (m.role !== "assistant") continue
      const content = (m.data as any).content
      if (!Array.isArray(content)) continue
      let mutated = false
      for (const part of content) {
        if (!part || part.type !== "tool") continue
        if (part.name !== "task" && part.name !== "subagent") continue
        const state = part.state
        const meta = state?.metadata
        // both host shapes: v1 stamps `sessionId` (normalized to sessionID
        // at ingestion), a v2-native part may arrive unnormalized
        const rawSid = meta?.sessionID ?? meta?.sessionId
        const childSid = typeof rawSid === "string" ? rawSid : undefined
        if (!childSid || typeof meta.agent === "string") continue
        const partStart = Number(part.time?.created ?? 0)
        const child = bySession.get(childSid)
        if (!child) continue
        let agent: string | undefined
        for (const c of child) {
          if (c.created < partStart) continue
          if (c.role === "user" && c.agent) {
            agent = c.agent
            break
          }
        }
        if (!agent) {
          for (const c of child) {
            if (c.created < partStart) continue
            if (c.role === "assistant" && c.agent) {
              agent = c.agent
              break
            }
          }
        }
        if (agent) {
          meta.agent = agent
          mutated = true
        }
      }
      if (mutated) reEnqueueMessage(m)
    }
  }

  /** task/subagent calls get metadata.promptID (the child prompt the call
   *  created) and that child prompt message gets metadata.toolCallID +
   *  toolSessionID pointing back at the call - stamped on BOTH sides so
   *  one surviving side still resolves the pair. The pairing ladder lives
   *  in task-pairing.ts: an exact-or-coverage text match beats arrival
   *  timing; the arrival window covers prompts the host transformed past
   *  recognition (v2 preamble, inlined @files). The viewer anchors
   *  subagent card links on that exact prompt. */
  const stampTaskPromptLinks = (bySession: Map<string, IndexedMessage[]>) => {
    const callsByChild = new Map<string, Array<{ part: any; created: number; parent: IndexedMessage }>>()
    for (const m of msgIndex.values()) {
      if (m.role !== "assistant") continue
      const content = (m.data as any).content
      if (!Array.isArray(content)) continue
      for (const part of content) {
        if (!part || part.type !== "tool") continue
        if (part.name !== "task" && part.name !== "subagent") continue
        if (!part.state || typeof part.id !== "string") continue
        const meta = part.state.metadata
        const rawSid = meta?.sessionID ?? meta?.sessionId
        const childSid = typeof rawSid === "string" ? rawSid : undefined
        if (!childSid) continue
        const entry = { part, created: Number(part.time?.created ?? 0), parent: m }
        const list = callsByChild.get(childSid)
        if (list) list.push(entry)
        else callsByChild.set(childSid, [entry])
      }
    }
    for (const [childSid, calls] of callsByChild) {
      const child = bySession.get(childSid)
      if (!child) continue
      calls.sort((a, b) => a.created - b.created)
      const candidates: PairMsg[] = child
        .filter((c) => c.role === "user" && typeof c.data.id === "string")
        .map((c) => ({ id: c.data.id as string, created: c.created, text: String(c.data.text ?? "") }))
      // prompts already back-linked keep their claim; a later call never
      // re-claims them
      const claimed = new Set<string>(
        child
          .filter((c) => c.role === "user" && typeof (c.data as any).metadata?.toolCallID === "string")
          .map((c) => String(c.data.id)),
      )
      for (const call of calls) {
        const meta = (call.part.state.metadata ??= {})
        let promptID = typeof meta.promptID === "string" ? meta.promptID : undefined
        if (!promptID) {
          const prompt = typeof call.part.state.input?.prompt === "string" ? call.part.state.input.prompt : undefined
          const pick = pairPromptID({ partID: call.part.id, created: call.created, prompt }, candidates, claimed)
          if (!pick) continue
          meta.promptID = pick
          promptID = pick
          reEnqueueMessage(call.parent)
        }
        claimed.add(promptID)
        const target = child.find((c) => String(c.data.id) === promptID)
        if (!target) continue
        const dmeta = ((target.data as any).metadata ??= {})
        const parentMsgID = typeof call.parent.data?.id === "string" ? call.parent.data.id : undefined
        if (dmeta.toolCallID !== call.part.id || dmeta.toolMessageID !== parentMsgID) {
          dmeta.toolCallID = call.part.id
          dmeta.toolSessionID = call.parent.sid
          // the parent MESSAGE carrying the call: the viewer's
          // back-to-parent lands on the exact card, cold child links
          // included (the prompt's own body is the only thing a child
          // page can rely on having loaded)
          if (parentMsgID !== undefined) dmeta.toolMessageID = parentMsgID
          reEnqueueMessage(target)
        }
      }
    }
  }

  /** file tools get metadata.language (shiki lang id, from the path the
   * call touched). The viewer highlights from this stamp and never
   * guesses; its extension map only covers old shares without one. */
  const LANG_BY_EXT: Record<string, string> = {
    ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
    js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
    json: "json", jsonc: "json", md: "markdown", mdx: "mdx",
    py: "python", rs: "rust", go: "go", java: "java", rb: "ruby",
    css: "css", scss: "scss", html: "html", xml: "xml", yaml: "yaml", yml: "yaml",
    toml: "toml", sh: "shellscript", bash: "shellscript", ps1: "powershell",
    sql: "sql", c: "c", h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp",
    swift: "swift", kt: "kotlin", php: "php", lua: "lua", vue: "vue", svelte: "svelte",
  }

  const FILE_TOOLS = new Set(["read", "write", "edit", "patch"])

  /** A read that returns lines from inside an html file's <script>/<style>
   *  block gets tokenized as html by the viewer, and a snippet with no tag
   *  context tokenizes as untyped soup (one default span per line). The
   *  viewer only sees the snippet, so the stamp carries the language that is
   *  true for the RETURNED RANGE: no tags plus code shape means the range sat
   *  inside an embedded script or style block. */
  const refineEmbeddedLanguage = (meta: { language?: unknown }, text: string): boolean => {
    if (meta.language !== "html") return false
    const head = text.slice(0, 4000)
    if (/<[a-zA-Z][^>\n]*>/.test(head)) return false
    let refined: string | undefined
    if (/^[ \t]*[.#][A-Za-z][\w-]*[^\n{]*\{/m.test(head) && !/\b(function|=>|return)\b/.test(head)) {
      refined = "css"
    } else if (/\b(function|const|let|var|return|if|for|while|=>|addEventListener|document\.|window\.)\b/.test(head) || /[;{}]\s*$/m.test(head)) {
      refined = "javascript"
    }
    if (!refined || meta.language === refined) return false
    meta.language = refined
    return true
  }

  /** Sniff the CODE CONTENT of a unified patch: drop everything before the
   *  first hunk header and strip each line's diff marker, so the same
   *  tag/shape checks as reads run over clean source lines. */
  const refinePatchLanguage = (meta: { language?: unknown }, patchText: string): boolean => {
    const at = patchText.indexOf("@@")
    if (at < 0) return false
    const body = patchText
      .slice(at)
      .split("\n")
      .map((l) => (/^[ +\\]/.test(l) ? l.slice(1) : l.startsWith("-") ? l.slice(1) : ""))
      .join("\n")
    return refineEmbeddedLanguage(meta, body)
  }

  const stampFileLanguages = () => {
    for (const m of msgIndex.values()) {
      if (m.role !== "assistant") continue
      const content = (m.data as any).content
      if (!Array.isArray(content)) continue
      let mutated = false
      for (const part of content) {
        if (!part || part.type !== "tool") continue
        if (!FILE_TOOLS.has(part.name)) continue
        const state = part.state
        const meta = state?.metadata
        if (!meta) continue
        // paths stay absolute here: the server rewrites them against the
        // session's working folder on read (wireItems), so old shares get
        // the same treatment and the host's message objects are never
        // mutated
        const raw = state.input?.path ?? state.input?.filePath
        // language stamp (shiki id from the path)
        if (typeof meta.language !== "string" && typeof raw === "string") {
          const ext = raw.split(".").pop()?.toLowerCase() ?? ""
          const lang = LANG_BY_EXT[ext]
          if (lang) {
            meta.language = lang
            mutated = true
          }
        }
        // range refinement: html-stamped reads inside script/style blocks
        if (part.name === "read" && typeof state.output === "string" && state.output.length > 0) {
          if (refineEmbeddedLanguage(meta, state.output)) mutated = true
        }
        // same refinement for edit hunks: a mid-script html diff tokenizes
        // untyped without the range language
        if ((part.name === "edit" || part.name === "patch") && typeof meta.language === "string") {
          const pt = typeof (meta as any).diff === "string" ? (meta as any).diff : typeof (meta as any).filediff?.patch === "string" ? (meta as any).filediff.patch : undefined
          if (pt && refinePatchLanguage(meta, pt)) mutated = true
        }
        // lineStart stamp: reads sliced from an offset keep REAL file line
        // numbers in the viewer's unified file card (pierre numbers from 1;
        // the viewer shifts by this stamp, authoritatively)
        if (typeof meta.lineStart !== "number" && part.name === "read") {
          const off = state.input?.offset
          if (typeof off === "number" && off >= 0 && off > 0) {
            meta.lineStart = off + 1
            mutated = true
          }
        }
      }
      if (mutated) reEnqueueMessage(m)
    }
  }

  // ---- request capture: system prompt, tools, parameters ----------------
  // The hosts hand a plugin the RESOLVED request only at request time and
  // persist none of it (v1: the chat hooks plus the request the host
  // posts; v2: the session "context" hook, primary flow only). A share
  // therefore carries the requests made while the plugin was loaded:
  // older assistant messages stay unstamped and the viewer says so.
  // The records live outside SessionState on purpose: manual mode keeps no
  // state for a dormant session, yet its requests still happen, and a share
  // created mid-turn must still stamp that turn's messages.
  // What a message was stamped with is kept on disk per session: the host
  // re-sends old messages without plugin metadata (every plugin start
  // backfills, a re-share re-backfills), and a stamp that lived only in
  // memory was overwritten by each of those re-sends.

  type RequestRecord = {
    at: number
    prompt?: string
    tools?: string
    /** "provider/model" while a v1 record waits to learn its request's tools */
    toolsPending?: string
    params?: Record<string, unknown>
    agent?: string
    model?: { providerID: string; id: string }
    /** the v1 marker the wire observer answers with this record's request */
    nonce?: string
  }
  /** saved system_prompt / tools items of one session: every key ever saved
   *  (the cap's tombstones need them) and its data */
  type Versioned = { keys: string[]; data: Map<string, Record<string, unknown>> }
  type ToolCache = { at: number; entries?: Array<{ name: string; description: string; input: unknown }>; inflight?: Promise<void> }
  type V1Hit = { sid: string; rec: RequestRecord; model?: unknown; timer?: ReturnType<typeof setTimeout> }
  /** records per session, ascending `at`: the steps of the running turn */
  const reqLog = new Map<string, RequestRecord[]>()
  const versioned = new Map<string, Map<string, Versioned>>()
  /** per session, messageID -> the stamp kept for it across plugin runs */
  const durable = new Map<string, Map<string, Record<string, unknown>>>()
  const durableLoaded = new Set<string>()
  const durableTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** sessions whose store changed since it was last written */
  const durableDirty = new Set<string>()
  /** v1 parks each request's prompt here until the request is known
   *  (from the wire, or else joined with its parameters hook) */
  const v1PendingSystem = new Map<string, Array<{ at: number; system: string[]; model?: unknown }>>()
  const v1ToolCache = new Map<string, ToolCache>()
  /** v1 records waiting for the request the host is about to post */
  const v1ByNonce = new Map<string, V1Hit>()
  /** the v1 record the last parameters hook of a session made */
  const v1LastParams = new Map<string, { model?: unknown; message?: unknown; nonce: string }>()
  /** the host's own agents that make requests but own no conversation:
   *  name -> the prompt their request starts with ("" when unknown) */
  const utilityPrompts = new Map<string, string>()

  const REQ_RECORDS = 8
  /** a record stamps assistant messages created at most this long after it */
  const REQ_TTL_MS = 10 * 60_000
  /** ingestion lags the bus: a message created this soon BEFORE its
   *  request's record still answers that record */
  const REQ_PAIR_SLACK_MS = 2_000
  /** the host creates a message before it prepares the request for it:
   *  that request's record lands moments later, and (slow plugin hooks in
   *  between) at most this much later */
  const REQ_AFTER_MS = 10_000
  const PROMPT_CAP = 12
  /** never below REQ_RECORDS plus a little: a live record's own version
   *  is the newest of its kind, and must not be the one the cap evicts */
  const TOOLS_CAP = 10
  /** v1 registry lists are refetched after this long (a refetch that fails
   *  still serves the previous list) */
  const TOOL_CACHE_MS = 10 * 60_000
  const CAPTURED_SESSIONS = 64
  /** parked prompts kept per v1 session: one per request in flight */
  const V1_PENDING_MAX = 8
  /** a parked v1 prompt no parameters hook claimed: its request was
   *  abandoned, and the next request must not be joined with it */
  const V1_PENDING_MAX_MS = 30_000
  /** how long a v1 record waits for the host to post its request before it
   *  is finished from the hooks alone (a provider with its own fetch) */
  const WIRE_GRACE_MS = 3_000
  /** the on-disk stamp file follows changes this long after the last one */
  const DURABLE_FLUSH_MS = 500
  /** stamps kept per session on disk (each a few dozen bytes): past it the
   *  oldest go, so the file a long session rewrites stays small */
  const DURABLE_STAMPS_MAX = 3000
  /** v1 agents whose requests are the host's own bookkeeping */
  const UTILITY_AGENTS = new Set(["title", "compaction", "summary", "project-copy-name"])

  const hashId = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12)

  /** bounded per-session maps, least-recently-USED evicted: a long-lived
   *  session must not be pushed out by its many short-lived children */
  const touchLru = <T>(map: Map<string, T>, sid: string, evicted?: (sid: string) => void) => {
    const value = map.get(sid)
    if (value !== undefined) {
      map.delete(sid)
      map.set(sid, value)
    }
    while (map.size > CAPTURED_SESSIONS) {
      const oldest = map.keys().next().value as string
      map.delete(oldest)
      evicted?.(oldest)
    }
  }
  /** a session the version cache let go of is forgotten as a whole: its
   *  stamps too, so the next use reads the file back instead of writing
   *  it from a half-empty cache */
  const forgetDurable = (sid: string) => {
    // a change not yet on disk goes out with the cache that holds it
    if (durableDirty.has(sid)) writeDurable(sid)
    durable.delete(sid)
    durableLoaded.delete(sid)
  }

  /** queue an item for a session's share when the engine has state for it */
  const deliver = (sid: string, entry: ItemEntry | undefined) => {
    const st = sessionStateOf(sid)
    if (st && !st.closed) enqueue(st, entry)
  }

  // ---- the on-disk stamp file --------------------------------------------
  // <spoolDir>/requests-<sessionID>.json: { v, stamps, versions }. Stamps
  // name saved versions, so both travel together: a share created later
  // (a server joining, a re-share after a restart) gets every version a
  // stamp still needs.

  const durablePath = (sid: string) => join(spoolRoot, `requests-${sid}.json`)

  const dropDurable = (sid: string) => {
    durable.delete(sid)
    durableLoaded.delete(sid)
    durableDirty.delete(sid)
    const timer = durableTimers.get(sid)
    if (timer) clearTimeout(timer)
    durableTimers.delete(sid)
    try {
      rmSync(durablePath(sid), { force: true })
    } catch {}
  }

  /** read a session's stamp file once per run; nothing on disk is normal */
  const loadDurable = (sid: string) => {
    if (durableLoaded.has(sid)) return
    durableLoaded.add(sid)
    let parsed: { stamps?: Record<string, Record<string, unknown>>; versions?: Record<string, { keys?: string[]; data?: Record<string, Record<string, unknown>> }> } | undefined
    try {
      parsed = JSON.parse(readFileSync(durablePath(sid), "utf8"))
    } catch {
      if (debugEvents) log(`request store ${sid.slice(0, 18)}: nothing to read`)
      return
    }
    if (!parsed || typeof parsed !== "object") return
    const stamps = new Map<string, Record<string, unknown>>()
    for (const [id, stamp] of Object.entries(parsed.stamps ?? {})) if (stamp && typeof stamp === "object") stamps.set(id, stamp)
    durable.set(sid, stamps)
    if (debugEvents) log(`request store ${sid.slice(0, 18)}: read ${stamps.size} stamps, versions ${Object.keys(parsed.versions ?? {}).map((t) => `${t} ${parsed.versions?.[t]?.keys?.length ?? 0}`).join(", ") || "none"}`)
    for (const type of ["system_prompt", "tools"] as const) {
      const saved = parsed.versions?.[type]
      if (!Array.isArray(saved?.keys) || !saved.keys.length) continue
      const state: Versioned = { keys: [], data: new Map() }
      for (const key of saved.keys) {
        const data = saved.data?.[key]
        if (data) {
          state.keys.push(key)
          state.data.set(key, data)
        }
      }
      if (!state.keys.length) continue
      let byType = versioned.get(sid)
      if (!byType) versioned.set(sid, (byType = new Map()))
      byType.set(type, state)
    }
  }

  const writeDurable = (sid: string) => {
    const pending = durableTimers.get(sid)
    if (pending) clearTimeout(pending)
    durableTimers.delete(sid)
    // a session whose state the cache let go of is read back first: the
    // file must be rewritten from what it holds, never from nothing
    loadDurable(sid)
    const versions: Record<string, { keys: string[]; data: Record<string, Record<string, unknown>> }> = {}
    for (const [type, state] of versioned.get(sid) ?? []) versions[type] = { keys: state.keys, data: Object.fromEntries(state.data) }
    const path = durablePath(sid)
    try {
      mkdirSync(spoolRoot, { recursive: true })
      writeFileSync(`${path}.tmp`, JSON.stringify({ v: 1, stamps: Object.fromEntries(durable.get(sid) ?? []), versions }))
      renameSync(`${path}.tmp`, path)
      durableDirty.delete(sid)
    } catch (e) {
      // stays due: the next frame tries again
      logError("request store write failed", (e as Error)?.message || e)
    }
  }

  /** the stamp file follows a change once the burst of it is over, and at
   *  once with the frame that carries what changed (flushDurable) */
  const markDurable = (sid: string) => {
    loadDurable(sid)
    durableDirty.add(sid)
    if (durableTimers.has(sid)) return
    const timer = setTimeout(() => writeDurable(sid), DURABLE_FLUSH_MS)
    durableTimers.set(sid, timer)
    if (typeof timer === "object" && typeof timer.unref === "function") timer.unref()
  }

  /** Sessions whose store changed since it was written. A share that
   *  received a stamped message must find that stamp on disk whatever
   *  happens to the process next: a host killed inside the debounce (a
   *  closed terminal, a crash) used to leave the share stamped and the
   *  store without it, so a re-share or a server joining later showed
   *  those turns as never captured. */
  const flushDurable = () => {
    for (const sid of durableDirty) writeDurable(sid)
  }

  /** drop stamps whose message the host no longer has (a backfill just
   *  indexed every message there is) */
  const pruneStamps = (sid: string) => {
    loadDurable(sid)
    const stamps = durable.get(sid)
    if (!stamps?.size) return
    let changed = false
    for (const id of stamps.keys()) {
      if (msgIndex.has(`${sid}:${id}`)) continue
      stamps.delete(id)
      changed = true
    }
    if (changed) markDurable(sid)
  }

  /** versions a live record or a kept stamp names: the caps evict an
   *  unnamed version before one of those, and an all-named set loses its
   *  oldest */
  const namedVersions = (sid: string) => {
    const named = new Set<string>()
    for (const rec of reqLog.get(sid) ?? []) for (const key of [rec.prompt, rec.tools]) if (key) named.add(key)
    for (const stamp of durable.get(sid)?.values() ?? []) for (const key of [stamp.prompt, stamp.tools]) if (typeof key === "string") named.add(key)
    return named
  }

  /** Save one version of a session's system_prompt / tools item (keyed by
   *  content hash, so an unchanged version is neither re-stored nor
   *  re-sent). The cap holds: past it the oldest version no stamp or live
   *  record names is tombstoned first, and only an all-named set loses its
   *  oldest. A stamp keeps naming a pruned version (its turn then says the
   *  prompt is captured but no longer kept) - a long session must not grow
   *  the store without end, and an eviction never rewrites a stamp. */
  const saveVersioned = (sid: string, type: "system_prompt" | "tools", cap: number, data: Record<string, unknown> & { id: string }): string => {
    loadDurable(sid)
    let byType = versioned.get(sid)
    if (!byType) versioned.set(sid, (byType = new Map()))
    let state = byType.get(type)
    if (!state) byType.set(type, (state = { keys: [], data: new Map() }))
    const key = data.id
    if (state.data.has(key)) return key
    state.keys.push(key)
    state.data.set(key, data)
    const excess = state.keys.length - cap
    if (excess > 0) {
      // the version being saved stays: its live record lands right after
      const named = namedVersions(sid)
      named.add(key)
      const evict: string[] = []
      for (const id of state.keys) {
        if (evict.length >= excess) break
        if (!named.has(id)) evict.push(id)
      }
      for (const id of state.keys) {
        if (evict.length >= excess) break
        if (named.has(id) && !evict.includes(id)) evict.push(id)
      }
      for (const id of evict) {
        state.keys.splice(state.keys.indexOf(id), 1)
        state.data.delete(id)
        deliver(sid, { key: `${type}/${sid}/${id}`, item: itemTombstone(type, sid, id) })
      }
    }
    deliver(sid, itemFor(type, data, sid))
    markDurable(sid)
    return key
  }

  const savePrompt = (sid: string, text: string, meta: Record<string, unknown>): string | undefined => {
    if (!text) return undefined
    const state = versioned.get(sid)?.get("system_prompt")
    const curKey = state?.keys.at(-1)
    const cur = curKey === undefined ? undefined : state?.data.get(curKey)
    if (cur && typeof cur.text === "string" && !promptChanged(text, cur.text)) return curKey
    return saveVersioned(sid, "system_prompt", PROMPT_CAP, { id: hashId(text), text, created: Date.now(), ...meta })
  }

  /** `raw` is the list exactly as the request posted it; `tools` the
   *  common shape the viewer lists */
  const saveTools = (
    sid: string,
    tools: Array<{ name: string; description: string; input: unknown }>,
    source: string,
    meta: Record<string, unknown>,
    raw?: { raw: unknown[]; format: string },
  ): string =>
    saveVersioned(sid, "tools", TOOLS_CAP, {
      id: hashId(JSON.stringify(raw?.raw ?? tools)),
      tools,
      count: tools.length,
      created: Date.now(),
      source,
      ...(raw ? { raw: raw.raw, format: raw.format } : {}),
      ...meta,
    })

  /** Record one model request. Returns the record, so a v1 hook can finish
   *  it once the host posts the request. */
  const noteRequest = (sid: string, input: RequestInput): RequestRecord => {
    touchLru(reqLog, sid)
    touchLru(versioned, sid, forgetDurable)
    loadDurable(sid)
    const at = input.at ?? Date.now()
    const meta = { ...(input.model ? { model: input.model } : {}), ...(input.agent ? { agent: input.agent } : {}) }
    const prompt = input.system ? savePrompt(sid, input.system, meta) : undefined
    const tools = input.tools?.length ? saveTools(sid, input.tools, input.toolsSource ?? "request", meta) : undefined
    const rec: RequestRecord = {
      at,
      ...(prompt ? { prompt } : {}),
      ...(tools ? { tools } : {}),
      ...(input.params ? { params: input.params } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.model ? { model: input.model } : {}),
    }
    if (input.tools === undefined && input.model && input.toolsSource === undefined) rec.toolsPending = `${input.model.providerID}/${input.model.id}`
    const log = reqLog.get(sid)
    if (!log) reqLog.set(sid, [rec])
    else {
      // a parked v1 prompt can join its parameters late: keep the log sorted
      let i = log.length
      while (i > 0 && log[i - 1].at > at) i--
      log.splice(i, 0, rec)
    }
    const records = reqLog.get(sid) as RequestRecord[]
    while (records.length > REQ_RECORDS || at - records[0].at > REQ_TTL_MS) records.shift()
    return rec
  }

  /** The host's agent list names its utility agents and carries their
   *  prompts: a parked prompt that starts with one of them belongs to a
   *  utility request. Read once per run; a host without the list leaves
   *  the well-known names and no prompts. */
  const loadUtilityAgents = () => {
    const client = deps.client
    if (typeof client?.app?.agents !== "function") return
    void (async () => {
      try {
        const raw = unwrap(await client.app!.agents!({}))
        for (const a of Array.isArray(raw) ? raw : []) {
          const name = (a as { name?: unknown })?.name
          if (typeof name !== "string" || !UTILITY_AGENTS.has(name)) continue
          utilityPrompts.set(name, typeof (a as { prompt?: unknown }).prompt === "string" ? (a as { prompt: string }).prompt : "")
        }
      } catch {
        // no agent list: the names alone decide
      }
    })()
  }
  const isUtilityAgent = (agent: string | undefined) => (agent !== undefined ? UTILITY_AGENTS.has(agent) : false)
  const isUtilityPrompt = (text: string) => {
    for (const prompt of utilityPrompts.values()) if (prompt && text.startsWith(prompt.slice(0, 400))) return true
    return false
  }

  /** The prompt a v1 request parked, when its posted body was not seen:
   *  the one parked for the same model object when that is unambiguous,
   *  else the newest that is no utility agent's own, else the newest. */
  const takeParked = (sid: string, model: unknown): string | undefined => {
    const queue = v1PendingSystem.get(sid)
    if (!queue?.length) return undefined
    const same = queue.map((p, i) => (model !== undefined && p.model === model ? i : -1)).filter((i) => i >= 0)
    let pick = same.length === 1 ? same[0] : -1
    for (let i = queue.length - 1; pick < 0 && i >= 0; i--) if (!isUtilityPrompt(queue[i].system.join("\n"))) pick = i
    if (pick < 0) pick = queue.length - 1
    const [taken] = queue.splice(pick, 1)
    return taken && Date.now() - taken.at <= V1_PENDING_MAX_MS ? taken.system.join("\n") : undefined
  }

  /** a utility request (the title, a compaction) never gets a record: the
   *  prompt it parked is dropped so no real request is joined with it */
  const dropUtilityPrompt = (sid: string, agent: string, model: unknown) => {
    const queue = v1PendingSystem.get(sid)
    if (!queue?.length) return
    const signature = utilityPrompts.get(agent)
    let pick = -1
    if (signature) {
      const head = signature.slice(0, 400)
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].system.join("\n").startsWith(head)) {
          pick = i
          break
        }
      }
    }
    if (pick < 0) {
      const same = queue.map((p, i) => (model !== undefined && p.model === model ? i : -1)).filter((i) => i >= 0)
      if (same.length === 1) pick = same[0]
    }
    // no confident match leaves the queue alone: a parked prompt ages out
    // on its own, and a guess could take the real request's prompt
    if (pick < 0) return
    queue.splice(pick, 1)
  }

  /** v1: a request whose posted body was not seen (a provider with its own
   *  fetch) learns its tools from the registry instead: the host's list
   *  for the model, as-is. The first use per model fetches it and the
   *  records waiting on THAT model's list are completed when it lands. */
  const v1Tools = (sid: string) => {
    const complete = (cacheKey: string, cache: ToolCache) => {
      if (!cache.entries) return
      const slash = cacheKey.indexOf("/")
      const model = { providerID: cacheKey.slice(0, slash), id: cacheKey.slice(slash + 1) }
      let key: string | undefined
      for (const rec of reqLog.get(sid) ?? []) {
        if (rec.toolsPending !== cacheKey) continue
        key ??= saveTools(sid, cache.entries, "registry", { model })
        rec.tools = key
        delete rec.toolsPending
      }
      if (key) restampSession(sid)
    }
    for (const rec of reqLog.get(sid) ?? []) {
      if (!rec.toolsPending) continue
      const cacheKey = rec.toolsPending
      const slash = cacheKey.indexOf("/")
      const model = { providerID: cacheKey.slice(0, slash), id: cacheKey.slice(slash + 1) }
      const tool = (sessionStateOf(sid)?.client ?? deps.client)?.tool
      if (!tool || typeof tool.list !== "function") {
        delete rec.toolsPending
        continue
      }
      const cache = v1ToolCache.get(cacheKey) ?? { at: 0 }
      v1ToolCache.set(cacheKey, cache)
      touchLru(v1ToolCache, cacheKey)
      if (cache.entries && Date.now() - cache.at < TOOL_CACHE_MS) {
        complete(cacheKey, cache)
        continue
      }
      if (!cache.inflight) {
        cache.inflight = (async () => {
          try {
            const raw = unwrap(await tool.list!({ query: { provider: model.providerID, model: model.id } }))
            // `invalid` is the host's placeholder for a tool it could not define
            const list = (Array.isArray(raw) ? raw : [])
              .filter((t) => t?.id !== "invalid")
              .map((t) => ({ name: String(t?.id ?? ""), description: String(t?.description ?? ""), input: t?.parameters ?? {} }))
              .filter((t) => t.name)
              .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            // an unexpected (non-array, empty) payload is a failed read,
            // not an empty tool set: the records stay pending and retry
            if (list.length) {
              cache.entries = list
              cache.at = Date.now()
            }
          } catch {
            // registry unavailable: those turns show their tools as not captured
          } finally {
            cache.inflight = undefined
          }
        })()
      }
      void cache.inflight.then(() => complete(cacheKey, cache))
    }
  }

  /** the parked prompt a wire-observed request left behind is spent with it */
  const dropParkedText = (sid: string, text: string) => {
    const queue = v1PendingSystem.get(sid)
    if (!queue?.length) return
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].system.join("\n") === text) {
        queue.splice(i, 1)
        return
      }
    }
  }

  /** v1: finish a record once its request is known. `wire` is what the
   *  host posted (the prompt, the tools and the parameters exactly as
   *  sent); without it the request was never observed and the hooks stand
   *  in: the parked prompt, the hook parameters, the registry's tools. */
  const v1Complete = (hit: V1Hit, wire: WireRequest | undefined) => {
    if (hit.timer) clearTimeout(hit.timer)
    const { sid, rec } = hit
    if (debugEvents) log(`request ${sid.slice(0, 18)}: finished ${wire ? "from the posted body" : "from the hooks alone"}, record ${rec.at}`)
    const meta = { ...(rec.model ? { model: rec.model } : {}), ...(rec.agent ? { agent: rec.agent } : {}) }
    const system = wire?.system !== undefined ? wire.system : takeParked(sid, hit.model)
    if (wire?.system !== undefined) dropParkedText(sid, wire.system)
    if (system) rec.prompt = savePrompt(sid, system, meta)
    if (wire) {
      delete rec.toolsPending
      const tools = normalizeWireTools(wire.tools)
      if (tools.length) rec.tools = saveTools(sid, tools, "request", meta, { raw: wire.tools ?? [], format: wire.toolFormat })
      rec.params = wire.params
    } else if (rec.toolsPending) {
      v1Tools(sid)
    }
    delete rec.nonce
    restampSession(sid)
  }

  // The wire observer: one fetch wrapper per process, every engine its own
  // receiver. A record whose post the engine never reads (a provider with
  // its own fetch, a body the scanner cannot follow) is finished from the
  // hooks alone: at once when the body was unreadable, else when its grace
  // runs out.
  installWireCapture()
  const detachWire = onWireRequest((marker, body) => {
    const hit = v1ByNonce.get(marker)
    if (!hit) return
    v1ByNonce.delete(marker)
    v1Complete(hit, scanWireRequest(body))
  })
  loadUtilityAgents()

  /** Which request each assistant message answers. The host creates a
   *  message BEFORE it prepares the request for it (v1: the record lands
   *  moments after the message), so "the newest request before it" named
   *  the previous turn's request whenever two turns ran inside the record
   *  window. A message answers the nearest request of its own agent inside
   *  the pair windows, and one request answers one message: pairs are
   *  taken nearest first, so a message whose nearest request a nearer
   *  message claims still gets its next one. Returns messageID -> record. */
  const pairRequests = (log: RequestRecord[], list: IndexedMessage[]) => {
    const replies = list.filter((m) => m.role === "assistant")
    const pairs: Array<{ dist: number; m: number; r: number }> = []
    replies.forEach((m, mi) => {
      for (let j = 0; j < log.length; j++) {
        const r = log[j]
        if (!(r.agent === undefined || m.agent === undefined || r.agent === m.agent)) continue
        const dt = r.at - m.created
        if (dt < -REQ_PAIR_SLACK_MS || dt > REQ_AFTER_MS) continue
        pairs.push({ dist: Math.abs(dt), m: mi, r: j })
      }
    })
    pairs.sort((a, b) => a.dist - b.dist)
    const pick = new Map<string, RequestRecord>()
    const claimed = new Set<number>()
    for (const { dist, m, r } of pairs) {
      const id = String(replies[m].data.id)
      if (claimed.has(r) || pick.has(id)) continue
      claimed.add(r)
      pick.set(id, log[r])
    }
    return pick
  }

  /** Every assistant message gets metadata.openshare.req naming the saved
   * prompt / tools items and the parameters of the request it answered
   * (pairRequests); a message no live request answers keeps the stamp an
   *  earlier run gave it. Re-applied on every pass: v2 hosts hand the
   *  engine fresh message objects on each refresh, a v1 record's request
   *  can be observed after its first stamp, and a host re-send carries no
   *  stamp. */
  const stampRequests = (bySession: Map<string, IndexedMessage[]>) => {
    const say = log
    for (const [sid, list] of bySession) {
      loadDurable(sid)
      const log = reqLog.get(sid) ?? []
      const stamps = durable.get(sid) ?? new Map<string, Record<string, unknown>>()
      durable.set(sid, stamps)
      const picked = log.length ? pairRequests(log, list) : undefined
      // debug: a reply with no record while records exist, with what each
      // side is (the pair windows and the agent rule decide)
      if (debugEvents && log.length) {
        const misses = list.filter((m) => m.role === "assistant" && !picked?.get(String(m.data.id)))
        if (misses.length) {
          const records = log.map((r) => `${r.at}${r.agent ? ` agent=${r.agent}` : ""}`).join(",")
          const replies = misses.map((m) => `${String(m.data.id).slice(0, 14)} created ${m.created}${m.agent ? ` agent=${m.agent}` : ""}`).join(", ")
          say(`stamps ${sid.slice(0, 18)}: records ${records}; replies without one: ${replies}`)
        }
      }
      let changed = false
      for (const m of list) {
        if (m.role !== "assistant") continue
        const id = String(m.data.id)
        const rec = picked?.get(id)
        let want: Record<string, unknown> = { ...(stamps.get(id) ?? {}) }
        if (rec) {
          const live: Record<string, unknown> = {}
          if (rec.prompt) live.prompt = rec.prompt
          if (rec.tools) live.tools = rec.tools
          if (rec.params && Object.keys(rec.params).length) live.params = rec.params
          if (Object.keys(live).length) {
            want = live
            if (JSON.stringify(stamps.get(id)) !== JSON.stringify(live)) {
              stamps.set(id, live)
              changed = true
            }
          }
        }
        if (!Object.keys(want).length) continue
        const d = m.data as Record<string, any>
        const have = (d.metadata?.openshare as { req?: Record<string, unknown> } | undefined)?.req
        if (!have || JSON.stringify(have) !== JSON.stringify(want)) {
          d.metadata = { ...(d.metadata ?? {}), openshare: { ...((d.metadata?.openshare as Record<string, unknown> | undefined) ?? {}), req: want } }
          reEnqueueMessage(m)
        }
      }
      // the oldest stamps go past the cap (a very long session): those
      // turns keep the stamp on their message, only not across a host
      // re-send after a restart
      for (const id of stamps.keys()) {
        if (stamps.size <= DURABLE_STAMPS_MAX) break
        stamps.delete(id)
        changed = true
      }
      if (changed) markDurable(sid)
    }
  }

  /** re-run the request stamps over a session's known messages: a v1 tool
   *  set that lands late must reach replies already stamped without it (a
   *  flush carrying only the tools item skips the stamps pass) */
  const restampSession = (sid: string) => {
    const list: IndexedMessage[] = []
    for (const m of msgIndex.values()) if (m.sid === sid) list.push(m)
    if (list.length) stampRequests(new Map([[sid, list]]))
  }

  /** a share created (or re-created) after requests were captured: the
   *  running request happened while the session had no state, and a
   *  re-share re-backfills replies that keep their stamps, so every saved
   *  version a live record or a kept stamp still names goes out */
  const deliverSavedRequests = (sid: string) => {
    loadDurable(sid)
    const named = namedVersions(sid)
    let sent = 0
    for (const [type, state] of versioned.get(sid) ?? []) {
      for (const key of state.keys) {
        if (!named.has(key)) continue
        const data = state.data.get(key)
        if (data) {
          deliver(sid, itemFor(type, data, sid))
          sent++
        }
      }
    }
    if (debugEvents) log(`saved requests ${sid.slice(0, 18)}: ${named.size} named versions, ${sent} delivered`)
  }

  const stampsPass = (st: SessionState) => {
    // skip entirely when this flush carries no message items: every
    // index mutation rides a message item through the queue (inserts via
    // enqueue, deletes via tombstones — both are type "message"), so no
    // message in the queue means the stamps' inputs are unchanged. A
    // status-only/model/diff flush costs zero stamp work.
    let any = false
    for (const it of st.queue.values()) {
      if ((it as { type?: string }).type === "message") {
        any = true
        break
      }
    }
    if (!any) return
    // one grouping + one sort shared by both passes (each used to build
    // and sort its own identical bySession map per flush)
    const bySession = new Map<string, IndexedMessage[]>()
    for (const m of msgIndex.values()) {
      const list = bySession.get(m.sid)
      if (list) list.push(m)
      else bySession.set(m.sid, [m])
    }
    for (const list of bySession.values()) list.sort((a, b) => a.created - b.created)
    stampAgentSwitches(bySession)
    stampTaskAgents(bySession)
    stampTaskPromptLinks(bySession)
    stampFileLanguages()
    stampRequests(bySession)
  }

  // ---- contract v2 message assembly --------------------------------------
  // v1 hosts stream parts as separate events; the v2 item embeds content.
  // The engine keeps the assembled view per message and re-emits the
  // normalized whole (the keyed queue dedupes across a debounce window,
  // so intermediate re-emissions collapse).

  const mergeEntry = (st: SessionState, messageID: string) => {
    let e = st.merged.get(messageID)
    if (!e) {
      e = { parts: new Map() }
      st.merged.set(messageID, e)
    }
    return e
  }

  /** (Re-)emit the v2 message item for a merged v1 message. */
  const emitMerged = (st: SessionState, sid: string, messageID: string) => {
    const e = st.merged.get(messageID)
    if (!e?.info) return // parts arriving before their message: wait
    const res = normalizeV1Message(e.info, [...e.parts.values()])
    if (!res) return
    if ("refill" in res) {
      // v1 compaction summary assistant → rewrite the parent compaction
      // message with the summary text; the summary message itself is not
      // emitted as its own item
      const parent = st.merged.get(res.refill)
      if (parent?.info) {
        const compaction = normalizeV1Message(parent.info, [...parent.parts.values()])
        if (compaction && "message" in compaction) {
          const msg = compaction.message as Record<string, unknown>
          msg.summary = res.summary
          enqueue(st, itemFor("message", msg, sid))
        }
      }
      return
    }
    enqueue(st, itemFor("message", res.message, sid))
  }

  /** message.updated / part.updated ingestion for v1 hosts; v2 hosts call
   * with v2-native messages (pass-through, no merge). */
  const ingestMessageInfo = (st: SessionState, sid: string, info: Record<string, unknown>) => {
    if (isV2NativeMessage(info)) {
      enqueue(st, itemFor("message", info, sid))
      return
    }
    if (typeof info?.id !== "string") return
    const e = mergeEntry(st, info.id)
    e.info = info
    emitMerged(st, sid, info.id)
  }

  const ingestPart = (st: SessionState, sid: string, part: Record<string, unknown>) => {
    if (typeof part?.id !== "string" || typeof part.messageID !== "string") return
    const e = mergeEntry(st, part.messageID)
    e.parts.set(part.id, part)
    emitMerged(st, sid, part.messageID)
  }

  const dropMergedMessage = (st: SessionState, messageID: string, evSid?: string) => {
    // the index corpse must go too: stampsPass iterates msgIndex, and a
    // re-stamp of a deleted message would re-upsert it (resurrection).
    // Key by the EVENT's session (children tombstone under their own sid;
    // the merged map is per main session)
    const sid = evSid ?? st.sid
    st.merged.delete(messageID)
    msgIndex.delete(`${sid}:${messageID}`)
    tombstoned.add(`${sid}:${messageID}`)
  }

  const dropMergedPart = (st: SessionState, sid: string, messageID: string, partID: string) => {
    const e = st.merged.get(messageID)
    if (!e) return
    e.parts.delete(partID)
    if (e.info) emitMerged(st, sid, messageID)
  }

  // `deleted` marks a real session deletion; an unshare keeps the session's
  // captured requests so sharing again re-delivers them
  const remove = (st: SessionState, deleted = false) => {
    st.closed = true
  clearSyncState(st)
    st.activated = false
    if (st.timer) clearTimeout(st.timer)
    disarmParkedProbe(st)
    if (st.hintTimer) {
      clearInterval(st.hintTimer)
      st.hintTimer = null
    }
    if (st.metaTimer) clearTimeout(st.metaTimer)
    if (st.completedTimer) {
      clearTimeout(st.completedTimer)
      st.completedTimer = null
    }
    for (const r of st.remotes.values()) {
      r.connecting = false
      r.connectQueued = false
      if (r.initTimer) {
        clearTimeout(r.initTimer)
        r.initTimer = null
      }
      if (r.backoffResetTimer) {
        clearTimeout(r.backoffResetTimer)
        r.backoffResetTimer = null
      }
      if (r.reconnectTimer) {
        clearTimeout(r.reconnectTimer)
        r.reconnectTimer = null
      }
      cancelSettleDrop(r)
      if (r.idleDropTimer) {
        clearTimeout(r.idleDropTimer)
        r.idleDropTimer = null
      }
      // wsReady delete only when THIS remote still owns a share: a stray
      // child teardown clears shareId after adopting into the parent, and
      // the share's server-side delete would then remove the very
      // share the parent just inherited.
      if (r.wsReady && r.shareId) {
        wsSend(r, { op: "delete" })
        // backstop: the WS delete is fire-and-forget on the wire — a
        // socket dying right after leaves the page public until TTL. The
        // HTTP goodbye is idempotent (404/ok both fine).
        if (r.shareId && r.secret) {
          const sid = r.shareId
          const sec = r.secret
          setTimeout(() => {
            void fetch(`${r.url}/api/share/${sid}`, {
              method: "DELETE",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ secret: sec }),
              signal: AbortSignal.timeout(8000),
            }).catch(() => {})
          }, 2000)
        }
      } else if (r.shareId && r.secret) {
        // turn mode may have dropped the socket after the last settle; the
        // goodbye still must land — say it over HTTP
        void fetch(`${r.url}/api/share/${r.shareId}`, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ secret: r.secret }),
          signal: AbortSignal.timeout(8000),
        }).catch(() => {})
      }
    }
    setTimeout(() => {
      for (const r of st.remotes.values()) {
        try {
          r.ws?.close()
        } catch {}
      }
    }, 1000)
    for (const r of st.remotes.values()) spoolClear(st, r)
    // memory hygiene: the session is gone — its index corpses, tombstone
    // guards and child routing must not linger (msgIndex/tombstoned are
    // engine-global and otherwise only grow; sentHash rides the session
    // state and dies with it)
    const stSid = st.sid
    // a child's messages are indexed under the CHILD's sid: collect the
    // family before the routing is cleared, and purge those prefixes too
    const family = [stSid]
    for (const [child, parent] of childToParent) if (parent === stSid) family.push(child)
    for (const sid of family) {
      const pfx = `${sid}:`
      for (const k of msgIndex.keys()) if (k.startsWith(pfx)) msgIndex.delete(k)
      for (const k of tombstoned) if (k.startsWith(pfx)) tombstoned.delete(k)
      v1LastParams.delete(sid)
      if (deleted) {
        // a request still in flight is this session's no longer
        for (const [nonce, hit] of v1ByNonce) {
          if (hit.sid !== sid) continue
          if (hit.timer) clearTimeout(hit.timer)
          v1ByNonce.delete(nonce)
        }
        reqLog.delete(sid)
        versioned.delete(sid)
        v1PendingSystem.delete(sid)
        dropDurable(sid)
      }
    }
    for (const [child, parent] of childToParent) if (parent === stSid || child === stSid) childToParent.delete(child)
    // only ITS OWN seat: a share started again while this removal waited
    // in the queue has put a new state there
    if (sessions.get(st.sid) === st) sessions.delete(st.sid)
    try {
      chain = chain.then(async () => {
        if (!st.client) return
        const res = await st.client.session
          .get({
            path: { id: st.sid },
            ...(deps.directory ? { query: { directory: deps.directory } } : {}),
          })
          .catch(() => null)
        const info = (res as { data?: SessionInfo })?.data ?? (res as SessionInfo)
        if (info?.metadata?.[METADATA_KEY]) {
          const metadata = { ...info.metadata }
          delete metadata[METADATA_KEY]
          await st.client.session
            .update({
              path: { id: st.sid },
              body: { metadata },
              ...(deps.directory ? { query: { directory: deps.directory } } : {}),
            })
            .catch(() => {})
        }
      })
    } catch {}
  }

  // ---- manual-mode backfill ----------------------------------------------
  // Activation may happen mid-session: fetch the whole session tree
  // through the client and enqueue everything through the same keyed
  // queue (idempotent; live events keep overwriting the same keys).
  const PAGE_SIZE = 100
  const MAX_PAGES = 50

  const query = () => (deps.directory ? { directory: deps.directory } : {})

  async function fetchMessages(client: ClientApi, sid: string, onPage?: (page: Message[]) => void, onComplete?: () => void): Promise<Message[]> {
    if (typeof client.session.messages !== "function") return []
    // the host's paging protocol is decided by the shape of a probe answer:
    // v1 = bare array page + caller-built `before` cursor, v2 = {data,
    // cursor} + the host's own `cursor.next`. The probe is discarded; the
    // walk issues its own first page once the protocol is known.
    let v2 = false
    const fetchPage = async ({ before, cursor, first }: { before?: string; cursor?: string; first: boolean }) => {
      const q: Record<string, unknown> = { ...query(), limit: PAGE_SIZE }
      if (v2) {
        // asc starts the walk at the oldest message; later pages follow
        // the host cursor
        if (first) q.order = "asc"
        if (cursor) q.cursor = cursor
      } else if (before !== undefined) {
        q.before = before
      }
      return unwrap(
        await client.session.messages!({
          path: { id: sid },
          query: q as never,
        }),
      )
    }
    const probed = await fetchPage({ first: true })
    v2 = isV2Page(probed)
    const { messages, truncated, complete } = await walkMessagePages({
      pageSize: PAGE_SIZE,
      maxPages: MAX_PAGES,
      isV2: v2,
      cursorFor: cursorFor,
      onPage: onPage ? (page) => onPage(page as Message[]) : undefined,
      // a v1 probe IS page 1 (its query carries no order); a v2 probe was
      // issued without `order` and is re-fetched oldest-first
      fetchPage: async (state) => (state.first && !v2 ? probed : fetchPage(state)),
    })
    // the page cap is a hard truncation: surface it instead of silently
    // sharing a partial history (oldest pages dropped)
    if (truncated) {
      logError(`backfill truncated at ${messages.length} messages (page cap) for ${sid.slice(0, 18)} — oldest history not shared`)
    } else if (complete) {
      onComplete?.()
    }
    return messages as Message[]
  }

  const backfillSession = async (st: SessionState, client: ClientApi, sid: string, info?: SessionInfo) => {
    const sessionInfoValue = info ?? (await sessionInfo(client, sid))
    if (sessionInfoValue) enqueue(st, itemFor("session", stripLocalFacts(redact(sessionInfoValue)), sid))

    let modelSeen = false
    const consume = (messages: Message[]) => {
      for (const message of messages) {
        const m = ((message.info ?? message) as MessageInfo) as Record<string, unknown> | undefined
        if (!m || typeof m.id !== "string") continue
        // seed the merge state, then emit the assembled v2 message
        const e = mergeEntry(st, m.id)
        e.info = m
        for (const rawPart of (message.parts ?? []) as Array<Record<string, unknown>>) {
          const p = rawPart as PartInfo
          if (!p || typeof p.id !== "string" || typeof p.messageID !== "string") continue
          if (p.state?.status === "error") st.badSignal = true
          e.parts.set(p.id, p as Record<string, unknown>)
        }
        emitMerged(st, sid, m.id)
        if (m.role === "user" && m.model) {
          modelSeen = true
          const label = formatLabel(st.opts?.modelLabel ?? cfg.modelLabel, m.model as SessionModel)
          enqueue(
            st,
            itemFor("model", [{ id: (m.model as SessionModel).modelID, providerID: (m.model as SessionModel).providerID, name: label }], sid),
          )
        }
      }
    }
    // a stamp kept for a message the host no longer has goes with it, but
    // only once the walk really saw every message there is (a walk that
    // stopped early, hit the page cap, or a host without the messages
    // API, proves nothing)
    const messages = await fetchMessages(
      client,
      sid,
      (page) => consume(page),
      () => pruneStamps(sid),
    )
    if (!modelSeen && sessionInfoValue?.model) {
      // hosts whose user messages carry no model (v2): label from the
      // session's own model
      const label = formatLabel(st.opts?.modelLabel ?? cfg.modelLabel, sessionInfoValue.model as SessionModel)
      enqueue(
        st,
        itemFor("model", [{ id: (sessionInfoValue.model as SessionModel).modelID, providerID: (sessionInfoValue.model as SessionModel).providerID, name: label }], sid),
      )
    }
    return messages
  }

  const backfill = async (st: SessionState, info?: SessionInfo) => {
    const client = st.client
    if (!client) return
    const messages = await backfillSession(st, client, st.sid, info)
    if (messages.length === 0 && !info) {
      // nothing synced yet and no info in hand: the session item is the
      // one thing a viewer always needs — fetch it explicitly
      const fetched = await sessionInfo(client, st.sid)
      if (fetched) enqueue(st, itemFor("session", stripLocalFacts(redact(fetched)), st.sid))
    }

    // children (subagent sessions) share the parent's page - but ONLY
    // task-named ones: the parent's backfill above just enqueued every
    // message, so noteTaskChildren has confirmed the real children (and
    // queued their load on the chain). Everything else with this
    // parentID is external and stays off the share
    if (typeof client.session.list === "function") {
      try {
        const result = unwrap(await client.session.list({ query: query() }))
        if (Array.isArray(result)) {
          for (const raw of result as SessionInfo[]) {
            if (!raw || typeof raw.id !== "string") continue
            if (raw.parentID !== st.sid) continue
            if (childToParent.get(raw.id) !== st.sid) continue
            if (childLoadsQueued.has(raw.id)) continue
            await backfillSession(st, client, raw.id, raw)
          }
        }
      } catch (e) {
        log("backfill child list failed:", (e as Error)?.message || e)
      }
    }

    if (typeof client.session.diff === "function") {
      try {
        const diff = unwrap(
          await client.session.diff({
            path: { id: st.sid },
            query: query(),
          }),
        )
        if (diff !== undefined) enqueue(st, itemFor("session_diff", diff, st.sid))
      } catch {
        // diff is best-effort
      }
    }

    // seeded "completed" but history contains errors -> "error"
    if (st.status === "completed" && st.badSignal) st.status = "error"
  }

  /** A session backfill (plugin start, re-share, a server joining): the
   * flush that sends what it queued ends with a seal, so the content row
   * the share rests on is small again. A backfill that queued nothing
   * (every item was already sent) seals nothing. A task child's own later
   * load is not a backfill: marking it would seal once per task call. */
  const backfillForShare = async (st: SessionState, info?: SessionInfo) => {
    await backfill(st, info)
    if (st.queue.size) st.sealNext = true
  }

  // ---- events ------------------------------------------------------------
  const debugEvents = !!process.env.OPENSHARE_DEBUG_EVENTS || !!debugLogPath

  const trackChild = (sid: string, info: SessionInfo | undefined) => {
    // ONLY a task-named child is tracked (noteTaskChildren registers it);
    // a bare parentID proves nothing about the conversation - the dreamer's
    // sessions carry one too. Untracked children resolve to no state and
    // their events are dropped
    if (childToParent.has(sid)) return childToParent.get(sid) ?? null
    return null
  }

  /** A child session whose events arrived BEFORE its session.created got
   * created as a bogus MAIN st (own share). When the parent relationship
   * is finally known, merge: move queued items into the parent's share
   * and retire the bogus one (worker delete + metadata cleanup). */
  const adoptStrayChild = (childSid: string, parentSid: string) => {
    const stray = sessions.get(childSid)
    const parent = sessions.get(parentSid)
    if (!stray || stray.closed) return
    if (parent && parent !== stray) {
      for (const [key, item] of stray.queue) parent.queue.set(key, item)
      stray.queue.clear()
      // a stray's remotes may hold shares/pending the parent should adopt:
      // merge per-server state so the parent's fan-out covers them
      for (const [url, sr] of stray.remotes) {
        const pr = remoteFor(parent, url)
        if (!pr.shareId && sr.shareId) {
          pr.shareId = sr.shareId
          pr.secret = sr.secret
          pr.ackedRev = sr.ackedRev
        }
        for (const frame of sr.pending) pr.pending.push(frame)
        sr.pending = []
        sr.shareId = null
        sr.secret = null
      }
      scheduleFlush(parent)
    }
    for (const sr of stray.remotes.values()) {
      if (sr.shareId) log(`stray child share ${sr.shareId} (${sr.url}) -> merging into ${parentSid}`)
    }
    remove(stray)
  }

  const handleSessionEvent = (t: string, sid: string, info: SessionInfo | undefined) => {
    const parent = trackChild(sid, info)
    // an UNCONFIRMED child (parentID set, no task call names it yet) is
    // invisible until confirmed: in all-mode it would otherwise be shared
    // as a bogus MAIN of its own (the dreamer's sessions got their own
    // shares this way). Confirmation loads it from the host, so nothing
    // is lost by dropping the live events
    if (!parent && info?.parentID) return

    if (bindingOwner(info) !== undefined && bindingOwner(info) !== sid) {
      // the binding was cloned in from another session (a fork): it is
      // not this session's share. It comes off once, so the TUI shows no
      // share for a session that has none, and a later explicit share
      // starts clean. Manual mode then leaves the session unshared;
      // all-mode treats it as the new session it is
      forgetInherited(sid)
      info = withoutBinding(info)
    }

    if (mode === "manual") {
      if (parent) {
        // children follow their parent's share; a child event never
        // activates anything on its own
        const st = sessions.get(parent)
        if (st?.activated && !st.closed) {
          if (info) enqueue(st, itemFor("session", stripLocalFacts(redact(info)), sid))
        }
        return
      }
      const flag = shareFlag(info)
      const st = sessions.get(sid)
      if (flag.enabled) {
        if (st?.activated && !st.closed) {
          // already sharing: opts updates apply, flag removal handled below
          if (flag.opts) applyOpts(st, flag.opts)
          if (info) enqueue(st, itemFor("session", stripLocalFacts(redact(info)), sid))
          if (t === "session.updated") chain = chain.then(() => refreshOptOuts(st)).catch(() => {})
          return
        }
        activate(sid, flag.opts, info)
        return
      }
      if (st?.activated && !st.closed && t === "session.updated") {
        // flag removed -> unshare (same path as session.deleted). The state
        // is dead from HERE, not when the queued removal runs: a flag that
        // comes back in between must start a new share, not be answered
        // "already sharing" and then removed from under the user
        log(`share disabled for ${sid} - removing`)
        st.closed = true
        st.activated = false
        chain = chain.then(() => remove(st)).catch((e) => logError("remove error", (e as Error)?.message || e))
        return
      }
      return
    }

    // all-mode: NEW sessions share automatically; sessions that predate
    // plugin start share only when explicitly opted in (metadata flag) or
    // already carrying a binding (resume keeps the same share). This is
    // critical: attaching the plugin to a long-lived server must never
    // retro-share the user's entire session history on first prompt.
    const main = parent ?? sid
    if (parent && parent !== sid && sessions.has(sid)) {
      // stray child discovered: its events created a bogus main share
      // before the parentID was known — fold it into the parent's
      if (!sessions.has(main)) {
        const created = newSt(main)
        created.activated = true
        sessions.set(main, created)
        queueConnectAll(created)
      }
      adoptStrayChild(sid, main)
    }
    let st = sessions.get(main)
    if (!st && !parent) {
      const flag = shareFlag(info)
      const hasBinding = !!(info as SessionInfo | undefined)?.metadata?.[METADATA_KEY]
      const createdMs = (info as SessionInfo | undefined)?.time?.created
      const isPreExisting = typeof createdMs === "number" && createdMs < bootTime
      if (isPreExisting && !flag.enabled && !hasBinding) {
        if (!preExistingRetired.has(main)) {
          preExistingRetired.add(main)
          log(`session ${main} predates plugin start - not shared (set the share flag to share it)`)
        }
        return
      }
      if (flag.enabled) {
        // explicit opt-in on a pre-existing session: full gated activation
        // (status seed + backfill + connect) so the page carries history
        activate(main, flag.opts, info, { gated: true })
        st = sessions.get(main)
      } else {
        const created = newSt(main)
        created.activated = true
        sessions.set(main, created)
        st = created
        queueConnectAll(created)
      }
    }
    if (!st) return
    if (info) enqueue(st, itemFor("session", stripLocalFacts(redact(info)), sid))
    if (t === "session.updated" && st.activated && !st.closed) {
      // binding opts apply in all-mode too (manual mode does this at its
      // own session.updated site): the dashboard writes the pause gate,
      // TTL, auth and title into the binding's opts, and an all-mode
      // engine that ignores them parks only server-side (423 nacks) with
      // no local gate - nothing then cleared the nack flag on unpause,
      // and the share stayed frozen until a reconnect
      const flag = shareFlag(info)
      if (flag.opts) applyOpts(st, flag.opts)
      chain = chain.then(() => refreshOptOuts(st)).catch(() => {})
    }
  }

  return {

    mode,
    config: () => cfg,
    noteRequest,
    hooks: {
      event: async ({ event }) => {
        const t = event?.type
        const p = event?.properties || {}
        const sid = p.sessionID as string | undefined
        if (!sid) return
        if (debugEvents) {
          const par = (p.info as SessionInfo | undefined)?.parentID
          log(`event: ${t} ${sid}${par ? ` (child of ${par})` : ""}`)
        }

        if (t === "session.created" || t === "session.updated") {
          handleSessionEvent(t, sid, p.info as SessionInfo)
        } else if (t === "session.status") {
          const st = stFor(sid)
          if (!st) return
          const type = (p.status as { type?: string } | undefined)?.type
          touch(st)
          if (type === "busy") {
            // work resumed: a pending completed flip is cancelled (opencode
            // idles between sequential automation prompts, which is NOT
            // "done"), a recovered retry is forgiven, and the share is live
            // again. The busy epoch is the completed-flip guard: only WORK
            // invalidates a pending settle. v1.18 republishes the status/idle
            // pair on failure paths, and a repeated idle must NOT void it or
            // the share stays on live forever.
            // ONLY THE ROOT's own status is the turn's. A child's busy used
            // to run this branch whole: it marked the root busy and voided
            // a pending settle, and the child's later idle cleared only
            // itself, so the root read as working until its own next idle
            // and a share could stay live with nobody working. Past the
            // root's idle a child's busy is left over (a call that never
            // returned) and changes nothing
            if (sid === st.sid) {
              st.statusEpoch++
              st.busy = true
            } else if (st.busy) st.busyKids.add(sid)
            // a turn's first item re-reads the server list whatever the
            // throttle: a server switched on between two turns must not
            // wait for a later one (a turn starting inside the window
            // would sync without it)
            lastTargetsCheck = 0
            schedulePublish(st)
            if (sid === st.sid) {
              if (st.completedTimer) {
                clearTimeout(st.completedTimer)
                st.completedTimer = null
              }
              st.badSignal = false
              st.status = "live"
            }
            ensureConnected(st)
            scheduleFlush(st, sid === st.sid ? "turn" : "child")
          } else if (type === "idle") {
            // opencode's idle is authoritative turn end (v1 holds busy
            // through steps, tool runs and permission waits). CONTENT
            // flushes now, because turn-end batches must not ride the sync
            // interval (subagent finals lagged one interval otherwise).
            // Only the completed flip waits out completedDelayMs, guarded
            // by the busy epoch: work resuming voids it, repeated idle
            // publications do not. Dispose flushes a pending flip, so CI
            // runs still land their final status.
            if (sid === st.sid) {
              st.busy = false
              // the root's idle ends the turn: nothing works in it any more
              st.busyKids.clear()
              st.hostBusy.clear()
              schedulePublish(st)
            } else {
              st.busyKids.delete(sid)
              st.hostBusy.delete(sid)
            }
            if (sid !== st.sid) {
              // A CHILD's idle is never the turn's end: only the ROOT's
              // idle settles the share. The first of several subagents to
              // finish used to run the settle path here, and one
              // completed delay later the share said `completed` while
              // the root and its siblings were still working (every
              // running card then read as interrupted until some
              // session's next step). While someone watches the child's
              // final lands at once; otherwise it rides the interval.
              if (st.timer) clearTimeout(st.timer)
              st.timer = null
              if ([...st.remotes.values()].some((x) => x.watched)) {
                chain = chain
                  .then(() => {
                    flush(st, true, "child")
                  })
                  .catch((e) => logError("idle flush error", (e as Error)?.message || e))
              } else scheduleFlush(st, "child")
              return
            }
            if (st.timer) clearTimeout(st.timer)
            st.timer = null
            // detached flush (HTTP fallback off the shared chain — one
            // black-holing server must not stall the fan-out; same rule
            // as scheduleFlush)
            chain = chain
              .then(() => {
                flush(st, true, "turn")
              })
              .catch((e) => logError("idle flush error", (e as Error)?.message || e))
            const epoch = st.statusEpoch
            const settle = () => {
              st.status = st.badSignal ? "error" : "completed"
              st.busy = false
              // the turn is over: nothing works in it any more
              st.busyKids.clear()
              st.hostBusy.clear()
              schedulePublish(st)
              st.badSignal = false
              if (st.timer) clearTimeout(st.timer)
              st.timer = null
              chain = chain
                .then(() => {
                  flush(st, true, "settle")
                })
                .then(() => {
                  armSettleDrop(st)
                })
                .catch((e) => logError("settle flush error", (e as Error)?.message || e))
            }
            if (cfg.completedDelayMs <= 0) {
              settle()
            } else if (!st.completedTimer && !st.closed) {
              st.completedTimer = setTimeout(() => {
                st.completedTimer = null
                if (st.closed || st.statusEpoch !== epoch) return
                settle()
              }, cfg.completedDelayMs)
            }
          } else if (type === "retry") {
            // scheduled backoff retry (attempt/next): NOT terminal — busy
            // forgiveness above clears it when work resumes and completes
            st.badSignal = true
          }
        } else if (t === "session.error") {
          // terminal turn error (aborted run, context overflow): the share
          // says error at the following idle; recovered retries never set it
          const st = stFor(sid)
          if (st) {
            st.badSignal = true
            touch(st)
          }
        } else if (t === "message.removed" || t === "message.part.removed") {
          // opencode undo: revert() only marks the session (the viewer
          // hides the range); the NEXT prompt hard-deletes the reverted
          // messages/parts via cleanup() and publishes these events.
          // A message tombstone removes the whole v2 message (content is
          // embedded); a part removal re-emits the merged message minus
          // the part.
          const st = stFor(sid)
          if (!st || !st.activated || st.closed) return
          const messageID = p.messageID as string | undefined
          if (!messageID) return
          if (t === "message.removed") {
            // key/tombstone by the EVENT's session id (a child's message
            // must not be keyed onto the parent — the worker deletes the
            // item but the viewer's tombstone key would miss and the
            // msgIndex corpse could re-upsert it)
            dropMergedMessage(st, messageID, sid)
            enqueue(st, { key: `message/${messageID}`, item: messageTombstone(sid, messageID) })
          } else {
            const partID = p.partID as string | undefined
            if (!partID) return
            dropMergedPart(st, sid, messageID, partID)
          }
        } else if (t === "message.updated") {
          // resumed sessions may emit the user message BEFORE any session.*
          // event — in all-mode an unknown sid is optimistically treated as
          // main and VERIFIED against the session record (children announce
          // via session.created+parentID first); in manual-mode unknown
          // sids are dropped (the flag-bearing session.updated activates,
          // and backfill fills the past)
          const main = childToParent.get(sid) ?? sid
          let st = sessions.get(main)
          if (!st && mode === "all" && !preExistingRetired.has(main)) {
            const created = newSt(main)
            created.activated = true
            sessions.set(main, created)
            st = created
            // pre-existing-session gate for the no-info path: verify
            // against the session record BEFORE connecting (a retired
            // session never reaches the worker, never announces, never
            // writes the url file); a pass connects, and queued events
            // ride the normal pending replay
            if (!verifying.has(main)) {
              verifying.add(main)
              chain = chain
                .then(async () => {
                  if (created.closed) return
                  let info = await sessionInfo(created.client, main)
                  verifying.delete(main)
                  if (created.closed) return
                  if (bindingOwner(info) !== undefined && bindingOwner(info) !== main) {
                    forgetInherited(main)
                    info = withoutBinding(info)
                  }
                  const flag = shareFlag(info)
                  const hasBinding = !!(info as SessionInfo | undefined)?.metadata?.[METADATA_KEY]
                  const createdMs = (info as SessionInfo | undefined)?.time?.created
                  const isPreExisting = typeof createdMs === "number" && createdMs < bootTime
                  if (debugEvents) {
                    log(
                      `verify ${main}: created=${createdMs} boot=${bootTime} pre=${isPreExisting} flag=${flag.enabled} binding=${hasBinding} infoMissing=${!info}`,
                    )
                  }
                  if (isPreExisting && !flag.enabled && !hasBinding) {
                    preExistingRetired.add(main)
                    log(`session ${main} predates plugin start - not shared (set the share flag to share it)`)
                    remove(created)
                    return
                  }
                  if ((info as SessionInfo | undefined)?.parentID) {
                    // an UNCONFIRMED child never becomes a main share (the
                    // session-event guard's rule, for the path where the
                    // child's first message arrives before its task call):
                    // a call that names it later loads it from the host; a
                    // session no call ever names stays off the share
                    preExistingRetired.add(main)
                    remove(created)
                    return
                  }
                  queueConnectAll(created)
                })
                .catch((e) => {
                  verifying.delete(main)
                  logError("verify error", (e as Error)?.message || e)
                })
            }
          }
          if (!st || !st.activated || st.closed) return
          ingestMessageInfo(st, sid, p.info as Record<string, unknown>)
          const info = p.info as MessageInfo
          if (info?.role === "user" && info?.model) {
            const label = formatLabel(st.opts?.modelLabel ?? cfg.modelLabel, info.model)
            enqueue(st, itemFor("model", [{ id: info.model.modelID, providerID: info.model.providerID, name: label }], sid))
          }
          // an assistant message that DIED (finish:"error"), e.g. all
          // retries exhausted, surfaces as a 200 response with an errored
          // message rather than session.error. The share must still say
          // error. Works for v2-native messages too (finish lives on the
          // message itself).
          if ((info as { finish?: string; role?: string })?.finish === "error") {
            st.badSignal = true
          }
        } else if (t === "message.part.updated") {
          const st = stFor(sid)
          if (!st || !st.activated || st.closed) return
          const part = p.part as PartInfo
          if (part?.state?.status === "error") st.badSignal = true
          ingestPart(st, sid, part as Record<string, unknown>)
        } else if (t === "message.part.delta") {
          const st = stFor(sid)
          if (!st || !st.activated || st.closed) return
          ingestDelta(st, sid, p)
        } else if (t === "v2.delta") {
          const st = stFor(sid)
          if (!st || !st.activated || st.closed) return
          ingestV2Delta(st, sid, p)
        } else if (t === "session.diff") {
          const st = stFor(sid)
          if (!st || !st.activated || st.closed) return
          enqueue(st, itemFor("session_diff", normalizeV1Diff(p.diff), sid))
        } else if (t === "session.deleted") {
          // a CHILD session ending (task done, gc) must NEVER take the
          // parent's share down with it — the page keeps the subagent's
          // output; only the MAIN session's deletion unshares
          const isChild = childToParent.has(sid)
          if (isChild) {
            if (debugEvents) log("event: child session.deleted (ignored)", sid)
            const parent = sessions.get(childToParent.get(sid) ?? "")
            if (parent) {
              parent.busyKids.delete(sid)
              parent.hostBusy.delete(sid)
              // its leaving the working set is a change like any other
              schedulePublish(parent)
              scheduleFlush(parent, "child")
            }
            return
          }
          const st = sessions.get(sid)
          if (!st) return
          // the session is gone: its per-share overrides (config shares
          // section) must not outlive it
          deleteShareOverrides(sid)
          chain = chain.then(() => remove(st, true)).catch((e) => logError("remove error", (e as Error)?.message || e))
        }
      },

      // v1 request capture. The host prepares a request as: system hook,
      // parameters hook, headers hook, then it posts the request. The
      // parameters hook opens the record and the headers hook marks the
      // request with the record's nonce; the wire observer (global fetch)
      // answers with what was actually posted.
      "experimental.chat.system.transform": async (input, output) => {
        const sid = input?.sessionID
        if (!sid || !Array.isArray(output?.system)) return
        const parked = { at: Date.now(), system: output.system.slice(), model: input.model }
        const queue = v1PendingSystem.get(sid)
        if (queue) queue.push(parked)
        else v1PendingSystem.set(sid, [parked])
        touchLru(v1PendingSystem, sid)
        const pending = v1PendingSystem.get(sid) as { at: number; system: string[] }[]
        while (pending.length > V1_PENDING_MAX) pending.shift()
      },

      "chat.params": async (input, output) => {
        const sid = input?.sessionID
        if (!sid) return
        const model = input.model
        const ref = model?.providerID && model?.id ? { providerID: String(model.providerID), id: String(model.id) } : undefined
        const agent = typeof input.agent === "string" ? input.agent : undefined
        if (isUtilityAgent(agent)) {
          // the host's title or compaction request: no record, and the
          // prompt it parked must not be joined with a real request. The
          // real request's pending marker stays: a title forked between
          // that request's two hooks must not disarm it
          dropUtilityPrompt(sid, agent as string, model)
          return
        }
        const queue = v1PendingSystem.get(sid)
        touchLru(v1PendingSystem, sid)
        // a prompt parked by a request that never reached its parameters
        // hook must not be joined with this one
        const now = Date.now()
        while (queue?.length && now - queue[0].at > V1_PENDING_MAX_MS) queue.shift()
        const rec = noteRequest(sid, {
          params: {
            temperature: output?.temperature,
            topP: output?.topP,
            topK: output?.topK,
            maxOutputTokens: output?.maxOutputTokens,
            options: { ...(output?.options ?? {}) },
          },
          model: ref,
          agent,
        })
        const nonce = randomBytes(8).toString("hex")
        rec.nonce = nonce
        if (debugEvents) log(`request ${sid.slice(0, 18)}: recorded at ${rec.at}, agent ${agent ?? "-"}, model ${model?.providerID ?? "?"}/${model?.id ?? "?"}`)
        v1LastParams.set(sid, { model, message: input.message, nonce })
        const hit: V1Hit = { sid, rec, model }
        v1ByNonce.set(nonce, hit)
        // a request the observer never sees is finished from the hooks alone
        hit.timer = setTimeout(() => {
          if (v1ByNonce.delete(nonce)) v1Complete(hit, undefined)
        }, WIRE_GRACE_MS)
        if (typeof hit.timer === "object" && typeof hit.timer.unref === "function") hit.timer.unref()
      },

      "chat.headers": async (input, output) => {
        const sid = input?.sessionID
        const last = sid ? v1LastParams.get(sid) : undefined
        if (!last || !output?.headers || typeof output.headers !== "object") return
        // the same request's parameters hook: it got this very model and message
        if (last.model !== input?.model || last.message !== input?.message) return
        output.headers[WIRE_HEADER] = last.nonce
      },

      dispose: async () => {
        // stamps still waiting on their debounce are written now: the
        // process may exit inside that window
        for (const sid of [...durableTimers.keys()]) writeDurable(sid)
        detachWire()
        for (const st of sessions.values()) {
          if (st.completedTimer) {
            // a pending idle never got its delay: resolve now so the
            // final status lands even though the process is exiting
            // (the timer existing implies idle was the last signal; the
            // epoch guard is satisfied by definition — nothing newer ran)
            clearTimeout(st.completedTimer)
            st.completedTimer = null
            st.status = st.badSignal ? "error" : "completed"
            st.badSignal = false
          }
          if (st.timer) clearTimeout(st.timer)
          st.timer = null
          disarmParkedProbe(st)
          if (st.hintTimer) {
            clearInterval(st.hintTimer)
            st.hintTimer = null
          }
          for (const r of st.remotes.values()) {
            if (r.initTimer) {
              clearTimeout(r.initTimer)
              r.initTimer = null
            }
            cancelSettleDrop(r)
            if (r.idleDropTimer) {
              clearTimeout(r.idleDropTimer)
              r.idleDropTimer = null
            }
            cancelHold(r)
            if (r.unwatchTimer) {
              clearTimeout(r.unwatchTimer)
              r.unwatchTimer = null
            }
            if (r.quotaTimer) {
              clearTimeout(r.quotaTimer)
              r.quotaTimer = null
            }
            if (r.fairTimer) {
              clearTimeout(r.fairTimer)
              r.fairTimer = null
            }
          }
          const flushed = flush(st, true, "final")
          if (flushed && typeof (flushed as Promise<unknown>).then === "function") await flushed.catch(() => {})
          // let the socket acks land: the process exits right after this,
          // and a tail still in flight would die with it
          const ackDeadline = Date.now() + 3000
          while (Date.now() < ackDeadline && [...st.remotes.values()].some((r) => r.wsReady && r.pending.length)) {
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
          // dispose with a mid-handshake socket, or a tail nobody acked:
          // the deferred pending would die with the process - land it
          // over HTTP instead (a duplicate upsert is cheap; a lost final
          // status is not)
          for (const r of st.remotes.values()) {
            // a parked engine stays parked: the HTTP fallback is for a
            // dying process, not a way around the pause gate
            if (st.paused) break
            if (r.shareId && r.pending.length && !(r.wsReady && !r.pending.some((f) => f.sent))) {
              if (!r.wsReady) await flushViaHttp(st, r).catch(() => {})
            }
          }
          // resolve any pending debounced spool rewrite before exit: the
          // queue lines are already on disk (appends are sync), but the
          // meta's ackedRev and the compacted queue should be final
          for (const r of st.remotes.values()) {
            if (r.spoolSaveTimer) {
              clearTimeout(r.spoolSaveTimer)
              r.spoolSaveTimer = null
              spoolSave(st, r)
            }
          }
          if (st.metaTimer) clearTimeout(st.metaTimer)
          st.metaTimer = null
          await writeBinding(st).catch(() => {})
        }
        // URL-at-exit barrier: a very short `opencode run` can exit before
        // the create handshake finishes, and CI reads the urlFile the
        // moment the process ends. Bounded 5s wait for every share that is
        // mid-handshake or not yet announced (a dead worker costs exactly
        // the cap; a healthy one is instant).
        const barrierStart = Date.now()
        while (Date.now() - barrierStart < 5000) {
          let pendingAnnounce = false
          for (const st of sessions.values()) {
            for (const r of st.remotes.values()) {
              if (r.authBlocked || r.collided) continue
              if ((r.shareId && !r.announced) || (!r.shareId && (r.ws || r.connecting))) pendingAnnounce = true
            }
          }
          if (!pendingAnnounce) break
          await new Promise((res) => setTimeout(res, 100))
        }
        for (const st of sessions.values()) {
          for (const r of st.remotes.values()) {
            try {
              r.ws?.close()
            } catch {}
          }
          clearSyncState(st)
        }
      },
    },
  }
}

