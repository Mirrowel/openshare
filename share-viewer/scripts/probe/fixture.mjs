// Deterministic synthetic share for the viewer probes (share-viewer/scripts/probe/).
// Nothing here is random per run: the same options give the same items, so a
// probe's index positions mean the same thing on every machine.
//
// Wire shape: OpenShare contract v2, items as the plugin sends them. Every
// item carries the session it belongs to at the item level.
import { createHash } from "node:crypto"
import { crc32, deflateSync } from "node:zlib"

export const ROOT = "ses_probe_root"
/** payloads the fixture's messages reference, by hash (the rig serves them) */
export const attachments = {}

/** a real PNG, 24x16, one flat color mixed from the tag: the browser has
 *  to decode it (a truncated stub never loads) */
function pngOf(tag) {
  let seed = 7
  for (const ch of tag) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0
  const color = [40 + (seed % 180), 40 + ((seed >> 8) % 180), 40 + ((seed >> 16) % 180)]
  const w = 24
  const h = 16
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(color).copy(raw, y * (w * 3 + 1) + 1 + x * 3)
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, "ascii"), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([length, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64")
}

export function idOfUser(t) {
  return `msg_p${t}_user`
}
export function idOfAssistant(t, n = 0) {
  return `msg_p${t}_as${n}`
}
export function childOf(t) {
  return `ses_probe_child_${t}`
}

const TASKS = [
  "Check the failing auth suite and fix the regression",
  "Profile the timeline scroll and find the long tasks",
  "Write the release notes for the paged share round",
  "Investigate why the subagent pages render empty",
  "Reduce memory use of collapsed reasoning panels",
  "Add a regression test for the tombstone path",
  "Review the index rebuild for old shares",
  "Trace the WebSocket reconnect loop on a paused share",
  "Compare page budgets against the production share",
  "Document the snapshot download limits",
  "Rework the navigation cancel rules",
  "Measure first paint on a 16 MB share",
]

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = "share viewer index page cursor tombstone session message tool call prompt turn scroll window row measure cache worker socket frame delta gap fill seek landing anchor prompt nav title".split(" ")

/** Pseudo-text of about `bytes` ASCII bytes, line-wrapped like source code. */
export function filler(rand, bytes, linePrefix = "") {
  const out = []
  let n = 0
  let line = linePrefix
  let i = 0
  while (n < bytes) {
    const w = WORDS[Math.floor(rand() * WORDS.length)]
    line += (line === linePrefix ? "" : " ") + w
    if (line.length > 70 + linePrefix.length || rand() < 0.08) {
      out.push(line)
      n += line.length + 1
      line = linePrefix + String(++i).padStart(3, " ") + " "
      if (line.length > 200) line = linePrefix
    }
  }
  return out.join("\n")
}

function tool(id, name, input, extra = {}) {
  const { content, ...rest } = extra
  // v2 tool state carries its output as content BLOCKS, never a string
  return { type: "tool", id, callID: "call_" + id.slice(4), name, state: { status: "completed", input, time: { start: 0, end: 40 }, content: typeof content === "string" ? (content ? [{ type: "text", text: content }] : []) : (content ?? []), ...rest } }
}

/**
 * Build the share. Options:
 *  - turns: prompts in the root session (default 56)
 *  - bigThinkingTurn: the prompt whose reasoning block is ~120 KB
 *  - bigChildTurn: the child that is too large for one bulk page (~2.2 MB)
 */
export function buildFixture({ turns = 56, bigThinkingTurn = 20, bigChildTurn = 46 } = {}) {
  const rand = mulberry32(20261130)
  const items = [{ type: "session", sessionID: ROOT, data: { id: ROOT, title: "viewer probe fixture", time: { created: 0 } } }]
  items.push({ type: "model", sessionID: ROOT, data: { id: "md_probe", name: "probe-model", providerID: "probe", modelID: "probe-1" } })
  const spawnTurns = []
  for (let t = 0; t < turns; t++) {
    const base = t * 1000
    const prompt = `Prompt ${t + 1}: ${TASKS[t % TASKS.length]} (step ${t + 1} of ${turns})`
    items.push({ type: "message", sessionID: ROOT, data: { id: idOfUser(t), type: "user", time: { created: base + 1 }, text: prompt } })
    const reasoning = t === bigThinkingTurn ? filler(rand, 120_000) : filler(rand, 400 + Math.floor(rand() * 500))
    const parts = [{ type: "reasoning", text: reasoning, time: { start: base + 2, end: base + (t === bigThinkingTurn ? 90_000 : 2_500) } }]
    parts.push(tool(`prt_p${t}_bash`, "shell", { command: `git log --oneline -n ${5 + (t % 7)}`, description: `list recent commits for step ${t + 1}` }, { content: filler(rand, 600 + Math.floor(rand() * 1_800)) }))
    parts.push(tool(`prt_p${t}_read1`, "read", { path: "src/timeline.ts", offset: (t % 5) * 40, limit: 220 }, { content: filler(rand, 18_000 + Math.floor(rand() * 30_000), "  "), metadata: { language: "typescript", lineStart: (t % 5) * 40 + 1 } }))
    parts.push(tool(`prt_p${t}_edit`, "edit", { path: "src/timeline.ts" }, { metadata: { language: "typescript", filediff: { patch: [`--- a/src/timeline.ts`, `+++ b/src/timeline.ts`, `@@ -${10 + t},6 +${10 + t},7 @@`, ` const rows = useRows()`, `-const step = ${t}`, `+const step = ${t + 1}`, `+const next = step + 1`, ` export const layout = step`, ` `, " return rows"].join("\n") } } }))
    if (t % 2 === 0) parts.push(tool(`prt_p${t}_read2`, "read", { path: "src/data-source.ts", offset: t, limit: 300 }, { content: filler(rand, 22_000 + Math.floor(rand() * 34_000), "  "), metadata: { language: "typescript", lineStart: t + 1 } }))
    parts.push(tool(`prt_p${t}_grep`, "grep", { pattern: "cursor", path: "src" }, { content: filler(rand, 900) }))
    if (t % 3 === 1) parts.push(tool(`prt_p${t}_mem`, "ctx_reduce", { action: "drop", ids: "12-30,44,50-62", reason: "stamped reads of the layout probes and the older search outputs are no longer needed for the next round" }, { content: "stamped" }))
    // a task call spawns a child session on every 7th prompt; every other
    // such child is "old": no back-link stamps anywhere (deleted on the
    // client), its only link is the parent's index tuple
    const spawns = t % 7 === 4 && t !== 9
    const old = spawns && spawnTurns.length % 2 === 1
    if (spawns) {
      spawnTurns.push(t)
      const childPrompt = `Subagent job ${t + 1}: ${TASKS[(t + 5) % TASKS.length]} - report findings only, do not edit files`
      const meta = { sessionID: childOf(t), agent: "explore" }
      if (!old) meta.promptID = `msg_c${t}_user`
      parts.push(tool(`prt_p${t}_task`, "subagent", { description: `Subagent job ${t + 1}`, subagent_type: "explore", prompt: childPrompt }, { content: "", metadata: meta }))
    }
    items.push({ type: "message", sessionID: ROOT, data: { id: idOfAssistant(t), type: "assistant", modelID: "md_probe", time: { created: base + 2, completed: base + 9_000 }, content: parts } })
    items.push({
      type: "message",
      sessionID: ROOT,
      data: { id: idOfAssistant(t, 1), type: "assistant", modelID: "md_probe", time: { created: base + 9_100, completed: base + 9_900 }, content: [{ type: "text", text: `Completion ${t + 1}: the ${WORDS[t % WORDS.length]} path now holds. Two things changed: the ${WORDS[(t + 3) % WORDS.length]} is read once per fold, and the ${WORDS[(t + 7) % WORDS.length]} no longer re-fires on a page landing.\n\nNext step is ${TASKS[(t + 1) % TASKS.length].toLowerCase()}.` }] },
    })
  }
  // request capture: one saved system prompt and one tool set for the root;
  // the last FINISHED turn's completion carries the stamp naming them (older
  // turns ran "before capture" and show no info button; the active turn of a
  // live share has no hover footer at all, by the kit's design). The
  // fixture's completion stamps sort nine prompts late, so turn t's last
  // text is completion t-9.
  const PROBE_PROMPT = `You are the probe agent.\n<env>\n  Working directory: .\n  Today's date: Tue Dec 01 2026\n</env>\nPROBE SYSTEM PROMPT MARKER: answer with evidence, cite file paths.\n\n## Probe rules\n\nKeep answers **short** and cite \`file paths\`.\n${Array.from({ length: 40 }, (_, i) => `- Rule ${i + 1}: keep the answer short and exact.`).join("\n")}`
  items.push({ type: "system_prompt", sessionID: ROOT, data: { id: "a1b2c3d4e5f6", text: PROBE_PROMPT, created: 9_000, model: { providerID: "probe", id: "probe-1" }, agent: "build" } })
  items.push({
    type: "tools",
    sessionID: ROOT,
    data: {
      id: "f6e5d4c3b2a1",
      tools: [
        { name: "bash", description: "Run a shell command in the project directory", input: { type: "object", properties: { command: { type: "string", description: "the command" } }, required: ["command"] } },
        { name: "read", description: "Read a file from disk", input: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } } } },
        // one description long enough that a clamped row used to cut it
        { name: "grep", description: "Search the repository by pattern.\n\nA ripgrep search over the working directory. Results come back as a list of matching lines, each with its file path and line number, capped at the first hundred matches; narrow the search with a path or a glob before paging through more of them.\n\n- The pattern is a regular expression, case-sensitive unless ignoreCase is set.\n- Binary files and the paths on the ignore list are skipped.", input: { type: "object", properties: { pattern: { type: "string" } } } },
      ],
      count: 3,
      created: 9_000,
      model: { providerID: "probe", id: "probe-1" },
      source: "request",
      // read off the request the host posted: the list as the provider
      // spelled it, and the format
      format: "anthropic",
      raw: [
        { name: "bash", description: "Run a shell command in the project directory", input_schema: { type: "object", properties: { command: { type: "string", description: "the command" } }, required: ["command"] } },
        { name: "read", description: "Read a file from disk", input_schema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" } } } },
        { name: "grep", description: "Search the repository by pattern", input_schema: { type: "object", properties: { pattern: { type: "string" } } } },
      ],
    },
  })
  const stamped = items.find((it) => it.data?.id === idOfAssistant(turns - 11, 1))
  stamped.data.model = { id: "probe-1", providerID: "probe", variant: "high" }
  stamped.data.metadata = { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: { temperature: 0.7, topP: 0.9, maxOutputTokens: 8000, options: { reasoningEffort: "high" } } } } }
  // a request read off the wire carries its parameters as posted
  const wireStamped = items.find((it) => it.data?.id === idOfAssistant(turns - 12, 1))
  wireStamped.data.model = { id: "probe-1", providerID: "probe" }
  wireStamped.data.metadata = { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: { model: "probe-1", max_tokens: 8000, temperature: 0.7 } } } }
  // a saved item the plugin dropped for size keeps its id and nothing else
  items.push({ type: "system_prompt", sessionID: ROOT, data: { id: "0d0d0d0d0d0d" }, _oshDropped: "oversize" })
  const droppedStamped = items.find((it) => it.data?.id === idOfAssistant(turns - 13, 1))
  droppedStamped.data.metadata = { openshare: { req: { prompt: "0d0d0d0d0d0d", params: {} } } }

  // an internal child (memory/dreamer style): parentID but no task call, so
  // it must never appear in the share's subagent list
  items.push({ type: "session", sessionID: "ses_probe_internal", data: { id: "ses_probe_internal", title: "memory: dreamer notes", parentID: ROOT, time: { created: 9_500 } } })
  items.push({ type: "message", sessionID: "ses_probe_internal", data: { id: "msg_internal_0", type: "user", time: { created: 9_501 }, text: "Summarize the session for memory" } })
  items.push({ type: "message", sessionID: "ses_probe_internal", data: { id: "msg_internal_1", type: "assistant", time: { created: 9_502 }, content: [{ type: "text", text: "internal notes" }] } })

  for (const t of spawnTurns) {
    const child = childOf(t)
    const old = spawnTurns.indexOf(t) % 2 === 1
    const big = t === bigChildTurn
    items.push({ type: "session", sessionID: child, data: { id: child, title: `subagent job ${t + 1}`, parentID: ROOT, time: { created: t * 1000 + 3 } } })
    const userMeta = old ? {} : { toolCallID: `prt_p${t}_task`, toolSessionID: ROOT }
    const prompt = `Subagent job ${t + 1}: ${TASKS[(t + 5) % TASKS.length]} - report findings only, do not edit files`
    items.push({ type: "message", sessionID: child, data: { id: `msg_c${t}_user`, type: "user", time: { created: t * 1000 + 4 }, text: prompt, metadata: userMeta } })
    const replies = big ? 10 : 3

    // two children carry a turn long enough that ESTIMATED row heights
    // cannot land a jump on it: child 18 has one 40-reply turn (a deep
    // landing far from anything ever measured), child 32 a long first turn
    // behind a second one (the call's turn is then neither the session's
    // end nor on screen at the top)
    const turns = t === 32 ? 2 : 1
    let n = 0
    for (let k = 0; k < turns; k++) {
      // the follow-up prompt sits in time between the previous turn's
      // last reply and its own first reply (the index orders by creation)
      if (k > 0) items.push({ type: "message", sessionID: child, data: { id: `msg_c${t}_user${k}`, type: "user", time: { created: t * 1000 + 10 + n * 2 - 1 }, text: `Subagent job ${t + 1}, follow-up ${k}: re-check every finding in detail and report again` } })
      const nReplies = k === 0 ? (t === 32 ? 8 : t === 18 ? 40 : replies) : 3
      for (let r = 0; r < nReplies; r++, n++) {
        const parts = [{ type: "reasoning", text: filler(rand, 300 + Math.floor(rand() * 300)), time: { start: 0, end: 800 } }]
        for (let c = 0; c < (big ? 2 : 1); c++) parts.push(tool(`prt_c${t}_${n}_read${c}`, "read", { path: `src/part${n}${c}.ts`, offset: 0, limit: 900 }, { content: filler(rand, big ? 105_000 : 9_000 + Math.floor(rand() * 9_000), "  "), metadata: { language: "typescript", lineStart: 1 } }))
        if (r === nReplies - 1) parts.push({ type: "text", text: `Subagent report ${t + 1} (turn ${k + 1}): three findings, no edits. The ${WORDS[t % WORDS.length]} is the one to fix first.` })
        items.push({ type: "message", sessionID: child, data: { id: `msg_c${t}_as${n}`, type: "assistant", modelID: "md_probe", time: { created: t * 1000 + 10 + n * 2, completed: t * 1000 + 900 + n }, content: parts } })
      }
    }
  }
  // a session that ends on a prompt with two screenshots and a read of
  // each kind: one picture inline, one moved out to a payload item (a
  // message too large for the item cap keeps `media:<sha256>` references;
  // the rig serves the payload by hash), and one read from a share made
  // before the plugin carried tool attachments (a status line only)
  const PNG = (tag) => pngOf(tag)
  const REF_HASH = createHash("sha256").update(Buffer.from(PNG("moved"), "base64")).digest("hex")
  attachments[REF_HASH] = { mime: "image/png", data: PNG("moved") }
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_att_user",
      type: "user",
      time: { created: 70_001 },
      text: "Two screenshots: one inline, one by reference",
      files: [
        { mime: "image/png", source: { type: "inline" }, name: "inline.png", data: PNG("inline") },
        { mime: "image/png", source: { type: "inline" }, name: "moved.png", bytes: 612, uri: `media:${REF_HASH}` },
      ],
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_att_as",
      type: "assistant",
      modelID: "md_probe",
      time: { created: 70_002, completed: 70_900 },
      content: [
        { type: "tool", id: "prt_att_ref", name: "read", callID: "call_prt_att_ref", state: { status: "completed", input: { filePath: "shot.png" }, time: { start: 70_003, end: 70_400 }, content: [{ type: "text", text: "Image read successfully" }], attachments: [{ type: "file", mime: "image/png", url: `media:${REF_HASH}`, filename: "shot.png" }] } },
        { type: "tool", id: "prt_att_old", name: "read", callID: "call_prt_att_old", state: { status: "completed", input: { filePath: "old.png" }, time: { start: 70_401, end: 70_800 }, content: [{ type: "text", text: "Image read successfully" }] } },
        { type: "text", text: "The screenshots are attached above; the first was read back by reference." },
      ],
    },
  })

  // turns after the generated ones:
  //  - a turn that never wrote text, and the interrupt shape (a new prompt
  //    arrives while a tool runs, so a tool call follows the text). Their
  //    footer (time, copy, request info) sits under the last tool row, and
  //    the prompt's own footer carries the request info.
  //  - a prompt with a picture and no text: its footer exists for the sake
  //    of the turn's request info alone.
  //  - the interrupted turn is the TRAILING one: on a live share the last
  //    turn stays the active one, and a closed active turn carries its
  //    footer all the same (a streaming one does not).
  // a turn that straddles the first page: its prompt and its first reply
  // (600 KB, more room than the first page has left) stay unloaded
  // placeholders when the share opens at its end, while its last two
  // replies are loaded and captured (a page can cut a turn anywhere). It
  // sits where a full first page ends, so the first page stays full
  const STRADDLE_REQUESTS = 3
  // 47_200: between the second reply of turn 47 and the prompt of turn 48
  const straddleAt = 47_200
  const straddleReq = { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: {} } } }
  items.push({ type: "message", sessionID: ROOT, data: { id: "msg_st_user", type: "user", time: { created: straddleAt }, text: "STRADDLE PROMPT: a long job" } })
  const straddleReply = (id, created, content) => ({
    type: "message",
    sessionID: ROOT,
    data: {
      id,
      type: "assistant",
      modelID: "md_probe",
      model: { id: "probe-1", providerID: "probe" },
      time: { created, completed: created + 900 },
      tokens: { input: 700, output: 70, reasoning: 7, cache: { read: 7000, write: 70 } },
      cost: 0.0007,
      content,
      metadata: straddleReq,
    },
  })
  items.push(straddleReply("msg_st_as1", straddleAt + 1, [tool("prt_st_1", "read", { filePath: "src/part1.ts" }, { content: filler(rand, 600_000) })]))
  items.push(straddleReply("msg_st_as2", straddleAt + 10, [tool("prt_st_2", "glob", { pattern: "src/part*.ts" }, { content: "src/part1.ts\nsrc/part2.ts" })]))
  items.push(straddleReply("msg_st_as3", straddleAt + 20, [{ type: "text", text: "STRADDLE TURN ANSWER: the part read, nothing to change." }]))
  // a turn whose first reply was captured and whose answer was not: the
  // answer's own footer must open on itself, never on the captured request
  items.push({ type: "message", sessionID: ROOT, data: { id: "msg_mixed_user", type: "user", time: { created: 64_950 }, text: "MIXED TURN MARKER: captured once, then not" } })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_mixed_as1",
      type: "assistant",
      modelID: "md_probe",
      model: { id: "probe-1", providerID: "probe", variant: "high" },
      time: { created: 64_951, completed: 64_970 },
      content: [tool("prt_mixed_glob", "glob", { pattern: "fixtures/*.json" }, { content: "fixtures/a.json" })],
      metadata: { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: {} } } },
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_mixed_as2",
      type: "assistant",
      modelID: "md_probe",
      // a model id that names its provider: the footer sets the provider dim
      model: { id: "probe/probe-1", providerID: "probe" },
      time: { created: 64_980, completed: 64_990 },
      content: [{ type: "text", text: "MIXED TURN ANSWER: the answer ran uncaptured." }],
    },
  })
  // a captured turn whose system prompt version is no longer kept: its
  // stamp names a version the plugin has pruned since (no item carries it)
  items.push({ type: "message", sessionID: ROOT, data: { id: "msg_prune_user", type: "user", time: { created: 66_001 }, text: "PRUNE TURN MARKER: a captured turn whose prompt was pruned" } })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_prune_as",
      type: "assistant",
      modelID: "md_probe",
      model: { id: "probe-1", providerID: "probe" },
      time: { created: 66_002, completed: 66_500 },
      content: [{ type: "text", text: "PRUNE TURN ANSWER: captured once, the prompt is gone." }],
      metadata: { openshare: { req: { prompt: "0bad0bad0bad", tools: "f6e5d4c3b2a1", params: {} } } },
    },
  })
  items.push({ type: "message", sessionID: ROOT, data: { id: "msg_notext_user", type: "user", time: { created: 65_001 }, text: "List the fixtures only" } })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_notext_as",
      type: "assistant",
      modelID: "md_probe",
      time: { created: 65_002, completed: 65_900 },
      content: [
        { type: "reasoning", text: "One glob call answers it.", time: { start: 65_003, end: 65_100 } },
        tool("prt_notext_glob", "glob", { pattern: "fixtures/*" }, { content: "fixtures/a.json\nfixtures/b.json" }),
      ],
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_only_user",
      type: "user",
      time: { created: 67_001 },
      text: "",
      files: [{ mime: "image/png", source: { type: "inline" }, name: "only.png", data: PNG("only") }],
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_only_as",
      type: "assistant",
      modelID: "md_probe",
      time: { created: 67_002, completed: 67_900 },
      content: [{ type: "text", text: "ONLY FILES MARKER: the screenshot is read; here is what it shows." }],
    },
  })
  // a turn of THREE requests under one prompt (two tool calls, then the
  // answer), every reply stamped and the prompt carrying its agent: the
  // request count on the footers, the agent's segment on the bar
  const multiReq = { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: { temperature: 0.7 } } } }
  const multiModel = { id: "probe-1", providerID: "probe", variant: "high" }
  items.push({
    type: "message",
    sessionID: ROOT,
    data: { id: "msg_multi_user", type: "user", agent: "build", time: { created: 68_001 }, text: "MULTI TURN MARKER: list the fixtures, read one, then summarize", metadata: { agent: "build" } },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_multi_as1",
      type: "assistant",
      agent: "build",
      modelID: "md_probe",
      model: multiModel,
      time: { created: 68_002, completed: 68_300 },
      tokens: { input: 1000, output: 50, reasoning: 10, cache: { read: 20_000, write: 300 } },
      cost: 0.001,
      content: [tool("prt_multi_glob", "glob", { pattern: "fixtures/*" }, { content: "fixtures/a.json\nfixtures/b.json" })],
      metadata: multiReq,
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_multi_as2",
      type: "assistant",
      agent: "build",
      modelID: "md_probe",
      model: multiModel,
      time: { created: 68_400, completed: 68_700 },
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 5000, write: 0 } },
      cost: 0.0004,
      content: [tool("prt_multi_read", "read", { filePath: "fixtures/a.json" }, { content: '{ "name": "a" }' })],
      metadata: multiReq,
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_multi_as3",
      type: "assistant",
      agent: "build",
      modelID: "md_probe",
      model: multiModel,
      time: { created: 68_800, completed: 68_990 },
      tokens: { input: 2000, output: 300, reasoning: 100, cache: { read: 40_000, write: 0 } },
      cost: 0.002,
      content: [{ type: "text", text: "MULTI TURN ANSWER: two fixtures, one read; the summary is done." }],
      metadata: multiReq,
    },
  })
  items.push({ type: "message", sessionID: ROOT, data: { id: "msg_cut_user", type: "user", time: { created: 71_001 }, text: "Start the quota probe, then wait for my go" } })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_cut_as1",
      type: "assistant",
      modelID: "md_probe",
      model: { id: "probe-1", providerID: "probe", variant: "high" },
      time: { created: 71_002, completed: 71_600 },
      content: [
        { type: "reasoning", text: "The probe script exists; run it with --nocapture and read the summary.", time: { start: 71_003, end: 71_200 } },
        { type: "text", text: "CUT TURN MARKER: quota probe scheduled. Starting the measurement now, it takes about a minute." },
      ],
      metadata: { openshare: { req: { prompt: "a1b2c3d4e5f6", tools: "f6e5d4c3b2a1", params: { temperature: 0.7, topP: 0.9, maxOutputTokens: 8000, options: { reasoningEffort: "high" } } } } },
    },
  })
  items.push({
    type: "message",
    sessionID: ROOT,
    data: {
      id: "msg_cut_as2",
      type: "assistant",
      modelID: "md_probe",
      time: { created: 71_700, completed: 72_400 },
      error: { name: "AbortError", type: "abort", message: "The user aborted the request" },
      content: [tool("prt_cut_bash", "shell", { command: "cargo test -- --nocapture" }, { content: "running 4 tests\ntest result: ok" })],
    },
  })

  return { items, root: ROOT, spawnTurns, bigThinkingTurn, bigChildTurn, attachments, refHash: REF_HASH, straddleRequests: STRADDLE_REQUESTS }
}
