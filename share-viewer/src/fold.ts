// Fold: contract-v2 share items → the viewer's data model.
//
// Items arrive from the data source (live worker or embedded snapshot):
//   session      {id, title?, time, parentID?, ...}
//   message      sessionID-stamped envelope around a v2 session message
//                (user / assistant / compaction / notices — content
//                embedded; the OpenShare transcript contract)
//   session_diff FileDiffInfo[]
//   model        [{id, providerID, name?}] per session
//   prefs        viewer preferences
//   system_prompt {id, text, created, model?, agent?} - the resolved system
//                prompt of a model request, one item per change; assistant
//                messages name the one they answered (metadata.openshare.req)
//   tools        {id, tools: [{name, description, input}], created, source}
//                - the tool set a request carried, one item per change
import type { SessionStatus } from "@opencode/client/promise"
// the agent rewrite runs at fold time so EVERY entry (classic, the
// standalone conversation view, sub pages) inherits it - mounting an
// entry used to be the only trigger and the conversation entry skipped
// it, falling back to the raw variant name
import { setSubagentData } from "./subagent-map"

export type V2Message = Record<string, any>

export type SessionLite = {
  id: string
  parentID?: string
  title?: string
  time?: { created?: number; updated?: number }
  directory?: string
  revert?: { messageID?: string }
  [k: string]: unknown
}

export type FileDiffInfo = Record<string, any>

/** the resolved system prompt of a model request, saved by the plugin once
 *  per change; `id` is a hash of the text */
export type SystemPromptItem = { id: string; text: string; created?: number; model?: { providerID?: string; id?: string }; agent?: string }

/** the tool set a request carried, exactly as the host gave it; `source`
 *  "registry" marks v1's stand-in (the model's tool registry list, used
 *  when the request the host posted was not observed). A set read off the
 *  posted request also keeps the list as the provider spelled it (`raw`,
 *  by `format`); `tools` is the common shape the viewer lists. */
export type ToolsItem = {
  id: string
  tools: Array<{ name: string; description: string; input: unknown }>
  count?: number
  created?: number
  model?: { providerID?: string; id?: string }
  source?: "request" | "registry"
  raw?: unknown[]
  format?: string
  agent?: string
}

/** the request an assistant message answered (metadata.openshare.req):
 *  item ids into the session's system_prompt / tools lists, plus the
 *  generation parameters */
export type RequestStamp = { prompt?: string; tools?: string; params?: Record<string, unknown> }

/** the request behind one assistant message: its stamp resolved against
 *  the session's saved items (missing items read as not captured) */
export type RequestInfo = {
  stamp?: RequestStamp
  prompt?: SystemPromptItem
  tools?: ToolsItem
}

/** v2 renderers read additions/deletions unguarded — guarantee the counts
 * (compute from the patch when absent) so no share can crash the page.
 * Cached per source object: an unchanged session_diff item yields the
 * SAME normalized array across folds, so downstream memos skip work
 * (smart-sync: only what changed re-renders). */
const diffCache = new WeakMap<object, any>()
function normalizeDiff(d: any) {
  if (!d || typeof d !== "object") return d
  if (typeof d.additions === "number" && typeof d.deletions === "number") return d
  const hit = diffCache.get(d)
  if (hit) return hit
  const patch = typeof d.patch === "string" ? d.patch : ""
  let additions = 0
  let deletions = 0
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++
  }
  const out = { ...d, additions: typeof d.additions === "number" ? d.additions : additions, deletions: typeof d.deletions === "number" ? d.deletions : deletions }
  diffCache.set(d, out)
  return out
}

export type ProviderCatalog = {
  all: Map<string, { models: Record<string, { name: string }> }>
  default: Record<string, string>
  connected: string[]
}

export type ShareData = {
  shareID: string
  sessionID: string
  session: SessionLite[]
  message: { [sessionID: string]: V2Message[] }
  session_diff: { [sessionID: string]: FileDiffInfo[] }
  model: { [sessionID: string]: Array<{ id: string; providerID: string; name?: string }> }
  system_prompt: { [sessionID: string]: SystemPromptItem[] }
  tools: { [sessionID: string]: ToolsItem[] }
  provider: ProviderCatalog
  status: string
  /** The share's working set as the server stated it: `{sessionID: 1}`
   *  for every session the plugin's host reports working, `{}` when none
   *  does. Absent where the server never stated one. */
  busy?: Record<string, 1>
}

export type SubSession = {
  index: number
  sessionID: string
  session: SessionLite
}

export function fold(
  items: { type: string; data?: any; sessionID?: string }[],
  sessionID: string,
  shareID: string,
  status = "live",
  privateFacts?: Record<string, { directory?: string; worktree?: string } & Record<string, unknown>>,
  /** Paged shares: per-session ordered message index entries. Ids with
   * no loaded body become placeholder prompt messages so every counting
   * surface (turn nav, numbering, scroll spy) sees the whole session. */
  index?: Record<string, MessageIndexEntry[]>,
): ShareData {
  const result: ShareData = {
    shareID,
    sessionID,
    session: [],
    message: {},
    session_diff: {},
    model: {},
    system_prompt: {},
    tools: {},
    provider: { all: new Map(), default: {}, connected: [] },
    status,
  }
  for (const item of items) {
    switch (item.type) {
      case "session": {
        // Wave 3: directory/worktree live in the envelope private block
        // (authenticated readers of gated shares). Merge on top of what
        // the item carries so old shares (facts inline) keep working.
        const facts = privateFacts?.[item.data?.id ?? ""]
        result.session.push(
          facts && item.data
            ? {
                ...item.data,
                ...(facts.directory && !item.data.directory ? { directory: facts.directory } : {}),
                ...(facts.worktree && !item.data.worktree ? { worktree: facts.worktree } : {}),
              }
            : item.data,
        )
        break
      }
      case "session_diff":
        result.session_diff[item.sessionID ?? sessionID] = Array.isArray(item.data) ? item.data.map(normalizeDiff) : []
        break
      case "message": {
        const sid = item.sessionID ?? (item.data?.sessionID as string | undefined) ?? sessionID
        ;(result.message[sid] ??= []).push(item.data)
        break
      }
      case "model": {
        const sid = item.sessionID ?? sessionID
        const list = Array.isArray(item.data) ? item.data : []
        result.model[sid] = list
        for (const m of list) {
          if (!m?.id || !m?.providerID) continue
          const entry = result.provider.all.get(m.providerID) ?? { models: {} }
          entry.models[m.id] = { name: typeof m.name === "string" && m.name ? m.name : m.id }
          result.provider.all.set(m.providerID, entry)
        }
        break
      }
      case "system_prompt": {
        const sid = item.sessionID ?? sessionID
        ;(result.system_prompt[sid] ??= []).push(item.data as SystemPromptItem)
        break
      }
      case "tools": {
        const sid = item.sessionID ?? sessionID
        ;(result.tools[sid] ??= []).push(item.data as ToolsItem)
        break
      }
    }
  }

  // The kit's message renderer reads `message.model.providerID` unguarded;
  // a producer that omits the model must degrade to an empty label, never
  // crash the whole transcript.
  for (const list of Object.values(result.message)) {
    for (const m of list as Array<Record<string, unknown>>) {
      if (m?.type === "assistant" && !m.model) m.model = { id: "", providerID: "" }
    }
  }

  // A part still marked "running" on a share that is NOT live is stale:
  // the engine is gone (interrupted) or suspended (paused), so nothing
  // can be running. Left as-is it animated forever - four subagent cards
  // spinning on a share whose last turn was interrupted days ago. Map it
  // to the interrupted presentation, naming which one; a live share
  // never lands here, and an unpause re-syncs the parts as running.
  // COPIES, never in-place mutation: the message objects are the store's
  // item bodies - overwriting them would bake "error" in and an unpause
  // could never restore "running".
  if (status !== "live") {
    for (const [sid, list] of Object.entries(result.message)) {
      for (let i = 0; i < list.length; i++) {
        const m = list[i] as Record<string, any>
        const content = m?.content
        if (!Array.isArray(content)) continue
        let mapped = false
        const nextContent = content.map((part) => {
          if (part?.type === "tool" && part.state && part.state.status === "running") {
            mapped = true
            return { ...part, state: { ...part.state, status: "error", error: { type: "interrupted", message: status === "paused" ? "paused" : "interrupted" } } }
          }
          return part
        })
        if (mapped) list[i] = { ...m, content: nextContent }
      }
    }
  }

  // A v2 host's read result carries the file it read as a file content
  // block; every renderer shows a tool's files from state.attachments, so
  // the blocks are copied there. COPIES, like the map above: the message
  // objects are the store's item bodies.
  for (const [sid, list] of Object.entries(result.message)) {
    for (let i = 0; i < list.length; i++) {
      const m = list[i] as Record<string, any>
      if (!Array.isArray(m?.content)) continue
      let copied = false
      const nextContent = m.content.map((part) => {
        const state = part?.state
        if (part?.type !== "tool" || !state || !Array.isArray(state.content)) return part
        const files = state.content.filter((block: any) => block?.type === "file" && typeof block?.uri === "string")
        if (!files.length) return part
        copied = true
        const attachments = files.map((block: any) => ({ type: "file", mime: String(block.mime ?? "application/octet-stream"), url: block.uri, ...(typeof block.name === "string" ? { name: block.name } : {}) }))
        return { ...part, state: { ...state, attachments: [...attachments, ...(Array.isArray(state.attachments) ? state.attachments : [])] } }
      })
      if (copied) list[i] = { ...m, content: nextContent }
    }
  }

  // resolve subagent labels from the plugin's authoritative stamps (see
  // the import note at the top) - every entry inherits this at fold time.
  // Once per fold: it walks every message, so inside the item loop it
  // made folding quadratic in the item count.
  setSubagentData(result)
  // index placeholders: a message the share indexes but has not sent yet
  // rides as an empty prompt in creation order. Renderers skip them
  // (`_oshUnloaded`); turn grouping, numbering and the scroll spy count
  // them, so a paged session reads as its full length from the first page
  if (index) {
    for (const [sid, entries] of Object.entries(index)) {
      const have = new Set<string>()
      for (const m of result.message[sid] ?? []) have.add(m?.id)
      // a live long session folds on every delta and only the newest page
      // is loaded: rebuilding ~n placeholder objects each time was the
      // bulk of the fold. They are immutable and depend on the index
      // entry alone, so they are built once per index array (its identity
      // changes only when that session's index membership changes)
      const missing = placeholdersFor(entries).filter((p) => !have.has(p.id))
      if (!missing.length) continue
      const list = [...(result.message[sid] ?? []), ...missing]
      list.sort((a, b) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0))
      result.message[sid] = list
    }
  }
  return result
}

const placeholderCache = new WeakMap<MessageIndexEntry[], V2Message[]>()
function placeholdersFor(entries: MessageIndexEntry[]): V2Message[] {
  let list = placeholderCache.get(entries)
  if (!list) {
    // only prompts and assistant messages become placeholders: any other
    // role (system, a custom role) would otherwise read as a phantom turn
    list = entries.filter((t) => t[3] === "user" || t[3] === "assistant").map((t) => unloadedMessage(t[0], t[1], t[3], t[5], t[6], t[7]))
    placeholderCache.set(entries, list)
  }
  return list
}

/** One message of a session's index: identity, size, role and tool count,
 *  then (user messages) the prompt preview, (assistant messages whose tool
 *  parts spawn children) those calls as `[partID, childSessionID]`, and
 *  (assistant replies) what the reply was captured and used, as the server
 *  keeps it (`usageOf` in tools/share-index.mjs). */
export type MessageIndexEntry = [
  id: string,
  created: number,
  bytes: number,
  role: string,
  tools: number,
  preview?: string | null,
  tasks?: Array<[partID: string, childSessionID: string]> | null,
  usage?: Array<number | null> | null,
]

/** A prompt or reply whose body is not loaded: enough identity for counting
 *  and seeking, nothing to render. `preview` (the index's excerpt) rides a
 *  private field: ONLY the turn nav titles may read it - the transcript
 *  never renders it, and search, copy and export see no text (the body is
 *  not loaded, and they page it in instead). `tasks` (the index's list of
 *  calls that spawn children) rides one too: the parent link of a subagent
 *  page reads it, nothing else. `usage` rides a third: the turn model reads
 *  it for a reply a page has not delivered. */
export function unloadedMessage(
  id: string,
  created: number,
  role: string,
  preview?: string | null,
  tasks?: Array<[string, string]> | null,
  usage?: Array<number> | null,
): V2Message {
  const msg: Record<string, unknown> = { id, type: role === "assistant" ? "assistant" : "user", time: { created }, text: "", content: [], _oshUnloaded: true }
  if (role === "user" && typeof preview === "string" && preview) msg._oshPreview = preview
  if (Array.isArray(tasks) && tasks.length) msg._oshTasks = tasks
  if (role === "assistant" && Array.isArray(usage)) msg._oshU = usage
  return msg as unknown as V2Message
}

/** Share status → the v2 session status union: a live share may still
 * grow (busy shows the progress affordances); settled shares idle. */
export function sessionStatus(shareStatus: string): SessionStatus {
  return shareStatus === "live" ? { type: "busy" } : { type: "idle" }
}

/** Per-session status. While the server states the share's working set
 * (`ShareData.busy`, what the plugin's host reports) it is exact and the
 * only source: the root works between two replies of one turn too, when
 * its last message is closed. Without it: the ROOT follows the share; a
 * child session is busy only while the share is live AND its own last
 * assistant message is incomplete (genuinely mid-run). The share status
 * never fans out to children — a live root said nothing about a subagent
 * that finished hours ago, and every card on an interrupted share span
 * forever. */
export function sessionStatusFor(shareStatus: string, data: ShareData, sid: string): SessionStatus {
  if (shareStatus !== "live") return { type: "idle" }
  if (data.busy) return data.busy[sid] === 1 ? { type: "busy" } : { type: "idle" }
  if (sid === data.sessionID) return sessionStatus(shareStatus)
  // the SORTED view: a raw store list is only sorted when placeholders
  // were added, and a child whose older page merged after its newest one
  // has an old message last in raw order
  const list = visibleMessages(data, sid)
  const last = list[list.length - 1] as Record<string, any> | undefined
  // an unloaded placeholder body is no evidence of anything
  if (!last || last._oshUnloaded || last.type !== "assistant" || last.time?.completed) return { type: "idle" }
  return { type: "busy" }
}
/** Messages of one session in timeline order, with opencode's undo
 * semantics applied (session.revert hides everything from the marker on;
 * the hard delete + tombstones follow on the next prompt). */
/** One sorted copy per (fold epoch, session): callers used to re-sort
 * the whole session on every call, several times per render. */
const sortedCache = new WeakMap<ShareData, Map<string, V2Message[]>>()
function sortedMessages(data: ShareData, sessionID: string): V2Message[] {
  let bySid = sortedCache.get(data)
  if (!bySid) sortedCache.set(data, (bySid = new Map()))
  let list = bySid.get(sessionID)
  if (!list) {
    // ties keep index order (the server sorts by created then id)
    list = [...(data.message[sessionID] ?? [])]
    const order = new Map(list.map((m, i) => [m?.id, i]))
    list.sort((a, b) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0) || (order.get(a?.id) ?? 0) - (order.get(b?.id) ?? 0))
    bySid.set(sessionID, list)
  }
  return list
}

export function visibleMessages(data: ShareData, sessionID: string): V2Message[] {
  const msgs = sortedMessages(data, sessionID)
  const info = data.session.find((s) => s.id === sessionID)
  const rev = info?.revert
  if (!rev?.messageID) return msgs
  const idx = msgs.findIndex((m) => m?.id === rev.messageID)
  return idx < 0 ? msgs : msgs.slice(0, idx)
}

/** Subagent sessions bound to the main session, in task-appearance order
 * (subagent tool content carries metadata.sessionID). A session carrying
 * this session's parentID is NOT a subagent by itself: the Magic Context
 * dreamer's own sessions do too, and shares built before the task-only
 * rule stored them. Only a task call names a subagent - or, for shares
 * older than the call stamp, the child's own back-link stamps
 * (metadata.toolCallID on its prompts, written by the plugin since the
 * prompt-link round). */
export function children(data: ShareData): SubSession[] {
  const byId = new Map<string, SessionLite>()
  for (const s of data.session) if (s.id) byId.set(s.id, s)
  const order: string[] = []
  const seen = new Set<string>()
  for (const m of data.message[data.sessionID] ?? []) {
    for (const c of m?.content ?? []) {
      if (c?.type !== "tool") continue
      const child = c?.state?.metadata?.sessionID ?? c?.state?.metadata?.sessionId ?? c?.metadata?.sessionID
      if (typeof child === "string" && byId.has(child) && byId.get(child)!.parentID === data.sessionID && !seen.has(child)) {
        seen.add(child)
        order.push(child)
      }
    }
  }
  // old shares: a child whose prompts carry the plugin's back-link stamp
  // is a real subagent whose call part predates the sessionID stamp
  for (const s of byId.values()) {
    if (s.parentID !== data.sessionID || !s.id || seen.has(s.id)) continue
    const linked = (data.message[s.id] ?? []).some((m: any) => m?.type === "user" && typeof m?.metadata?.toolCallID === "string")
    if (linked) {
      seen.add(s.id)
      order.push(s.id)
    }
  }
  return order.map((sid, i) => ({ index: i + 1, sessionID: sid, session: byId.get(sid)! }))
}
