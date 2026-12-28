// openshare-server — the portable Open(code)Share backend.
//
// One Bun process, one SQLite file, native WebSockets: the SAME protocol
// as share-worker/worker.js (routes, frames, policy vars, auth model) so
// the same plugin and the same test suites run against either backend.
// worker.js stays the reference implementation; the ~pure helpers here
// mirror it deliberately (a shared module would force a re-verification
// of the production worker's bundling — parity via the identical suite
// is the stronger, lower-friction guarantee).
//
// Protocol parity (see share-worker/worker.js header for the contract):
//   HTTP: POST /api/share/<hex> (create), /api/share/:id/sync|/auth,
//         GET /api/share/:id/data, DELETE /api/share/:id, /health,
//         /branding, /api/enroll, /api/me*, /api/token*, /api/admin/*
//   WS:   /api/share/:id/ws?role=plugin (plugin: init create/attach, sync, delete;
//         the socket is the plugin's presence), /api/share/:id/ws (viewer: frame pushes)
//
// Env: PORT (8787), CREATE_TOKEN (root admin + legacy creates — REQUIRED
// for admin), AUTH_MODE (private|public), MAX_TTL_DAYS, policy vars
// (SOCKET_POLICY/TURN_GRACE_MS/IDLE_DROP_MS/FINALIZE_AFTER_MS/
// DEBOUNCE_MIN_MS/DEBOUNCE_MAX_MS/COMPLETED_DELAY_MAX_MS), DEFAULT_*
// token limits, OPENSHARE_DB (sqlite path, default ./openshare.db),
// VIEWER_DIR (static viewer, default ../share-viewer/dist), BRAND_*.
//
// Run: bun server.ts   |   Docker: oven/bun (see Dockerfile)

import { Database } from "bun:sqlite"
import { existsSync, readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"

const here = dirname(fileURLToPath(import.meta.url))

// --- env -------------------------------------------------------------------
const PORT = Number(process.env.PORT ?? 8787)
const CREATE_TOKEN = process.env.CREATE_TOKEN ?? ""
const MAX_TTL_DAYS = Number(process.env.MAX_TTL_DAYS ?? 90)
const DB_PATH = process.env.OPENSHARE_DB ?? join(here, "openshare.db")
const VIEWER_DIR = process.env.VIEWER_DIR ?? join(here, "..", "share-viewer", "dist")

function authMode(): "public" | "private" {
  return String(process.env.AUTH_MODE ?? "private").toLowerCase() === "public" ? "public" : "private"
}

// exact source the server runs from, read from the files it ships with:
// the package manifest (stamped by the release kit at every release) is
// the source of truth; no git at runtime
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8")).version ?? "unknown"
  } catch {
    return "unknown"
  }
})()

function resolvePolicy() {
  let mode = String(process.env.SOCKET_POLICY ?? "auto").toLowerCase()
  if (mode !== "persistent" && mode !== "turn") mode = "auto"
  if (mode === "auto") {
    // a self-hosted single process has no hibernation: sockets cost real
    // fds, so the sane default here is turn-scoped (unlike Cloudflare)
    mode = "turn"
  }
  const num = (v: unknown, d: number) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  const min = num(process.env.DEBOUNCE_MIN_MS, 1000)
  return {
    mode: mode as "persistent" | "turn",
    turnGraceMs: num(process.env.TURN_GRACE_MS, 120000),
    idleDropMs: num(process.env.IDLE_DROP_MS, 600000),
    finalizeAfterMs: num(process.env.FINALIZE_AFTER_MS, 300000),
    debounceMinMs: min,
    debounceMaxMs: Math.max(num(process.env.DEBOUNCE_MAX_MS, 3600000), min),
    completedDelayMaxMs: num(process.env.COMPLETED_DELAY_MAX_MS, 60000),
  }
}

/** TTL is HOURS-native (worker parity): legacy days-shaped inputs
 * convert x24; floor one hour; caps via MAX_TTL_HOURS or legacy
 * MAX_TTL_DAYS. tokenMax arrives in HOURS when unit!=="days". */
function clampTtlHours(hours: unknown, tokenMax = 0, unit: "hours" | "days" = "hours"): number {
  let max = Number(process.env.MAX_TTL_HOURS || 0) || Math.floor(Number(process.env.MAX_TTL_DAYS || 90) * 24)
  if (!Number.isFinite(max) || max < 1) max = 90 * 24
  if (tokenMax > 0) max = Math.min(max, unit === "days" ? Math.floor(tokenMax * 24) : tokenMax)
  const h = Math.floor(Number(hours))
  if (!Number.isFinite(h) || h <= 0) return max
  return Math.max(1, Math.min(h, max))
}

function ttlHoursFrom(body: Record<string, unknown>): number | undefined {
  const h = Number(body?.ttlHours)
  if (Number.isFinite(h) && h > 0) return Math.floor(h)
  const d = Number(body?.ttlDays)
  if (Number.isFinite(d) && d > 0) return Math.floor(d * 24)
  return undefined
}

// --- pure helpers (mirror worker.js) ---------------------------------------
const encoder = new TextEncoder()

function randomId(): string {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")
}

async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", encoder.encode(s))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("")
}

async function pbkdf2(value: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(value), "PBKDF2", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations: 10000 }, key, 256)
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("")
}

const STATUSES = new Set(["live", "completed", "error", "interrupted"])

/** Session summary for the private meta surface (title/agent/parent/
 *  model), shared by the write-time stamp and the one-time backfill. */
function summaryFromSession(it: Record<string, any>): Record<string, unknown> {
  const d = it.data ?? {}
  return {
    title: typeof d.title === "string" ? d.title.slice(0, 200) : "",
    agent: typeof d.agent === "string" ? d.agent : "",
    parentID: typeof d.parentID === "string" ? d.parentID : null,
    model: d.model && typeof d.model === "object" ? String(d.model.id ?? "") : "",
    version: typeof d.version === "string" ? d.version : "",
    updated: Date.now(),
  }
}

/** Whether a stored item and an incoming one are the same write. A
 * session item's time.updated moves on every host metadata write, so it
 * is not part of the test (worker parity). */
function sameItemJson(a: string, b: string): boolean {
  if (a === b) return true
  const strip = (it: any) => (it?.type === "session" && it.data?.time ? { ...it, data: { ...it.data, time: { ...it.data.time, updated: undefined } } } : it)
  return JSON.stringify(strip(JSON.parse(a))) === JSON.stringify(strip(JSON.parse(b)))
}

function itemKey(item: unknown): string | undefined {
  if (!item || typeof item !== "object") return
  const t = (item as Record<string, unknown>).type
  const d = (item as Record<string, unknown>).data as Record<string, unknown> | undefined
  if (t === "session") return "session/" + (d?.id ?? "")
  if (t === "session_diff") return "session_diff/" + ((item as Record<string, unknown>).sessionID ?? d?.sessionID ?? "")
  if (t === "message") return "message/" + (d?.id ?? "")
  if (t === "part") return "part/" + (d?.messageID ?? "") + "/" + (d?.id ?? "")
  if (t === "model") return "model/" + ((item as Record<string, unknown>).sessionID ?? d?.sessionID ?? "")
  if (t === "prefs") return "prefs"
  // request capture items, versioned per session by content hash
  if (t === "system_prompt" || t === "tools") return t + "/" + ((item as Record<string, unknown>).sessionID ?? d?.sessionID ?? "") + "/" + (d?.id ?? "")
  return
}

// Machine paths never leave absolute: tool paths and patch headers are
// rewritten against the session's working folder (inside -> relative,
// inside the sharer's home -> "~/...", anything else stays absolute). Same
// transform as the worker's wireItems.
const PATH_TOOLS = new Set(["read", "write", "edit", "patch", "glob", "grep", "list"])
const normPath = (s: string) => String(s).replace(/\\/g, "/").replace(/\/+$/, "")
function wirePath(value: unknown, dir?: string, home?: string): unknown {
  if (typeof value !== "string" || !value) return value
  const v = normPath(value)
  if (dir) {
    if (v === dir) return "."
    if (v.startsWith(dir + "/")) return v.slice(dir.length + 1)
  }
  if (home) {
    if (v === home) return "~"
    if (v.startsWith(home + "/")) return "~/" + v.slice(home.length + 1)
  }
  return value
}
function wirePatch(patch: string, dir?: string, home?: string): string {
  return patch
    .split("\n")
    .map((line) => {
      if (!(line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git "))) return line
      let out = line
      if (dir) out = out.split(dir + "/").join("").split(dir.replace(/\//g, "\\") + "\\").join("")
      if (home) out = out.split(home + "/").join("~/").split(home.replace(/\//g, "\\") + "\\").join("~\\")
      return out.replace(/([ab]\/)\/+/, "$1")
    })
    .join("\n")
}
// Free text (the system prompt): every occurrence of the working folder or
// the home directory is rewritten in place, in either slash form -
// "…/folder/file" -> "file", a bare folder -> ".".
function wireText(text: string, dir?: string, home?: string): string {
  let out = text
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // a path matches only at a name boundary (/a/b/project must leave
  // /a/b/projects alone); a following separator goes with the folder
  const rewrite = (path: string, bare: string, withSep: string) => {
    const pattern = esc(path.replace(/[/\\]+$/, ""))
    out = out.replace(new RegExp(pattern + "[/\\\\]", "g"), withSep)
    out = out.replace(new RegExp(pattern + "(?![\\p{L}\\p{N}._~-])", "gu"), bare)
  }
  if (dir) {
    rewrite(dir, ".", "")
    rewrite(dir.replace(/\//g, "\\"), ".", "")
  }
  if (home) {
    rewrite(home, "~", "~/")
    rewrite(home.replace(/\//g, "\\"), "~", "~\\")
  }
  return out
}
function wireItems(items: unknown[], facts?: Record<string, unknown>): unknown[] {
  const dirs = new Map<string, string>()
  for (const it of items) {
    const item = it as { type?: string; data?: { id?: string; directory?: string } }
    if (item?.type === "session" && item.data?.id && typeof item.data.directory === "string") {
      dirs.set(item.data.id, normPath(item.data.directory))
    }
  }
  // private facts arrive per session (meta.private = { sid: {directory, home} });
  // a flat object (older callers) still works, and a session without its
  // own entry (a child) shares the first one's folder
  const entries = facts && typeof facts === "object" ? Object.values(facts).filter((f) => f && typeof f === "object") : []
  const flat = facts?.directory || facts?.home ? facts : undefined
  const factsFor = (sid?: string): Record<string, unknown> | undefined => {
    const own = sid ? (facts as Record<string, Record<string, unknown>> | undefined)?.[sid] : undefined
    return own && typeof own === "object" ? own : (flat ?? entries[0]) as Record<string, unknown> | undefined
  }
  // home: the plugin's private stamp when present, else DERIVE it from the
  // working folder so pre-stamp shares still mask the user directory
  const homeOf = (dir: string | undefined, fact?: Record<string, unknown>) => {
    if (typeof fact?.home === "string") return normPath(fact.home)
    const probe = dir ?? [...dirs.values()][0]
    if (!probe) return undefined
    const m = /^([A-Za-z]:\/Users\/[^/]+|\/home\/[^/]+|\/Users\/[^/]+)/.exec(probe)
    return m ? m[1] : undefined
  }
  return items.map((it) => {
    const sid = (it as { sessionID?: string })?.sessionID ?? (it as { data?: { sessionID?: string } })?.data?.sessionID
    const fact = factsFor(sid)
    const dir = dirs.get(sid ?? "") ?? (typeof fact?.directory === "string" ? normPath(fact.directory) : undefined)
    const home = homeOf(dir, fact)
    const prompt = it as { type?: string; sessionID?: string; data?: { text?: string } }
    if (prompt?.type === "system_prompt" && prompt.data && typeof prompt.data.text === "string") {
      const text = wireText(prompt.data.text, dir, home)
      return text === prompt.data.text ? it : { ...prompt, data: { ...prompt.data, text } }
    }
    if (prompt?.type === "tools" && Array.isArray(prompt.data?.tools)) {
      const source = prompt.data.tools as Array<{ description?: unknown }>
      const tools = source.map((t) => (typeof t?.description === "string" ? { ...t, description: wireText(t.description, dir, home) } : t))
      return tools.every((t, i) => t === source[i]) ? it : { ...prompt, data: { ...prompt.data, tools } }
    }
    const item = it as { type?: string; sessionID?: string; data?: any }
    if (item?.type !== "message" || !item.data) return it
    const content = item.data.content
    if (!Array.isArray(content)) return it
    let changed = false
    const next = content.map((part: any) => {
      if (!part || part.type !== "tool" || !PATH_TOOLS.has(part.name)) return part
      const state = part.state
      if (!state) return part
      let input = state.input
      let meta = state.metadata
      if (input && (typeof input.path === "string" || typeof input.filePath === "string")) {
        const path = wirePath(input.path, dir, home)
        const filePath = wirePath(input.filePath, dir, home)
        if (path !== input.path || filePath !== input.filePath) {
          input = { ...input, ...(path !== input.path ? { path } : {}), ...(filePath !== input.filePath ? { filePath } : {}) }
          changed = true
        }
      }
      if (meta) {
        const patches: any[] = []
        if (meta.filediff && typeof meta.filediff === "object") patches.push(meta.filediff)
        if (Array.isArray(meta.files)) for (const f of meta.files) if (f && typeof f === "object") patches.push(f)
        let nextMeta: any
        for (const target of patches) {
          if (typeof target.patch !== "string" || !target.patch) continue
          const rewritten = wirePatch(target.patch, dir, home)
          if (rewritten === target.patch) continue
          nextMeta ??= { ...meta }
          if (target === meta.filediff) nextMeta.filediff = { ...target, patch: rewritten }
          else nextMeta.files = meta.files.map((f: any) => (f === target ? { ...f, patch: rewritten } : f))
          changed = true
        }
        if (nextMeta) meta = nextMeta
      }
      if (!changed) return part
      return {
        ...part,
        state: { ...state, ...(input !== state.input ? { input } : {}), ...(meta !== state.metadata ? { metadata: meta } : {}) },
      }
    })
    if (!changed) return it
    return { ...item, data: { ...item.data, content: next } }
  })
}

/** a share's private facts per session: { sid: {directory, home} } */
function privateFacts(share: { private?: string }): Record<string, unknown> {
  try {
    const parsed = JSON.parse(share.private || "{}") as Record<string, unknown>
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

function redactItems(items: unknown[], facts?: Record<string, unknown>): unknown[] {
  return wireItems(items, facts).map((it) => {
    const item = it as { type?: string; data?: Record<string, unknown> }
    if (item?.type !== "session" || !item.data) return it
    const d = item.data
    if (!d.metadata && d.directory === undefined && d.worktree === undefined) return it
    // session metadata carries the share binding (incl. the write secret);
    // directory/worktree are private machine facts (older shares stored them
    // inline - newer ones only send pmeta, to gated readers). Scrub at read
    // so no existing share keeps leaking the sharer's filesystem layout.
    const { metadata, directory, worktree, ...rest } = d
    return { ...it, data: rest }
  })
}

// --- storage ---------------------------------------------------------------
const db = new Database(DB_PATH)
db.exec("PRAGMA journal_mode = WAL")
db.exec(`CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY, secret TEXT NOT NULL, sessionID TEXT NOT NULL,
  ttlDays INTEGER NOT NULL, ttlHours INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastActive INTEGER NOT NULL,
  pluginSeen INTEGER NOT NULL, rev INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'live',
  ownerId TEXT, frozen INTEGER NOT NULL DEFAULT 0, auth TEXT, tokens TEXT NOT NULL DEFAULT '[]',
  attempts TEXT NOT NULL DEFAULT '{}', finalizeAt INTEGER, custom TEXT NOT NULL DEFAULT '{}', summaries TEXT NOT NULL DEFAULT '{}', lastViewerAt INTEGER NOT NULL DEFAULT 0,
  title TEXT, paused INTEGER NOT NULL DEFAULT 0, pruned INTEGER NOT NULL DEFAULT 0, dropped TEXT NOT NULL DEFAULT '[]', busy TEXT)`)
db.exec(`CREATE TABLE IF NOT EXISTS items (shareId TEXT NOT NULL, key TEXT NOT NULL, item TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0, del INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (shareId, key))`)
// pre-existing databases: add the delta-tracking columns (rev stamps +
// delete markers for the /data `since` handshake)
try { db.exec("ALTER TABLE items ADD COLUMN rev INTEGER NOT NULL DEFAULT 0") } catch {}
try { db.exec("ALTER TABLE items ADD COLUMN del INTEGER NOT NULL DEFAULT 0") } catch {}
// per-session message index (worker `idx:<sessionID>` parity): the
// ordered id list a paged read walks, with each message's size so a page
// is sized without loading it
db.exec(`CREATE TABLE IF NOT EXISTS msg_index (shareId TEXT NOT NULL, sessionID TEXT NOT NULL, msgId TEXT NOT NULL, created INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT '', tools INTEGER NOT NULL DEFAULT 0, preview TEXT NOT NULL DEFAULT '', tasks TEXT NOT NULL DEFAULT '', usage TEXT NOT NULL DEFAULT '', PRIMARY KEY (shareId, sessionID, msgId))`)
try { db.exec("CREATE INDEX IF NOT EXISTS msg_index_order ON msg_index (shareId, sessionID, created)") } catch {}
try { db.exec("ALTER TABLE msg_index ADD COLUMN preview TEXT NOT NULL DEFAULT ''") } catch {}
try { db.exec("ALTER TABLE msg_index ADD COLUMN tasks TEXT NOT NULL DEFAULT ''") } catch {}
try { db.exec("ALTER TABLE msg_index ADD COLUMN usage TEXT NOT NULL DEFAULT ''") } catch {}
// which shares had their message index (re)built from the item rows, and
// under which index shape: an absent row means "never built" (a share
// older than the index), so the first read rebuilds; an older shape (a
// column that did not exist yet) rebuilds once too; an empty session alone
// never re-triggers it
db.exec(`CREATE TABLE IF NOT EXISTS msg_index_meta (shareId TEXT PRIMARY KEY NOT NULL, builtAt INTEGER NOT NULL DEFAULT 0, schema INTEGER NOT NULL DEFAULT 0)`)
try { db.exec("ALTER TABLE msg_index_meta ADD COLUMN schema INTEGER NOT NULL DEFAULT 0") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN custom TEXT NOT NULL DEFAULT '{}'") } catch {}
db.exec(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, label TEXT NOT NULL, createdAt INTEGER NOT NULL, frozen INTEGER NOT NULL DEFAULT 0, settings TEXT NOT NULL DEFAULT '{}', createdByCode TEXT)`)
db.exec(`CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, userId TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', limits TEXT NOT NULL DEFAULT '{}', createdAt INTEGER NOT NULL, lastUsedAt INTEGER NOT NULL DEFAULT 0, revokedAt INTEGER NOT NULL DEFAULT 0, expiresAt INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'full', sets TEXT NOT NULL DEFAULT '{}', createdBy TEXT NOT NULL DEFAULT 'admin')`)
db.exec(`CREATE TABLE IF NOT EXISTS codes (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, activationsLeft INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0)`)
db.exec(`CREATE TABLE IF NOT EXISTS rate (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, resetAt INTEGER NOT NULL)`)
db.exec(`CREATE TABLE IF NOT EXISTS dcreates (k TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
// payloads moved out of oversized messages (worker parity): one row per
// payload, located by content hash; never page items, never broadcast
db.exec(`CREATE TABLE IF NOT EXISTS attachments (shareId TEXT NOT NULL, hash TEXT NOT NULL, mime TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', bytes INTEGER NOT NULL DEFAULT 0, written INTEGER NOT NULL, data TEXT NOT NULL, packed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (shareId, hash))`)
// the 2a columns are ALTERed after ALL creates: an ALTER before its
// CREATE is swallowed on a fresh DB, leaving the column missing.
try { db.exec("ALTER TABLE shares ADD COLUMN creatorTokenId TEXT") } catch {}
try { db.exec("ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'full'") } catch {}
try { db.exec("ALTER TABLE users ADD COLUMN createdByCode TEXT") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN ttlHours INTEGER NOT NULL DEFAULT 0") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN private TEXT NOT NULL DEFAULT '{}'") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN summaries TEXT NOT NULL DEFAULT '{}'") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN lastViewerAt INTEGER NOT NULL DEFAULT 0") } catch {}
try { db.exec("ALTER TABLE tokens ADD COLUMN createdBy TEXT NOT NULL DEFAULT 'admin'") } catch {}
// legacy rows: backfill hours from days once (idempotent: only where 0)
try { db.exec("UPDATE shares SET ttlHours = ttlDays * 24 WHERE ttlHours = 0") } catch {}
try { db.exec("ALTER TABLE tokens ADD COLUMN sets TEXT NOT NULL DEFAULT '{}'") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN title TEXT") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN paused INTEGER NOT NULL DEFAULT 0") } catch {}
try { db.exec("ALTER TABLE attachments ADD COLUMN packed INTEGER NOT NULL DEFAULT 0") } catch {}
// the external-session prune's marker and its remembered sessions (2026-12-08)
try { db.exec("ALTER TABLE shares ADD COLUMN pruned INTEGER NOT NULL DEFAULT 0") } catch {}
try { db.exec("ALTER TABLE shares ADD COLUMN dropped TEXT NOT NULL DEFAULT '[]'") } catch {}
// the share's working set: which sessions the plugin's host reports working (worker parity)
try { db.exec("ALTER TABLE shares ADD COLUMN busy TEXT") } catch {}

type ShareRow = {
  id: string; secret: string; sessionID: string; ttlDays: number; ttlHours?: number; private?: string; createdAt: number; lastActive: number
  pluginSeen: number; rev: number; status: string; ownerId: string | null; frozen: number
  auth: string | null; tokens: string; attempts: string; finalizeAt: number | null; custom: string
  summaries?: string; lastViewerAt?: number; title?: string | null; paused?: number
  pruned?: number; dropped?: string; busy?: string | null
}

const q = {
  share: (id: string) => db.query<ShareRow, string>("SELECT * FROM shares WHERE id = ?").get(id),
}

/** Effective TTL in HOURS: new rows carry ttlHours; legacy rows were
 * backfilled, but resolve defensively anyway. */
function ttlHoursOf(row: ShareRow): number {
  if (row.ttlHours && row.ttlHours > 0) return row.ttlHours
  return Math.floor((row.ttlDays || 90) * 24)
}

// --- identity ----------------------------------------------------------------

type TokenRow = { id: string; hash: string; userId: string; label: string; limits: string; createdAt: number; lastUsedAt: number; revokedAt: number; expiresAt: number; kind?: string; sets?: string }

function defaultLimits() {
  const num = (v: unknown) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0 }
  return {
    maxLiveShares: num(process.env.DEFAULT_MAX_LIVE_SHARES),
    maxTtlHours: num(process.env.DEFAULT_MAX_TTL_HOURS) || Math.floor(num(process.env.DEFAULT_MAX_TTL_DAYS) * 24),
    dailyCreates: num(process.env.DEFAULT_DAILY_CREATES),
  }
}

function normLimits(input: unknown) {
  const d = defaultLimits()
  if (!input || typeof input !== "object") return d
  const one = (v: unknown, def: number) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? n : def }
  const i = input as Record<string, unknown>
  return { maxLiveShares: one(i.maxLiveShares, d.maxLiveShares), maxTtlHours: one(i.maxTtlHours, one(i.maxTtlDays, 0) ? Math.floor(one(i.maxTtlDays, 0) * 24) : d.maxTtlHours), dailyCreates: one(i.dailyCreates, d.dailyCreates) }
}

/** Public servers may accept onboarding without a code only when
 * explicitly enabled (default OFF - worker parity). */
function codelessOnboarding(): boolean {
  return /^(1|true|yes|on)$/i.test(String(process.env.CODELESS_ONBOARDING ?? "").trim())
}

async function checkToken(token: string): Promise<{ kind: "none" | "root" } | { kind: "user"; token: TokenRow; userId: string }> {
  if (!token) return { kind: "none" }
  if (CREATE_TOKEN && token === CREATE_TOKEN) return { kind: "root" }
  const row = db.query<TokenRow, string>("SELECT * FROM tokens WHERE hash = ?").get(await sha256hex(token))
  if (!row || row.revokedAt || (row.expiresAt && row.expiresAt < Date.now())) return { kind: "none" }
  const user = db.query("SELECT * FROM users WHERE id = ?").get(row.userId) as { frozen: number } | undefined
  if (!user || user.frozen) return { kind: "none" }
  if (Date.now() - row.lastUsedAt > 60000) db.query("UPDATE tokens SET lastUsedAt = ? WHERE id = ?").run(Date.now(), row.id)
  // tokenKind (full|scoped) rides every identity: the write gate lets a
  // SCOPED token touch only the shares it created (worker parity)
  return { kind: "user", token: row, userId: row.userId, tokenId: row.id, tokenKind: row.kind === "scoped" ? "scoped" : "full", sets: JSON.parse(row.sets || "{}") as Record<string, TokenSet> }
}

async function createCheck(token: string, set: unknown = undefined): Promise<{ ok: true; userId?: string; ttlMaxHours?: number; defaultTtlHours?: number } | { ok: false; error: string; httpStatus: number }> {
  const chk = await checkToken(token)
  if (chk.kind === "root") return { ok: true }
  if (chk.kind === "none") {
    if (authMode() === "public") {
      // anonymous ownerless create: under a GLOBAL hourly cap — every
      // create costs storage + sweeper work, and per-anything limits are
      // dodgeable on this backend (XFF is client-controlled without a
      // trusted proxy)
      const now = Date.now()
      const g = db.query("SELECT * FROM rate WHERE ip = 'anon-creates'").get() as { n: number; resetAt: number } | undefined
      if (!g || g.resetAt < now) db.query("INSERT INTO rate (ip, n, resetAt) VALUES ('anon-creates', 1, ?) ON CONFLICT(ip) DO UPDATE SET n = 1, resetAt = ?").run(now + 3600000, now + 3600000)
      else if (g.n >= 100) return { ok: false, error: "too many anonymous creates, try later", httpStatus: 429 }
      else db.query("UPDATE rate SET n = n + 1 WHERE ip = 'anon-creates'").run()
      return { ok: true } // anonymous ownerless
    }
    return { ok: false, error: "token required", httpStatus: 401 }
  }
  const limits = JSON.parse(chk.token.limits) as { maxLiveShares: number; maxTtlDays: number; maxTtlHours?: number; dailyCreates: number }
  if (limits.maxLiveShares > 0) {
    // SCOPED tokens count only their own shares (worker parity).
    // params bind on .get() — db.query(sql, params) silently ignores
    // them in bun:sqlite and the count reads as undefined (cap never fired)
    const scoped = chk.token.kind === "scoped"
    const n = (scoped
      ? db.query("SELECT COUNT(*) c FROM shares WHERE ownerId = ? AND creatorTokenId = ?").get(chk.userId, chk.token.id)
      : db.query("SELECT COUNT(*) c FROM shares WHERE ownerId = ?").get(chk.userId)) as { c: number } | undefined
    if ((n?.c ?? 0) >= limits.maxLiveShares) return { ok: false, error: "max shares reached", httpStatus: 403 }
  }
  if (limits.dailyCreates > 0) {
    const k = `${chk.token.id}:${new Date().toISOString().slice(0, 10)}`
    const row = db.query("SELECT n FROM dcreates WHERE k = ?").get(k) as { n: number } | undefined
    if ((row?.n ?? 0) >= limits.dailyCreates) return { ok: false, error: "daily create limit reached", httpStatus: 429 }
    db.query("INSERT INTO dcreates (k, n) VALUES (?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1").run(k)
  }
  const u = db.query("SELECT settings FROM users WHERE id = ?").get(chk.userId) as { settings: string } | undefined
  const settingsDoc = JSON.parse(u?.settings ?? "{}") as { defaultTtlHours?: number; defaultTtlDays?: number }
  const defaultTtlHours = (Number(settingsDoc.defaultTtlHours) || 0) || Math.floor((Number(settingsDoc.defaultTtlDays) || 0) * 24)
  // B4: Class A of the requested (or default) set - applied at create,
  // never transported (worker parity)
  const setA = resolveSet(chk.sets, set).classA
  return { ok: true, userId: chk.userId, tokenId: chk.token.id, tokenKind: chk.token.kind === "scoped" ? "scoped" : "full", ttlMaxHours: (limits.maxTtlHours || 0) || Math.floor((limits.maxTtlDays || 0) * 24), defaultTtlHours, ...(Object.keys(setA).length ? { setA } : {}) }
}

async function mint(userId: string, label: string, limits: unknown, kind: "full" | "scoped" = "full", opts: { createdBy?: string; expiresAt?: number } = {}): Promise<{ value: string; id: string; kind: string }> {
  const value = "osk_" + randomId() + randomId()
  const hash = await sha256hex(value)
  const id = "t_" + randomId().slice(0, 10)
  const createdBy = String(opts.createdBy ?? "admin").slice(0, 24)
  const expiresAt = Number.isFinite(opts.expiresAt) && (opts.expiresAt as number) > Date.now() ? Math.floor(opts.expiresAt as number) : 0
  db.query("INSERT INTO tokens (id, hash, userId, label, limits, createdAt, kind, createdBy, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, hash, userId, String(label ?? "").slice(0, 64), JSON.stringify(normLimits(limits)), Date.now(), kind, createdBy, expiresAt)
  return { value, id, kind }
}

/** Token expiry from body: expiresInMinutes | expiresInHours |
 *  expiresInDays (days x24h, hours x60m; floor one minute - short-lived
 *  CI credentials). undefined = no field sent, 0 = explicit clear. */
function normExpiry(body: Record<string, unknown>): number | undefined {
  if (!(body.expiresInMinutes || body.expiresInHours || body.expiresInDays)) {
    if (body.expiresInMinutes === 0 || body.expiresInHours === 0 || body.expiresInDays === 0) return 0
    return undefined
  }
  const m = Math.floor(Number(body.expiresInMinutes))
  const h = Math.floor(Number(body.expiresInHours))
  const d = Math.floor(Number(body.expiresInDays))
  const minutes = Number.isFinite(m) && m > 0 ? m : Number.isFinite(h) && h > 0 ? h * 60 : Number.isFinite(d) && d > 0 ? d * 1440 : 0
  return Date.now() + Math.max(1, minutes) * 60000
}

// --- share ops -----------------------------------------------------------------

function makeAuth(login: string, password: string) {
  return pbkdf2(login, "").then(async () => {
    const salt = randomId() + randomId()
    const [loginHash, passHash] = await Promise.all([pbkdf2(login, salt), pbkdf2(password, salt)])
    return JSON.stringify({ salt, loginHash, passHash })
  })
}

/** Create a share. `id` is the plugin's own mint on the socket path
 * (worker parity): a taken id is refused, never re-initialized over
 * stored items. Returns null when the id exists. */
async function createShare(sessionID: string, ttlHours: number, ownerId: string | null, authLogin: string, authPassword: string, custom: Record<string, string> = {}, creatorTokenId: string | null = null, title = "", paused = false, id: string = randomId()): Promise<{ id: string; secret: string } | null> {
  if (q.share(id)) return null
  const secret = randomId() + randomId()
  // hash BEFORE the insert: a viewer logging in the instant the create
  // returns must not race the credentials (worker parity - the DO awaits
  // makeAuth too). The gate is live the moment id+secret are handed out.
  const auth = authLogin && authPassword ? await makeAuth(authLogin, authPassword) : null
  db.query("INSERT INTO shares (id, secret, sessionID, ttlDays, ttlHours, createdAt, lastActive, pluginSeen, rev, status, ownerId, auth, attempts, tokens, custom, creatorTokenId, title, paused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'live', ?, ?, ?, '[]', ?, ?, ?, ?)")
    .run(id, secret, sessionID, Math.ceil(ttlHours / 24), ttlHours, Date.now(), Date.now(), Date.now(), ownerId, auth, JSON.stringify({ ips: {}, total: 0, lockUntil: 0 }), JSON.stringify(custom), creatorTokenId, title ? title.slice(0, 300) : null, paused ? 1 : 0)
  return { id, secret }
}


// free-form labels from the plugin create frame (B5): same caps as the
// worker (20 keys, 64-char names, 500-char values)
function normCustom(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== "object") return out
  let c = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (c >= 20) break
    if (typeof k === "string" && typeof v === "string" && k.length <= 64 && v.length <= 500) {
      out[k] = v
      c++
    }
  }
  return out
}

/** Named config sets on a token (B4, worker parity): Class A fields
 * (authLogin/authPassword/ttlHours) apply at create and never travel to a
 * client; Class B (modelLabel/shareMode) are fetchable suggestions. */
type TokenSet = { authLogin?: string; authPassword?: string; ttlHours?: number; modelLabel?: string; shareMode?: string }

function normSets(input: unknown): Record<string, TokenSet> {
  const out: Record<string, TokenSet> = {}
  if (!input || typeof input !== "object" || Array.isArray(input)) return out
  let n = 0
  for (const [name, raw] of Object.entries(input as Record<string, unknown>)) {
    if (n >= 10) break
    if (typeof name !== "string" || name.length > 32 || !/^[a-zA-Z0-9_-]+$/.test(name)) continue
    if (!raw || typeof raw !== "object") continue
    const r = raw as Record<string, unknown>
    const set: TokenSet = {}
    for (const k of ["authLogin", "authPassword"] as const) {
      if (typeof r[k] === "string" && (r[k] as string).length <= 128) set[k] = r[k] as string
    }
    const ttlH = Math.floor(Number(r.ttlHours))
    if (Number.isFinite(ttlH) && ttlH > 0 && ttlH <= 87600) set.ttlHours = ttlH
    else {
      const ttl = Math.floor(Number(r.ttlDays))
      if (Number.isFinite(ttl) && ttl > 0 && ttl <= 3650) set.ttlHours = ttl * 24
    }
    if (typeof r.modelLabel === "string" && r.modelLabel.length <= 64) set.modelLabel = r.modelLabel
    if (r.shareMode === "all" || r.shareMode === "manual") set.shareMode = r.shareMode
    if (Object.keys(set).length) { out[name] = set; n++ }
  }
  return out
}

function resolveSet(sets: Record<string, TokenSet> | undefined, wanted: unknown): { classA: Partial<TokenSet>; classB: Partial<TokenSet> } {
  const names = Object.keys(sets ?? {})
  if (!names.length) return { classA: {}, classB: {} }
  const name = typeof wanted === "string" && sets?.[wanted] ? wanted : names[0]
  const set = sets?.[name] ?? {}
  const classA: Partial<TokenSet> = {}
  if (set.authLogin !== undefined) classA.authLogin = set.authLogin
  if (set.authPassword !== undefined) classA.authPassword = set.authPassword
  if (set.ttlHours !== undefined) classA.ttlHours = set.ttlHours
  const classB: Partial<TokenSet> = {}
  if (set.modelLabel !== undefined) classB.modelLabel = set.modelLabel
  if (set.shareMode !== undefined) classB.shareMode = set.shareMode
  return { classA, classB }
}

function setsPublicView(sets: Record<string, TokenSet> | undefined): Record<string, Partial<TokenSet>> {
  const out: Record<string, Partial<TokenSet>> = {}
  for (const [name, set] of Object.entries(sets ?? {})) {
    const view: Partial<TokenSet> = {}
    if (set.modelLabel !== undefined) view.modelLabel = set.modelLabel
    if (set.shareMode !== undefined) view.shareMode = set.shareMode
    if (Object.keys(view).length) out[name] = view
  }
  return out
}

/** Write gate parity: owner token (ownerId resolved server-side), root, or
 * the per-share secret — while the owner is in good standing. */
function writeGate(share: ShareRow, body: { secret?: string; ownerId?: string | null; root?: boolean; tokenId?: string | null; tokenKind?: string | null; viaSocket?: boolean }): "" | "forbidden" | "frozen" {
  if (body.root === true) return ""
  // an attached plugin socket passed this gate at its handshake (worker parity)
  if (body.viaSocket) return share.frozen ? "frozen" : ""
  if (body.secret && body.secret === share.secret) return share.frozen ? "frozen" : ""
  if (body.ownerId && share.ownerId && body.ownerId === share.ownerId) {
    if (share.frozen) return "frozen"
    // SCOPED tokens reach only the shares they created (worker parity)
    if (body.tokenKind === "scoped") return body.tokenId && body.tokenId === share.creatorTokenId ? "" : "forbidden"
    return ""
  }
  return "forbidden"
}

type Frame = { op?: string; items?: unknown[]; status?: string; [k: string]: unknown }

function applySync(shareId: string, body: { secret?: string; ownerId?: string | null; root?: boolean; tokenId?: string | null; tokenKind?: string | null; viaSocket?: boolean; data?: unknown[]; status?: string; busy?: unknown; why?: unknown }): { status: number; body: Record<string, unknown> } {
  const share = q.share(shareId)
  if (!share) return { status: 404, body: { ok: false, error: "share not found" } }
  const gate = writeGate(share, body)
  if (gate) return { status: 403, body: { ok: false, error: gate } }
  // user pause (freeze-parity, self-served): data writes reject while
  // paused; PATCH stays open so the same flag unpauses
  if (share.paused && ((body.data ?? []).length || body.status)) {
    return { status: 423, body: { ok: false, error: "share paused" } }
  }
  // a PROBE sync (no items, no status, no working set) is the parked
  // plugin asking "still paused?": answer as a read - no rev bump, no row write, no
  // plugin-contact stamp, no broadcast (worker parity)
  if (!(body.data ?? []).length && !body.status && body.busy === undefined) {
    return { status: 200, body: { ok: true, rev: share.rev, status: displayStatus(share), paused: !!share.paused, probe: true, viewers: viewerCount(shareId), joins: viewerJoins.get(shareId) ?? 0 } }
  }
  // ids are keys of plain objects on the worker's content row: a name
  // that collides with Object.prototype would be read as something it is
  // not. Refused here too, so both backends keep one contract.
  const unsafeId = (s: unknown) => s !== undefined && (typeof s !== "string" || !s || s in Object.prototype)
  for (const raw of body.data ?? []) {
    const it = raw as { sessionID?: unknown; data?: { id?: unknown }; type?: unknown }
    if (unsafeId(it?.data?.id) || unsafeId(it?.sessionID)) return { status: 400, body: { ok: false, error: "invalid id" } }
  }
  // a payload is taken whole or refused (worker parity): it is never
  // clipped, and its bytes must hash to the name it travels under
  const encoded = new Map<string, { bytes: Uint8Array; packed: number } | null | undefined>()
  for (const raw of body.data ?? []) {
    const it = raw as { type?: unknown; data?: { hash?: unknown; data?: unknown } }
    if (it?.type !== "attachment") continue
    const d = it.data
    if (typeof d?.hash !== "string" || !ATT_HASH_RE.test(d.hash) || typeof d.data !== "string" || d.data.length > ATT_MAX_B64) return { status: 400, body: { ok: false, error: "bad attachment" } }
    if (encoded.has(d.hash)) continue
    // one the share already holds is neither decoded nor compressed again (worker parity)
    encoded.set(d.hash, db.query("SELECT hash FROM attachments WHERE shareId = ? AND hash = ?").get(shareId, d.hash) ? null : undefined)
    if (encoded.get(d.hash) === null) continue
    const plain = decodeBase64(d.data)
    if (createHash("sha256").update(plain).digest("hex") !== d.hash) return { status: 400, body: { ok: false, error: "bad attachment" } }
    const kept = compressBytes(plain)
    encoded.set(d.hash, { bytes: kept.bytes, packed: kept.packed ? 1 : 0 })
  }
  const rev = share.rev + 1
  const batch: unknown[] = []
  let wrote = 0
  let attStored = 0
  let attsGone: string[] = []
  let statusChanged = false
  let privChanged = false
  let summariesDirty = false
  /** the frame moved the share's working set and nothing else shows it: it lands on that alone */
  let busyChanged = false
  const tx = db.transaction(() => {
    // what the share stored goes once per rule version, the frame's own
    // record of one every time (worker parity); what the frame carries
    // of them lands nothing
    const dropped = new Set<string>(JSON.parse(share.dropped || "[]"))
    pruneExternalSessions(share, dropped, frameSessionRecords(body.data), frameLinks(body.data, share.sessionID))
    share.dropped = JSON.stringify([...dropped])
    // Wave 3 data-inventory split: pmeta items (machine-local facts)
    // never become public item shards - they merge into shares.private
    // and reach only AUTHENTICATED viewers (worker parity)
    let priv: Record<string, Record<string, string>> | null = null
    const rest: unknown[] = []
    const atts: Array<{ hash: string; mime: string; name: string; bytes: number; data: Uint8Array; packed: number }> = []
    for (const raw of body.data ?? []) {
      const it = raw as { type?: string; del?: boolean; sessionID?: string; data?: unknown }
      const itemSid = it.sessionID ?? (it.type === "session" || it.type === "pmeta" ? (it.data as { id?: string } | undefined)?.id ?? "" : ((it.data as { sessionID?: string } | undefined)?.sessionID ?? share.sessionID ?? ""))
      if (dropped.has(itemSid)) continue
      if (it?.type === "attachment") {
        // a payload moved out of a message too large for the item cap
        // (worker parity): one payload up to the plugin's own cap, never
        // clipped, never a page item, never broadcast (validated up front)
        const d = it.data as { hash?: string; data?: string; mime?: unknown; name?: unknown; bytes?: unknown }
        const kept = encoded.get(d!.hash!)
        // one the share holds already was left out up front
        if (!kept) continue
        atts.push({ hash: d!.hash!, mime: String(d?.mime ?? "application/octet-stream").slice(0, 128), name: typeof d?.name === "string" ? d.name.slice(0, 512) : "", bytes: Number(d?.bytes) || 0, data: kept.bytes, packed: kept.packed })
        continue
      }
      if (it?.type === "pmeta") {
        priv = priv ?? (JSON.parse(share.private || "{}") as Record<string, Record<string, string>>)
        const sid = it.sessionID ?? (it.data as { id?: string } | undefined)?.id ?? ""
        if (it.del) delete priv[sid]
        else if (sid && it.data && typeof it.data === "object") {
          const clean: Record<string, string> = {}
          for (const [k, v] of Object.entries(it.data as Record<string, unknown>)) {
            if (typeof v === "string" && v.length <= 512 && k.length <= 32) clean[k] = v
          }
          priv[sid] = clean
        }
        continue
      }
      rest.push(raw)
    }
    if (priv) {
      privChanged = JSON.stringify(priv) !== JSON.stringify(JSON.parse(share.private || "{}"))
      if (privChanged) {
        db.query("UPDATE shares SET private = ? WHERE id = ?").run(JSON.stringify(priv), shareId)
        // pmeta merges don't change share CONTENT, so rev stays - but the
        // cached /data envelope embeds the private block for authed reads
        // and must not survive the merge (a rev-keyed hit would serve the
        // pre-pmeta public body to a logged-in viewer)
        dataCacheInvalidate(shareId)
      }
    }
    // session summaries for the private meta surface: stamped at write so
    // /meta never scans (worker parity). A re-sent session item with the
    // same facts is not a change (the timestamp is bookkeeping).
    const summaries: Record<string, Record<string, unknown>> = JSON.parse(share.summaries || "{}")
    for (const raw of rest) {
      const it = raw as { type?: string; del?: boolean }
      if (it?.type !== "session") continue
      const s = summaryFromSession(it)
      const sid = (it as { sessionID?: string }).sessionID ?? (it as { data?: { id?: string } }).data?.id ?? ""
      if (!sid) continue
      if (it.del) {
        if (summaries[sid]) {
          delete summaries[sid]
          summariesDirty = true
        }
      } else {
        // a sticky custom title overrides the root session's title in
        // listings, same as on the page (worker parity)
        if (sid === share.sessionID && share.title) s.title = String(share.title).slice(0, 200)
        const bare = (x: Record<string, unknown>) => {
          const { updated: _updated, ...rest } = x
          return JSON.stringify(rest)
        }
        if (!summaries[sid] || bare(summaries[sid]) !== bare(s)) {
          summaries[sid] = s
          summariesDirty = true
        }
      }
    }
    if (summariesDirty) db.query("UPDATE shares SET summaries = ? WHERE id = ?").run(JSON.stringify(summaries), shareId)
    // a share receiving its FIRST messages is indexed completely by this
    // apply, so it takes the "built" marker here and never pays the lazy
    // rebuild on its first read. A share with rows from before the index
    // existed must still rebuild once: its older rows are not indexed
    const firstMessages = !db.query("SELECT 1 AS x FROM items WHERE shareId = ? AND key LIKE 'message/%' LIMIT 1").get(shareId)
    let indexed = 0
    // one action per key, last arrival wins (worker parity): a frame
    // holding [tombstone X, X] leaves X live, writes no tombstone, and an
    // unchanged X writes nothing. Keys come from the fitted items: an
    // oversize item may lose the fields its raw key was built from
    const collapsed = new Map<string, unknown>()
    for (const raw of rest) {
      const fitted = (raw as { del?: boolean })?.del ? raw : fitItem(raw)
      const key = itemKey(fitted)
      if (key) collapsed.set(key, fitted)
    }
    const cascades: string[] = []
    for (const it of collapsed.values()) {
      const key = itemKey(it)
      if (!key) continue
      // upserts and deletes both keep a ROW: rev + del power the /data
      // `since` delta (a hard delete would be invisible to `rev > ?` and
      // undone content would resurrect for a returning viewer); full reads
      // filter del rows, delta readers re-emit the tombstone verbatim
      const del = (it as { del?: boolean }).del ? 1 : 0
      const itemJson = JSON.stringify(it)
      // cascade for every final delete, written or already dead: a part a
      // later stale chunk re-added dies with its message (worker parity)
      if (del && (it as { type?: string }).type === "message" && (it as { data?: { id?: string } }).data?.id) cascades.push((it as { data: { id: string } }).data.id)
      // an item the share already holds byte for byte is not a write
      // (worker parity): every plugin activation backfills the whole
      // session, and a stale replay of a deleted message stays dead
      const prev = db.query("SELECT item, del FROM items WHERE shareId = ? AND key = ?").get(shareId, key) as { item: string; del: number } | null
      if (prev && (prev.del === 1 ? del === 1 || (it as { type?: string }).type === "message" : del === 0 && sameItemJson(prev.item, itemJson))) continue
      wrote++
      db.query("INSERT INTO items (shareId, key, item, rev, del) VALUES (?, ?, ?, ?, ?) ON CONFLICT(shareId, key) DO UPDATE SET item = excluded.item, rev = excluded.rev, del = excluded.del").run(shareId, key, itemJson, rev, del)
      // message index row: upsert carries the size so a page is sized
      // from the index alone; a delete removes the row (delta readers
      // still see the tombstone through items.rev)
      if ((it as { type?: string }).type === "message") {
        const msid = ((it as { sessionID?: string }).sessionID ?? (it as { data?: { sessionID?: string } }).data?.sessionID ?? share.sessionID) as string
        const t = tupleOf(it, itemJson.length)
        if (t && msid) {
          if (del) db.query("DELETE FROM msg_index WHERE shareId = ? AND sessionID = ? AND msgId = ?").run(shareId, msid, t[0])
          else {
            db.query("INSERT INTO msg_index (shareId, sessionID, msgId, created, bytes, role, tools, preview, tasks, usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(shareId, sessionID, msgId) DO UPDATE SET created = excluded.created, bytes = excluded.bytes, role = excluded.role, tools = excluded.tools, preview = excluded.preview, tasks = excluded.tasks, usage = excluded.usage").run(shareId, msid, t[0], t[1], t[2], t[3], t[4], previewCell(t as Array<unknown>), tasksCell(t as Array<unknown>), usageCell(t as Array<unknown>))
            indexed++
          }
        }
      }
      batch.push(it)
    }
    // the cascade runs after the loop, as the worker orders it: legacy v1
    // part shards die hard once their message is deleted, a part written
    // earlier in this frame included. An exact prefix, not LIKE (an id
    // holds `_`, a wildcard there); the length is taken in SQLite's own
    // units, so an id outside the BMP compares the same on both sides
    for (const id of cascades) {
      const prefix = `part/${id}/`
      const parts = db.query("SELECT key FROM items WHERE shareId = ? AND substr(key, 1, length(?)) = ? AND del = 0").all(shareId, prefix, prefix) as Array<{ key: string }>
      for (const p of parts) db.query("DELETE FROM items WHERE shareId = ? AND key = ?").run(shareId, p.key)
    }
    if (firstMessages && indexed > 0) db.query("INSERT OR IGNORE INTO msg_index_meta (shareId, builtAt, schema) VALUES (?, ?, ?)").run(shareId, Date.now(), INDEX_SCHEMA)
    // the frame's payloads (no rev, no broadcast), then the ones nothing
    // shows any more, once the frame's own writes are final
    for (const a of atts) {
      if (db.query("INSERT OR IGNORE INTO attachments (shareId, hash, mime, name, bytes, written, data, packed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(shareId, a.hash, a.mime, a.name, a.bytes, Date.now(), a.data, a.packed).changes > 0) attStored++
    }
    attsGone = sweepAttachments(shareId, Date.now(), !batch.some((it) => (it as { type?: string }).type === "message"))
    const status = body.status && STATUSES.has(body.status) ? body.status : share.status
    statusChanged = status !== share.status
    // the working set rides whatever this frame lands; a plugin that sends none leaves the stored one, and a frame that only moved it lands on that alone (one write, no rev)
    const busyNext = busyCell(body)
    busyChanged = busyNext !== null && busyNext !== (share.busy ?? "{}")
    if (wrote || statusChanged || privChanged || summariesDirty || attStored > 0 || attsGone.length > 0 || busyChanged) {
      // a frame that moved only the working set keeps the rev (worker parity)
      db.query("UPDATE shares SET rev = ?, lastActive = ?, pluginSeen = ?, status = ?, finalizeAt = NULL, busy = COALESCE(?, busy) WHERE id = ?").run(busyChanged && !(wrote || statusChanged || privChanged || summariesDirty) ? share.rev : rev, Date.now(), Date.now(), status, busyNext, shareId)
    }
  })
  tx()
  // nothing to land (worker parity): no rev, no broadcast; the ack still
  // carries what the plugin reads from every ack
  // a payload stored or swept is a write too (worker parity): the reply
  // must not be a noop, or the plugin would never hear what was swept
  const attsWrote = attStored > 0 || attsGone.length > 0
  // a frame that only dropped sessions is a noop too: its rev stands
  if (!wrote && !privChanged && !summariesDirty && !statusChanged && !attsWrote && !busyChanged) {
    return { status: 200, body: { ok: true, rev: share.rev, noop: true, status: displayStatus(share), paused: !!share.paused, viewers: viewerCount(shareId), joins: viewerJoins.get(shareId) ?? 0 } }
  }
  const updated = q.share(shareId)!
  broadcast(shareId, { op: "frame", status: displayStatus(updated), rev: updated.rev, items: redactItems(batch, privateFacts(share)), ...busyProp(updated) })
  // `paused` rides every ack (worker parity): a steady-state socket never
  // re-inits, so an out-of-band unpause would go unnoticed until reconnect
  return { status: 200, body: { ok: true, rev: updated.rev, status: displayStatus(updated), paused: !!updated.paused, busy: busyProp(updated).busy ?? {}, viewers: viewerCount(shareId), joins: viewerJoins.get(shareId) ?? 0, ...(attsGone.length ? { attsGone } : {}) } }
}

/** The embedded data island of an offline snapshot: ONE shape for both
 *  routes (the human `/s/<id>/snapshot` URL used to omit the sticky title
 *  and the deployment branding, which the offline page reads from it;
 *  the worker's island carries both). */
/** a snapshot embeds at most this much payload (base64 characters): the
 *  file is built in one string, and a share may hold far more */
const ATT_SNAPSHOT_MAX_CHARS = 24_000_000

/** The payloads the snapshot's messages reference, as the island member
 *  that embeds them: an offline page has no server to fetch them from
 *  (worker parity). Empty when the share holds none of them. */
function snapshotAttachments(shareId: string, itemsJson: string): string {
  const hashes = new Set<string>()
  for (const m of itemsJson.matchAll(/media:([0-9a-f]{64})/g)) hashes.add(m[1])
  if (!hashes.size) return ""
  const out: Record<string, { mime: string; data: string }> = {}
  let chars = 0
  for (const hash of hashes) {
    if (chars >= ATT_SNAPSHOT_MAX_CHARS) break
    const row = db.query("SELECT mime, data, packed FROM attachments WHERE shareId = ? AND hash = ?").get(shareId, hash) as { mime?: string; data: string | Uint8Array; packed?: number } | null
    if (!row) continue
    const data = encodeBase64(attachmentBytes(row))
    out[hash] = { mime: row.mime || "application/octet-stream", data }
    chars += data.length
  }
  return Object.keys(out).length ? `,"attachments":${JSON.stringify(out).replace(/</g, "\\u003c")}` : ""
}

function snapshotIsland(share: ShareRow, body: string, sessionID: string, priv: Record<string, unknown>, atts: string): string {
  return `{"items":${body}${atts},"status":${JSON.stringify(displayStatus(share))},"rev":${share.rev},"sessionID":${JSON.stringify(sessionID)}${share.title ? `,"title":${JSON.stringify(share.title)}` : ""}${Object.keys(priv).length ? `,"private":${JSON.stringify(priv)}` : ""},"branding":${JSON.stringify({
    name: process.env.BRAND_NAME ?? "", logoUrl: process.env.BRAND_LOGO_URL ?? "", wordmarkUrl: process.env.BRAND_WORDMARK_URL ?? "", linkUrl: process.env.BRAND_LINK_URL ?? "", accent: process.env.BRAND_ACCENT ?? "", faviconUrl: process.env.BRAND_FAVICON_URL ?? "", backgroundUrl: process.env.BRAND_BACKGROUND_URL ?? "", description: process.env.BRAND_DESCRIPTION ?? "", ogTitle: process.env.BRAND_OG_TITLE ?? "", ogImage: process.env.BRAND_OG_IMAGE ?? "",
  })}}`
}

function shareData(share: ShareRow) {
  // full reads see live items only — del rows are markers for delta
  // readers (rev > since re-emits the tombstone), invisible here
  const items = db.query("SELECT item FROM items WHERE shareId = ? AND del = 0").all(share.id) as Array<{ item: string }>
  return items.map((r) => JSON.parse(r.item))
}

/** The index cell holds the preview JSON-encoded: a user row written with
 *  an empty preview (`""`, a file-only prompt) must differ from a row written
 *  before the column existed (`''`), or the staleness check in messageIndex
 *  would rebuild that share's index on every read. Non-user rows store ''. */
const previewCell = (t: Array<unknown>) => (t[3] === "user" ? JSON.stringify(t[5] ?? "") : "")

/** The task-call cell holds the tuple's slot 6 JSON-encoded: the
 *  `[partID, childSessionID]` pairs a message's tool parts spawn, '' for a
 *  message that spawns none. */
const tasksCell = (t: Array<unknown>) => (Array.isArray(t[6]) ? JSON.stringify(t[6]) : "")

/** The usage cell holds the tuple's slot 7 JSON-encoded: what an
 *  assistant reply was captured and used, '' for any other message. */
const usageCell = (t: Array<unknown>) => (Array.isArray(t[7]) ? JSON.stringify(t[7]) : "")

type IndexRow = { msgId: string; created: number; bytes: number; role: string; tools: number; preview: string; tasks: string; usage: string }
/** One index row as its wire tuple: 5 slots, a 6th for a user's preview, a
 *  7th (after a null placeholder) for the calls that spawn children, an
 *  8th for what an assistant reply was captured and used. */
const tupleOfRow = (r: IndexRow): Array<unknown> => {
  const t: Array<unknown> = r.preview ? [r.msgId, r.created, r.bytes, r.role, r.tools, JSON.parse(r.preview)] : [r.msgId, r.created, r.bytes, r.role, r.tools]
  if (r.tasks) {
    while (t.length < 6) t.push(null)
    t.push(JSON.parse(r.tasks))
  }
  if (r.usage) {
    while (t.length < 7) t.push(null)
    t.push(JSON.parse(r.usage))
  }
  return t
}

/** A share's message index rows for one session, oldest first. Built
 *  from the item rows on first touch for shares written before the index
 *  existed, and once more for every index shape added since (worker
 *  buildIndexChunked parity). */
function messageIndex(share: ShareRow, sessionID: string): Array<Array<unknown>> {
  const select = () => db.query("SELECT msgId, created, bytes, role, tools, preview, tasks, usage FROM msg_index WHERE shareId = ? AND sessionID = ? ORDER BY created, msgId").all(share.id, sessionID) as IndexRow[]
  const rows = select()
  // user rows written before the preview column carry no preview, and a
  // marker from an older index shape means a later slot is missing:
  // either rebuilds from the item rows once, the same lazy path as a
  // share that never had its index built (no marker yet)
  const stale = rows.some((r) => r.role === "user" && !r.preview)
  const built = db.query("SELECT builtAt, schema FROM msg_index_meta WHERE shareId = ?").get(share.id) as { builtAt: number; schema: number } | undefined
  if (built && !stale && built.schema >= INDEX_SCHEMA) return rows.map(tupleOfRow)
  rebuildMessageIndex(share)
  return select().map(tupleOfRow)
}

/** The children a session's task calls name (its index rows' call
 *  cells). A call that spawns a child sits in the parent's transcript. */
const childrenNamed = (shareId: string, parent: string, named: Set<string> = new Set()): Set<string> => {
  const out = new Set<string>(named)
  if (!parent) return out
  for (const r of db.query("SELECT tasks FROM msg_index WHERE shareId = ? AND sessionID = ? AND tasks != ''").all(shareId, parent) as Array<{ tasks: string }>) {
    for (const pair of JSON.parse(r.tasks) as unknown[][]) if (typeof pair?.[1] === "string") out.add(pair[1])
  }
  return out
}
const NO_CHILDREN = new Set<string>()

/** The session records a frame carries, as they will land: one per
 *  session id, the last arrival wins (worker parity). */
function frameSessionRecords(data: unknown[] | undefined): Array<Record<string, unknown>> {
  const final = new Map<string, Record<string, unknown>>()
  for (const raw of data ?? []) {
    const it = raw as { type?: string; del?: boolean; data?: { id?: unknown } } | null
    const id = it?.data?.id
    if (it?.type !== "session" || typeof id !== "string" || !id) continue
    if (it.del) final.delete(id)
    else if (it.data && typeof it.data === "object") final.set(id, it.data as Record<string, unknown>)
  }
  return [...final.values()]
}

/** What a frame's messages say, as they will land (one action per
 *  message id, last arrival wins, an item clipped like the write clips
 *  it): the children its task calls name, by the session that made the
 *  call (the index rows are written after the prune reads the index),
 *  and the sessions whose prompt carries the plugin's back-link stamp. */
function frameLinks(data: unknown[] | undefined, root: string): { named: Map<string, Set<string>>; linked: Set<string> } {
  const final = new Map<string, { sid: string; d: Record<string, unknown> }>()
  for (const raw of data ?? []) {
    const it = raw as { type?: string; sessionID?: string; del?: boolean; data?: { id?: string; sessionID?: string } } | null
    const id = it?.data?.id
    if (it?.type !== "message" || typeof id !== "string" || !id) continue
    if (it.del) {
      final.delete(id)
      continue
    }
    const fitted = fitItem(raw) as { sessionID?: string; data?: Record<string, unknown> }
    final.set(id, { sid: it.sessionID ?? it.data.sessionID ?? root, d: fitted.data ?? {} })
  }
  const named = new Map<string, Set<string>>()
  const linked = new Set<string>()
  for (const { sid, d } of final.values()) {
    if ((d.type === "user" || d.role === "user") && typeof (d.metadata as { toolCallID?: unknown } | undefined)?.toolCallID === "string") linked.add(sid)
    for (const p of (Array.isArray(d.content) ? (d.content as Array<Record<string, unknown>>) : [])) {
      if (p?.type !== "tool") continue
      const meta = ((p.state as { metadata?: Record<string, unknown> } | undefined)?.metadata ?? p.metadata) as Record<string, unknown> | undefined
      const child = meta?.sessionID ?? meta?.sessionId
      if (typeof child !== "string" || !child) continue
      if (!named.has(sid)) named.set(sid, new Set())
      named.get(sid)!.add(child)
    }
  }
  return { named, linked }
}

const NO_LINKS = { named: new Map<string, Set<string>>(), linked: new Set<string>() }

/** Drop the sessions another tool started under the shared one (Magic
 *  Context's; `isExternalSession` in share-index.mjs, worker
 *  `pruneSessions` parity) with everything of theirs: item rows, index
 *  rows, their summary and private facts. Nothing a reader could reach
 *  changes, so the rev stands and nothing is broadcast. Two passes in
 *  one: the frame's own session records (`pending`) on every write, so
 *  a plugin older than the task-named-children rule cannot put one
 *  back; and what the share stores, once per rule version. `dropped`
 *  receives them (kept on the share, the last 2000): a frame naming one
 *  again lands nothing. Runs inside the caller's transaction. Returns
 *  the sessions dropped. */
function pruneExternalSessions(share: ShareRow, dropped: Set<string>, pending: Array<Record<string, unknown>>, links: { named: Map<string, Set<string>>; linked: Set<string> }): string[] {
  const shareId = share.id
  // a session remembered as dropped that this frame takes back: a task
  // call of a session that stays, where the child's record (the frame's,
  // else the stored one) names that session its parent; or a prompt of
  // the session's own carrying the back-link stamp. Its record can reach
  // the server one frame before its call (a plugin flushing between the
  // two), and the next backfill sends the session again
  // A session comes back only through its own parent: the frame's
  // record of it, with a parent that stays and a task call of that
  // parent naming it (this frame's, or one already stored); a call of
  // the frame for a session whose record it does not carry (the stored
  // record then names the parent); or a prompt of the session's own with
  // the back-link stamp, again under a parent that stays.
  let takenBack = false
  const storedParent = (child: string): string => {
    const row = db.query("SELECT item FROM items WHERE shareId = ? AND key = ?").get(shareId, `session/${child}`) as { item: string } | undefined
    return row ? String((JSON.parse(row.item) as { data?: { parentID?: string } }).data?.parentID ?? "") : ""
  }
  for (const record of pending) {
    const child = String(record.id ?? "")
    const parent = String(record.parentID ?? "")
    if (!child || !dropped.has(child) || !parent || dropped.has(parent)) continue
    if (!(links.named.get(parent)?.has(child) || childrenNamed(shareId, parent).has(child))) continue
    dropped.delete(child)
    takenBack = true
  }
  for (const [caller, children] of links.named) {
    // a dropped session's calls say nothing
    if (dropped.has(caller)) continue
    for (const child of children) {
      if (!dropped.has(child) || pending.some((d) => String(d.id ?? "") === child)) continue
      if (storedParent(child) !== caller) continue
      dropped.delete(child)
      takenBack = true
    }
  }
  for (const sid of links.linked) {
    if (!dropped.has(sid)) continue
    const record = pending.find((d) => String(d.id ?? "") === sid)
    const parent = record ? String(record.parentID ?? "") : storedParent(sid)
    if (!parent || dropped.has(parent)) continue
    dropped.delete(sid)
    takenBack = true
  }
  const unpruned = (share.pruned ?? 0) < PRUNE_VERSION
  if (unpruned) {
    // the message ids to delete come from the index, and a child a call
    // names from its rows: a share never read since the index shipped
    // has none yet (it builds on first read)
    messageIndex(share, share.sessionID)
  }
  // `external`: of the tool's kind, and nothing names it a subagent: no
  // task call of its parent (stored, or in this frame), no prompt of its
  // own with the back-link stamp (this frame's, else its stored prompts:
  // shares older than the call stamp name a real subagent that way only,
  // the viewer's fallback for them)
  const external = (data: Record<string, unknown>): boolean => {
    const sid = String(data?.id ?? "")
    const parent = String(data.parentID ?? "")
    if (isExternalSession(data, childrenNamed(shareId, parent, links.named.get(parent)))) {
      if (links.linked.has(sid)) return false
      // bounded like the worker: a subagent's stamp sits on the prompts its
    // calls paired, and no session of the tool has anything near this many
    for (const r of db.query("SELECT msgId FROM msg_index WHERE shareId = ? AND sessionID = ? AND role = 'user' ORDER BY created, msgId LIMIT 64").all(shareId, sid) as Array<{ msgId: string }>) {
        const row = db.query("SELECT item FROM items WHERE shareId = ? AND key = ?").get(shareId, `message/${r.msgId}`) as { item: string } | undefined
        const m = row ? (JSON.parse(row.item) as { data?: { metadata?: { toolCallID?: unknown } } }) : undefined
        if (typeof m?.data?.metadata?.toolCallID === "string") return false
      }
      return true
    }
    return false
  }
  const verdict = new Map<string, boolean>() // candidate -> dropped
  const judge = (data: Record<string, unknown> | undefined) => {
    const sid = String(data?.id ?? "")
    // only a session of the tool's kind is a candidate, here as everywhere
    if (!sid || sid === share.sessionID || dropped.has(sid) || verdict.has(sid) || !isExternalSession(data, NO_CHILDREN)) return
    const parent = String(data?.parentID ?? "")
    // a dropped session's kind children follow it, whatever it called:
    // its record is gone, and with it their line to the shared session
    verdict.set(sid, dropped.has(parent) || external(data as Record<string, unknown>))
  }
  for (const data of pending) judge(data)
  let stored: Array<{ data?: Record<string, unknown> }> = []
  if (unpruned) {
    stored = (db.query("SELECT item FROM items WHERE shareId = ? AND key LIKE 'session/%' AND del = 0").all(shareId) as Array<{ item: string }>).map((r) => ({ data: (JSON.parse(r.item) as { data?: Record<string, unknown> }).data }))
    for (const { data } of stored) judge(data)
  }
  // a parent this pass drops takes the children of the tool's kind with it
  const records = [...pending, ...stored.map((s) => s.data ?? {})]
  for (let again = true; again; ) {
    again = false
    for (const data of records) {
      const sid = String(data?.id ?? "")
      if (verdict.get(sid) !== false || verdict.get(String(data?.parentID ?? "")) !== true) continue
      verdict.set(sid, true)
      again = true
    }
  }
  const dropping = [...verdict].filter(([, d]) => d).map(([sid]) => sid)
  for (const sid of dropping) dropped.add(sid)
  if (unpruned) {
    db.query("UPDATE shares SET pruned = ? WHERE id = ?").run(PRUNE_VERSION, shareId)
    share.pruned = PRUNE_VERSION
  }
  if (!dropping.length && !takenBack) return dropping
  if (dropping.length) {
    // exact keys and exact prefixes (an id holds `_`, a wildcard to LIKE)
    const del = db.query("DELETE FROM items WHERE shareId = ? AND (key = ? OR key = ? OR key = ? OR substr(key, 1, length(?)) = ? OR substr(key, 1, length(?)) = ?)")
    // a part key is `part/<message id>/<part id>`: exact only when the
    // message id holds no slash and the rest after it none either
    const delParts = db.query("DELETE FROM items WHERE shareId = ? AND substr(key, 1, length(?)) = ? AND instr(substr(key, length(?) + 1), '/') = 0")
    const delRow = db.query("DELETE FROM items WHERE shareId = ? AND key = ?")
    const sel = db.query("SELECT msgId FROM msg_index WHERE shareId = ? AND sessionID = ?")
    const delIdx = db.query("DELETE FROM msg_index WHERE shareId = ? AND sessionID = ?")
    const gone = new Set(dropping)
    for (const sid of dropping) {
      const sp = `system_prompt/${sid}/`
      const tl = `tools/${sid}/`
      del.run(shareId, `session/${sid}`, `model/${sid}`, `session_diff/${sid}`, sp, sp, tl, tl)
      for (const r of sel.all(shareId, sid) as Array<{ msgId: string }>) {
        delRow.run(shareId, `message/${r.msgId}`)
        const part = `part/${r.msgId}/`
        delParts.run(shareId, part, part, part)
      }
      delIdx.run(shareId, sid)
    }
    // the tombstone rows of messages the host deleted before the drop
    for (const r of db.query("SELECT key, item FROM items WHERE shareId = ? AND key LIKE 'message/%' AND del = 1").all(shareId) as Array<{ key: string; item: string }>) {
      const m = JSON.parse(r.item) as { sessionID?: string; data?: { sessionID?: string } } | null
      if (gone.has(m?.sessionID ?? m?.data?.sessionID ?? "")) delRow.run(shareId, r.key)
    }
    const summaries: Record<string, unknown> = JSON.parse(share.summaries || "{}")
    const priv: Record<string, unknown> = JSON.parse(share.private || "{}")
    let touched = false
    for (const sid of dropping) {
      if (sid in summaries) {
        delete summaries[sid]
        touched = true
      }
      if (sid in priv) {
        delete priv[sid]
        touched = true
      }
    }
    if (touched) {
      db.query("UPDATE shares SET summaries = ?, private = ? WHERE id = ?").run(JSON.stringify(summaries), JSON.stringify(priv), shareId)
      // the rest of this frame reads the row's copies: left stale it would
      // write the dropped entries back
      share.summaries = JSON.stringify(summaries)
      share.private = JSON.stringify(priv)
    }
  }
  // remembered (the last 2000) on the row: the next frame reads it
  db.query("UPDATE shares SET dropped = ? WHERE id = ?").run(JSON.stringify([...dropped].slice(-2000)), shareId)
  share.dropped = JSON.stringify([...dropped])
  // the cached whole-share envelopes still list the dropped sessions
  dataCacheInvalidate(shareId)
  return dropping
}

/** Rebuild every session's index of a share from the item rows, once.
 *  Keyset-paged: a page of bodies is reduced to tuples and released before
 *  the next is read (worker buildIndexChunked parity - the share's bodies
 *  are never held at once), and the closing marker keeps an EMPTY session
 *  from re-running the whole-share pass on every read. The item rows are
 *  the source of truth: the pass starts from an empty index, so a row the
 *  rows no longer have (index drift) stops reading as a message that is
 *  listed but never loads. */
function rebuildMessageIndex(share: ShareRow) {
  const upsert = db.query("INSERT INTO msg_index (shareId, sessionID, msgId, created, bytes, role, tools, preview, tasks, usage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(shareId, sessionID, msgId) DO UPDATE SET created = excluded.created, bytes = excluded.bytes, role = excluded.role, tools = excluded.tools, preview = excluded.preview, tasks = excluded.tasks, usage = excluded.usage")
  db.transaction(() => {
    db.query("DELETE FROM msg_index WHERE shareId = ?").run(share.id)
    let after = ""
    for (;;) {
      const page = db.query("SELECT key, item FROM items WHERE shareId = ? AND key LIKE 'message/%' AND key > ? AND del = 0 ORDER BY key LIMIT 200").all(share.id, after) as Array<{ key: string; item: string }>
      for (const r of page) {
        const it = JSON.parse(r.item)
        const t = tupleOf(it, r.item.length)
        if (!t) continue
        const sid = (it.sessionID ?? it.data?.sessionID ?? share.sessionID) as string
        upsert.run(share.id, sid, t[0], t[1], t[2], t[3], t[4], previewCell(t as Array<unknown>), tasksCell(t as Array<unknown>), usageCell(t as Array<unknown>))
        after = r.key
      }
      if (page.length < 200) break
    }
    db.query("INSERT OR REPLACE INTO msg_index_meta (shareId, builtAt, schema) VALUES (?, ?, ?)").run(share.id, Date.now(), INDEX_SCHEMA)
  })()
}

/** Newest-first page of message bodies for a session (worker
 *  ShareDO.messagePage parity). `cursor` is the index position the
 *  previous page started at. */
function messagePage(share: ShareRow, sessionID: string, cursor: number | null, forward = false, budget = pageBudget()) {
  const list = messageIndex(share, sessionID)
  const page = forward ? pageAfter(list, cursor, budget) : pageBefore(list, cursor, budget)
  if (!page) return { items: [] as unknown[], cursor: null as number | null, total: list.length }
  const ids = page.tuples.map((t) => t[0])
  const items: unknown[] = []
  const sel = db.query("SELECT key, item FROM items WHERE shareId = ? AND key = ? AND del = 0")
  for (const id of ids) {
    const r = sel.get(share.id, "message/" + id) as { item: string } | null
    if (r) items.push(JSON.parse(r.item))
  }
  return { items: redactItems(items, privateFacts(share)), cursor: page.cursor, total: list.length }
}

/** Every non-message item, whole: session, model, diff, prefs rows. */
function skeletonItems(share: ShareRow) {
  const rows = db.query("SELECT item FROM items WHERE shareId = ? AND del = 0 AND (key LIKE 'session/%' OR key LIKE 'model/%' OR key LIKE 'session_diff/%' OR key = 'prefs' OR key LIKE 'system_prompt/%' OR key LIKE 'tools/%')").all(share.id) as Array<{ item: string }>
  return redactItems(rows.map((r) => JSON.parse(r.item)), privateFacts(share))
}

/** Total serialized message bytes: the single-response ceiling check. */
function messageBytes(share: ShareRow): number {
  const r = db.query("SELECT COALESCE(SUM(LENGTH(item)), 0) AS n FROM items WHERE shareId = ? AND key LIKE 'message/%' AND del = 0").get(share.id) as { n: number }
  return r.n
}

/** Viewer session-token validation: the cookie carries one of the share's
 * minted random tokens (stored raw in shares.tokens with an expiry) —
 * worker parity (ShareDO.validToken). NOT the password hash: comparing
 * pbkdf2(cookieToken) against passHash could never match a minted token,
 * which made every read-gated share on Bun permanently unviewable. */
/** Server-built snapshots are opt-in (SNAPSHOT_ENDPOINT=1). */
function snapshotsEnabled(): boolean {
  return process.env.SNAPSHOT_ENDPOINT === "1"
}
async function validViewerToken(share: ShareRow, token: string): Promise<boolean> {
  if (!token || !share.auth) return false
  let tokens: Array<{ token: string; expires: number }> = []
  try { tokens = JSON.parse(share.tokens) } catch { tokens = [] }
  const now = Date.now()
  const live = tokens.filter((t) => t && typeof t.token === "string" && t.expires > now)
  if (live.length !== tokens.length) db.query("UPDATE shares SET tokens = ? WHERE id = ?").run(JSON.stringify(live), share.id)
  return live.some((t) => t.token === token)
}

// viewer sockets: in-memory subscribers (reconnect + refetch on restart)
const viewers = new Map<string, Set<Bun.WebSocket>>()
/** Viewer-attach counters per share (worker parity): a viewer that
 * re-wires leaves the count unchanged, and still needs its hint snapshot. */
const viewerJoins = new Map<string, number>()
/** Viewers whose tab is off screen (worker parity): they keep their socket
 * (current, back at once) and are not viewers to the plugin, which syncs
 * a watched share at the live cadence and an unwatched one sparsely. */
const hiddenViewers = new WeakSet<Bun.WebSocket>()
/** Viewers with a share on screen right now (worker parity): open sockets
 * whose tab is visible. A viewer without a socket catches up once per
 * reconnect or refocus and is not a viewer. */
const viewerCount = (shareId: string) => [...(viewers.get(shareId) ?? [])].filter((ws) => ws.readyState === 1 && !hiddenViewers.has(ws)).length
/** Tell the plugin how many viewers are open (worker parity): it sets
 * the cadence and brings an unwatched share current when the first one
 * arrives. */
function notifyViewers(shareId: string) {
  const n = viewerCount(shareId)
  for (const ws of pluginSockets.get(shareId) ?? []) {
    if (!(ws.data as PluginData).a || ws.readyState !== 1) continue
    try { ws.send(JSON.stringify({ op: "viewers", n, joins: viewerJoins.get(shareId) ?? 0 })) } catch {}
  }
}
function broadcast(shareId: string, frame: unknown) {
  const set = viewers.get(shareId)
  if (!set) return
  const s = JSON.stringify({ v: 2, ...(frame as Record<string, unknown>) })
  for (const ws of set) try { ws.send(s) } catch {}
}

/** Presentation status at every read boundary (worker parity): a paused
 * share reports "paused" as its own state. The STORED status stays
 * untouched, so unpause returns to it and the finalize sweeper keeps
 * exempting paused shares. */
/** The share's working set as a stored cell: JSON `{sessionID: 1}` for
 *  every session the plugin's host reports working, `{}` once it names
 *  none, null for a plugin that sends the field not at all (the stored set
 *  stands). Worker parity. */
function busyCell(body: { busy?: unknown }): string | null {
  if (body.busy === undefined) return null
  // sorted: the cell is compared with the stored one to tell a change
  const ids: string[] = []
  if (Array.isArray(body.busy)) for (const id of body.busy.slice(0, 64)) if (typeof id === "string" && id && !(id in Object.prototype) && id.length <= 256) ids.push(id)
  const out: Record<string, 1> = {}
  for (const id of ids.sort()) out[id] = 1
  return JSON.stringify(out)
}
/** The working set for an envelope: nothing when the share never carried one. */
function busyProp(share: ShareRow): { busy?: Record<string, 1> } {
  if (!share.busy) return {}
  try {
    return { busy: JSON.parse(share.busy) }
  } catch {
    return {}
  }
}
/** The same as text for a hand-built envelope: `,"busy":{...}` or "". */
const busyField = (share: ShareRow): string => {
  const b = busyProp(share).busy
  return b ? `,"busy":${JSON.stringify(b)}` : ""
}
function displayStatus(share: { paused?: number; status: string }) {
  return share.paused && share.status === "live" ? "paused" : share.status
}

// per-rev /data render cache (worker parity): a polling viewer hits /data
// every 5s — rebuilding + re-serializing the full share per request is
// pure CPU burn when nothing changed. One slot per share holding BOTH
// envelopes (/data body + WS first frame), items serialized ONCE and
// both envelopes built by concatenation (worker renderCache parity —
// two full serializations held two copies of the body in memory).
// applySync bumps the rev so the slot self-invalidates; removeShare
// drops it. Oversized shares (> 25 MB) skip caching. Bounded by a
// global byte budget: an unbounded Map would hold ~1 GB+ resident with
// a hundred large polled shares (audit N9). Map insertion order doubles
// as the LRU (re-set on hit).
const DATA_CACHE_MAX_BYTES = 128 * 1024 * 1024
/** Whole-share renders (unpaged /data, WS first frame, snapshot) stop
 * here; larger shares are read paged. Bun has no isolate memory limit,
 * so this is a sanity bound on one response, not the worker's measured
 * ceiling (8 MB there). */
const MAX_CACHE_JSON = 25_000_000
const dataCache = new Map<string, { rev: number; status: string; busy: string; dataJson: string; frameJson: string; privData?: string; privJson: string; bytes: number }>()
let dataCacheBytes = 0
function dataCacheTrim() {
  for (const [k, v] of dataCache) {
    if (dataCacheBytes <= DATA_CACHE_MAX_BYTES) break
    dataCache.delete(k)
    dataCacheBytes -= v.bytes
  }
}
/** Drop a share's cached envelopes (rev stays authoritative). */
function dataCacheInvalidate(shareId: string) {
  const hit = dataCache.get(shareId)
  if (hit) {
    dataCacheBytes -= hit.bytes
    dataCache.delete(shareId)
  }
}
function dataCacheSet(share: ShareRow, dataJson: string, frameJson: string) {
  const hit = dataCache.get(share.id)
  if (hit) dataCacheBytes -= hit.bytes
  dataCache.delete(share.id)
  const priv = JSON.parse(share.private || "{}") as Record<string, unknown>
  const privJson = share.private || "{}"
  const privData = Object.keys(priv).length ? dataJson.slice(0, -1) + ',"private":' + JSON.stringify(priv) + "}" : undefined
  dataCache.set(share.id, { rev: share.rev, status: displayStatus(share), busy: share.busy ?? "", dataJson, frameJson, privData, privJson, bytes: dataJson.length + frameJson.length + privJson.length + (privData?.length ?? 0) })
  dataCacheBytes += dataJson.length + frameJson.length
  dataCacheTrim()
}
/** Cached /data body for the share at its current rev. */
function renderData(share: ShareRow): string {
  const hit = dataCache.get(share.id)
  if (hit && hit.rev === share.rev && hit.status === displayStatus(share) && hit.busy === (share.busy ?? "")) {
    // LRU touch: reinsertion moves the key to the freshest position
    dataCache.delete(share.id)
    dataCache.set(share.id, hit)
    return hit.dataJson
  }
  const body = JSON.stringify(redactItems(shareData(share), privateFacts(share)))
  const titleJson = share.title ? `"title":${JSON.stringify(share.title)},` : ""
  const dataJson = `{"v":2,${titleJson}"data":${body},"status":${JSON.stringify(displayStatus(share))},"rev":${share.rev}${busyField(share)}}`
  const frameJson = `{"v":2,"op":"frame",${titleJson}"status":${JSON.stringify(displayStatus(share))},"rev":${share.rev}${busyField(share)},"items":${body}}`
  if (dataJson.length <= MAX_CACHE_JSON) dataCacheSet(share, dataJson, frameJson)
  else if (hit) {
    dataCache.delete(share.id)
    dataCacheBytes -= hit.bytes
  }
  return dataJson
}
/** Cached WS first-frame body (same slot, same rev, same private block:
 * the frame is rewritten against the private facts, and those can change
 * without the rev moving). */
function renderFrame(share: ShareRow): string {
  const hit = dataCache.get(share.id)
  if (hit && hit.rev === share.rev && hit.status === displayStatus(share) && hit.privJson === (share.private ?? "{}") && hit.busy === (share.busy ?? "")) {
    dataCache.delete(share.id)
    dataCache.set(share.id, hit)
    return hit.frameJson
  }
  // populate the shared slot via renderData, then read it back
  renderData(share)
  const fresh = dataCache.get(share.id)
  const titleJson = share.title ? `"title":${JSON.stringify(share.title)},` : ""
  return fresh ? fresh.frameJson : `{"v":2,"op":"frame",${titleJson}"status":${JSON.stringify(displayStatus(share))},"rev":${share.rev}${busyField(share)},"items":${JSON.stringify(redactItems(shareData(share), privateFacts(share)))}}`
}

function json(code: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } })
}

function bearer(req: Request): string {
  return req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""
}

// --- HTTP -----------------------------------------------------------------------

async function httpHandler(req: Request): Promise<Response> {
  const url = new URL(req.url)
  const path = url.pathname

  if (path === "/health") return json(200, { ok: true, service: "openshare", version: SERVER_VERSION, policy: resolvePolicy(), auth: { mode: authMode() }, frameAuth: true, maxTtlHours: clampTtlHours(undefined), caps: ATT_CAPS })

  if (path === "/branding") {
    return json(200, { name: process.env.BRAND_NAME ?? "", logoUrl: process.env.BRAND_LOGO_URL ?? "", wordmarkUrl: process.env.BRAND_WORDMARK_URL ?? "", linkUrl: process.env.BRAND_LINK_URL ?? "", accent: process.env.BRAND_ACCENT ?? "", faviconUrl: process.env.BRAND_FAVICON_URL ?? "", backgroundUrl: process.env.BRAND_BACKGROUND_URL ?? "", description: process.env.BRAND_DESCRIPTION ?? "", ogTitle: process.env.BRAND_OG_TITLE ?? "", ogImage: process.env.BRAND_OG_IMAGE ?? "" })
  }

  // identity
  if (path === "/api/enroll" && req.method === "POST") return enrollRoute(await bodyJson(req), req)
  if (path === "/api/me" && req.method === "GET") return meRoute(bearer(req))
  if (path === "/api/me/settings" && (req.method === "GET" || req.method === "PUT")) return settingsRoute(bearer(req), await bodyJson(req))
  if (path === "/api/me/shares" && req.method === "GET") return meSharesRoute(bearer(req))
  if (path === "/api/token/rotate" && req.method === "POST") return rotateRoute(await bodyJson(req), bearer(req))
  if (path === "/api/token/update" && req.method === "POST") {
    const body = await bodyJson(req)
    const chk = await checkToken(bearer(req))
    if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
    const id = body.tokenId && String(body.tokenId) !== chk.token.id ? String(body.tokenId) : chk.token.id
    return tokenUpdateRoute(id, body, bearer(req))
  }
  if (path === "/api/token" && req.method === "POST") return tokenSelfMintRoute(await bodyJson(req), bearer(req))
  if (path === "/api/token/sets" && req.method === "GET") return tokenSetsGetRoute(bearer(req))
  if (path === "/api/token/sets" && req.method === "PUT") return tokenSetsPutRoute(await bodyJson(req), bearer(req))
  if (path === "/api/token" && req.method === "DELETE") return tokenDeleteRoute(bearer(req))

  // admin (root only)
  if (path.startsWith("/api/admin/") && path !== "/api/admin/purge") {
    if (!CREATE_TOKEN || bearer(req) !== CREATE_TOKEN) return json(403, { error: "forbidden" })
    return adminRoute(req, path, await bodyJson(req))
  }
  if (path === "/api/admin/purge" && req.method === "POST") {
    if (!CREATE_TOKEN || bearer(req) !== CREATE_TOKEN) return json(403, { error: "forbidden" })
    const rows = db.query("SELECT id FROM shares").all() as Array<{ id: string }>
    for (const r of rows) removeShare(r.id)
    return json(200, { ok: true, removed: rows.length })
  }

  // viewer socket upgrade — {32}: share ids are exactly 32 hex chars
  const wm = path.match(/^\/api\/share\/([0-9a-f]{32})\/ws$/)
  if (wm && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const share = q.share(wm[1])
    if (!share) return new Response("gone", { status: 404 })
    if (share.auth) {
      const cookie = (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim().split("=")).find(([k]) => k === `osh_${share.id}`)
      const token = cookie ? cookie.slice(1).join("=") : ""
      if (!(await validViewerToken(share, token))) return new Response("auth required", { status: 401 })
    }
    // viewer liveness for the private meta surface; throttled to once a
    // minute so reconnect storms cannot churn SQLite (worker parity)
    if ((share.lastViewerAt ?? 0) < Date.now() - 60000) {
      try { db.query("UPDATE shares SET lastViewerAt = ? WHERE id = ?").run(Date.now(), share.id) } catch {}
    }
    return new Response(null, { status: 200 }) // upgraded in fetch() below
  }

  // /s/<id>/snapshot - the human spelling of the snapshot download.
  // OFF BY DEFAULT (SNAPSHOT_ENDPOINT=1): the build costs one internal read
  // per asset plus the assembly CPU, and every other consumer uses the
  // viewer's download button or tools/osh-snapshot.mjs instead.
  const ps = snapshotsEnabled() ? path.match(/^\/s\/([0-9a-f]{32})\/snapshot\/?$/) : null
  if (ps && req.method === "GET") {
    const share = q.share(ps[1])
    if (!share) return json(404, { error: "gone" })
    if (share.auth && !(await validViewerToken(share, bearer(req) || cookieToken(req, ps[1])))) {
      return json(401, { authRequired: true })
    }
    const items = redactItems(shareData(share), privateFacts(share))
    const body = JSON.stringify(items).replace(/</g, "\\u003c")
    let sessionID = ""
    for (const it of items as Array<{ type: string; data?: { id?: string; parentID?: string } }>) {
      if (it.type === "session" && it.data && !it.data.parentID) {
        sessionID = it.data.id ?? ""
        break
      }
    }
    const priv = share.auth ? (JSON.parse(share.private || "{}") as Record<string, unknown>) : {}
    const island = snapshotIsland(share, body, sessionID, priv, snapshotAttachments(share.id, body))
    const dl = new URL(url.toString())
    dl.searchParams.set("download", "1")
    return serveSnapshot(dl, ps[1], island)
  }
  const am = path.match(/^\/api\/share\/([0-9a-f]{32})\/auth$/)
  if (am && req.method === "POST") return shareAuthRoute(am[1], await bodyJson(req), req)

  // share-referencing ops need a REAL share id (32 hex); the bare POST
  // create keeps its flexible hex suffix (routing convention)
  const sm = path.match(/^\/api\/share\/([0-9a-f]+)(\/sync|\/data|\/snapshot|\/og\.png|\/meta|\/attachment\/[0-9a-f]{64}|)$/)
  if (!sm) return staticOr404(req, url)
  const id = sm[1]
  const op = sm[2]
  if (id.length !== 32 && !(req.method === "POST" && op === "")) return staticOr404(req, url)
  if (op.startsWith("/attachment/") && req.method !== "GET") return json(405, { error: "method not allowed" })

  if (req.method === "GET" && op.startsWith("/attachment/")) {
    // one stored payload for the viewer: the read gate of /data, the
    // type decided by the bytes (tools/attachment-type.mjs)
    const share = q.share(id)
    if (!share) return json(404, { error: "not found" })
    if (share.auth && !(await validViewerToken(share, bearer(req) || cookieToken(req, id)))) return json(401, { authRequired: true })
    const row = db.query("SELECT name, data, packed FROM attachments WHERE shareId = ? AND hash = ?").get(id, op.slice(12)) as { name?: string; data: string | Uint8Array; packed?: number } | null
    if (!row) return json(404, { error: "no such attachment" })
    return attachmentResponse(op.slice(12), { bytes: attachmentBytes(row), name: row.name }, req.headers.get("if-none-match") ?? "", !!share.auth)
  }

  if (req.method === "POST" && op === "") {
    const auth = bearer(req)
    if (auth && CREATE_TOKEN && auth === CREATE_TOKEN) return httpCreate(await bodyJson(req), null, 0)
    const rawBody = await bodyJson(req)
    const chk = await createCheck(auth, rawBody.set)
    if (!chk.ok) return json(chk.httpStatus, { error: chk.error })
    return httpCreate(rawBody, chk.userId ?? null, chk.ttlMaxHours ?? 0, chk.defaultTtlHours ?? 0, chk.tokenId ?? null, chk.setA ?? null)
  }
  if (req.method === "POST" && op === "/sync") {
    const body = await bodyJson(req, 8_000_000)
    if (body._tooLarge) return json(413, { error: "payload too large", reason: "too_large", fatal: true })
    const ident = await resolveIdentity(req, body)
    // built field by field: a client-supplied viaSocket would pass the gate
    const r = applySync(id, { secret: body.secret, ownerId: ident.ownerId, root: ident.root, tokenId: ident.tokenId, tokenKind: ident.tokenKind, data: body.data ?? [], status: body.status, busy: body.busy, why: body.why })
    // a refusal the request's own shape causes is final for it (worker parity)
    return json(r.status, r.status === 400 || r.status === 413 ? { ...r.body, reason: r.status === 413 ? "too_large" : "bad_frame", fatal: true } : r.body)
  }
  if (req.method === "GET" && op === "/meta") {
    // PRIVATE meta (summaries, owner, liveness): root or the share's
    // owner only. Viewers never see this surface - the page itself is
    // their whole world; anything else only leaks.
    const ident = await resolveIdentity(req, {})
    if (!ident.root && !ident.ownerId) return json(403, { ok: false, error: "meta is admin/owner only" })
    const share = q.share(id)
    if (!share) return json(404, { error: "gone" })
    if (!ident.root) {
      if (ident.tokenKind === "scoped" ? ident.tokenId !== share.creatorTokenId : ident.ownerId !== share.ownerId) {
        return json(403, { ok: false, error: ident.tokenKind === "scoped" ? "scoped tokens read meta of shares they created" : "not your share" })
      }
    }
    // summaries stamped at write; backfill once for shares predating that
    let summaries: Record<string, Record<string, unknown>> = {}
    try { summaries = JSON.parse(share.summaries || "{}") } catch {}
    if (!Object.keys(summaries).length) {
      const rows = db.query("SELECT item, del FROM items WHERE shareId = ? AND key LIKE 'session/%'").all(id) as Array<{ item: string; del: number }>
      for (const r of rows) {
        if (r.del) continue
        const it = JSON.parse(r.item) as Record<string, any>
        const sid = it.sessionID ?? it.data?.id ?? ""
        if (sid) summaries[sid] = summaryFromSession(it)
      }
      db.query("UPDATE shares SET summaries = ? WHERE id = ?").run(JSON.stringify(summaries), id)
    }
    const ttlH = share.ttlHours || Math.floor((share.ttlDays ?? 90) * 24)
    return json(200, {
      ok: true,
      id: share.id, sessionID: share.sessionID, status: displayStatus(share), rev: share.rev,
      title: share.title ?? null, paused: !!share.paused,
      createdAt: share.createdAt, lastActive: share.lastActive, pluginSeen: share.pluginSeen,
      ownerId: share.ownerId, creatorTokenId: share.creatorTokenId ?? null,
      frozen: !!share.frozen, custom: JSON.parse(share.custom || "{}"),
      auth: share.auth ? { set: true } : null,
      viewerSessions: (JSON.parse(share.tokens || "[]") as unknown[]).length,
      lastViewerAt: (share as any).lastViewerAt ?? 0,
      // the TTL runs from the last WRITE (the sweep prunes on
      // lastActive + ttl), so the reported expiry moves with every sync
      ttlHours: ttlH, expiresAt: ttlH > 0 ? (share.lastActive ?? share.createdAt) + ttlH * 3600000 : 0,
      summaries,
    })
  }

  if (req.method === "GET" && op === "/data") {
    const share = q.share(id)
    if (!share) return json(404, { data: [], status: "gone", rev: 0 })
    if (share.auth && !(await validViewerToken(share, bearer(req) || cookieToken(req, id)))) {
      return json(401, { authRequired: true })
    }
    const params = new URL(req.url).searchParams
    // `since` handshake (worker parity) for a one-shot catch-up: unchanged
    // rev answers an empty set; a changed rev answers only the items
    // touched since. A catch-up is not presence (the viewer is not
    // counted). Only when the caller actually PASSED since (Number(null)
    // is 0,
    // which would collide with a fresh share's rev 0)
    const sinceRaw = params.get("since")
    if (sinceRaw !== null) {
      const since = Number(sinceRaw)
      if (Number.isFinite(since)) {
        if (since === share.rev) {
          return json(200, { v: 2, data: [], status: displayStatus(share), rev: share.rev, ...(share.title ? { title: share.title } : {}), ...busyProp(share) })
        }
        // worker parity: a share past the single-response ceiling answers a
        // delta poll with 413 (the scan would read every row per tick); its
        // stream rides the socket
        if (messageBytes(share) > MAX_CACHE_JSON) return json(413, { error: "share exceeds the single-response limit", paged: true })
        const delta = db.query("SELECT item FROM items WHERE shareId = ? AND rev > ?").all(share.id, since) as Array<{ item: string }>
        return json(200, { v: 2, data: redactItems(delta.map((r) => JSON.parse(r.item)), privateFacts(share)), status: displayStatus(share), rev: share.rev, ...(share.title ? { title: share.title } : {}), ...busyProp(share) })
      }
    }
    // paged read (worker parity): skeleton + message index whole, bodies
    // one page at a time newest first; the private block rides the first
    // page of a gated share (auth is satisfied to reach here)
    if (params.get("paged") === "1") {
      const cursorRaw = params.get("cursor")
      const cursor = cursorRaw === null ? null : Number(cursorRaw)
      // `at` seeks: the page ENDING at this index position (the target
      // message plus what precedes it within the page budget), so a jump
      // to a far turn is one request instead of a page per step
      const atRaw = params.get("at")
      const at = atRaw === null ? null : Number(atRaw)
      const forward = params.get("dir") === "after"
      // the root session unless a subagent page asks for its own
      // worker parity: a session name that collides with Object.prototype is
  // refused on read (it is a key of plain-object maps over there)
  const askedSid = params.get("session")
  if (askedSid !== null && (!askedSid || askedSid.length > 256 || askedSid in Object.prototype)) return json(400, { error: "invalid session" })
  const sid = askedSid || share.sessionID
      const from = at !== null && Number.isFinite(at) ? Math.max(1, Math.min(at, messageIndex(share, sid).length || 1)) : Number.isFinite(cursor) ? cursor : null
      const body = messagePage(share, sid, from, forward, pageBudget(params.get("budget")))
      const payload: Record<string, unknown> = {
        v: 2, data: body.items, status: displayStatus(share), rev: share.rev, cursor: body.cursor, total: body.total,
        ...(share.title ? { title: share.title } : {}),
        ...busyProp(share),
      }
      if (cursorRaw === null && at === null) {
        const skeleton = skeletonItems(share)
        // every session's index rides the first page of ANY session: a
        // subagent page pages its own session with no second handshake
        // (capped: an absent index reads as "never fetched" viewer-side)
        const messages: Record<string, number[][]> = {}
        let tuples = 0
        {
          const own = messageIndex(share, sid)
          messages[sid] = own
          tuples += own.length
        }
        // the BOOT frame (no session named) carries every session's index;
        // a named session's first fetch (a subagent page) carries only its
        // own - the boot frame already delivered the rest (worker parity)
        if (!params.get("session")) {
          for (const it of skeleton as Array<{ type: string; data?: { id?: string } }>) {
            const s = it.type === "session" ? (it.data?.id ?? "") : ""
            if (!s || messages[s] !== undefined) continue
            const list = messageIndex(share, s)
            messages[s] = list
            tuples += list.length
            if (tuples > INDEX_TUPLE_CAP) break
          }
        }
        payload.index = { skeleton, messages }
        if (share.auth) payload.private = JSON.parse(share.private || "{}")
      }
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } })
    }
    // unpaged: the whole share in one response. Past the single-response
    // ceiling it is refused instead of rendered (worker parity)
    if (messageBytes(share) > MAX_CACHE_JSON) {
      return json(413, { error: "share exceeds the single-response limit", bytes: messageBytes(share), paged: true })
    }
    if (share.auth) {
      renderData(share)
      const hit = dataCache.get(share.id)
      // guard: rev alone doesn't cover private-only writes (pmeta merges
      // don't bump rev), so the cached authed variant must ALSO match the
      // row's current private block; on mismatch rebuild instead of
      // serving a pre-private public body to a logged-in viewer
      if (hit && hit.privData && hit.privJson === (share.private ?? "{}")) {
        return new Response(hit.privData, { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } })
      }
      dataCacheInvalidate(share.id)
      renderData(share)
      const fresh = dataCache.get(share.id)
      if (fresh?.privData) return new Response(fresh.privData, { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } })
    }
    return new Response(renderData(share), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } })
  }
  // frozen self-contained HTML of the share (worker parity): viewer bundle
  // inlined + share data as a JSON island. Read gate applies exactly as
  // /data — no bypass through the snapshot.
  if (req.method === "GET" && op === "/snapshot" && snapshotsEnabled()) {
    const share = q.share(id)
    if (!share) return json(404, { error: "gone" })
    if (share.auth && !(await validViewerToken(share, bearer(req) || cookieToken(req, id)))) {
      return json(401, { authRequired: true })
    }
    if (messageBytes(share) > MAX_CACHE_JSON) {
      return json(413, { ok: false, error: "share exceeds the single-response limit", bytes: messageBytes(share) })
    }
    const items = redactItems(shareData(share), privateFacts(share))
    const body = JSON.stringify(items).replace(/</g, "\\u003c")
    let sessionID = ""
    for (const it of items as Array<{ type: string; data?: { id?: string; parentID?: string } }>) {
      if (it.type === "session" && it.data && !it.data.parentID) { sessionID = it.data.id ?? ""; break }
    }
    if (!sessionID) {
      const s = (items as Array<{ type: string; data?: { id?: string } }>).find((i) => i.type === "session")
      sessionID = s?.data?.id ?? ""
    }
    const priv = share.auth ? (JSON.parse(share.private || "{}") as Record<string, unknown>) : {}
    const island = snapshotIsland(share, body, sessionID, priv, snapshotAttachments(share.id, body))
    return serveSnapshot(url, id, island)
  }
  // per-share OG card (worker parity), rendered once per rev
  if (req.method === "GET" && op === "/og.png") {
    const share = q.share(id)
    if (!share) return json(404, { error: "gone" })
    const meta = ogMetaOf(share)
    const cached = ogPngCache.get(id)
    if (cached && cached.rev === meta.rev) return new Response(cached.bytes, { status: 200, headers: { "content-type": "image/png", "cache-control": "public, max-age=300" } })
    try {
      const bytes = await renderOgPng({ title: meta.gated ? undefined : meta.title, status: meta.status, stats: meta.stats ?? {}, branding: { name: process.env.BRAND_NAME ?? "", accent: process.env.BRAND_ACCENT ?? "" }, style: process.env.OG_STYLE })
      ogPngCache.set(id, { rev: meta.rev, bytes })
      if (ogPngCache.size > 8) ogPngCache.delete(ogPngCache.keys().next().value as string)
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png", "cache-control": "public, max-age=300" } })
    } catch (e) {
      return json(500, { error: `og render failed: ${(e as Error)?.message ?? e}` })
    }
  }
  // #13: edit ANY share setting after creation (worker parity)
  if (req.method === "PATCH" && op === "") {
    if (id.length !== 32) return staticOr404(req, url)
    const body = await bodyJson(req)
    const share = q.share(id)
    if (!share) return json(404, { ok: false, error: "share not found" })
    const ident = await resolveIdentity(req, body)
    const gate = writeGate(share, { secret: body.secret, ownerId: ident.ownerId, root: ident.root, tokenId: ident.tokenId, tokenKind: ident.tokenKind })
    if (gate) return json(403, { ok: false, error: gate })
    const patch: Record<string, unknown> = {}
    if (body.authLogin !== undefined && body.authPassword !== undefined) {
      if ((body.authLogin === "") !== (body.authPassword === "")) return json(400, { error: "authLogin and authPassword must be set together" })
      patch.authLogin = String(body.authLogin)
      patch.authPassword = String(body.authPassword)
    }
    if (body.ttlHours !== undefined || body.ttlDays !== undefined) {
      const th = ttlHoursFrom(body as Record<string, unknown>)
      if (th === undefined) return json(400, { error: "ttlHours must be a positive number of hours" })
      patch.ttlHours = clampTtlHours(th, ident.ttlMaxHours ?? 0)
    }
    if (body.meta !== undefined) {
      if (!body.meta || typeof body.meta !== "object" || Array.isArray(body.meta)) return json(400, { error: "meta must be an object" })
      patch.custom = normCustom(body.meta)
    }
    // sticky custom title: "" clears (live session title applies again)
    if (body.title !== undefined) {
      if (typeof body.title !== "string") return json(400, { error: "title must be a string" })
      if (body.title.length > 300) return json(400, { error: "title too long (300 chars max)" })
      patch.title = body.title
    }
    // write-pause usable by the share user (freeze-parity, self-served)
    if (body.paused !== undefined) {
      if (typeof body.paused !== "boolean") return json(400, { error: "paused must be a boolean" })
      patch.paused = body.paused
    }
    if (!Object.keys(patch).length) return json(400, { error: "nothing to update (authLogin/authPassword, ttlHours, meta, title, paused)" })
    if (patch.authLogin !== undefined) {
      const wantAuth = patch.authLogin && patch.authPassword
      let sameAuth = false
      if (wantAuth && share.auth) {
        const auth = JSON.parse(share.auth) as { salt: string; loginHash: string; passHash: string }
        sameAuth = auth.loginHash === await pbkdf2(String(patch.authLogin), auth.salt)
          && auth.passHash === await pbkdf2(String(patch.authPassword), auth.salt)
      }
      if (wantAuth && !sameAuth) {
        db.query("UPDATE shares SET auth = ?, tokens = '[]', attempts = ? WHERE id = ?")
          .run(await makeAuth(String(patch.authLogin), String(patch.authPassword)), JSON.stringify({ ips: {}, total: 0, lockUntil: 0 }), id)
        console.log("[patch] auth updated, tokens rotated")
      } else if (!wantAuth && share.auth) {
        db.query("UPDATE shares SET auth = NULL WHERE id = ?").run(id)
        console.log("[patch] auth removed (owner action)")
      }
    }
    if (patch.ttlHours !== undefined) {
      db.query("UPDATE shares SET ttlHours = ?, ttlDays = ? WHERE id = ?").run(patch.ttlHours, Math.ceil((patch.ttlHours as number) / 24), id)
      console.log("[patch] ttl updated to", patch.ttlHours, "hours")
    }
    if (patch.custom !== undefined) {
      db.query("UPDATE shares SET custom = ? WHERE id = ?").run(JSON.stringify(patch.custom), id)
    }
    if (patch.title !== undefined) {
      const t = patch.title === "" ? null : String(patch.title).slice(0, 300)
      db.query("UPDATE shares SET title = ? WHERE id = ?").run(t, id)
      // root summary + cached /data envelope follow (worker parity)
      const summaries = JSON.parse(q.share(id)!.summaries || "{}") as Record<string, { title?: string }>
      if (t && summaries[share.sessionID]) {
        summaries[share.sessionID].title = t.slice(0, 200)
        db.query("UPDATE shares SET summaries = ? WHERE id = ?").run(JSON.stringify(summaries), id)
      }
      dataCacheInvalidate(id)
      console.log("[patch] title", t ? "set" : "cleared")
    }
    if (patch.paused !== undefined) {
      const wasPaused = !!share.paused
      db.query("UPDATE shares SET paused = ? WHERE id = ?").run(patch.paused ? 1 : 0, id)
      console.log("[patch] paused", !!patch.paused)
      const updated2 = q.share(id)!
      if (wasPaused !== !!updated2.paused) {
        // status-only frame: the page says "paused" (and back to the
        // stored status) without touching content or the rev
        broadcast(id, { op: "frame", status: displayStatus(updated2), rev: updated2.rev, items: [] })
        dataCacheInvalidate(id)
        ogPngCache.delete(id)
        if (wasPaused && !updated2.paused && updated2.status === "live") {
          // unpause with the plugin gone: re-arm the finalize clock (the
          // sweeper stood down for the whole pause)
          const after = resolvePolicy().finalizeAfterMs
          if (after > 0 && (updated2.pluginSeen ?? updated2.createdAt) + after <= Date.now()) {
            db.query("UPDATE shares SET finalizeAt = ? WHERE id = ?").run(Date.now() + after, id)
          }
        }
      }
    }
    const updated = q.share(id)!
    return json(200, { ok: true, id, ttlHours: ttlHoursOf(updated), auth: !!updated.auth, custom: JSON.parse(updated.custom || "{}"), title: updated.title ?? "", paused: !!updated.paused })
  }

  if (req.method === "DELETE" && op === "") {
    const body = await bodyJson(req)
    const share = q.share(id)
    if (!share) return json(404, { ok: true })
    // NEVER trust client-asserted root/ownerId here (H1: the raw body
    // reached writeGate and {"root":true} deleted any share by id).
    // Resolve identity from the bearer like every other write path.
    const ident = await resolveIdentity(req, body)
    const gate = writeGate(share, { secret: body.secret, ownerId: ident.ownerId, root: ident.root, tokenId: ident.tokenId, tokenKind: ident.tokenKind })
    if (gate) return json(403, { ok: false, error: gate })
    removeShare(id)
    return json(200, { ok: true })
  }
  return json(404, { error: "not found" })
}

async function resolveIdentity(req: Request, body: { secret?: string }): Promise<{ ownerId: string | null; root: boolean }> {
  if (body.secret) return { ownerId: null, root: false }
  const token = bearer(req)
  if (!token) return { ownerId: null, root: false }
  if (CREATE_TOKEN && token === CREATE_TOKEN) return { ownerId: null, root: true }
  const chk = await checkToken(token)
  return chk.kind === "user"
    ? { ownerId: chk.userId, root: false, tokenId: chk.tokenId, tokenKind: chk.tokenKind, ttlMaxHours: chk.kind === "user" ? ((JSON.parse(chk.token.limits).maxTtlHours || 0) || Math.floor((JSON.parse(chk.token.limits).maxTtlDays || 0) * 24)) : 0 }
    : { ownerId: null, root: false }
}

async function httpCreate(body: Record<string, unknown>, ownerId: string | null, ttlMax: number, ownerDefault = 0, tokenId: string | null = null, setA: Partial<TokenSet> | null = null): Promise<Response> {
  if (!body.sessionID || typeof body.sessionID !== "string" || body.sessionID in Object.prototype) return json(400, { error: "sessionID required" })
  // B4 Class A: the token's provisioned set overrides client values
  if (setA) {
    if (setA.authLogin !== undefined) { body.authLogin = setA.authLogin; body.authPassword = setA.authPassword ?? "" }
    if (setA.ttlHours !== undefined) body.ttlHours = setA.ttlHours
  }
  // explicit ttlHours wins (legacy ttlDays converts); else the owner's
  // stored default, re-clamped
  const ttlHours = clampTtlHours(ttlHoursFrom(body) ?? (ownerDefault || undefined), ttlMax)
  // a share born while its plugin is paused is not live (the socket create
  // path passes the same flag)
  const created = await createShare(body.sessionID, ttlHours, ownerId, String(body.authLogin ?? ""), String(body.authPassword ?? ""), normCustom(body.meta), tokenId, typeof body.title === "string" ? body.title : "", body.paused === true)
  if (!created) return json(409, { ok: false, error: "share exists" })
  const { id, secret } = created
  return json(200, { ok: true, id, secret, ttlHours })
}

function removeShare(id: string) {
  broadcast(id, { op: "frame", status: "gone", rev: 1, items: [] })
  db.query("DELETE FROM shares WHERE id = ?").run(id)
  db.query("DELETE FROM items WHERE shareId = ?").run(id)
  // the message index is derived data: it dies with the share's rows
  db.query("DELETE FROM msg_index WHERE shareId = ?").run(id)
  db.query("DELETE FROM msg_index_meta WHERE shareId = ?").run(id)
  db.query("DELETE FROM attachments WHERE shareId = ?").run(id)
  attScans.delete(id)
  viewerJoins.delete(id)
  const cached = dataCache.get(id)
  if (cached) {
    dataCacheBytes -= cached.bytes
    dataCache.delete(id)
  }
  // close viewer sockets: the gone frame already told them; closing moves
  // them onto the poll path, where the 404 renders the gone page (parity
  // with the worker, where the DO dies and takes the sockets with it)
  const set = viewers.get(id)
  if (set) {
    for (const ws of set) try { ws.close(1000, "gone") } catch {}
    viewers.delete(id)
  }
}

async function bodyJson(req: Request, maxBytes = 1_000_000): Promise<Record<string, unknown>> {
  try {
    const text = await req.text()
    // request-size cap before parse: a hostile client posting a huge
    // body must not burn CPU on the parse (the engine chunks at ~2 MB; a
    // sync body passes a larger cap of its own)
    if (text.length > maxBytes) return { _tooLarge: true }
    const b = JSON.parse(text)
    return b && typeof b === "object" ? (b as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function cookieToken(req: Request, shareId: string): string {
  const raw = req.headers.get("cookie") ?? ""
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === `osh_${shareId}`) return v.join("=")
  }
  return ""
}

// --- identity routes -------------------------------------------------------------

async function enrollRoute(body: Record<string, unknown>, req: Request): Promise<Response> {
  const now = Date.now()
  let codeRow: { id: string; hash: string; label: string; activationsLeft: number; used: number; expiresAt: number; disabled: number } | undefined
  if (body.code) {
    codeRow = db.query("SELECT * FROM codes WHERE hash = ?").get(await sha256hex(String(body.code))) as typeof codeRow
    if (!codeRow || codeRow.disabled || (codeRow.expiresAt && codeRow.expiresAt < now) || (codeRow.activationsLeft !== -1 && codeRow.activationsLeft <= 0)) {
      return json(403, { ok: false, error: "invalid code" })
    }
  } else if (authMode() !== "public" || !codelessOnboarding()) {
    // codeless onboarding is an explicit opt-in even on public servers
    // (default OFF): anonymous creating stays open, ACCOUNTS need a code
    return json(403, { ok: false, error: authMode() === "public" ? "code required (codeless onboarding disabled)" : "code required" })
  }
  if (!codeRow) {
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local"
    const row = db.query("SELECT * FROM rate WHERE ip = ?").get(ip) as { ip: string; n: number; resetAt: number } | undefined
    if (!row || row.resetAt < now) db.query("INSERT INTO rate (ip, n, resetAt) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET n = 1, resetAt = ?").run(ip, now + 3600000, now + 3600000)
    else if (row.n >= 10) return json(429, { ok: false, error: "too many enrollments, try later" })
    else db.query("UPDATE rate SET n = n + 1 WHERE ip = ?").run(ip)
    // GLOBAL backstop: x-forwarded-for is client-controlled when the
    // server is directly exposed (no trusted proxy), so per-IP limiting
    // alone is dodgeable — cap anonymous enrollments process-wide too
    const g = db.query("SELECT * FROM rate WHERE ip = '*'").get() as { n: number; resetAt: number } | undefined
    if (!g || g.resetAt < now) db.query("INSERT INTO rate (ip, n, resetAt) VALUES ('*', 1, ?) ON CONFLICT(ip) DO UPDATE SET n = 1, resetAt = ?").run(now + 3600000, now + 3600000)
    else if (g.n >= 100) return json(429, { ok: false, error: "too many enrollments, try later" })
    else db.query("UPDATE rate SET n = n + 1 WHERE ip = '*'").run()
  }
  if (codeRow) {
    // atomic budget consumption: the conditional UPDATE is the check AND
    // the decrement in one statement — two concurrent enrollments on a
    // 1-activation code cannot both pass (SELECT-then-UPDATE could)
    const consumed = db.query(
      "UPDATE codes SET used = used + 1, activationsLeft = CASE WHEN activationsLeft = -1 THEN -1 ELSE activationsLeft - 1 END WHERE id = ? AND disabled = 0 AND (expiresAt = 0 OR expiresAt >= ?) AND (activationsLeft = -1 OR activationsLeft > 0)",
    ).run(codeRow.id, now)
    if (!consumed.changes) return json(403, { ok: false, error: "invalid code" })
  }
  const label = String(body.label ?? "").trim().slice(0, 64) || (codeRow ? `${codeRow.label || "invite"}-${codeRow.used + 1}` : "user-" + randomId().slice(0, 4))
  const userId = "u_" + randomId().slice(0, 10)
  db.query("INSERT INTO users (id, label, createdAt, createdByCode) VALUES (?, ?, ?, ?)").run(userId, label, now, codeRow?.id ?? null)
  const token = await mint(userId, label, defaultLimits(), "full", { createdBy: codeRow ? codeRow.id : "enroll" })
  console.log(`[auth] enrolled ${userId} ${label}${codeRow ? " via code" : " codeless"}`)
  return json(200, { ok: true, token: token.value, userId, label })
}

async function meRoute(token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  const user = db.query("SELECT * FROM users WHERE id = ?").get(chk.userId) as { label: string; settings: string }
  const t = chk.token
  return json(200, { ok: true, userId: chk.userId, label: user.label, settings: JSON.parse(user.settings), token: { id: t.id, label: t.label, limits: JSON.parse(t.limits), createdBy: (t as TokenRow & { createdBy?: string }).createdBy ?? null, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, expiresAt: t.expiresAt } })
}

async function settingsRoute(token: string, patch: Record<string, unknown>): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  if (chk.tokenKind === "scoped") return json(403, { ok: false, error: "scoped tokens cannot edit settings" })
  const user = db.query("SELECT * FROM users WHERE id = ?").get(chk.userId) as { settings: string }
  const next = JSON.parse(user.settings) as Record<string, unknown>
  if (patch.defaultTtlDays !== undefined || patch.defaultTtlHours !== undefined) {
    const rawH = Number.isFinite(Number(patch.defaultTtlHours)) && Number(patch.defaultTtlHours) > 0
      ? Math.floor(Number(patch.defaultTtlHours))
      : Math.floor(Number(patch.defaultTtlDays) * 24)
    next.defaultTtlHours = Number.isFinite(rawH) && rawH > 0 ? Math.min(rawH, Math.max(1, MAX_TTL_DAYS * 24)) : Math.max(1, MAX_TTL_DAYS * 24)
    delete next.defaultTtlDays
  }
  db.query("UPDATE users SET settings = ? WHERE id = ?").run(JSON.stringify(next), chk.userId)
  return json(200, { ok: true, settings: next })
}

async function meSharesRoute(token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  // scoped tokens see ONLY the shares they created (worker parity)
  const rows = (chk.tokenKind === "scoped"
    ? db.query("SELECT id, sessionID, createdAt, status FROM shares WHERE ownerId = ? AND creatorTokenId = ?").all(chk.userId, chk.tokenId)
    : db.query("SELECT id, sessionID, createdAt, status FROM shares WHERE ownerId = ?").all(chk.userId)) as Array<{ id: string; sessionID: string; createdAt: number; status: string }>
  return json(200, { ok: true, shares: rows })
}

async function rotateRoute(body: Record<string, unknown>, token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  // limits and expiry are restrictions the minter imposed: a scoped token
  // rotating itself cannot raise either (label rename is fine)
  if (chk.tokenKind === "scoped" && (body.limits !== undefined || normExpiry(body) !== undefined)) return json(403, { ok: false, error: "scoped tokens cannot change their own limits or expiry" })
  db.query("UPDATE tokens SET revokedAt = ? WHERE id = ?").run(Date.now(), chk.token.id)
  // successor keeps the class (rotating scoped yields scoped); optional
  // label/limits overrides ride the rotation, unset = keep current; sets
  // always carry over - a rotated credential must not lose its named
  // configs. A scoped rotation TRANSFERS its shares to the successor, or
  // rotation would orphan the very pages it created (creatorTokenId is
  // the scope key)
  const label = body.label !== undefined ? String(body.label).slice(0, 64) : chk.token.label
  const limits = body.limits !== undefined ? normLimits(body.limits) : JSON.parse(chk.token.limits)
  const expiry = normExpiry(body)
  const fresh = await mint(chk.userId, label, limits, chk.token.kind === "scoped" ? "scoped" : "full", { createdBy: (chk.token as TokenRow & { createdBy?: string }).createdBy ?? "rotate", expiresAt: expiry !== undefined ? expiry : chk.token.expiresAt })
  if (Object.keys(chk.sets ?? {}).length) db.query("UPDATE tokens SET sets = ? WHERE id = ?").run(JSON.stringify(chk.sets), fresh.id)
  if (chk.token.kind === "scoped") db.query("UPDATE shares SET creatorTokenId = ? WHERE creatorTokenId = ?").run(fresh.id, chk.token.id)
  const expiresAt = expiry !== undefined ? expiry : chk.token.expiresAt
  return json(200, { ok: true, token: fresh.value, userId: chk.userId, tokenKind: fresh.kind, label, limits, expiresAt })
}

/** Edit a token's label and limits (rename, re-scope). Class, user and
 *  revocation state never change here. Authority: a full token edits ANY
 *  of its own user's tokens (scoped included); a scoped token edits only
 *  itself, and never its own limits. No bearer = admin route. */
async function tokenUpdateRoute(tokenId: string, body: Record<string, unknown>, bearerToken: string): Promise<Response> {
  const row = db.query("SELECT * FROM tokens WHERE id = ?").get(tokenId) as TokenRow | undefined
  if (!row) return json(404, { ok: false, error: "no such token" })
  if (row.revokedAt) return json(400, { ok: false, error: "token is revoked" })
  if (bearerToken) {
    const chk = await checkToken(bearerToken)
    if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
    const mine = row.userId === chk.userId
    const self = row.id === chk.token.id
    if (!mine || (chk.tokenKind === "scoped" && !self)) {
      return json(403, { ok: false, error: chk.tokenKind === "scoped" ? "scoped tokens can only edit themselves" : "not your token" })
    }
    if (chk.tokenKind === "scoped" && (body.limits !== undefined || normExpiry(body) !== undefined)) {
      return json(403, { ok: false, error: "scoped tokens cannot change their own limits or expiry" })
    }
  }
  const label = body.label !== undefined ? String(body.label).slice(0, 64) : row.label
  const limits = body.limits !== undefined ? JSON.stringify(normLimits(body.limits)) : row.limits
  const expiry = normExpiry(body)
  const expiresAt = expiry !== undefined ? expiry : row.expiresAt
  db.query("UPDATE tokens SET label = ?, limits = ?, expiresAt = ? WHERE id = ?").run(label, limits, expiresAt, tokenId)
  return json(200, { ok: true, token: { id: tokenId, label, limits: JSON.parse(limits), kind: row.kind === "scoped" ? "scoped" : "full", createdAt: row.createdAt, lastUsedAt: row.lastUsedAt, expiresAt } })
}

/** Self-service mint (worker parity): only FULL tokens may mint; scoped
 * mint target is the point - CI/agent credentials without authority. */
async function tokenSelfMintRoute(body: Record<string, unknown>, token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  if (chk.tokenKind === "scoped") return json(403, { ok: false, error: "scoped tokens cannot mint tokens" })
  const kind = body.kind === "scoped" ? "scoped" : "full"
  const t = await mint(chk.userId, String(body.label ?? ""), body.limits, kind, { createdBy: chk.tokenId ?? "self", expiresAt: normExpiry(body) ?? 0 })
  // sets ride the new token: explicit, else inherit the minter's
  const sets = body.sets !== undefined ? normSets(body.sets) : chk.sets ?? {}
  if (Object.keys(sets).length) db.query("UPDATE tokens SET sets = ? WHERE id = ?").run(JSON.stringify(sets), t.id)
  return json(200, { ok: true, token: t.value, id: t.id, userId: chk.userId, kind })
}

async function tokenSetsGetRoute(token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  return json(200, { ok: true, sets: setsPublicView(chk.sets) })
}

async function tokenSetsPutRoute(body: Record<string, unknown>, token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  if (chk.tokenKind === "scoped") return json(403, { ok: false, error: "scoped tokens cannot edit sets" })
  const sets = normSets(body.sets)
  db.query("UPDATE tokens SET sets = ? WHERE id = ?").run(JSON.stringify(sets), chk.tokenId)
  return json(200, { ok: true, sets: setsPublicView(sets) })
}

async function tokenDeleteRoute(token: string): Promise<Response> {
  const chk = await checkToken(token)
  if (chk.kind !== "user") return json(401, { ok: false, error: "invalid token" })
  db.query("UPDATE tokens SET revokedAt = ? WHERE id = ?").run(Date.now(), chk.token.id)
  const frozen = freezeIfNoValidTokens(chk.userId)
  return json(200, { ok: true, frozen })
}

/** Revocation kills control (worker parity): a user whose LAST valid
 * token is gone loses write access to ALL their shares - user token AND
 * share secret - until an admin unfreezes/reassigns. Viewing is never
 * touched. Rotation never lands here (replacement minted first). */
function freezeIfNoValidTokens(userId: string): boolean {
  const now = Date.now()
  // only FULL tokens keep the account alive (worker parity)
  const alive = (db.query("SELECT id FROM tokens WHERE userId = ? AND kind != 'scoped' AND revokedAt = 0 AND (expiresAt = 0 OR expiresAt > ?)").all(userId, now) as unknown[]).length
  if (alive) return false
  const n = db.query("UPDATE shares SET frozen = 1 WHERE ownerId = ? AND frozen = 0").run(userId).changes
  if (n > 0) {
    db.query("UPDATE users SET frozen = 1 WHERE id = ?").run(userId)
    console.log("[auth] no valid tokens left - froze", n, "shares of user", userId)
    return true
  }
  return false
}

async function adminRoute(req: Request, path: string, body: Record<string, unknown>): Promise<Response> {
  let m = path.match(/^\/api\/admin\/users\/([^/]+)\/(freeze|unfreeze)$/)
  if (m && req.method === "POST") {
    const userId = m[1]
    const freeze = m[2] !== "unfreeze"
    const user = db.query("SELECT id FROM users WHERE id = ?").get(userId)
    if (!user) return json(404, { ok: false, error: "no such user" })
    db.query("UPDATE users SET frozen = ? WHERE id = ?").run(freeze ? 1 : 0, userId)
    const n = (db.query("SELECT COUNT(*) c FROM shares WHERE ownerId = ?").get(userId) as { c: number }).c
    db.query("UPDATE shares SET frozen = ? WHERE ownerId = ?").run(freeze ? 1 : 0, userId)
    return json(200, { ok: true, frozen: freeze, shares: n })
  }
  m = path.match(/^\/api\/admin\/users\/([^/]+)$/)
  if (m && req.method === "DELETE") {
    const userId = m[1]
    const user = db.query("SELECT id FROM users WHERE id = ?").get(userId)
    if (!user) return json(404, { ok: false, error: "no such user" })
    if (String(body.mode ?? "") === "delete") {
      const rows = db.query("SELECT id FROM shares WHERE ownerId = ?").all(userId) as Array<{ id: string }>
      for (const r of rows) removeShare(r.id)
      db.query("UPDATE tokens SET revokedAt = ? WHERE userId = ?").run(Date.now(), userId)
      db.query("DELETE FROM users WHERE id = ?").run(userId)
      return json(200, { ok: true, mode: "delete", shares: rows.length })
    }
    db.query("UPDATE users SET frozen = 1 WHERE id = ?").run(userId)
    const n = (db.query("SELECT COUNT(*) c FROM shares WHERE ownerId = ?").get(userId) as { c: number }).c
    db.query("UPDATE shares SET frozen = 1 WHERE ownerId = ?").run(userId)
    return json(200, { ok: true, frozen: true, shares: n })
  }
  if (path === "/api/admin/users" && req.method === "POST") {
    const label = String(body.label ?? "").trim().slice(0, 64) || "user-" + randomId().slice(0, 4)
    const id = "u_" + randomId().slice(0, 10)
    db.query("INSERT INTO users (id, label, createdAt) VALUES (?, ?, ?)").run(id, label, Date.now())
    return json(200, { ok: true, userId: id, label })
  }
  if (path === "/api/admin/users" && req.method === "GET") {
    const users = db.query("SELECT * FROM users").all() as Array<{ id: string; label: string; createdAt: number; frozen: number; createdByCode?: string | null }>
    const tokens = db.query("SELECT * FROM tokens").all() as TokenRow[]
    const out = users.map((u) => {
      const toks = tokens.filter((t) => t.userId === u.id)
      const shares = (db.query("SELECT COUNT(*) c FROM shares WHERE ownerId = ?").get(u.id) as { c: number }).c
      return { id: u.id, label: u.label, createdAt: u.createdAt, frozen: !!u.frozen, createdByCode: u.createdByCode ?? null, shares, tokens: toks.length, tokensActive: toks.filter((t) => !t.revokedAt).length }
    })
    return json(200, { ok: true, users: out })
  }
  if (path === "/api/admin/tokens" && req.method === "POST") {
    const user = db.query("SELECT id FROM users WHERE id = ?").get(String(body.userId ?? ""))
    if (!user) return json(404, { ok: false, error: "no such user" })
    const t = await mint(String(body.userId), String(body.label ?? ""), body.limits, body.kind === "scoped" ? "scoped" : "full", { createdBy: "admin", expiresAt: normExpiry(body) ?? 0 })
    const sets = normSets(body.sets)
    if (Object.keys(sets).length) db.query("UPDATE tokens SET sets = ? WHERE id = ?").run(JSON.stringify(sets), t.id)
    return json(200, { ok: true, token: t.value, id: t.id, userId: body.userId, kind: t.kind })
  }
  if (path === "/api/admin/tokens" && req.method === "GET") {
    const tokens = db.query("SELECT * FROM tokens").all() as TokenRow[]
    return json(200, { ok: true, tokens: tokens.map((t) => ({ id: t.id, userId: t.userId, label: t.label, limits: JSON.parse(t.limits), createdBy: (t as TokenRow & { createdBy?: string }).createdBy ?? null, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, expiresAt: t.expiresAt, revoked: !!t.revokedAt, kind: t.kind === "scoped" ? "scoped" : "full" })) })
  }
  // code-lineage kill-switch: revoke every token of every user this
  // code onboarded (freezing each per the no-full-token rule)
  m = path.match(/^\/api\/admin\/codes\/([^/]+)\/revoke-lineage$/)
  if (m && req.method === "POST") {
    const codeId = m[1]
    const res = db.query("UPDATE codes SET disabled = 1 WHERE id = ?").run(codeId)
    if (!res.changes) return json(404, { ok: false, error: "no such code" })
    const users = db.query("SELECT id FROM users WHERE createdByCode = ?").all(codeId) as Array<{ id: string }>
    let revoked = 0
    let frozen = 0
    for (const u of users) {
      const r = db.query("UPDATE tokens SET revokedAt = ? WHERE userId = ? AND revokedAt = 0").run(Date.now(), u.id)
      revoked += r.changes ?? 0
      if (freezeIfNoValidTokens(u.id)) frozen++
    }
    return json(200, { ok: true, users: users.length, revoked, frozen, codeDisabled: true })
  }
  // bulk op: freeze every share a specific token created
  m = path.match(/^\/api\/admin\/tokens\/([^/]+)\/sets$/)
  if (m && req.method === "PUT") {
    const row = db.query("SELECT hash FROM tokens WHERE id = ?").get(m[1]) as { hash: string } | undefined
    if (!row) return json(404, { ok: false, error: "no such token" })
    const sets = normSets(body.sets)
    db.query("UPDATE tokens SET sets = ? WHERE id = ?").run(JSON.stringify(sets), m[1])
    return json(200, { ok: true, id: m[1], sets: setsPublicView(sets) })
  }
  m = path.match(/^\/api\/admin\/tokens\/([^/]+)\/freeze-shares$/)
  if (m && req.method === "POST") {
    const tokenId = m[1]
    const frozen = body.frozen === false ? 0 : 1
    const rows = db.query("SELECT id FROM shares WHERE creatorTokenId = ?").all(tokenId) as Array<{ id: string }>
    if (!rows.length) return json(404, { ok: false, error: "no shares created by that token" })
    for (const r of rows) {
      db.query("UPDATE shares SET frozen = ? WHERE id = ?").run(frozen, r.id)
      broadcast(r.id, { op: "frame", status: "frozen", rev: (q.share(r.id)?.rev ?? 0) + 1, items: [] })
    }
    return json(200, { ok: true, shares: rows.length })
  }
  m = path.match(/^\/api\/admin\/tokens\/([^/]+)$/)
  if (m && req.method === "DELETE") {
    const row = db.query("SELECT userId FROM tokens WHERE id = ?").get(m[1]) as { userId: string } | undefined
    const res = db.query("UPDATE tokens SET revokedAt = ? WHERE id = ?").run(Date.now(), m[1])
    if (!res.changes) return json(404, { ok: false, error: "no such token" })
    const frozen = row ? freezeIfNoValidTokens(row.userId) : false
    return json(200, { ok: true, frozen })
  }
  if (m && req.method === "PATCH") return tokenUpdateRoute(m[1], body, "")
  if (path === "/api/admin/codes" && req.method === "POST") {
    const activations = Math.floor(Number(body.activations))
    const left = Number.isFinite(activations) && activations >= 1 ? activations : -1
    const value = "osc_" + randomId()
    const id = "c_" + randomId().slice(0, 10)
    const expiresAt = Number(body.ttlHours) > 0 ? Date.now() + Number(body.ttlHours) * 3600000 : 0
    db.query("INSERT INTO codes (id, hash, label, activationsLeft, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)").run(id, await sha256hex(value), String(body.label ?? "").trim().slice(0, 64) || "invite", left, Date.now(), expiresAt)
    return json(200, { ok: true, code: value, id, activationsLeft: left })
  }
  if (path === "/api/admin/codes" && req.method === "GET") {
    const codes = db.query("SELECT * FROM codes").all() as Array<{ id: string; label: string; activationsLeft: number; used: number; createdAt: number; expiresAt: number; disabled: number }>
    return json(200, { ok: true, codes: codes.map((c) => ({ id: c.id, label: c.label, activationsLeft: c.activationsLeft, used: c.used, createdAt: c.createdAt, expiresAt: c.expiresAt, disabled: !!c.disabled })) })
  }
  m = path.match(/^\/api\/admin\/codes\/([^/]+)$/)
  if (m && req.method === "DELETE") {
    const res = db.query("UPDATE codes SET disabled = 1 WHERE id = ?").run(m[1])
    return res.changes ? json(200, { ok: true }) : json(404, { ok: false, error: "no such code" })
  }
  if (path === "/api/admin/shares" && req.method === "GET") {
    const rows = (db.query("SELECT id, sessionID, createdAt, ownerId, custom FROM shares").all() as Array<{ id: string; sessionID: string; createdAt: number; ownerId: string | null; custom: string }>)
      .map((r) => ({ ...r, custom: JSON.parse(r.custom || "{}") }))
    return json(200, { ok: true, shares: rows })
  }
  m = path.match(/^\/api\/admin\/shares\/([0-9a-f]+)\/reassign$/)
  if (m && req.method === "POST") {
    const user = db.query("SELECT id FROM users WHERE id = ?").get(String(body.userId ?? ""))
    if (!user) return json(404, { ok: false, error: "no such user" })
    db.query("UPDATE shares SET ownerId = ?, frozen = 0 WHERE id = ?").run(body.userId, m[1])
    return json(200, { ok: true })
  }
  m = path.match(/^\/api\/admin\/shares\/([0-9a-f]+)\/(freeze|unfreeze)$/)
  if (m && req.method === "POST") {
    const res = db.query("UPDATE shares SET frozen = ? WHERE id = ?").run(m[2] === "freeze" ? 1 : 0, m[1])
    if (!res.changes) return json(404, { ok: false, error: "no such share" })
    const share = q.share(m[1])
    if (share) broadcast(m[1], { op: "frame", status: m[2] === "freeze" ? "frozen" : share.status, rev: share.rev + 1, items: [] })
    return json(200, { ok: true })
  }
  return json(404, { error: "not found" })
}

async function shareAuthRoute(id: string, body: Record<string, unknown>, req: Request): Promise<Response> {
  const share = q.share(id)
  if (!share) return json(404, { ok: false, error: "share not found" })
  if (!share.auth) return json(200, { ok: true, note: "no auth required" })
  const auth = JSON.parse(share.auth) as { salt: string; loginHash: string; passHash: string }
  // normalize: the column default is '{}' whose .ips is undefined (that
  // 500'd every login before)
  const attempts = (() => {
    try {
      const a = JSON.parse(share.attempts) as { ips?: Record<string, { fails: number; lockUntil: number; streak: number; at?: number }>; total?: number; lockUntil?: number }
      return { ips: a.ips ?? {}, total: a.total ?? 0, lockUntil: a.lockUntil ?? 0 }
    } catch { return { ips: {}, total: 0, lockUntil: 0 } }
  })()
  // NOTE: x-forwarded-for is only meaningful behind a trusted proxy that
  // overwrites it — the per-IP lock is best-effort; the per-share global
  // counters are the real brake on this backend.
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local"
  const now = Date.now()
  const ipState = attempts.ips[ip] ?? { fails: 0, lockUntil: 0, streak: 0 }
  attempts.ips[ip] = ipState
  const lockedFor = Math.max(ipState.lockUntil - now, attempts.lockUntil - now)
  if (lockedFor > 0) return json(429, { ok: false, error: "locked", retryAfterMs: lockedFor })
  const [loginHash, passHash] = await Promise.all([pbkdf2(String(body.login ?? ""), auth.salt), pbkdf2(String(body.password ?? ""), auth.salt)])
  if (loginHash !== auth.loginHash || passHash !== auth.passHash) {
    ipState.fails += 1
    ipState.streak += 1
    ipState.at = now
    attempts.total += 1
    if (ipState.fails >= 5) {
      ipState.lockUntil = now + Math.min(60000 * 2 ** (ipState.streak - 5), 86400000)
      ipState.fails = 0
    }
    if (attempts.total >= 20) attempts.lockUntil = now + 86400000
    // bound the tracker (distributed probes must not grow the row forever)
    const ips = Object.entries(attempts.ips)
    if (ips.length > 100) {
      ips.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
      attempts.ips = Object.fromEntries(ips.slice(0, 100))
    }
    db.query("UPDATE shares SET attempts = ? WHERE id = ?").run(JSON.stringify(attempts), id)
    return json(401, { ok: false, error: "wrong credentials", retryAfterMs: Math.max(ipState.lockUntil - now, attempts.lockUntil - now, 0) })
  }
  delete attempts.ips[ip]
  attempts.total = Math.max(0, attempts.total - 1)
  // an elapsed global lock no longer counts (one failure/day must not
  // keep the share read-locked forever)
  if (attempts.lockUntil && attempts.lockUntil <= now) {
    attempts.lockUntil = 0
    attempts.total = 0
  }
  const token = randomId() + randomId()
  const tokens = [{ token, expires: now + 7 * 86400000 }, ...JSON.parse(share.tokens)].slice(0, 5)
  db.query("UPDATE shares SET tokens = ?, attempts = ?, lastViewerAt = ? WHERE id = ?").run(JSON.stringify(tokens), JSON.stringify(attempts), now, id)
  const cookie = `osh_${id}=${token}; Path=/; Max-Age=${7 * 86400}; HttpOnly; Secure; SameSite=Lax`
  return json(200, { setCookie: cookie, body: { ok: true } }, { "set-cookie": cookie })
}

// --- static viewer -------------------------------------------------------------

// link-preview crawlers (Discord/Telegram/Slack/... never run the SPA)
// get index.html with og:/twitter: tags injected from the BRAND_* env.
// og:title carries the DEPLOYMENT name, never the session title.
const CRAWLER_RE = /(discordbot|discordapp|telegrambot|slackbot|slack-imgproxy|facebookexternalhit|facebookcatalog|whatsapp|twitterbot|x-bot|linkedinbot|pinterestbot|skypeuripreview|snapchat|bluefish|mattermost|gitter|flowdock)/i

function htmlEscape(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
}

/** Frozen self-contained HTML snapshot (worker serveSnapshot parity):
 * viewer bundle inlined from disk, share data as a JSON island. */
// per-share OG card renderer shared with the worker (satori + resvg-wasm;
// Bun imports the wasm module natively)
import { renderOgPng } from "../share-worker/og/og-card.js"
import { buildSnapshotHtml } from "../tools/snapshot-builder.mjs"
import { tupleOf, pageBefore, pageAfter, indexOfMessage, INDEX_TUPLE_CAP, INDEX_SCHEMA, pageBudget, isExternalSession, PRUNE_VERSION } from "../tools/share-index.mjs"
import { fitItem } from "../tools/fit-item.mjs"
import { attachmentResponse, decodeBase64, encodeBase64 } from "../tools/attachment-type.mjs"
import { compressBytes, decompressBytes } from "../tools/block-codec.mjs"
import { ATT_HASH_RE, ATT_MAX_B64 } from "../share-worker/store.mjs"

// ---- attachments ----------------------------------------------------------
// Payloads moved out of messages too large for the item cap (worker parity,
// see share-worker/store.mjs): the page keeps `media:<sha256>` references
// and the viewer fetches the bytes by hash. Never page items and never
// broadcast. A payload no message references any more is deleted by a scan
// of the message bodies, never by a running count.
const ATT_SWEEP_MS = 24 * 60 * 60_000
const ATT_LIST_MAX = 2000
const ATT_CAPS = { atts: true }
const envMs = (name: string, fallback: number) => {
  const n = Number(process.env[name])
  return n > 0 ? n : fallback
}
/** when each share last had its payloads swept (an in-memory throttle:
 *  a restarted server simply scans once more) */
const attScans = new Map<string, number>()

/** A stored payload back to the bytes the plugin sent: a row from before
 *  the byte format holds base64 text, a newer one the bytes themselves
 *  (compressed when `packed`; worker parity). */
function attachmentBytes(row: { data: string | Uint8Array; packed?: number }): Uint8Array {
  if (typeof row.data === "string") return decodeBase64(row.data)
  return row.packed ? decompressBytes(row.data) : row.data
}

/** The attachment hashes the share holds, for a plugin's handshake: it
 *  sends none of them twice. Capped: past the cap a replay resends. */
function attachmentList(shareId: string): Array<[string, number]> {
  return (db.query("SELECT hash FROM attachments WHERE shareId = ? LIMIT ?").all(shareId, ATT_LIST_MAX) as Array<{ hash: string }>).map((r) => [r.hash, 1])
}

/** Delete the payloads no message shows any more. A payload younger than
 *  the grace waits (its message may still be travelling: attachments ride
 *  ahead of it). One scan per interval, or per the daily sweep when the
 *  frame itself removed and rewrote no message. Returns the hashes
 *  deleted (the ack tells the plugin, which would otherwise never send
 *  them again). Runs inside the caller's transaction. */
function sweepAttachments(shareId: string, now: number, sweepOnly: boolean): string[] {
  const last = attScans.get(shareId)
  const wait = sweepOnly ? ATT_SWEEP_MS : envMs("ATTACHMENT_GC_EVERY_MS", 5 * 60_000)
  if (last !== undefined && now - last < wait) return []
  attScans.set(shareId, now)
  const held = db.query("SELECT hash, written FROM attachments WHERE shareId = ?").all(shareId) as Array<{ hash: string; written: number }>
  if (!held.length) return []
  const referenced = new Set<string>()
  const bodies = db.query("SELECT item FROM items WHERE shareId = ? AND key LIKE 'message/%' AND del = 0 AND item LIKE '%media:%'").all(shareId) as Array<{ item: string }>
  for (const row of bodies) for (const m of String(row.item).matchAll(/media:([0-9a-f]{64})/g)) referenced.add(m[1])
  const grace = envMs("ATTACHMENT_GC_GRACE_MS", 60 * 60_000)
  const gone: string[] = []
  for (const row of held) {
    if (referenced.has(row.hash) || now - row.written <= grace) continue
    db.query("DELETE FROM attachments WHERE shareId = ? AND hash = ?").run(shareId, row.hash)
    gone.push(row.hash)
  }
  return gone
}

const ogPngCache = new Map<string, { rev: number; bytes: Uint8Array }>()

/** Share stats for crawler tags (worker ShareDO /og parity): counted
 * from the message index and the skeleton rows, no body loaded. */
function ogMetaOf(share: ShareRow) {
  if (share.auth) return { ok: true as const, gated: true, status: displayStatus(share), rev: share.rev }
  const skeleton = skeletonItems(share) as Array<{ type: string; sessionID?: string; data?: any }>
  const root = share.sessionID
  let title = ""
  let model = ""
  for (const it of skeleton) {
    if (it.type === "session" && it.data && (it.data.id === root || !it.data.parentID)) title = title || it.data.title || ""
    if (it.type === "model" && it.sessionID === root && !model) model = it.data?.name ?? ""
  }
  let turns = 0
  let tools = 0
  let first = 0
  let last = 0
  for (const t of messageIndex(share, root)) {
    const c = t[1] || 0
    if (c) { if (!first || c < first) first = c; if (c > last) last = c }
    if (t[3] === "user") turns++
    tools += t[4] || 0
  }
  // sticky custom title wins over the live session title
  if (share.title) title = share.title
  return { ok: true as const, gated: false, title: title || "shared session", status: displayStatus(share), rev: share.rev, stats: { turns, tools, durationMs: first && last ? last - first : 0, model } }
}

/** Frozen self-contained HTML snapshot (worker serveSnapshot parity):
 * viewer bundle inlined from disk, share data as a JSON island. */
async function serveSnapshot(url: URL, id: string, island: string): Promise<Response> {
  const index = Bun.file(join(VIEWER_DIR, "index.html"))
  if (!(await index.exists())) return json(502, { error: "viewer assets unavailable" })
  const html = await buildSnapshotHtml({
    html: await index.text(),
    island,
    readAsset: async (name) => {
      const f = Bun.file(join(VIEWER_DIR, "assets", name))
      return (await f.exists()) ? await f.text() : null
    },
  })
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  if (url.searchParams.has("download")) headers["content-disposition"] = `attachment; filename="openshare-${id}.html"`
  return new Response(html, { headers })
}

async function ogIndex(url: URL): Promise<Response> {
  const index = Bun.file(join(VIEWER_DIR, "index.html"))
  const name = process.env.BRAND_NAME ?? "openshare"
  const desc = process.env.BRAND_DESCRIPTION ?? "shared agent sessions, self-hosted"
  const accent = process.env.BRAND_ACCENT ?? ""
  let image = process.env.BRAND_OG_IMAGE ?? process.env.BRAND_LOGO_URL ?? ""
  if (image && image.startsWith("/")) image = url.origin + image
  let ogTitle = process.env.BRAND_OG_TITLE ?? `${name} · Open(code)Share`
  let ogDesc = desc
  let card = image ? "summary_large_image" : "summary"
  // per-share tags (worker parity): title/stat line only for UNGATED
  // shares — a preview must never leak what a gated share contains
  const sm = url.pathname.match(/^\/s\/([0-9a-f]{32})/)
  if (sm) {
    const share = q.share(sm[1])
    if (share) {
      const meta = ogMetaOf(share)
      image = `${url.origin}/api/share/${sm[1]}/og.png?v=${meta.rev}`
      card = "summary_large_image"
      if (!meta.gated) {
        ogTitle = String(meta.title ?? "shared session").slice(0, 96)
        const s = meta.stats as { turns?: number; tools?: number; durationMs?: number; model?: string }
        const bits: string[] = []
        if (s.turns) bits.push(`${s.turns} turn${s.turns === 1 ? "" : "s"}`)
        if (s.tools) bits.push(`${s.tools} tool${s.tools === 1 ? "" : "s"}`)
        if ((s.durationMs ?? 0) >= 60000) {
          const min = Math.round((s.durationMs ?? 0) / 60000)
          bits.push(min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${min % 60}m`)
        }
        if (s.model) bits.push(s.model)
        ogDesc = bits.join(" · ") || desc
      } else {
        ogDesc = "Private share — log in to view"
      }
    }
  }
  const tags = [
    `<meta property="og:title" content="${htmlEscape(ogTitle)}">`,
    `<meta property="og:description" content="${htmlEscape(ogDesc)}">`,
    `<meta property="og:site_name" content="${htmlEscape(name)}">`,
    `<meta name="twitter:card" content="${card}">`,
    `<meta name="twitter:title" content="${htmlEscape(ogTitle)}">`,
    `<meta name="twitter:description" content="${htmlEscape(ogDesc)}">`,
  ]
  if (accent) tags.push(`<meta name="theme-color" content="${htmlEscape(accent)}">`)
  if (image) {
    tags.splice(3, 0, `<meta property="og:image" content="${htmlEscape(image)}">`)
    tags.push(`<meta name="twitter:image" content="${htmlEscape(image)}">`)
  }
  const html = (await index.text()).replace(/<head>/i, "<head>\n    " + tags.join("\n    "))
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } })
}

async function staticOr404(req: Request, url: URL): Promise<Response> {
  if (!existsSync(VIEWER_DIR)) return json(404, { error: "not found" })
  const isSpa = url.pathname === "/" || url.pathname.startsWith("/s/")
  if (isSpa && CRAWLER_RE.test(req.headers.get("user-agent") ?? "")) {
    const index = Bun.file(join(VIEWER_DIR, "index.html"))
    if (await index.exists()) return await ogIndex(url)
  }
  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1)
  // `_headers` is the Workers asset config (dist/public/_headers), not a page
  const file = rel === "_headers" ? null : Bun.file(join(VIEWER_DIR, rel))
  if (file && (await file.exists())) {
    // every file under assets/ carries a content hash in its name
    return new Response(file, { headers: { "cache-control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache" } })
  }
  if (isSpa) {
    const index = Bun.file(join(VIEWER_DIR, "index.html"))
    if (await index.exists()) return new Response(index, { headers: { "cache-control": "no-cache" } })
  }
  return json(404, { error: "not found" })
}

// --- websockets -----------------------------------------------------------------

// --- websockets -----------------------------------------------------------------

/** The plugin's data socket (worker parity): one per share. Per-socket
 * state lives in Bun's `data`; frames run one at a time per SHARE (the
 * worker serializes them on the share's object), so the handshake's auth
 * round-trips finish before any sync is gated. */
type PluginData = {
  kind: "plugin"
  shareId: string
  token: string
  /** handshake completed: ident authorizes sync/delete on this share */
  a: boolean
  ident: { ownerId: string | null; root: boolean; tokenId: string | null; tokenKind: string | null }
  checkedAt: number
}
type ViewerData = { kind: "viewer"; shareId: string; since?: string; delta?: string; paged?: string }
type WsData = PluginData | ViewerData

/** Every plugin socket per share: presence (finalize stands down while one
 * is attached) and the viewer-aware cadence's signal path. */
const pluginSockets = new Map<string, Set<Bun.WebSocket<WsData>>>()
/** Frame queue per share (worker parity: one chain per share object). */
const shareChains = new Map<string, Promise<unknown>>()
const enqueue = (shareId: string, run: () => Promise<unknown>) => {
  const next = (shareChains.get(shareId) ?? Promise.resolve()).then(run, run)
  shareChains.set(shareId, next.catch(() => {}))
  return next
}
const pluginAttached = (shareId: string, except?: Bun.WebSocket<WsData>) => {
  for (const ws of pluginSockets.get(shareId) ?? []) {
    // a closing socket is still in the set; only an open one is presence
    if (ws !== except && ws.readyState === 1 && (ws.data as PluginData).a) return true
  }
  return false
}

/** Presence older than this is not trusted (worker parity): those
 * sockets are closed so the handshake either revives (the plugin
 * reconnects and re-attaches) or ends (the close arms the finalize). */
const PRESENCE_STALE_MS = 24 * 3600 * 1000
function stalePresence(share: ShareRow) {
  if (Date.now() - share.pluginSeen < PRESENCE_STALE_MS) return
  for (const ws of pluginSockets.get(share.id) ?? []) {
    try { ws.close(4000, "presence stale") } catch {}
  }
}

/** The plugin's last socket closed without a goodbye: arm the finalize
 * clock. A second attached socket (a reconnect racing its predecessor's
 * close) keeps the share live. */
function pluginGone(shareId: string, except: Bun.WebSocket<WsData>) {
  if (pluginAttached(shareId, except)) return
  const share = q.share(shareId)
  if (!share || share.status !== "live") return
  const after = resolvePolicy().finalizeAfterMs
  if (after <= 0) return
  db.query("UPDATE shares SET finalizeAt = ? WHERE id = ?").run(Date.now() + after, shareId)
}

async function pluginInit(ws: Bun.WebSocket<WsData>, data: PluginData, frame: Frame, send: (obj: unknown) => void) {
  if (frame.create) {
    const createBody = frame.create as Record<string, unknown>
    if (typeof createBody.sessionID !== "string" || !createBody.sessionID || createBody.sessionID in Object.prototype) return send({ op: "init", ok: false, error: "sessionID required" })
    // the id is the plugin's choice: a taken id is a collision, never a
    // re-initialize over stored items
    if (q.share(data.shareId)) {
      send({ op: "init", ok: false, error: "share exists" })
      try { ws.close(4009, "exists") } catch {}
      return
    }
    const chk = await createCheck(data.token, createBody.set)
    if (!chk.ok) return send({ op: "init", ok: false, error: chk.error })
    // B4 Class A: provisioned set overrides client values
    if (chk.setA) {
      if (chk.setA.authLogin !== undefined) { createBody.authLogin = chk.setA.authLogin; createBody.authPassword = chk.setA.authPassword ?? "" }
      if (chk.setA.ttlHours !== undefined) createBody.ttlHours = chk.setA.ttlHours
    }
    // explicit ttlHours wins (legacy ttlDays converts); else default
    const ttlHours = clampTtlHours(ttlHoursFrom(createBody) ?? (chk.defaultTtlHours || undefined), chk.ttlMaxHours ?? 0)
    const created = await createShare(String(createBody.sessionID), ttlHours, chk.userId ?? null, String(createBody.authLogin ?? ""), String(createBody.authPassword ?? ""), normCustom(createBody.meta), chk.tokenId ?? null, typeof createBody.title === "string" ? createBody.title : "", createBody.paused === true, data.shareId).catch(() => null)
    if (!created) {
      // lost the create race for this id (a retried handshake)
      send({ op: "init", ok: false, error: "share exists" })
      try { ws.close(4009, "exists") } catch {}
      return
    }
    const { id, secret } = created
    data.a = true
    data.ident = { ownerId: chk.userId ?? null, root: !!CREATE_TOKEN && data.token === CREATE_TOKEN, tokenId: chk.tokenId ?? null, tokenKind: chk.tokenKind ?? null }
    data.checkedAt = Date.now()
    return send({ op: "init", ok: true, id, secret, rev: 0, status: createBody.paused === true ? "paused" : "live", paused: createBody.paused === true, ttlHours, policy: resolvePolicy(), auth: !!createBody.authLogin && !!createBody.authPassword, viewers: viewerCount(data.shareId), joins: viewerJoins.get(data.shareId) ?? 0, caps: ATT_CAPS, atts: [] })
  }
  if (frame.attach) {
    const attach = frame.attach as Record<string, unknown>
    // one socket, one share: the socket was opened for data.shareId, so
    // the attach frame cannot name another (authorizing B, writing A)
    if (String(attach.id ?? "") !== data.shareId) return send({ op: "init", ok: false, error: "share not found" })
    const share = q.share(data.shareId)
    if (!share) return send({ op: "init", ok: false, error: "share not found" })
    // owner-token control: the socket's bearer may own the share even
    // without the secret; root administers everything
    const chk = await checkToken(data.token)
    const ownerId = chk.kind === "user" ? chk.userId : null
    const root = chk.kind === "root"
    const tokenId = chk.kind === "user" ? chk.tokenId : null
    const tokenKind = chk.kind === "user" ? chk.tokenKind : null
    const gate = writeGate(share, { secret: attach.secret, ownerId, root, tokenId, tokenKind })
    if (gate) return send({ op: "init", ok: false, error: gate })
    data.a = true
    data.ident = { ownerId, root, tokenId, tokenKind }
    data.checkedAt = Date.now()
    // attach = the plugin is actively here: cancel finalize, note the
    // contact, and keep TTL from expiring under a live-but-quiet session
    db.query("UPDATE shares SET pluginSeen = ?, lastActive = ?, finalizeAt = NULL WHERE id = ?").run(Date.now(), Date.now(), share.id)
    // sessions another tool started, stored by an older plugin, go now
    // (worker parity: the attach pass); a share never read since the
    // index shipped builds it first
    if ((share.pruned ?? 0) < PRUNE_VERSION) {
      messageIndex(share, share.sessionID)
      db.transaction(() => pruneExternalSessions(share, new Set<string>(JSON.parse(share.dropped || "[]")), [], NO_LINKS))()
    }
    // resume retroactively applies/updates/clears the read gate (worker parity).
    // The plugin sends BOTH fields on EVERY attach — only rotate when the
    // credentials actually CHANGED (an unconditional re-hash logged every
    // viewer out on each turn-mode reconnect)
    if (attach.authLogin !== undefined && attach.authPassword !== undefined) {
      const wantAuth = attach.authLogin && attach.authPassword
      let sameAuth = false
      if (wantAuth && share.auth) {
        const auth = JSON.parse(share.auth) as { salt: string; loginHash: string; passHash: string }
        sameAuth = auth.loginHash === await pbkdf2(String(attach.authLogin), auth.salt)
          && auth.passHash === await pbkdf2(String(attach.authPassword), auth.salt)
      }
      if (wantAuth && !sameAuth) {
        db.query("UPDATE shares SET auth = ?, tokens = ?, attempts = ? WHERE id = ?")
          .run(await makeAuth(String(attach.authLogin), String(attach.authPassword)), "[]", JSON.stringify({ ips: {}, total: 0, lockUntil: 0 }), share.id)
        console.log("[attach] auth updated, tokens rotated")
      } else if (!wantAuth && share.auth) {
        db.query("UPDATE shares SET auth = NULL WHERE id = ?").run(share.id)
        console.log("[attach] auth removed (owner action)")
      }
    }
    // explicit per-session TTL override changing mid-life: clamp like
    // create (server cap + the token's maxTtlDays), then rebase the
    // sweeper deadline (worker parity)
    const attachTtlH = ttlHoursFrom(attach)
    if (attachTtlH !== undefined) {
      // chk (from /check) already carries the token's maxTtlDays - a
      // create-check here would burn a daily-create slot
      const ttlH = clampTtlHours(attachTtlH, chk.kind === "user" ? ((JSON.parse(chk.token.limits).maxTtlHours || 0) || Math.floor((JSON.parse(chk.token.limits).maxTtlDays || 0) * 24)) : 0)
      if (ttlH !== share.ttlHours) {
        db.query("UPDATE shares SET ttlHours = ?, ttlDays = ? WHERE id = ?").run(ttlH, Math.ceil(ttlH / 24), share.id)
        console.log("[attach] ttl updated to", ttlH, "hours")
      }
    }
    const updated = q.share(share.id)!
    // no `data` payload (worker parity): the plugin backfills from the
    // host and ignores attach data
    return send({ op: "init", ok: true, id: share.id, secret: attach.secret, rev: updated.rev, status: displayStatus(updated), policy: resolvePolicy(), auth: !!updated.auth, paused: !!updated.paused, viewers: viewerCount(share.id), joins: viewerJoins.get(share.id) ?? 0, caps: ATT_CAPS, atts: attachmentList(share.id) })
  }
  send({ op: "init", ok: false, error: "init needs create|attach" })
}

function pluginMessage(ws: Bun.WebSocket<WsData>, raw: string | Buffer) {
  const data = ws.data as PluginData
  const send = (obj: unknown) => { try { ws.send(JSON.stringify(obj)) } catch {} }
  const run = async () => {
    // message-size cap before parse: a hostile socket posting a huge
    // frame must not burn CPU on the parse (engine WS chunks at ~2MB)
    if (String(raw).length > 8_000_000) return send({ op: "error", error: "payload too large", reason: "too_large", fatal: true })
    let frame: Frame
    try { frame = JSON.parse(String(raw)) as Frame } catch { return send({ op: "error", error: "bad json", reason: "bad_json", fatal: true }) }
    // frame auth: the token rides the socket instead of the query string
    if (frame.op === "auth") {
      data.token = typeof frame.token === "string" ? frame.token : ""
      return send({ op: "authed", ok: true })
    }
    if (data.a && data.token && Date.now() - data.checkedAt > 300000) {
      // revocation latency (worker parity): re-validate the bearer every
      // 5 minutes on ESTABLISHED sockets, whatever the frame; the first
      // exchange authenticates and answers itself
      data.checkedAt = Date.now()
      if (data.token !== CREATE_TOKEN && (await checkToken(data.token)).kind !== "user") {
        send({ op: "error", error: "token no longer valid" })
        try { ws.close(4003, "token invalid") } catch {}
        return
      }
    }
    if (frame.op === "init") return pluginInit(ws, data, frame, send)
    if (!data.a) {
      // no handshake on this socket: an init refusal must reach the plugin
      // as init ok:false, everything else as a nack it can classify
      return send(frame.op === "sync" ? { op: "nack", ok: false, error: "not attached", seq: frame.seq } : { op: "error", error: "not attached" })
    }
    if (frame.op === "hint") {
      // ephemeral live frame (worker parity): relayed to the viewers, never stored.
      // Whole items and parts pass the same masking the persisted frame gets
      // (tool paths, patch headers, session facts); a text suffix rides
      // as-is: assistant text is never rewritten at serve time, and a
      // rewritten prefix would break its offset
      const share = q.share(data.shareId)
      if (!share || share.paused || share.frozen || String(raw).length > 300000) return
      const facts = JSON.parse(share.private || "{}") as Record<string, unknown>
      const e = []
      for (const en of Array.isArray(frame.e) ? frame.e : []) {
        if (en?.i && typeof en.i === "object") {
          e.push({ i: redactItems([en.i], facts)[0] })
        } else if (en?.p && typeof en.p.p === "object" && typeof en.p.m === "string") {
          const wrapped = redactItems([{ type: "message", sessionID: en.p.s, data: { id: en.p.m, content: [en.p.p] } }], facts)[0] as { data: { content: unknown[] } }
          e.push({ p: { ...en.p, p: wrapped.data.content[0] } })
        } else {
          e.push(en)
        }
      }
      const wire = JSON.stringify({ v: 2, op: "hint", rev: frame.rev, hseq: frame.hseq, e, ...(frame.snapshot === true ? { snapshot: true } : {}), ...(Array.isArray(frame.busy) ? { busy: frame.busy.filter((id) => typeof id === "string" && id && !(id in Object.prototype) && id.length <= 256).slice(0, 64) } : {}) })
      for (const v of viewers.get(share.id) ?? []) {
        if (v.readyState !== 1) continue
        try { v.send(wire) } catch {}
      }
      return
    }
    if (frame.op === "sync") {
      // WS sync frames carry `items`; the HTTP apply path takes `data`.
      // A refusal the frame's own shape causes is final for it (worker
      // parity): the plugin sets it aside instead of replaying it
      const r = applySync(data.shareId, { ...data.ident, viaSocket: true, data: frame.items ?? [], status: frame.status, busy: frame.busy, why: frame.why })
      // echo the client frame seq: the plugin clears pending per-chunk
      return send({ op: r.body.ok ? "ack" : "nack", ...r.body, seq: frame.seq, ...(r.status === 400 || r.status === 413 ? { reason: r.status === 413 ? "too_large" : "bad_frame", fatal: true } : {}) })
    }
    if (frame.op === "delete") {
      const share = q.share(data.shareId)
      if (share && !writeGate(share, { ...data.ident, viaSocket: true })) removeShare(data.shareId)
      data.a = false
      return send({ op: "deleted" })
    }
    send({ op: "error", error: "unknown op" })
  }
  // a thrown handler must still answer: the plugin would otherwise wait
  // out its handshake deadline on a silent socket. The frame's seq rides
  // along, so the plugin counts the failure on that frame
  enqueue(data.shareId, run).catch((e) => send({ op: "error", error: (e as Error)?.message || String(e), reason: "internal", ...(typeof frame?.seq === "number" ? { seq: frame.seq } : {}) }))
}

/** The plugin's socket died without a goodbye (worker parity). Queued
 * behind any handshake still in flight, so a socket that closes mid-init
 * is judged by the state that init left behind. */
function pluginLeft(ws: Bun.WebSocket<WsData>) {
  const data = ws.data as PluginData
  pluginSockets.get(data.shareId)?.delete(ws)
  return enqueue(data.shareId, async () => {
    if (data.a) pluginGone(data.shareId, ws)
  })
}

// --- sweeper (TTL + finalize backstop) --------------------------------------------

setInterval(() => {
  try {
    const now = Date.now()
    // finalize: plugin gone without goodbye. A paused share keeps its
    // last status by design - never flip it to interrupted.
    const overdue = db.query("SELECT id, paused FROM shares WHERE status = 'live' AND finalizeAt IS NOT NULL AND finalizeAt < ?").all(now) as Array<{ id: string; paused: number }>
    for (const r of overdue) {
      const share = q.share(r.id)!
      if (share.paused) continue
      // an attached plugin socket is alive whatever pluginSeen says
      if (pluginAttached(r.id)) {
        stalePresence(share)
        continue
      }
      if ((share.pluginSeen ?? share.createdAt) + resolvePolicy().finalizeAfterMs > now) continue
      // nobody works in an interrupted share: the set the plugin left behind must not outlive it
      db.query("UPDATE shares SET status = 'interrupted', rev = rev + 1, finalizeAt = NULL, busy = '{}' WHERE id = ?").run(r.id)
      broadcast(r.id, { op: "frame", status: "interrupted", rev: share.rev + 1, items: [], busy: {} })
      console.log("[finalize] share interrupted:", r.id)
    }
    // TTL sweep
    const rows = db.query("SELECT id, ttlDays, ttlHours, lastActive FROM shares").all() as Array<{ id: string; ttlDays: number; ttlHours: number; lastActive: number }>
    for (const r of rows) {
      const hours = (r.ttlHours && r.ttlHours > 0) ? r.ttlHours : Math.floor((r.ttlDays || 90) * 24)
      if (r.lastActive + hours * 3600000 < now) {
        removeShare(r.id)
        continue
      }
      // presence hygiene (worker parity): a half-open plugin socket older
      // than a day is closed so the share can settle if the plugin is gone
      if (pluginAttached(r.id)) stalePresence(q.share(r.id)!)
    }
    // hygiene: daily-create counters and rate rows expire themselves out
    // (k = "<tokenId>:<YYYY-MM-DD>" / ip rows carry resetAt) - without
    // this both tables grow forever
    // revocation-by-expiry (worker parity, eventual): a user whose tokens
    // ALL expired loses control of their shares like an explicit revoke
    try {
      const dead = db.query(
        "SELECT DISTINCT u.id AS id FROM users u JOIN shares s ON s.ownerId = u.id WHERE u.frozen = 0 AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.userId = u.id AND t.revokedAt = 0 AND (t.expiresAt = 0 OR t.expiresAt > ?))",
      ).all(now) as Array<{ id: string }>
      for (const u of dead) freezeIfNoValidTokens(u.id)
    } catch (e) {
      console.log("[auth] expiry sweep error", e)
    }
    try {
      // k = "<tokenId>:<YYYY-MM-DD>" — the date is the trailing 10 chars
      const cutoff = new Date(now - 2 * 86400000).toISOString().slice(0, 10)
      db.query("DELETE FROM dcreates WHERE substr(k, length(k) - 9) < ?").run(cutoff)
      db.query("DELETE FROM rate WHERE resetAt < ?").run(now - 2 * 3600000)
    } catch {}
  } catch (e) {
    console.log("[sweep] error", (e as Error)?.message)
  }
}, 30000)

// --- serve ---------------------------------------------------------------------------

const server = Bun.serve<WsData>({
  port: PORT,
  fetch(req, srv) {
    const url = new URL(req.url)
    const wm = url.pathname.match(/^\/api\/share\/([0-9a-f]+)\/ws$/)
    if (wm && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (url.searchParams.get("role") === "plugin") {
        // the plugin's socket: no share yet on a create, so no auth
        // precheck; the id is the plugin's mint and must be a real one
        if (wm[1].length !== 32) return new Response("not found", { status: 404 })
        if (srv.upgrade(req, { data: { kind: "plugin", shareId: wm[1], token: bearer(req) || url.searchParams.get("token") || "", a: false, ident: { ownerId: null, root: false, tokenId: null, tokenKind: null }, checkedAt: 0 } satisfies PluginData })) return
        return new Response("upgrade failed", { status: 400 })
      }
      return httpHandler(req).then((res) => {
        if (res.status !== 200) return res
        if (srv.upgrade(req, { data: { kind: "viewer", shareId: wm[1], since: url.searchParams.get("since") ?? undefined, delta: url.searchParams.get("delta") ?? undefined, paged: url.searchParams.get("paged") ?? undefined } satisfies ViewerData })) return
        return new Response("upgrade failed", { status: 400 })
      })
    }
    return httpHandler(req)
  },
  websocket: {
    open(ws) {
      if (ws.data.kind === "plugin") {
        let set = pluginSockets.get(ws.data.shareId)
        if (!set) pluginSockets.set(ws.data.shareId, (set = new Set()))
        set.add(ws)
        return
      }
      if (ws.data.kind === "viewer") {
        let set = viewers.get(ws.data.shareId)
        if (!set) viewers.set(ws.data.shareId, (set = new Set()))
        set.add(ws)
        viewerJoins.set(ws.data.shareId, (viewerJoins.get(ws.data.shareId) ?? 0) + 1)
        notifyViewers(ws.data.shareId)
        const share = q.share(ws.data.shareId)
        if (share) {
          // `since` handshake (worker parity): since === rev answers an
          // empty frame; since < rev with delta=1 answers a DELTA (only
          // items touched since, tombstones included — rev/del rows);
          // anything else gets the full frame (incl. since > rev, where
          // the viewer must prune). Deltas only for clients that
          // announced capability (old bundles treat any non-empty first
          // frame as the full set).
          const since = Number(ws.data.since)
          if (Number.isFinite(since) && since === share.rev) {
            try { ws.send(JSON.stringify({ v: 2, op: "frame", status: displayStatus(share), rev: share.rev, items: [], ...busyProp(share) })) } catch {}
          } else if (ws.data.delta === "1" && Number.isFinite(since) && since >= 0 && since < share.rev) {
            const delta = db.query("SELECT item FROM items WHERE shareId = ? AND rev > ?").all(share.id, since) as Array<{ item: string }>
            try { ws.send(JSON.stringify({ v: 2, op: "frame", status: displayStatus(share), rev: share.rev, items: redactItems(delta.map((r) => JSON.parse(r.item)), privateFacts(share)), kind: "delta", ...busyProp(share) })) } catch {}
          } else if (ws.data.paged === "1") {
            // paged first frame (worker parity): skeleton, message index
            // and the newest body page; older pages come over HTTP
            try {
              const body = messagePage(share, share.sessionID, null, false, pageBudget("first"))
              const priv = JSON.parse(share.private || "{}") as Record<string, unknown>
              const skeleton = skeletonItems(share)
              // every session's index (capped: an absent index reads as
              // "never fetched" viewer-side)
              const messages: Record<string, number[][]> = {}
              {
                const rootIdx = messageIndex(share, share.sessionID)
                messages[share.sessionID] = rootIdx
                let tuples = rootIdx.length
                for (const it of skeleton as Array<{ type: string; data?: { id?: string } }>) {
                  const s = it.type === "session" ? (it.data?.id ?? "") : ""
                  if (!s || messages[s] !== undefined) continue
                  const list = messageIndex(share, s)
                  messages[s] = list
                  tuples += list.length
                  if (tuples > INDEX_TUPLE_CAP) break
                }
              }
              ws.send(JSON.stringify({
                v: 2, op: "frame", status: displayStatus(share), rev: share.rev, kind: "paged",
                items: body.items,
                index: { skeleton, messages },
                cursor: body.cursor, total: body.total,
                ...(share.title ? { title: share.title } : {}),
                ...busyProp(share),
                ...(share.auth ? { private: priv } : {}),
              }))
            } catch {}
          } else if (messageBytes(share) > MAX_CACHE_JSON) {
            // unpaged first frame for a share past the single-response
            // ceiling: say so instead of building it (worker parity)
            try { ws.send(JSON.stringify({ v: 2, op: "frame", status: displayStatus(share), rev: share.rev, items: [], paged: true, error: "share exceeds the single-response limit" })) } catch {}
          } else {
            try {
              if (share.auth) {
                const priv = JSON.parse(share.private || "{}") as Record<string, unknown>
                ws.send(renderFrame(share).slice(0, -1) + ',"private":' + JSON.stringify(priv) + "}")
              } else ws.send(renderFrame(share))
            } catch {}
          }
        }
      }
    },
    message(ws, raw) {
      if (ws.data.kind === "plugin") return pluginMessage(ws, raw)
      // a viewer's one message: whether its tab is on screen (parity with
      // the worker); only a change is announced
      // a viewer's one message is a few bytes; nothing longer is read
      if (String(raw).length > 4096) return
      let frame: { op?: string; on?: unknown }
      try { frame = JSON.parse(String(raw)) } catch { return }
      if (frame?.op !== "watch" || typeof frame.on !== "boolean") return
      const hidden = hiddenViewers.has(ws)
      if (hidden === !frame.on) return
      if (frame.on) hiddenViewers.delete(ws)
      else hiddenViewers.add(ws)
      return notifyViewers(ws.data.shareId)
    },
    close(ws) {
      if (ws.data.kind === "plugin") return pluginLeft(ws)
      viewers.get(ws.data.shareId)?.delete(ws)
      notifyViewers(ws.data.shareId)
    },
  },
})

console.log(`[openshare-server] listening on http://0.0.0.0:${server.port} (auth: ${authMode()}, db: ${DB_PATH}, viewer: ${existsSync(VIEWER_DIR) ? VIEWER_DIR : "not built"})`)
if (!CREATE_TOKEN) console.log("[openshare-server] WARNING: CREATE_TOKEN unset — admin API disabled; enrollment is the only way in (set it to use the admin console)")
