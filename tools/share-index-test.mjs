// Unit checks for tools/share-index.mjs: paging order, caps, membership
// fold, and the chunked build. Run: node share-index-test.mjs
import assert from "node:assert/strict"
import {
  PAGE_ITEMS, PAGE_BYTES, PAGE_BYTES_CHUNK, PAGE_BYTES_FIRST, PREVIEW_CHARS, INDEX_SCHEMA, tasksOf, indexApply, indexFromRows, indexFinish, pageBudget, pageBefore, pageAfter, pageKeys, indexOfMessage, previewOf, tupleOf,
} from "./share-index.mjs"

let n = 0
const ok = (name) => { n++; console.log("PASS " + name) }

const msg = (id, created, bytes, role = "assistant", tools = 0, sid = "s1") => ({ type: "message", sessionID: sid, data: { id, type: role, time: { created }, content: Array.from({ length: tools }, () => ({ type: "tool" })) } })

// tuple: role, tool count, bytes; a user tuple carries a preview slot (empty
// for a prompt with no text, so the slot's presence marks "written")
assert.deepEqual(tupleOf(msg("m1", 5, 120, "user", 3), 120), ["m1", 5, 120, "user", 3, ""])
assert.deepEqual(tupleOf(msg("a1", 5, 120), 120), ["a1", 5, 120, "assistant", 0])
ok("tupleOf carries id, created, bytes, role, tool count; user tuples add a preview slot")

// the v1 wire shape carries `role` instead of `type`; the tuple's role is
// a string either way (a NULL role fails the Bun index row constraint and
// rejects the whole sync frame)
assert.deepEqual(tupleOf({ type: "message", data: { id: "v1", role: "user", text: "hi" } }, 40), ["v1", 0, 40, "user", 0, "hi"])
assert.deepEqual(tupleOf({ type: "message", data: { id: "v0", time: { created: 3 } } }, 10), ["v0", 3, 10, "", 0])
ok("tupleOf: v1 role shape and a role-less message yield string roles")

// preview: v2 top-level text, whitespace collapsed; v1 text content part;
// capped so the nav label stays short and the index stays small
assert.equal(previewOf({ text: "  Fix the\n\n  scroll   bug  " }), "Fix the scroll bug")
assert.equal(previewOf({ content: [{ type: "text", text: "from a part" }, { type: "tool" }] }), "from a part")
assert.equal(previewOf({ text: "x".repeat(500) }).length, PREVIEW_CHARS)
assert.equal(previewOf({ content: [{ type: "file" }] }), "")
ok(`previewOf: top-level text, text part, ${PREVIEW_CHARS}-char cap, empty for a file-only prompt`)

// indexApply: append keeps created order regardless of arrival order
let list = []
indexApply(list, msg("b", 20, 10), false, 10)
indexApply(list, msg("a", 10, 10), false, 10)
indexApply(list, msg("c", 30, 10), false, 10)
assert.deepEqual(list.map((t) => t[0]), ["a", "b", "c"])
ok("indexApply orders by created")

// content update in place: size refreshed, order stable, not a membership change
const r = indexApply(list, msg("b", 20, 99, "assistant", 2), false, 99)
assert.equal(list[1][2], 99)
assert.equal(list[1][4], 2)
assert.equal(r.changed, true)
assert.deepEqual(list.map((t) => t[0]), ["a", "b", "c"])
ok("indexApply refreshes size and tool count in place")

// size drift: an update that only grows the bytes is `sizeOnly` until it
// passes BOTH drift bounds (4 KB and half again), which a row-priced store
// may skip persisting until a later flush lands the exact sizes
const drift = []
indexApply(drift, msg("d", 40, 10000), false, 10000)
let dr = indexApply(drift, msg("d", 40, 12000), false, 12000)
assert.equal(dr.changed, true)
assert.equal(dr.sizeOnly, true)
dr = indexApply(drift, msg("d", 40, 17000), false, 17000)
assert.equal(dr.sizeOnly, true) // past the byte bound, under the ratio bound
dr = indexApply(drift, msg("d", 40, 26000), false, 26000)
assert.equal(dr.sizeOnly, false) // past both bounds against the stored 17000
dr = indexApply(drift, msg("d", 40, 26000, "user"), false, 26000)
assert.equal(dr.sizeOnly, false) // a role change is never size-only
ok("indexApply flags a byte-only drift as sizeOnly until it passes the drift bounds")

// a user message edited later keeps its preview slot, refreshed in place
const userList = []
indexApply(userList, { type: "message", sessionID: "s1", data: { id: "u1", type: "user", text: "first", time: { created: 1 } } }, false, 30)
indexApply(userList, { type: "message", sessionID: "s1", data: { id: "u1", type: "user", text: "edited", time: { created: 1 } } }, false, 30)
assert.deepEqual(userList, [["u1", 1, 30, "user", 0, "edited"]])
ok("indexApply refreshes a user tuple's preview in place")

// delete removes; deleting a missing id is a no-op
indexApply(list, msg("b", 20, 99), true)
assert.deepEqual(list.map((t) => t[0]), ["a", "c"])
assert.equal(indexApply(list, msg("zz", 1, 1), true).changed, false)
ok("indexApply deletes")

// non-message items are ignored
assert.equal(indexApply(list, { type: "session", data: { id: "s1" } }, false).changed, false)
ok("indexApply ignores non-messages")

// paging: pages walk newest-first; the items INSIDE a page stay in index
// (ascending) order so a prepend consumer appends them as they arrive
const big = Array.from({ length: 1000 }, (_, i) => [`m${String(i).padStart(4, "0")}`, i, 50_000, i % 2 ? "assistant" : "user", 1])
let cursor = null
const walked = []
const firstPage = pageBefore(big, null)
assert.equal(firstPage.tuples[0][0], "m0970", "page starts at its oldest item")
assert.equal(firstPage.tuples.at(-1)[0], "m0999", "page ends at the newest message")
ok("page order: ascending items, newest range first")
let pages = 0
let maxBytes = 0
let maxItems = 0
do {
  const p = pageBefore(big, cursor)
  assert.ok(p, "page expected while cursor is non-null")
  const bytes = p.tuples.reduce((s, t) => s + t[2], 0)
  maxBytes = Math.max(maxBytes, bytes)
  maxItems = Math.max(maxItems, p.tuples.length)
  walked.push(...p.tuples.map((t) => t[0]))
  cursor = p.cursor
  pages++
} while (cursor !== null)
assert.equal(walked.length, 1000)
assert.equal(new Set(walked).size, 1000)
assert.equal(pages, Math.ceil(1000 * 50_000 / PAGE_BYTES))
assert.ok(maxBytes <= PAGE_BYTES)
assert.ok(maxItems <= PAGE_ITEMS)
// the flattened walk is newest-page-first; the final (oldest) page is
// ascending too, so it ENDS on its newest item and STARTS on the oldest
assert.equal(walked[0], "m0970")
assert.equal(walked[990], "m0000")
assert.equal(walked[walked.length - 1], "m0009")
assert.equal(pages, 34)
ok(`byte cap: 1000 x 50KB walks ${pages} pages (33 full + a 10-item tail), max ${(maxBytes / 1e6).toFixed(2)} MB`)

// item cap binds for tiny messages
const tiny = Array.from({ length: 2000 }, (_, i) => [`t${i}`, i, 10, "user", 0])
const pt = pageBefore(tiny, null)
assert.equal(pt.tuples.length, PAGE_ITEMS)
assert.equal(pt.cursor, 2000 - PAGE_ITEMS)
ok("item cap: 400 tiny messages per page")

// one message bigger than the page budget still ships alone (never stuck)
const huge = [["h1", 1, 9_000_000, "assistant", 0], ["h2", 2, 100, "user", 0]]
const ph = pageBefore(huge, null)
assert.deepEqual(ph.tuples.map((t) => t[0]), ["h2"])
const ph2 = pageBefore(huge, ph.cursor)
assert.deepEqual(ph2.tuples.map((t) => t[0]), ["h1"])
assert.equal(ph2.cursor, null)
assert.equal(pageBefore(huge, null) && pageBefore(huge, 0), null)
ok("oversize message ships alone; exhausted index answers null")

// chunked build from storage pages: envelopes unwrapped, tombstones skipped,
// bytes measured, several sessions split, finished sorted
const idx = {}
indexFromRows(idx, [{ r: 3, i: msg("x2", 2, 0, "user", 0, "A") }, { d: 1, r: 4, i: msg("gone", 9, 0, "user", 0, "A") }])
indexFromRows(idx, [{ r: 1, i: msg("x1", 1, 0, "assistant", 4, "A") }, msg("y1", 1, 0, "user", 0, "B")])
indexFinish(idx)
assert.deepEqual(idx.A.map((t) => t[0]), ["x1", "x2"])
assert.equal(idx.A[0][4], 4)
assert.ok(idx.A.every((t) => t[2] > 0))
assert.deepEqual(idx.B.map((t) => t[0]), ["y1"])
ok("indexFromRows builds per session from paged storage rows")

assert.deepEqual(pageKeys([["a"], ["b"]]), ["i:message/a", "i:message/b"])
assert.equal(indexOfMessage(big, "m0500"), 500)
assert.equal(indexOfMessage(big, "nope"), -1)
ok("pageKeys and indexOfMessage")

// named budgets: the first page a reader loads, a scroll chunk, and the
// bulk default for search/copy/export; an unknown name is the bulk default
assert.deepEqual(pageBudget("first"), { items: PAGE_ITEMS, bytes: PAGE_BYTES_FIRST })
assert.deepEqual(pageBudget("chunk"), { items: PAGE_ITEMS, bytes: PAGE_BYTES_CHUNK })
assert.deepEqual(pageBudget("nope"), { items: PAGE_ITEMS, bytes: PAGE_BYTES })
assert.deepEqual(pageBudget(undefined), pageBudget("bulk"))
ok("pageBudget: first / chunk / bulk, unknown names fall back to bulk")

// the same 50KB-message index under each budget: 512KB -> 10 messages,
// 1MB -> 20, 1.5MB -> 30; every walk still covers the index exactly once
const pf = pageBefore(big, null, pageBudget("first"))
assert.equal(pf.tuples.length, 10)
assert.equal(pf.cursor, 990)
const pc = pageBefore(big, null, pageBudget("chunk"))
assert.equal(pc.tuples.length, 20)
const pb = pageBefore(big, null, pageBudget("bulk"))
assert.equal(pb.tuples.length, 30)
let c2 = null
const seen = []
for (;;) {
  const p = pageBefore(big, c2, pageBudget("first"))
  seen.push(...p.tuples.map((t) => t[0]))
  c2 = p.cursor
  if (c2 === null) break
}
assert.equal(seen.length, 1000)
assert.equal(new Set(seen).size, 1000)
ok("pageBefore honors each named budget; a first-budget walk loses nothing")

// the forward filler (gap after a seek) takes the same budget
const gap = pageAfter(big, 500, pageBudget("chunk"))
assert.equal(gap.tuples[0][0], "m0500")
assert.equal(gap.tuples.length, 20)
assert.equal(gap.cursor, 520)
assert.equal(pageAfter(big, 1000, pageBudget("chunk")), null)
ok("pageAfter starts at the cursor and honors the budget")

// the spawn link: a message whose tool parts name child sessions carries
// the calls at slot 6 (after a null placeholder), for either wire shape of
// the child stamp; a tool part that spawns nothing adds no slot
const spawn = {
  type: "message", sessionID: "s1",
  data: { id: "sp1", type: "assistant", time: { created: 9 }, content: [{ type: "text", text: "go" }, { type: "tool", id: "prt_a", name: "subagent", state: { status: "completed", metadata: { sessionID: "childA" } } }, { type: "tool", id: "prt_b", name: "task", metadata: { sessionId: "childB" } }, { type: "tool", id: "prt_c", name: "bash", state: { status: "completed", metadata: {} } }] },
}
assert.deepEqual(tupleOf(spawn, 300), ["sp1", 9, 300, "assistant", 3, null, [["prt_a", "childA"], ["prt_b", "childB"]]])
// slot 7: what an assistant reply was captured and used ([captured, ran,
// input, output, reasoning, cacheRead, cacheWrite, cost]; a figure the host
// did not record is null). A reply neither captured nor completed adds nothing
const used = { type: "message", data: { id: "d1", type: "assistant", time: { created: 100, completed: 1500 }, tokens: { input: 20, output: 3, cache: { read: 500 } }, cost: 0.0005, metadata: { openshare: { req: { prompt: "p", tools: "t", params: {} } } } } }
assert.deepEqual(tupleOf(used, 900)[7], [1, 1400, 20, 3, null, 500, null, 0.0005])
assert.deepEqual(tupleOf({ type: "message", data: { id: "d2", type: "assistant", time: { created: 1, completed: 40 } } }, 10), ["d2", 1, 10, "assistant", 0, null, null, [0, 39]])
assert.deepEqual(tupleOf({ type: "message", data: { ...used.data, tokens: undefined, cost: undefined, time: { created: 5 } } }, 10)[7], [1, -1, null, null, null, null, null, null])
assert.equal(tupleOf(msg("open", 9, 300, "assistant", 1), 300)[7], undefined)
assert.deepEqual(tasksOf(tupleOf(spawn, 300)), [["prt_a", "childA"], ["prt_b", "childB"]])
assert.deepEqual(tupleOf(msg("plain", 9, 300, "assistant", 1), 300), ["plain", 9, 300, "assistant", 1])
assert.deepEqual(tasksOf(["x", 1, 1, "assistant", 0]), [])
// a part without an id of its own falls back to its call id
assert.deepEqual(tupleOf({ type: "message", data: { id: "sp2", type: "assistant", content: [{ type: "tool", callID: "call_1", name: "subagent", state: { metadata: { sessionID: "childC" } } }] } }, 10)[6], [["call_1", "childC"]])
ok("tupleOf lists spawning calls as [partID, childID] at slot 6; tasksOf reads them")

// a re-synced message whose task stamp arrives later replaces its tuple
// (the call is pending at first, named once the child session exists)
{
  const lateList = []
  indexApply(lateList, msg("late", 5, 100, "assistant", 1), false, 100)
  assert.equal(lateList[0].length, 5)
  indexApply(lateList, { type: "message", sessionID: "s1", data: { id: "late", type: "assistant", time: { created: 5 }, content: [{ type: "tool", id: "prt_l", name: "subagent", state: { metadata: { sessionID: "childL" } } }] } }, false, 160)
  assert.equal(lateList.length, 1)
  assert.deepEqual(lateList[0][6], [["prt_l", "childL"]])
  assert.equal(INDEX_SCHEMA, 3)
}
ok("indexApply replaces a tuple when its spawn link arrives later")
console.log(`\nall ${n} share-index checks passed`)
