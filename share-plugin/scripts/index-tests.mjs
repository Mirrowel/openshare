// index-tests.mjs — the message index (tools/share-index.mjs) at both of
// its seams: the pure page math as unit checks, and the Bun server's
// SQLite index cell against a real server. A matrix suite ("index-tests"):
//   node scripts/index-tests.mjs
// Ports come from the matrix block (OPENSHARE_WORKER_PORT); standalone it
// binds 9130.
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { INDEX_SCHEMA } from "../../tools/share-index.mjs"
import { CREATE_TOKEN, startBunServer, waitForPortFree } from "./suite-lib.mjs"

const SUITE = "index-tests"
const HERE = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.OPENSHARE_WORKER_PORT) || 9130

let passed = 0
let failed = 0
const failures = []
function ok(name, cond, detail = "") {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    failures.push(`${name}${detail ? ` - ${detail}` : ""}`)
    console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ""}`)
  }
}

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-index-"))
let bun = undefined

try {
  console.log(`[${SUITE}] unit checks (tools/share-index-test.mjs)…`)
  // stdio inherited: its own PASS lines and its non-zero exit on a failed
  // assertion are the result
  execFileSync(process.execPath, [join(HERE, "..", "..", "tools", "share-index-test.mjs")], { stdio: "inherit" })

  console.log(`[${SUITE}] Bun index cell on :${PORT}…`)
  bun = await startBunServer(suiteDir, { port: PORT, name: "index" })
  const base = bun.url
  const call = async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${CREATE_TOKEN}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    })
    const text = await r.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status: r.status, json, text }
  }

  const SID = "ses_indextest00000000000000000"
  const CHILD = "ses_indextest_child00000000000"
  const SPAWN = [["prt_t_spawn", CHILD]]
  // create mints the id and the secret; the body names the session
  const created = await call("POST", "/api/share/00", { sessionID: SID })
  const id = created.json?.id
  const secret = created.json?.secret
  ok("create accepted", created.json?.ok === true && typeof secret === "string", `${created.status} ${created.text.slice(0, 120)}`)
  if (id && secret) {
    const synced = await call("POST", `/api/share/${id}/sync`, {
      secret,
      status: "live",
      data: [
        { type: "session", sessionID: SID, data: { id: SID, title: "probe" } },
        { type: "message", sessionID: SID, data: { id: "msg_text", type: "user", text: "  Fix the\n scroll   bug  ", time: { created: 1 }, content: [] } },
        // a file-only prompt: a user message with NO text at all
        { type: "message", sessionID: SID, data: { id: "msg_file", type: "user", time: { created: 2 }, content: [{ type: "file", url: "data:text/plain;base64,eA==" }] } },
        { type: "message", sessionID: SID, data: { id: "msg_asst", type: "assistant", time: { created: 3 }, content: [{ type: "text", text: "done" }] } },
        // a captured reply that completed: its index tuple says what the request used
        { type: "message", sessionID: SID, data: { id: "msg_used", type: "assistant", time: { created: 5, completed: 2500 }, tokens: { input: 20, output: 3 }, cost: 0.0005, metadata: { openshare: { req: { prompt: "p1", tools: "t1", params: {} } } }, content: [{ type: "text", text: "used" }] } },
        // an assistant message that spawns a child: its index tuple
        // carries the call, the link a child deleted on the client still
        // has (its own prompts cannot be stamped)
        { type: "message", sessionID: SID, data: { id: "msg_spawn", type: "assistant", time: { created: 4 }, content: [{ type: "text", text: "spawning" }, { type: "tool", id: "prt_t_spawn", name: "subagent", state: { status: "completed", input: {}, output: "", metadata: { sessionID: CHILD } } }] } },
      ],
    })
    ok("sync accepted", synced.json?.ok === true, `${synced.status}`)

    const read = async () => (await call("GET", `/api/share/${id}/data?paged=1&budget=first`)).json
    const tuplesOf = (frame) => Object.fromEntries((frame?.index?.messages?.[SID] ?? []).map((t) => [t[0], t]))
    const db = new DatabaseSync(join(suiteDir, "bun-index.db"))
    const cells = () => Object.fromEntries(db.prepare("SELECT msgId, preview FROM msg_index WHERE shareId = ?").all(id).map((r) => [r.msgId, r.preview]))
    const tasksOfRow = (msgId) => db.prepare("SELECT tasks FROM msg_index WHERE shareId = ? AND msgId = ?").get(id, msgId)?.tasks ?? ""
    const builtAt = () => db.prepare("SELECT builtAt FROM msg_index_meta WHERE shareId = ?").get(id)?.builtAt ?? 0
    const schema = () => db.prepare("SELECT schema FROM msg_index_meta WHERE shareId = ?").get(id)?.schema ?? 0
    // the first sync indexes every row it writes, so the share is complete
    // from its first read: without the marker every new share paid one
    // whole-share rebuild on its first read
    ok("DB: a share's first sync marks its index built, at the current index shape", builtAt() > 0 && schema() >= INDEX_SCHEMA, `builtAt ${builtAt()} schema ${schema()}`)

    const t1 = tuplesOf(await read())
    ok("text prompt carries its collapsed preview", t1.msg_text?.[5] === "Fix the scroll bug", JSON.stringify(t1.msg_text))
    ok("file-only prompt carries an EMPTY preview slot (slot present)", Array.isArray(t1.msg_file) && t1.msg_file.length === 6 && t1.msg_file[5] === "", JSON.stringify(t1.msg_file))
    ok("assistant tuple stays 5-slot", Array.isArray(t1.msg_asst) && t1.msg_asst.length === 5, JSON.stringify(t1.msg_asst))
    const usageOfRow = (msgId) => db.prepare("SELECT usage FROM msg_index WHERE shareId = ? AND msgId = ?").get(id, msgId)?.usage ?? ""
    ok("a captured reply's tuple carries what it used at slot 7", JSON.stringify(t1.msg_used?.slice(5)) === JSON.stringify([null, null, [1, 2495, 20, 3, null, null, null, 0.0005]]), JSON.stringify(t1.msg_used))
    ok("DB: the row stores the usage cell; a reply with none stores none", usageOfRow("msg_used") === JSON.stringify([1, 2495, 20, 3, null, null, null, 0.0005]) && usageOfRow("msg_asst") === "", `${usageOfRow("msg_used")} / ${usageOfRow("msg_asst")}`)
    // the spawn link sits at slot 6 after a null placeholder
    ok("the spawning assistant tuple carries its calls as [partID, childID]", Array.isArray(t1.msg_spawn) && t1.msg_spawn.length === 7 && t1.msg_spawn[5] === null && JSON.stringify(t1.msg_spawn[6]) === JSON.stringify(SPAWN), JSON.stringify(t1.msg_spawn))
    ok("DB: the spawning row stores its calls; a childless one stores none", tasksOfRow("msg_spawn") === JSON.stringify(SPAWN) && tasksOfRow("msg_asst") === "", `${tasksOfRow("msg_spawn")} / ${tasksOfRow("msg_asst")}`)

    let c = cells()
    // the cell is the JSON-encoded preview, so a written-but-empty preview
    // (`""`) differs from a row written before the column existed (`''`);
    // messageIndex treats the latter as stale and rebuilds — conflating
    // the two rebuilt the share's index on EVERY read of a file-only prompt
    ok("DB: file-only row's cell is truthy, so the staleness check stays false", c.msg_file === '""', JSON.stringify(c))

    // a share marked under an OLDER index shape (a slot that did not exist
    // yet): one rebuild on read brings the slot back, then the marker holds
    db.prepare("UPDATE msg_index_meta SET schema = 0 WHERE shareId = ?").run(id)
    db.prepare("UPDATE msg_index SET tasks = '' WHERE shareId = ?").run(id)
    db.prepare("UPDATE msg_index SET usage = '' WHERE shareId = ?").run(id)
    ok("DB: rows reset to the pre-slot shape", tasksOfRow("msg_spawn") === "", tasksOfRow("msg_spawn"))
    const t2 = tuplesOf(await read())
    ok("an older-shaped index rebuilds on read: the spawn link is back in the tuple", Array.isArray(t2.msg_spawn) && JSON.stringify(t2.msg_spawn?.[6]) === JSON.stringify(SPAWN), JSON.stringify(t2.msg_spawn))
    ok("and so is what the captured reply used", JSON.stringify(t2.msg_used?.[7]) === JSON.stringify([1, 2495, 20, 3, null, null, null, 0.0005]), JSON.stringify(t2.msg_used))
    ok("DB: and the marker moves to the current shape", schema() >= INDEX_SCHEMA, `${schema()}`)

    // a share written before the preview column existed: every cell '' ->
    // one rebuild from the item rows, then stable
    db.prepare("UPDATE msg_index SET preview = '' WHERE shareId = ?").run(id)
    c = cells()
    ok("DB: rows reset to the pre-column shape", c.msg_file === "" && c.msg_text === "" && c.msg_asst === "", JSON.stringify(c))
    const t3 = tuplesOf(await read())
    ok("pre-column rows rebuild from the item rows: previews restored", t3.msg_text?.[5] === "Fix the scroll bug" && t3.msg_file?.[5] === "", `${JSON.stringify(t3.msg_text)} ${JSON.stringify(t3.msg_file)}`)
    c = cells()
    ok("DB: after the rebuild the file-only row is truthy again", c.msg_file === '""', JSON.stringify(c))
    // the rebuild stamps the marker: a later read must leave that stamp
    // alone (identical cells would hide a rebuild that rewrites them)
    const b1 = builtAt()
    await read()
    await read()
    const c2 = cells()
    ok("DB: further reads neither rebuild (builtAt unchanged) nor touch the cells", b1 > 0 && builtAt() === b1 && JSON.stringify(c) === JSON.stringify(c2), `builtAt ${b1} -> ${builtAt()}`)
    // an unknown session is an empty page, not a whole-share rebuild: any
    // anonymous reader can send one
    const UNKNOWN = "ses_indextest_unknown0000"
    const unknown = await call("GET", `/api/share/${id}/data?paged=1&session=${UNKNOWN}`)
    ok("an unknown session answers an empty page with an empty index of its own", unknown.status === 200 && Array.isArray(unknown.json?.data) && unknown.json.data.length === 0 && unknown.json.cursor === null && JSON.stringify(unknown.json?.index?.messages?.[UNKNOWN]) === "[]", `${unknown.status} ${JSON.stringify(unknown.json?.index?.messages ?? null).slice(0, 160)}`)
    ok("DB: the unknown session did not rebuild the share", builtAt() === b1, `builtAt ${b1} -> ${builtAt()}`)
    db.close()
  }
} catch (error) {
  ok("suite ran without an exception", false, String(error?.stack ?? error).slice(0, 600))
} finally {
  try {
    bun?.kill()
  } catch {}
  await waitForPortFree(PORT, 10000)
  try {
    rmSync(suiteDir, { recursive: true, force: true })
  } catch {}
}

console.log(`\n[${SUITE}] ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log("failures:")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
