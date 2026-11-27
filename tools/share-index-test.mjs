// Unit checks for tools/share-index.mjs: paging order, caps, membership
// fold, and the chunked build. Run: node share-index-test.mjs
import assert from "node:assert/strict"
import {
  PAGE_ITEMS, PAGE_BYTES, indexApply, indexFromRows, indexFinish, pageBefore, pageKeys, indexOfMessage, tupleOf,
} from "./share-index.mjs"

let n = 0
const ok = (name) => { n++; console.log("PASS " + name) }

const msg = (id, created, bytes, role = "assistant", tools = 0, sid = "s1") => ({ type: "message", sessionID: sid, data: { id, type: role, time: { created }, content: Array.from({ length: tools }, () => ({ type: "tool" })) } })

// tuple: role, tool count, bytes
assert.deepEqual(tupleOf(msg("m1", 5, 120, "user", 3), 120), ["m1", 5, 120, "user", 3])
ok("tupleOf carries id, created, bytes, role, tool count")

// the v1 wire shape carries `role` instead of `type`; the tuple's role is
// a string either way (a NULL role fails the Bun index row constraint and
// rejects the whole sync frame)
assert.deepEqual(tupleOf({ type: "message", data: { id: "v1", role: "user", text: "hi" } }, 40), ["v1", 0, 40, "user", 0])
assert.deepEqual(tupleOf({ type: "message", data: { id: "v0", time: { created: 3 } } }, 10), ["v0", 3, 10, "", 0])
ok("tupleOf: v1 role shape and a role-less message yield string roles")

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
console.log(`\nall ${n} share-index checks passed`)
