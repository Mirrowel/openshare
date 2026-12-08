// What a v1 host posts to its model provider, read off the request body.
//
// The body is scanned, not parsed: a prompt with a few screenshots carries
// tens of MB of base64 inside its conversation member, and JSON.parse of
// that costs hundreds of milliseconds on the host's main thread on every
// step of a turn. Only the members a request record needs are parsed.

/** how the provider's API spells a tool: the viewer renders by it */
export type WireToolFormat = "anthropic" | "openai" | "openai-responses" | "google" | "unknown"

export type WireRequest = {
  /** the model id exactly as posted */
  model?: string
  /** top-level parameters exactly as posted (conversation, system and tools left out) */
  params: Record<string, unknown>
  /** the tool list exactly as posted; absent when the request carried none */
  tools?: unknown[]
  toolFormat: WireToolFormat
  /** the system prompt as posted, when the body carries it in a known shape */
  system?: string
}

/** request members that hold the conversation */
const BULKY = new Set(["messages", "contents", "input", "history", "prompt"])
/** members that are the system prompt rather than a parameter: the chat
 *  APIs' own member, Google's instruction block, and the OpenAI Responses
 *  API's `instructions` */
const SYSTEM_KEYS = new Set(["system", "systemInstruction", "system_instruction", "instructions"])
/** roles a chat-format conversation gives its system messages (the
 *  Responses API says `developer`) */
const SYSTEM_ROLES = new Set(["system", "developer"])

const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r"

/** index just past the JSON string opening at body[i] */
function skipString(body: string, i: number): number {
  i++
  for (;;) {
    const q = body.indexOf('"', i)
    if (q < 0) return body.length
    let b = q - 1
    while (b >= 0 && body[b] === "\\") b--
    // the quote is escaped when an odd number of backslashes precedes it
    if ((q - b) % 2 === 1) return q + 1
    i = q + 1
  }
}

/** index just past the JSON value opening at body[i] */
function skipValue(body: string, i: number): number {
  const c = body[i]
  if (c === '"') return skipString(body, i)
  if (c !== "{" && c !== "[") {
    let j = i
    while (j < body.length && ",]} \t\n\r".indexOf(body[j]) < 0) j++
    return j
  }
  let depth = 0
  for (let j = i; j < body.length; j++) {
    const d = body[j]
    if (d === '"') j = skipString(body, j) - 1
    else if (d === "{" || d === "[") depth++
    else if (d === "}" || d === "]") {
      depth--
      if (depth === 0) return j + 1
    }
  }
  return body.length
}

/** one `"name": value` pair of an object's body. `end` is just past the
 *  pair; `vstart`/`vend` frame the value. */
type Member = { key: string; vstart: number; vend: number; end: number }
/** the next pair opening at body[i], "closed" at the object's end, or
 *  "broken" on a shape the scanner cannot follow */
function memberAt(body: string, i: number): Member | "closed" | "broken" {
  while (i < body.length && (isWs(body[i]) || body[i] === ",")) i++
  if (i >= body.length || body[i] === "}") return "closed"
  if (body[i] !== '"') return "broken"
  const kend = skipString(body, i)
  let key: string
  try {
    key = JSON.parse(body.slice(i, kend)) as string
  } catch {
    return "broken"
  }
  i = kend
  while (i < body.length && isWs(body[i])) i++
  if (body[i] !== ":") return "broken"
  i++
  while (i < body.length && isWs(body[i])) i++
  const vend = skipValue(body, i)
  return { key, vstart: i, vend, end: vend }
}

/** the parsed value of a pair (undefined when it does not parse) */
function valueOf(body: string, member: Member): unknown {
  try {
    return JSON.parse(body.slice(member.vstart, member.vend))
  } catch {
    return undefined
  }
}

/**
 * The body's top-level object members. A small member is kept as its JSON
 * text; a conversation member only as the offset where its value starts,
 * under its name with an "@" suffix. `undefined` when the body is not a
 * JSON object the scanner can follow.
 */
function topLevel(body: string): Map<string, string> | undefined {
  const start = body.indexOf("{")
  if (start < 0) return undefined
  const out = new Map<string, string>()
  let i = start + 1
  for (;;) {
    const member = memberAt(body, i)
    if (member === "closed") return out
    if (member === "broken") return undefined
    if (BULKY.has(member.key)) out.set(`${member.key}@`, String(member.vstart))
    else out.set(member.key, body.slice(member.vstart, member.vend))
    i = member.end
  }
}

/** the text of a message content member (a string, or text blocks) */
function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const block of content) {
    const text = (block as { text?: unknown } | null)?.text
    if (typeof text === "string") parts.push(text)
  }
  return parts.join("\n")
}

/** the system messages that open a chat-format `messages` array. Each is
 *  read member by member and its role is found first, so the first
 *  conversation message costs no more than skipping it, however large. */
function leadingSystem(body: string, at: number): string | undefined {
  let i = at + 1
  const parts: string[] = []
  for (;;) {
    while (i < body.length && (isWs(body[i]) || body[i] === ",")) i++
    if (i >= body.length || body[i] !== "{") break
    let role: unknown
    for (let j = i + 1; ; ) {
      const member = memberAt(body, j)
      if (member === "closed" || member === "broken") break
      if (member.key === "role") {
        role = valueOf(body, member)
        break
      }
      j = member.end
    }
    if (!SYSTEM_ROLES.has(role as string)) break
    for (let j = i + 1; ; ) {
      const member = memberAt(body, j)
      if (member === "closed" || member === "broken") break
      if (member.key === "content") {
        parts.push(textOf(valueOf(body, member)))
        break
      }
      j = member.end
    }
    i = skipValue(body, i)
  }
  return parts.length ? parts.join("\n") : undefined
}

/** classify a posted tool list by its first entry */
export function toolFormatOf(tools: unknown): WireToolFormat {
  const first = Array.isArray(tools) ? (tools[0] as Record<string, unknown> | undefined) : undefined
  if (!first || typeof first !== "object") return "unknown"
  if ("input_schema" in first) return "anthropic"
  if ("functionDeclarations" in first) return "google"
  if (first.type === "function" && typeof first.function === "object") return "openai"
  if (first.type === "function") return "openai-responses"
  return "unknown"
}

/**
 * Read a posted request body. Never throws: a body the scanner cannot
 * follow answers `undefined`, and a member it cannot read is left out.
 */
export function scanWireRequest(body: string): WireRequest | undefined {
  if (typeof body !== "string" || body.length > 64 * 1024 * 1024) return undefined
  const top = topLevel(body)
  if (!top) return undefined
  const read = (key: string): unknown => {
    const raw = top.get(key)
    if (raw === undefined) return undefined
    try {
      return JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  const params: Record<string, unknown> = {}
  for (const key of top.keys()) {
    if (key.endsWith("@") || key === "tools" || SYSTEM_KEYS.has(key)) continue
    const value = read(key)
    if (value !== undefined) params[key] = value
  }
  const model = typeof params.model === "string" ? params.model : undefined
  const rawTools = read("tools")
  const tools = Array.isArray(rawTools) ? rawTools : undefined
  let system: string | undefined
  for (const key of SYSTEM_KEYS) {
    const value = read(key)
    if (typeof value === "string" && value) system = value
    else if (Array.isArray(value)) system = textOf(value)
    else if (value && typeof value === "object") system = textOf((value as { parts?: unknown }).parts)
    if (system) break
  }
  // a chat-format conversation (chat `messages`, Responses `input`) opens
  // with its system messages
  for (const key of ["messages@", "input@"]) {
    if (system) break
    if (top.has(key)) system = leadingSystem(body, Number(top.get(key)))
  }
  return { ...(model ? { model } : {}), params, ...(tools ? { tools } : {}), toolFormat: toolFormatOf(tools), ...(system ? { system } : {}) }
}

/** the common shape the viewer lists tools by, whatever the provider's spelling */
export function normalizeWireTools(tools: unknown): Array<{ name: string; description: string; input: unknown }> {
  const out: Array<{ name: string; description: string; input: unknown }> = []
  for (const raw of Array.isArray(tools) ? tools : []) {
    const t = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
    const fn = (typeof t.function === "object" && t.function ? t.function : undefined) as Record<string, unknown> | undefined
    const name = typeof t.name === "string" ? t.name : typeof fn?.name === "string" ? fn.name : ""
    if (name) {
      const description = typeof t.description === "string" ? t.description : typeof fn?.description === "string" ? fn.description : ""
      const input = t.input_schema ?? t.parameters ?? fn?.parameters ?? {}
      out.push({ name, description, input })
      continue
    }
    const group = t.functionDeclarations
    if (Array.isArray(group)) {
      for (const decl of group as Array<Record<string, unknown>>) {
        if (typeof decl?.name === "string") out.push({ name: decl.name, description: typeof decl.description === "string" ? decl.description : "", input: decl.parameters ?? {} })
      }
    }
  }
  return out
}
