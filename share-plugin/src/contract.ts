// OpenShare transcript contract v2.
//
// A share is a set of keyed items (session / message / session_diff /
// model / prefs) with tombstone deletes. The CONTENT model is the opencode
// v2 session-message shapes, promoted into OUR envelope: other clients
// (pi, anything) can emit these shapes without running opencode, unknown
// message types degrade as notices in the viewer, and the share carries
// `v: 2` so consumers can dispatch on it. v1 hosts normalize at ingestion
// (below); v2 hosts pass messages through verbatim.
//
// Item set (envelope v2):
//   session      data = session info {id, title?, time, parentID?, ...}
//   message      data = v2 session message (see V2Message) — content is
//                embedded; there are no separate part items
//   session_diff data = FileDiffInfo[] (v2 review shapes)
//   model        data = [{id, providerID, name?}]
//   prefs        data = viewer preferences
//   system_prompt data = {id, text, created, model?, agent?} — the resolved
//                system prompt of a model request, saved per CHANGE (a
//                request whose prompt differs only trivially from the
//                session's saved one reuses that id); id = hash(text)
//   tools        data = {id, tools: [{name, description, input}], created,
//                model?, agent?, source: "request" | "registry", raw?,
//                format?} — the tool set a request carried; id = hash.
//                Read off the request the host posted, it also keeps the
//                list as the provider spelled it (`raw`, by `format`);
//                the registry stands in when that request was not observed
//   attachment  data = {id, hash, mime, name?, bytes, data} — one payload
//                (a screenshot, a file) moved out of a message too large
//                for the item cap: base64 `data`, content-addressed by
//                `hash` (sha256 of the bytes). Never part of the page, the
//                skeleton or a delta; the viewer fetches it by hash
// Request stamps: each assistant message carries metadata.openshare.req =
//   {prompt?: <system_prompt id>, tools?: <tools id>, params?: {...}} — the
//   request it answered (v1 hosts: variant rides on message.model.variant).
// Attachments: a message over the item cap keeps `media:<hash>` references
//   in place of its payloads (a prompt's `files[]`, a tool's
//   `state.attachments[]` or file content blocks); one under it carries
//   them inline. A payload the share does not keep (a PDF, something too
//   large) is an `omitted` note instead.
// Tombstones: {type, del: true, data: {id}} — a message tombstone removes
// the whole message (parts are embedded; no cascade needed).

export const CONTRACT_VERSION = 2

/** Tombstone for one keyed item of a session. sessionID MUST ride along:
 * viewers key items as <type>/<sessionID>/<id>, so an unstamped del misses
 * the key and the item resurrects on the live page (a refresh hides it
 * because the worker keys items differently). */
export function itemTombstone(type: string, sessionID: string, id: string) {
  return { type, del: true, sessionID, data: { id } } as const
}

/** Message tombstone item (see itemTombstone). */
export function messageTombstone(sessionID: string, messageID: string) {
  return itemTombstone("message", sessionID, messageID)
}

// --- v2 content shapes (loose on purpose: the viewer's vendored v2
// session-ui validates what it renders; we only guarantee field names) ---

/** a picture (or a file) a tool returned beside its text: a v1 host's
 *  read result keeps them in `state.attachments`; the v2 host spells a
 *  file the tool read as a file content block */
export type V2ToolAttachment = { type: "file"; mime: string; url: string; name?: string }
export type V2ToolContent = Array<{ type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string | null }>

export type V2ToolState =
  | { status: "streaming"; input: string }
  | { status: "running"; input: Record<string, unknown>; metadata: Record<string, unknown> }
  | { status: "completed"; input: Record<string, unknown>; content: V2ToolContent; metadata?: Record<string, unknown>; attachments?: V2ToolAttachment[] }
  | { status: "error"; input: Record<string, unknown>; error: { type: string; message: string }; content?: V2ToolContent; metadata?: Record<string, unknown> }

export type V2Content =
  | { type: "text"; text: string; state?: string }
  | { type: "reasoning"; text: string; state?: string; time?: { created?: number; completed?: number } }
  | { type: "tool"; id: string; name: string; executed?: boolean; state: V2ToolState; time: { created?: number; ran?: number; completed?: number } }

/** a file a prompt carried. Inline (`data`) until its message outgrows
 *  the item cap: then the payload travels as an attachment item and the
 *  file keeps a `media:<sha256>` reference, or an `omitted` note */
export type V2FileAttachment = { data?: string; mime: string; source: { type: "inline" } | { type: "uri"; uri: string }; name?: string; uri?: string; bytes?: number; omitted?: string }

export interface V2UserMessage {
  id: string
  type: "user"
  time: { created: number }
  text: string
  files?: V2FileAttachment[]
  agents?: Array<{ name: string }>
  metadata?: Record<string, unknown>
}

export interface V2AssistantMessage {
  id: string
  type: "assistant"
  agent: string
  model: { id: string; providerID: string; variant?: string }
  time: { created: number; streamed?: number; completed?: number }
  content: V2Content[]
  cost?: number
  tokens?: Record<string, unknown>
  finish?: string
  error?: { type: string; message: string; status?: number }
  retry?: { attempt: number; at: number; error?: { type: string; message: string } }
}

export interface V2CompactionMessage {
  id: string
  type: "compaction"
  status: "completed"
  reason: "auto" | "manual"
  summary: string
  recent: string
  time: { created: number }
}

export type V2Message = V2UserMessage | V2AssistantMessage | V2CompactionMessage | Record<string, unknown>

// --- v1 → v2 normalization (the ingestion edge for v1 hosts) ---------------

/** True when the object is already a v2 session message (v2 hosts pass
 * messages through verbatim; v1 infos carry `role`). */
export function isV2NativeMessage(x: unknown): boolean {
  if (!x || typeof x !== "object") return false
  const r = x as Record<string, unknown>
  return typeof r.type === "string" && r.type !== "" && r.role === undefined && typeof r.id === "string"
}

const TOOL_NAME_MAP: Record<string, string> = {
  bash: "shell",
  task: "subagent",
}

// v1 read/edit/write carry `filePath`; v2 renderers read `path`
const INPUT_KEY_MAP: Record<string, string> = {
  filePath: "path",
  // the v2 kit's subagent row reads input.agent for the label (the real
  // agent name, e.g. "explore"); v1's task tool calls it subagent_type
  subagent_type: "agent",
}

function normalizeToolInput(input: Record<string, unknown>, title?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input ?? {})) out[INPUT_KEY_MAP[k] ?? k] = v
  // v1 completed tools carry a human title ("Read src/app.tsx"); v2
  // derives titles from inputs — surface ours through `description`
  if (title && out.description === undefined) out.description = title
  return out
}

function normalizeToolMetadata(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (k === "filediff") out.files = [v]
    else if (k === "sessionId") out.sessionID = v
    else out[k] = v
  }
  return out
}

function toolContent(output: unknown): V2ToolContent {
  const text = typeof output === "string" ? output : ""
  return [{ type: "text", text: text || " " }] // v2 content is NonEmpty
}

/** a v1 read result's files, as the kit's tool renderer takes them (an
 *  image it shows beside the text; anything that is no data URL passes
 *  through as it is) */
function toolAttachments(raw: unknown): V2ToolAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw.flatMap((a) => {
    if (!a || typeof a !== "object") return []
    const url = (a as { url?: unknown }).url
    const mime = (a as { mime?: unknown }).mime
    if (typeof url !== "string" || !url || typeof mime !== "string") return []
    const name = (a as { filename?: unknown; name?: unknown }).filename ?? (a as { name?: unknown }).name
    return [{ type: "file" as const, mime, url, ...(typeof name === "string" ? { name } : {}) }]
  })
  return out.length ? out : undefined
}

function normalizeToolState(state: Record<string, unknown>): V2ToolState {
  const status = String(state?.status ?? "pending")
  if (status === "pending") {
    return { status: "streaming", input: typeof state.raw === "string" ? state.raw : JSON.stringify(state.input ?? {}) }
  }
  if (status === "running") {
    return { status: "running", input: normalizeToolInput((state.input ?? {}) as Record<string, unknown>, state.title as string | undefined), metadata: normalizeToolMetadata(state.metadata as Record<string, unknown> | undefined) }
  }
  if (status === "completed") {
    const attachments = toolAttachments(state.attachments)
    return {
      status: "completed",
      input: normalizeToolInput((state.input ?? {}) as Record<string, unknown>, state.title as string | undefined),
      content: toolContent(state.output),
      ...(attachments ? { attachments } : {}),
      metadata: normalizeToolMetadata(state.metadata as Record<string, unknown> | undefined),
    }
  }
  return {
    status: "error",
    input: normalizeToolInput((state.input ?? {}) as Record<string, unknown>),
    error: { type: "unknown", message: typeof state.error === "string" ? state.error : "tool failed" },
    metadata: normalizeToolMetadata(state.metadata as Record<string, unknown> | undefined),
  }
}

function normalizeFilePart(p: Record<string, unknown>): V2FileAttachment | undefined {
  const url = typeof p.url === "string" ? p.url : ""
  if (!url) return undefined
  const inline = url.startsWith("data:")
  const comma = url.indexOf(",")
  return {
    data: inline ? url.slice(comma + 1) : url,
    mime: typeof p.mime === "string" ? p.mime : "application/octet-stream",
    source: inline ? { type: "inline" } : { type: "uri", uri: url },
    ...(typeof p.filename === "string" ? { name: p.filename } : {}),
  }
}

/** v1 message + its parts → v2 message. Returns:
 *  - { message }          — emit as a message item
 *  - { refill, summary }  — v1 compaction summary assistant: do not emit;
 *                           rewrite the parent compaction message instead
 *  - undefined            — nothing to emit (should not happen in practice) */
export function normalizeV1Message(
  info: Record<string, unknown>,
  parts: Array<Record<string, unknown>>,
): { message: V2Message } | { refill: string; summary: string } | undefined {
  if (!info || typeof info.id !== "string") return undefined
  const id = info.id
  const created = ((info.time as Record<string, unknown> | undefined)?.created as number) ?? 0

  if (info.role === "user") {
    // compaction trigger user message → v2 compaction message (summary
    // refilled when the summary assistant arrives)
    const compaction = parts.find((p) => p?.type === "compaction") as Record<string, unknown> | undefined
    if (compaction) {
      const message: V2CompactionMessage = {
        id,
        type: "compaction",
        status: "completed",
        reason: compaction.auto === false ? "manual" : "auto",
        summary: "",
        recent: "",
        time: { created },
      }
      return { message }
    }
    const text = parts
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("\n")
    const files = (parts.filter((p) => p?.type === "file") as Array<Record<string, unknown>>)
      .map(normalizeFilePart)
      .filter((f): f is V2FileAttachment => f !== undefined)
    const agents = (parts.filter((p) => p?.type === "agent") as Array<Record<string, unknown>>)
      .map((p) => ({ name: String(p.name ?? "") }))
      .filter((a) => a.name)
    const model = info.model as Record<string, unknown> | undefined
    const message: V2UserMessage = {
      id,
      type: "user",
      time: { created },
      text,
      ...(files.length ? { files } : {}),
      ...(agents.length ? { agents } : {}),
      metadata: {
        ...(info.agent !== undefined ? { agent: String(info.agent) } : {}),
        ...(model
          ? {
              model: {
                id: String(model.modelID ?? ""),
                providerID: String(model.providerID ?? ""),
                ...(typeof model.variant === "string" && model.variant ? { variant: model.variant } : {}),
              },
            }
          : {}),
      },
    }
    return { message }
  }

  if (info.role === "assistant") {
    const time = info.time as Record<string, unknown> | undefined
    // the v1 compaction summary assistant folds INTO the compaction
    // message that precedes it (its parentID)
    if (info.summary === true && info.mode === "compaction") {
      const summary = parts
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n")
      return { refill: String(info.parentID ?? ""), summary }
    }

    const content: V2Content[] = []
    let cost = typeof info.cost === "number" ? info.cost : 0
    let tokens: Record<string, unknown> | undefined
    let retry: V2AssistantMessage["retry"]
    for (const p of parts) {
      switch (p?.type) {
        case "text":
          content.push({ type: "text", text: String(p.text ?? "") })
          break
        case "reasoning": {
          const rt = p.time as Record<string, unknown> | undefined
          content.push({ type: "reasoning", text: String(p.text ?? ""), time: { created: (rt?.start as number) ?? undefined, completed: (rt?.end as number) ?? undefined } })
          break
        }
        case "tool": {
          const st = p.state as Record<string, unknown> | undefined
          const tt = (st?.time ?? {}) as Record<string, unknown>
          content.push({
            type: "tool",
            id: String(p.id ?? ""),
            name: TOOL_NAME_MAP[String(p.tool ?? "unknown")] ?? String(p.tool ?? "unknown"),
            state: normalizeToolState(st ?? {}),
            time: { created: (tt.start as number) ?? undefined, completed: (tt.end as number) ?? undefined },
          })
          break
        }
        case "retry": {
          const err = p.error as Record<string, unknown> | undefined
          retry = {
            attempt: Number(p.attempt ?? 0),
            at: ((p.time as Record<string, unknown> | undefined)?.created as number) ?? 0,
            error: { type: "unknown", message: String(err?.message ?? err?.name ?? "retry") },
          }
          break
        }
        case "step-finish": {
          // fold step aggregates into the message
          if (typeof p.cost === "number") cost += p.cost
          if (p.tokens && typeof p.tokens === "object") tokens = p.tokens as Record<string, unknown>
          break
        }
        // step-start / snapshot / patch / subtask / agent / assistant
        // file parts have no v2 content equivalent — dropped by design
      }
    }
    const finish = typeof info.finish === "string" ? info.finish : undefined
    const errObj = info.error as Record<string, unknown> | undefined
    const message: V2AssistantMessage = {
      id,
      type: "assistant",
      agent: String(info.agent ?? "build"),
      model: {
        id: String(info.modelID ?? ""),
        providerID: String(info.providerID ?? ""),
        ...(typeof info.variant === "string" && info.variant ? { variant: info.variant } : {}),
      },
      time: { created, streamed: (time?.started as number) ?? undefined, completed: (time?.completed as number) ?? undefined },
      content,
      cost,
      ...(tokens ? { tokens } : {}),
      ...(finish ? { finish } : {}),
      ...(errObj ? { error: { type: String(errObj.name ?? "UnknownError"), message: String(errObj.message ?? "turn failed") } } : {}),
      ...(retry ? { retry } : {}),
    }
    return { message }
  }
  return undefined
}

/** v1 session diff (FileDiff.Info[]) → v2 FileDiffInfo[]: the v2 shape
 * REQUIRES numeric additions/deletions (renderers read them unguarded) —
 * compute from the patch when the host didn't provide counts. */
export function normalizeV1Diff(diff: unknown): unknown {
  if (!Array.isArray(diff)) return diff
  return diff.map((d) => {
    if (!d || typeof d !== "object") return d
    const r = d as Record<string, unknown>
    if (typeof r.additions === "number" && typeof r.deletions === "number") return r
    const patch = typeof r.patch === "string" ? r.patch : ""
    let additions = 0
    let deletions = 0
    for (const line of patch.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++
    }
    return { ...r, additions: typeof r.additions === "number" ? r.additions : additions, deletions: typeof r.deletions === "number" ? r.deletions : deletions }
  })
}

/** v1 hosts paginate messages with an opaque cursor: base64url of
 * {id, time} where time = the page tail's time_created (message-v2.ts
 * cursor codec). A bare message id is rejected with 400, which silently
 * truncates a v1 backfill to one page. */
export function cursorFor(id: string, time: number): string {
  return Buffer.from(JSON.stringify({ id, time })).toString("base64url")
}
