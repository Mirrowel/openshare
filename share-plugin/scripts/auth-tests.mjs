// S13 — auth suite: enrollment, codes, tokens, ownership, freeze, limits,
// reassign, public mode. Pure HTTP + WS against the real wrangler worker
// (no opencode needed — this is the server contract).
//
// Run: npm run test:auth

import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CREATE_TOKEN,
  WORKER_PORT,
  killPortOwners,
  killWranglerSuites,
  startWorker,
  startBunServer,
  waitFor,
} from "./suite-lib.mjs"

// OPENSHARE_BACKEND=bun (or a "bun" argv token, e.g. `-- --backend bun`)
// runs the SAME checks against the portable Bun server (../share-server)
// — the parity guarantee between backends.
const BACKEND = process.env.OPENSHARE_BACKEND === "bun" || process.argv.includes("bun") ? "bun" : "wrangler"
const B1_PORT = BACKEND === "bun" ? 8795 : WORKER_PORT
const B2_PORT = B1_PORT + 10
const B3_PORT = B1_PORT + 20
const startBackend = (suiteDir, opts = {}) =>
  BACKEND === "bun" ? startBunServer(suiteDir, { ...opts, port: opts.port ?? B1_PORT }) : startWorker(suiteDir, opts)

const SUITE = "auth"
let passed = 0
let failed = 0
const failures = []

function ok(name, cond, detail = "") {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`)
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

async function req(url, method, path, { token, body, headers: extra } = {}) {
  const headers = { "content-type": "application/json", ...(extra ?? {}) }
  if (token) headers.authorization = `Bearer ${token}`
  const r = await fetch(url + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  let json = null
  try { json = await r.json() } catch {}
  return { status: r.status, json, res: r }
}

/** A plugin socket on ONE share, send frames, collect replies until an
 * expected op (or timeout). The socket opens on the id of the first
 * init frame: a create mints one (the plugin does the same), an attach
 * uses its own. open() without a socket only arms the session. */
function wsSession(url, token) {
  let ws
  let waiters = []
  const log = []
  const connect = (shareId) =>
    new Promise((resolve, reject) => {
      ws = new WebSocket(`${url}/api/share/${shareId}/ws?role=plugin&token=${encodeURIComponent(token ?? "")}`)
      ws.onopen = () => resolve()
      ws.onerror = (e) => reject(new Error("ws error: " + (e?.message ?? "")))
      ws.onmessage = (m) => {
        const frame = JSON.parse(m.data)
        log.push(frame)
        waiters = waiters.filter((w) => {
          if (frame.op === w.op) {
            w.resolve(frame)
            return false
          }
          return true
        })
      }
      setTimeout(() => reject(new Error("ws open timeout")), 10000)
    })
  const open = () => (ws ? connect() : undefined)
  /** Open the socket on a specific share id (the mismatch checks need a
   * socket whose id differs from the share the init frame names). */
  const openAt = (shareId) => connect(shareId)
  const send = (frame) => {
    const deliver = async () => {
      if (!ws) {
        const id = frame.op === "init" && (frame.create ? randomBytes(16).toString("hex") : frame.attach?.id)
        if (!id) throw new Error("ws: the first frame must be an init")
        await connect(id)
      }
      ws.send(JSON.stringify(frame))
    }
    // an open failure surfaces as the waiter's timeout, not a stray rejection
    deliver().catch(() => {})
  }
  const wait = (op, ms = 15000) =>
    new Promise((resolve, reject) => {
      const w = { op, resolve }
      waiters.push(w)
      const hit = log.find((f) => f.op === op)
      if (hit) return resolve(hit)
      setTimeout(() => reject(new Error(`ws wait timeout: ${op}`)), ms)
    })
  const close = () => { try { ws.close() } catch {} }
  /** Like wait(), but only a frame that arrives AFTER the call counts
   * (a second init on one socket must not match the first one's ack). */
  const waitNext = (op, ms = 15000) =>
    new Promise((resolve, reject) => {
      waiters.push({ op, resolve })
      setTimeout(() => reject(new Error(`ws wait timeout: ${op}`)), ms)
    })
  const lastInit = async () => log.filter((f) => f.op === "init").at(-1)
  const logOf = (op) => log.filter((f) => f.op === op)
  /** A frame sent as-is, for what the server must refuse before it
   * parses anything. */
  const raw = (text) => {
    try {
      ws.send(text)
    } catch {}
  }
  return { open, openAt, send, raw, wait, waitNext, close, lastInit, logOf }
}

// The HTTP create route requires a hex URL suffix (POST /api/share/<hex>);
// bare /api/share 404s by design — the suffix is ignored, an id is minted.
const CREATE = "/api/share/00"

// --- run -------------------------------------------------------------------

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-auth-"))
let worker1
let worker2
let worker3

try {
  console.log(`[${SUITE}] starting private-mode worker…`)
  // a small row budget so T44 can walk a share past its fair share
worker1 = await startBackend(suiteDir, { configSuffix: "priv", name: "b1", vars: { SNAPSHOT_ENDPOINT: "1", DAILY_ROW_BUDGET: "3000" } })
  const W1 = worker1.url

  // T01 — health advertises auth mode
  const health = await req(W1, "GET", "/health")
  ok("T01 health auth.mode=private", health.json?.auth?.mode === "private")
  ok("T01b health reports version", typeof health.json?.version === "string" && health.json.version.length > 0, JSON.stringify(health.json?.version))

  // T02/T03 — private enrollment needs a valid code
  ok("T02 enroll without code rejected", (await req(W1, "POST", "/api/enroll", { body: {} })).status === 403)
  ok("T03 enroll with bad code rejected", (await req(W1, "POST", "/api/enroll", { body: { code: "osc_deadbeef" } })).status === 403)

  // T04 — root mints a 1-activation code
  const codeResp = await req(W1, "POST", "/api/admin/codes", { token: CREATE_TOKEN, body: { label: "friends", activations: 1 } })
  ok("T04 admin code minted", codeResp.status === 200 && typeof codeResp.json?.code === "string" && codeResp.json.code.startsWith("osc_"), JSON.stringify(codeResp.json))
  const CODE = codeResp.json?.code ?? ""
  ok("T04b codes list shows budget", ((await req(W1, "GET", "/api/admin/codes", { token: CREATE_TOKEN })).json?.codes ?? []).some((c) => c.activationsLeft === 1 && c.label === "friends"))

  // T05 — enroll with the code; T06 — budget burned
  const enroll1 = await req(W1, "POST", "/api/enroll", { body: { code: CODE } })
  ok("T05 enrollment issues user token", enroll1.status === 200 && typeof enroll1.json?.token === "string" && typeof enroll1.json?.userId === "string", JSON.stringify(enroll1.json).slice(0, 200))
  const U1 = enroll1.json?.userId ?? ""
  const A = enroll1.json?.token ?? ""
  ok("T05b label derives from code", enroll1.json?.label === "friends-1", enroll1.json?.label)
  ok("T06 code exhausted", (await req(W1, "POST", "/api/enroll", { body: { code: CODE } })).status === 403)

  // T07 — /api/me
  const me = await req(W1, "GET", "/api/me", { token: A })
  ok("T07 me returns identity", me.json?.userId === U1 && me.json?.label === "friends-1" && me.json?.token?.limits != null, JSON.stringify(me.json).slice(0, 200))

  // T08 — anonymous create rejected on private
  ok("T08 anonymous create rejected", (await req(W1, "POST", CREATE, { body: { sessionID: "ses_anon" } })).status === 401)

  // T09 — root creates ownerless (legacy path)
  const rootCreate = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_root" } })
  ok("T09 root create ownerless", rootCreate.json?.ok === true && typeof rootCreate.json?.secret === "string", JSON.stringify(rootCreate.json))

  // T10 — user create owned + registry
  const u1create = await req(W1, "POST", CREATE, { token: A, body: { sessionID: "ses_u1", ttlDays: 90 } })
  ok("T10 user create owned", u1create.json?.ok === true, JSON.stringify(u1create.json))
  const U1_SHARE = u1create.json?.id ?? ""
  const U1_SECRET = u1create.json?.secret ?? ""
  const adminShares = (await req(W1, "GET", "/api/admin/shares", { token: CREATE_TOKEN })).json?.shares ?? []
  ok("T10b share registered to owner", adminShares.some((s) => s.id === U1_SHARE && s.ownerId === U1), JSON.stringify(adminShares.find((s) => s.id === U1_SHARE)))
  const meShares = (await req(W1, "GET", "/api/me/shares", { token: A })).json?.shares ?? []
  ok("T10c me/shares lists it", meShares.some((s) => s.id === U1_SHARE && s.status === "live"), JSON.stringify(meShares))

  // T11 — WS create + sync with user token
  const ws1 = wsSession(W1, A)
  await ws1.open()
  ws1.send({ op: "init", create: { sessionID: "ses_ws1" } })
  const ws1init = await ws1.wait("init")
  ok("T11 ws create with user token", ws1init.ok === true && typeof ws1init.secret === "string", JSON.stringify(ws1init).slice(0, 200))
  ws1.send({ op: "sync", items: [{ type: "message", data: { id: "msg_ws1", role: "user", text: "hello" } }] })
  const ws1ack = await ws1.wait("ack")
  ok("T11b ws sync acked", ws1ack.ok === true && ws1ack.rev >= 1)
  const ws1data = await req(W1, "GET", `/api/share/${ws1init.id}/data`)
  ok("T11c synced item visible", (ws1data.json?.data ?? []).some((i) => i?.data?.id === "msg_ws1"))
  ws1.close()

  // T12 — attach + control via owner token (no secret)
  const ws2 = wsSession(W1, A)
  await ws2.open()
  ws2.send({ op: "init", attach: { id: U1_SHARE } })
  const ws2init = await ws2.wait("init")
  ok("T12 owner-token attach (no secret)", ws2init.ok === true && ws2init.rev >= 0, JSON.stringify(ws2init).slice(0, 200))
  ws2.send({ op: "sync", items: [{ type: "message", data: { id: "msg_owner", role: "user", text: "via token" } }] })
  ok("T12b owner-token sync acked", (await ws2.wait("ack")).ok === true)
  ws2.close()

  // T13 — root attach without secret; T14 — wrong secret rejected
  const ws3 = wsSession(W1, CREATE_TOKEN)
  await ws3.open()
  ws3.send({ op: "init", attach: { id: U1_SHARE } })
  ok("T13 root attach controls any share", (await ws3.wait("init")).ok === true)
  ws3.close()
  const ws4 = wsSession(W1, "")
  await ws4.open()
  ws4.send({ op: "init", attach: { id: U1_SHARE, secret: "wrong" } })
  ok("T14 wrong-secret attach rejected", (await ws4.wait("init")).ok === false)
  ws4.close()

  // T15 — rotate: old dies, new lives
  const rot = await req(W1, "POST", "/api/token/rotate", { token: A })
  ok("T15 rotate issues new token", rot.json?.ok === true && typeof rot.json?.token === "string")
  const A2 = rot.json?.token ?? ""
  ok("T15b old token dead", (await req(W1, "GET", "/api/me", { token: A })).status === 401)
  ok("T15c new token alive", (await req(W1, "GET", "/api/me", { token: A2 })).json?.userId === U1)

  // T16 — limits: dedicated user with tight caps
  const u2 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "limited" } })
  const U2 = u2.json?.userId ?? ""
  const u2tok = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U2, label: "capped", limits: { maxLiveShares: 2, maxTtlDays: 2 } } })
  const B = u2tok.json?.token ?? ""
  ok("T16 admin minted capped token", typeof B === "string" && B.startsWith("osk_"), JSON.stringify(u2tok.json).slice(0, 200))
  const c1 = await req(W1, "POST", CREATE, { token: B, body: { sessionID: "ses_c1" } })
  const c2 = await req(W1, "POST", CREATE, { token: B, body: { sessionID: "ses_c2" } })
  const c3 = await req(W1, "POST", CREATE, { token: B, body: { sessionID: "ses_c3" } })
  ok("T16b first two creates pass", c1.json?.ok === true && c2.json?.ok === true)
  ok("T16c third create blocked (max shares)", c3.status === 403 && /max shares/.test(c3.json?.error ?? ""), `${c3.status} ${c3.json?.error}`)
  ok("T16d ttl clamped to token max (hours)", c1.json?.ttlHours === 48, JSON.stringify(c1.json))
  // delete one via secret to free a slot and prove registry bookkeeping
  ok("T16e secret delete frees slot", (await req(W1, "DELETE", `/api/share/${c1.json.id}`, { body: { secret: c1.json.secret } })).json?.ok === true)
  ok("T16f create passes after free", (await req(W1, "POST", CREATE, { token: B, body: { sessionID: "ses_c4" } })).json?.ok === true)

  // T16g-j — user defaultTtlDays applies when create omits ttlDays (explicit wins)
  const u5 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "def-ttl" } })
  const U5 = u5.json?.userId ?? ""
  const u5tok = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U5, limits: { maxTtlDays: 30 } } })
  const E = u5tok.json?.token ?? ""
  ok("T16g user settings persist (hours)", (await req(W1, "PUT", "/api/me/settings", { token: E, body: { defaultTtlDays: 7 } })).json?.settings?.defaultTtlHours === 168)
  const d1 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_defttl" } })
  ok("T16h default TTL applied on create (hours)", d1.json?.ttlHours === 168, JSON.stringify(d1.json))
  const d2 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_defttl2", ttlDays: 3 } })
  ok("T16i explicit legacy ttlDays beats default", d2.json?.ttlHours === 72, JSON.stringify(d2.json))
  const ws6 = wsSession(W1, E)
  await ws6.open()
  ws6.send({ op: "init", create: { sessionID: "ses_defttlws" } })
  const ws6init = await ws6.wait("init")
  ok("T16j ws create applies default TTL (hours)", ws6init.ok === true && ws6init.ttlHours === 168, JSON.stringify(ws6init).slice(0, 140))
  ws6.close()

  // T21 — DELETE auth enforcement (Bun once trusted raw-body root/ownerId:
  // any viewer could delete any share by id). Spoofed identity must 403;
  // the real secret must work.
  const d3 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_spoof" } })
  ok("T21 share staged", d3.json?.ok === true)
  const spoofRoot = await req(W1, "DELETE", `/api/share/${d3.json.id}`, { body: { root: true } })
  ok("T21b spoofed root rejected", spoofRoot.status === 403, `${spoofRoot.status} ${spoofRoot.json?.error}`)
  const spoofOwner = await req(W1, "DELETE", `/api/share/${d3.json.id}`, { body: { ownerId: U5 } })
  ok("T21c spoofed ownerId rejected", spoofOwner.status === 403, `${spoofOwner.status}`)
  ok("T21d share survived the spoofs", (await req(W1, "GET", `/api/share/${d3.json.id}/data`)).status === 200)
  ok("T21e real secret deletes", (await req(W1, "DELETE", `/api/share/${d3.json.id}`, { body: { secret: d3.json.secret } })).json?.ok === true)

  // T22 — read auth end-to-end: login mints a cookie token that /data and
  // the WS actually accept (Bun once compared the token hash against the
  // PASSWORD hash — gated shares were unviewable forever)
  const gated = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_gated", authLogin: "view", authPassword: "pw123" } })
  ok("T22 gated share created", gated.json?.ok === true, JSON.stringify(gated.json).slice(0, 120))
  await req(W1, "POST", `/api/share/${gated.json.id}/sync`, { body: { secret: gated.json.secret, data: [{ type: "message", data: { id: "msg_gated", role: "user", content: [{ type: "text", text: "secret text" }] } }] } })
  ok("T22b unauthenticated data 401", (await req(W1, "GET", `/api/share/${gated.json.id}/data`)).status === 401)
  const login = await req(W1, "POST", `/api/share/${gated.json.id}/auth`, { body: { login: "view", password: "pw123" } })
  const setCookie = login.res?.headers?.get?.("set-cookie") ?? ""
  const cookieToken = /osh_[0-9a-f]+=([^;]+)/.exec(setCookie)?.[1] ?? ""
  ok("T22c login mints cookie", login.status === 200 && cookieToken.length > 20, `${login.status} ${setCookie.slice(0, 40)}`)
  const withCookie = await req(W1, "GET", `/api/share/${gated.json.id}/data`, { headers: { cookie: `osh_${gated.json.id}=${cookieToken}` } })
  ok("T22d cookie token reads data", withCookie.status === 200 && (withCookie.json?.data ?? []).some((i) => i?.data?.id === "msg_gated"), `${withCookie.status} items=${withCookie.json?.data?.length}`)
  const wrongCookie = await req(W1, "GET", `/api/share/${gated.json.id}/data`, { headers: { cookie: `osh_${gated.json.id}=deadbeef` } })
  ok("T22e wrong cookie rejected", wrongCookie.status === 401)
  ok("T22f cleanup", (await req(W1, "DELETE", `/api/share/${gated.json.id}`, { body: { secret: gated.json.secret } })).json?.ok === true)

  // T37 - Wave 3 data-inventory split: pmeta items (machine-local facts)
  // never become public item shards. They land in the share's private
  // block, which only AUTHENTICATED (gated) reads carry. An ungated share
  // stores them dormant - /data never exposes them.
  {
    const g37 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t37", authLogin: "v", authPassword: "p" } })
    await req(W1, "POST", `/api/share/${g37.json.id}/sync`, {
      body: {
        secret: g37.json.secret,
        data: [
          { type: "session", sessionID: "ses_t37", data: { id: "ses_t37", title: "split test", version: "1.18" } },
          { type: "pmeta", sessionID: "ses_t37", data: { directory: "/home/u/proj", worktree: "/home/u/proj" } },
        ],
      },
    })
    const l37 = await req(W1, "POST", `/api/share/${g37.json.id}/auth`, { body: { login: "v", password: "p" } })
    const ck37 = /osh_[0-9a-f]+=([^;]+)/.exec(l37.res?.headers?.get?.("set-cookie") ?? "")?.[1] ?? ""
    const read37 = async () => JSON.parse(await (await fetch(`${W1}/api/share/${g37.json.id}/data`, { headers: { cookie: `osh_${g37.json.id}=${ck37}` } })).text())
    const d37 = { json: await read37() }
    ok("T37 gated authed read carries the private block", d37.json?.private?.["ses_t37"]?.directory === "/home/u/proj", JSON.stringify(d37.json?.private))
    ok("T37a pmeta never appears as an item", !(d37.json?.data ?? []).some((i) => i?.type === "pmeta"), JSON.stringify((d37.json?.data ?? []).map((i) => i?.type)))
    // pmeta tombstone drops the entry
    await req(W1, "POST", `/api/share/${g37.json.id}/sync`, { body: { secret: g37.json.secret, data: [{ type: "pmeta", sessionID: "ses_t37", del: true, data: { id: "ses_t37" } }] } })
    const d37b = { json: await read37() }
    ok("T37b pmeta tombstone drops the entry", !d37b.json?.private?.["ses_t37"], JSON.stringify(d37b.json?.private))
    ok("T37c cleanup gated", (await req(W1, "DELETE", `/api/share/${g37.json.id}`, { body: { secret: g37.json.secret } })).json?.ok === true)

    // ungated share: pmeta stored dormant, NEVER in the public envelope
    const u37 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t37u" } })
    await req(W1, "POST", `/api/share/${u37.json.id}/sync`, {
      body: { secret: u37.json.secret, data: [{ type: "session", sessionID: "ses_t37u", data: { id: "ses_t37u", title: "anon" } }, { type: "pmeta", sessionID: "ses_t37u", data: { directory: "/secret/dir" } }] },
    })
    const d37u = await req(W1, "GET", `/api/share/${u37.json.id}/data`)
    const flat37 = JSON.stringify(d37u.json ?? {})
    ok("T37d ungated read exposes no private block", d37u.json?.private === undefined, flat37.slice(0, 140))
    ok("T37e ungated read leaks no pmeta path", !flat37.includes("secret/dir") && !flat37.includes('"pmeta"'), flat37.slice(0, 200))
    ok("T37f cleanup ungated", (await req(W1, "DELETE", `/api/share/${u37.json.id}`, { body: { secret: u37.json.secret } })).json?.ok === true)
  }

  // T38 — snapshot freeze (Wave 4): ONE self-contained HTML file — viewer
  // bundle inlined, share data as a JSON island. Read gate applies exactly
  // as /data: no bypass through the snapshot.
  {
    const g38 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t38" } })
    await req(W1, "POST", `/api/share/${g38.json.id}/sync`, {
      body: {
        secret: g38.json.secret,
        data: [
          { type: "session", sessionID: "ses_t38", data: { id: "ses_t38", title: "snapshot test" } },
          { type: "pmeta", sessionID: "ses_t38", data: { directory: "/home/u/ungated" } },
          { type: "message", sessionID: "ses_t38", data: { id: "msg_t38", role: "user", content: [{ type: "text", text: "frozen hello" }] } },
        ],
      },
    })
    const s38res = await fetch(`${W1}/api/share/${g38.json.id}/snapshot`)
    const html38 = await s38res.text()
    ok("T38 snapshot 200 html", s38res.status === 200 && (s38res.headers.get("content-type") ?? "").includes("text/html"), `${s38res.status}`)
    ok("T38a island present with items+status", html38.includes("__MIRROBOT_SNAPSHOT__") && html38.includes('"items":') && html38.includes('"sessionID":"ses_t38"'), html38.slice(0, 120))
        ok(
      "T38b bundle inlined (no external assets)",
      // chunks ride a base64 JSON island and the boot script turns them into
      // Blob URLs + an import map, so nothing loads from /assets/ after the
      // download (data: module URLs blew the tab up to 5 GB RSS)
      !/src="\/assets\//.test(html38) &&
        !/href="\/assets\/[^"]+\.css"/.test(html38) &&
        html38.includes('id="osh-chunks"') &&
        html38.includes("createObjectURL"),
    )
    ok("T38c data frozen in island", html38.includes("frozen hello") && html38.includes("snapshot test"))
    ok("T38c2 an ungated snapshot carries no private block", !html38.includes('"private":') && !html38.includes("/home/u/ungated"), html38.slice(-200))
    ok("T38d download disposition", (await req(W1, "GET", `/api/share/${g38.json.id}/snapshot?download=1`)).res?.headers?.get?.("content-disposition")?.includes("attachment"))

    // gated share: unauthenticated snapshot 401s; the login cookie thaws it
    const g38b = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t38g", authLogin: "v", authPassword: "p" } })
    await req(W1, "POST", `/api/share/${g38b.json.id}/sync`, {
      body: {
        secret: g38b.json.secret,
        data: [
          { type: "session", sessionID: "ses_t38g", data: { id: "ses_t38g", title: "gated snap" } },
          { type: "pmeta", sessionID: "ses_t38g", data: { directory: "/home/u/gated" } },
        ],
      },
    })
    ok("T38e gated snapshot unauthenticated 401", (await req(W1, "GET", `/api/share/${g38b.json.id}/snapshot`)).status === 401)
    const l38 = await req(W1, "POST", `/api/share/${g38b.json.id}/auth`, { body: { login: "v", password: "p" } })
    const ck38 = /osh_[0-9a-f]+=([^;]+)/.exec(l38.res?.headers?.get?.("set-cookie") ?? "")?.[1] ?? ""
    const s38bres = await fetch(`${W1}/api/share/${g38b.json.id}/snapshot`, { headers: { cookie: `osh_${g38b.json.id}=${ck38}` } })
    const html38b = await s38bres.text()
    ok("T38f authed snapshot 200 with private block", s38bres.status === 200 && html38b.includes("/home/u/gated") && html38b.includes('"private":'), `${s38bres.status}`)
    // gone share: 404
    await req(W1, "DELETE", `/api/share/${g38b.json.id}`, { body: { secret: g38b.json.secret } })
    ok("T38g gone share snapshot 404", (await req(W1, "GET", `/api/share/${g38b.json.id}/snapshot`)).status === 404)
    ok("T38h cleanup", (await req(W1, "DELETE", `/api/share/${g38.json.id}`, { body: { secret: g38.json.secret } })).json?.ok === true)
  }

  // T39 — per-share OG embed: rendered card PNG + per-share crawler tags.
  // Gated shares never leak: generic card, deployment-title tags only.
  {
    const now = Date.now()
    const g39 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t39", status: "completed" } })
    await req(W1, "POST", `/api/share/${g39.json.id}/sync`, {
      body: {
        secret: g39.json.secret, status: "completed",
        data: [
          { type: "session", sessionID: "ses_t39", data: { id: "ses_t39", title: "og card test session", time: { created: now } } },
          { type: "message", sessionID: "ses_t39", data: { id: "m39a", type: "user", time: { created: now + 1 }, text: "hi" } },
          { type: "message", sessionID: "ses_t39", data: { id: "m39b", type: "assistant", model: { id: "gm", providerID: "mock" }, time: { created: now + 2 }, content: [{ type: "text", text: "done" }, { type: "tool", tool: "bash" }] } },
          { type: "model", sessionID: "ses_t39", data: { id: "gm", name: "Mock 1", providerID: "mock" } },
        ],
      },
    })
    const png = await fetch(`${W1}/api/share/${g39.json.id}/og.png`)
    const buf = Buffer.from(await png.arrayBuffer())
    ok("T39 og card 200 png", png.status === 200 && (png.headers.get("content-type") ?? "").includes("image/png") && buf.subarray(0, 4).toString("hex") === "89504e47", `${png.status} ${buf.length}b ${buf.subarray(0, 4).toString("hex") === "89504e47" ? "" : String(buf.subarray(0, 200))}`)
    const crawl = await fetch(`${W1}/s/${g39.json.id}`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" } })
    const ch = await crawl.text()
    const t = /<meta property="og:title" content="([^"]*)">/.exec(ch)?.[1] ?? ""
    const im = /<meta property="og:image" content="([^"]*)">/.exec(ch)?.[1] ?? ""
    const dsc = /<meta property="og:description" content="([^"]*)">/.exec(ch)?.[1] ?? ""
    ok("T39a crawler tags carry the session title", t === "og card test session", t)
    ok("T39b stat line derived", /1 turn.*1 tool.*Mock 1/.test(dsc), dsc)
    ok("T39c image url is the per-share card with rev", im.endsWith(`/api/share/${g39.json.id}/og.png?v=1`), im)
    ok("T39d summary_large_image", /twitter:card" content="summary_large_image"/.test(ch))

    // gated: generic card + generic tags, no title anywhere
    const g39b = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t39g", status: "completed", authLogin: "v", authPassword: "p" } })
    await req(W1, "POST", `/api/share/${g39b.json.id}/sync`, { body: { secret: g39b.json.secret, status: "completed", data: [{ type: "session", sessionID: "ses_t39g", data: { id: "ses_t39g", title: "SECRET NEVER LEAK T39", time: { created: now } } }] } })
    const gpng = await fetch(`${W1}/api/share/${g39b.json.id}/og.png`)
    const gbuf = Buffer.from(await gpng.arrayBuffer())
    ok("T39e gated card 200 png", gpng.status === 200 && gbuf.subarray(0, 4).toString("hex") === "89504e47", `${gpng.status} ${gbuf.length}b`)
    const ghtml = await (await fetch(`${W1}/s/${g39b.json.id}`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" } })).text()
    const gt = /<meta property="og:title" content="([^"]*)">/.exec(ghtml)?.[1] ?? ""
    ok("T39f gated tags stay generic", !gt.includes("SECRET") && !gt.includes("og card"), gt)
    ok("T39g gated card leaks no title", !ghtml.includes("SECRET NEVER LEAK") && !gbuf.includes(Buffer.from("SECRET NEVER LEAK")))
    ok("T39h cleanup", (await req(W1, "DELETE", `/api/share/${g39.json.id}`, { body: { secret: g39.json.secret } })).json?.ok === true && (await req(W1, "DELETE", `/api/share/${g39b.json.id}`, { body: { secret: g39b.json.secret } })).json?.ok === true)
  }

  // T40 — share title + pause (the settings tiers): a sticky custom title
  // rides create AND PATCH, wins on the page envelope and the OG card, and
  // clears back to the live session title. Pause is freeze-parity,
  // self-served: data writes 423, the finalize backstop stands down (a
  // plugin-gone pause keeps the last status), unpause reopens writes.
  {
    const now = Date.now()
    const t40Items = (title) => [
      { type: "session", sessionID: "ses_t40", data: { id: "ses_t40", title, time: { created: now } } },
      { type: "message", sessionID: "ses_t40", data: { id: "m40", type: "user", time: { created: now + 1 }, text: "hi" } },
    ]
    const g40 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t40", title: "custom at create" } })
    const sync40 = (data) => req(W1, "POST", `/api/share/${g40.json.id}/sync`, { body: { secret: g40.json.secret, status: "live", data } })
    await sync40(t40Items("live session title"))
    const d40 = await (await fetch(`${W1}/api/share/${g40.json.id}/data`)).json()
    ok("T40 create title rides the envelope", d40.title === "custom at create", JSON.stringify(d40.title))

    const p40 = await req(W1, "PATCH", `/api/share/${g40.json.id}`, { body: { secret: g40.json.secret, title: "renamed by owner" } })
    ok("T40a PATCH title", p40.json?.title === "renamed by owner", JSON.stringify(p40.json))
    const d40b = await (await fetch(`${W1}/api/share/${g40.json.id}/data`)).json()
    ok("T40b patched title serves on the next load", d40b.title === "renamed by owner", JSON.stringify(d40b.title))
    const og40 = await (await fetch(`${W1}/s/${g40.json.id}`, { headers: { "user-agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" } })).text()
    ok("T40c OG title prefers the custom title", /<meta property="og:title" content="renamed by owner">/.test(og40))

    const c40 = await req(W1, "PATCH", `/api/share/${g40.json.id}`, { body: { secret: g40.json.secret, title: "" } })
    ok("T40d title clears", c40.json?.title === "", JSON.stringify(c40.json))
    const d40c = await (await fetch(`${W1}/api/share/${g40.json.id}/data`)).json()
    ok("T40e cleared title leaves the envelope", d40c.title === undefined, JSON.stringify(d40c.title))

    // pause: data writes refuse, the page SAYS paused, finalize stands down
    const pz = await req(W1, "PATCH", `/api/share/${g40.json.id}`, { body: { secret: g40.json.secret, paused: true } })
    ok("T40f pause", pz.json?.paused === true, JSON.stringify(pz.json))
    const blocked = await req(W1, "POST", `/api/share/${g40.json.id}/sync`, { body: { secret: g40.json.secret, status: "completed", data: t40Items("paused edit") } })
    ok("T40g paused data write 423", blocked.status === 423, `${blocked.status}`)
    const d40d = await (await fetch(`${W1}/api/share/${g40.json.id}/data`)).json()
    ok("T40h page says paused, data untouched", d40d.status === "paused" && !JSON.stringify(d40d.data).includes("paused edit"), `${d40d.status}`)
    // the parked plugin's probe (empty items, no status) is a READ while
    // paused: answered with the pause state, no rev bump, no plugin contact
    const probe40 = () => req(W1, "POST", `/api/share/${g40.json.id}/sync`, { body: { secret: g40.json.secret, data: [] } })
    const pr1 = await probe40()
    ok("T40h2 probe while paused answers paused:true as a read", pr1.status === 200 && pr1.json?.paused === true && pr1.json?.rev === d40d.rev && pr1.json?.probe === true, `${pr1.status} ${JSON.stringify(pr1.json)}`)
    const pr1b = await probe40()
    ok("T40h3 repeated probes never bump rev", pr1b.json?.rev === d40d.rev, `${pr1b.json?.rev} vs ${d40d.rev}`)

    // arm the finalize backstop (plugin-gone: attach then drop the socket)
    // and outlive it: the 2.4s suite finalize window must NOT flip a paused
    // share to interrupted
    const ws40 = wsSession(W1, E)
    await ws40.open()
    ws40.send({ op: "init", attach: { id: g40.json.id, secret: g40.json.secret } })
    await ws40.wait("init")
    ws40.close()
    await new Promise((r) => setTimeout(r, 3400))
    const d40e = await (await fetch(`${W1}/api/share/${g40.json.id}/data`)).json()
    ok("T40i finalize stands down while paused", d40e.status === "paused", `${d40e.status}`)

    const u40 = await req(W1, "PATCH", `/api/share/${g40.json.id}`, { body: { secret: g40.json.secret, paused: false } })
    ok("T40j unpause returns to live", u40.json?.paused === false, `${u40.status} ${JSON.stringify(u40.json).slice(0, 140)}`)
    const d40f = await (await fetch(`${W1}/api/share/${g40.json.id}/data`)).json()
    ok("T40j2 unpause restores the live status", d40f.status === "live", `${d40f.status}`)
    // the probe now reports the lift: this ack is what reconciles a parked
    // plugin whose local gate still says paused (cleared out-of-band)
    const pr2 = await probe40()
    ok("T40j3 probe after unpause answers paused:false", pr2.status === 200 && pr2.json?.paused === false && pr2.json?.rev === d40f.rev, `${pr2.status} ${JSON.stringify(pr2.json)}`)
    ok("T40k writes resume after unpause", (await sync40(t40Items("live session title"))).status === 200)
    const meta40 = await req(W1, "GET", `/api/share/${g40.json.id}/meta`, { token: E })
    const m40 = meta40.json ?? {}
    ok(
      "T40l meta exposes paused/title, keeps attempts+private inside the DO",
      meta40.status === 200 && m40.paused === false && m40.title === null && m40.attempts === undefined && m40.private === undefined,
      `${meta40.status} ${JSON.stringify(m40).slice(0, 160)}`,
    )
    ok("T40m cleanup", (await req(W1, "DELETE", `/api/share/${g40.json.id}`, { body: { secret: g40.json.secret } })).json?.ok === true)
  }

  // T41 - a share BORN paused: the plugin's create carries the resolved
  // pause when its local tier says paused. A share created (or re-created
  // after a sweep) while paused must not be live - the parked probe would
  // read the fresh share as an out-of-band unpause and publish what the
  // pause was holding.
  {
    const ws41 = wsSession(W1, E)
    await ws41.open()
    ws41.send({ op: "init", create: { sessionID: "ses_t41", paused: true } })
    const init41 = await ws41.wait("init")
    ok("T41 create init-ok echoes paused", init41?.ok === true && init41.paused === true && init41.status === "paused", JSON.stringify(init41).slice(0, 160))
    if (init41?.id) {
      const d41 = await (await fetch(`${W1}/api/share/${init41.id}/data`)).json()
      ok("T41a the page says paused from birth", d41.status === "paused", `${d41.status}`)
      const blocked41 = await req(W1, "POST", `/api/share/${init41.id}/sync`, { body: { secret: init41.secret, status: "live", data: [{ type: "message", sessionID: "ses_t41", data: { id: "m41", type: "user", text: "held" } }] } })
      ok("T41b writes are refused from birth", blocked41.status === 423, `${blocked41.status}`)
      const u41 = await req(W1, "PATCH", `/api/share/${init41.id}`, { body: { secret: init41.secret, paused: false } })
      const d41b = await (await fetch(`${W1}/api/share/${init41.id}/data`)).json()
      ok("T41c unpause returns it to live", u41.json?.paused === false && d41b.status === "live", `${u41.status} ${d41b.status}`)
      ok("T41d cleanup", (await req(W1, "DELETE", `/api/share/${init41.id}`, { body: { secret: init41.secret } })).json?.ok === true)
    }
    ws41.close()
    // the REST create carries the pause too: a share born through
    // POST /api/share while its plugin is paused is not live either
    const rest41 = await req(W1, "POST", CREATE, { token: E, body: { sessionID: "ses_t41rest", paused: true } })
    const d41r = rest41.json?.id ? await (await fetch(`${W1}/api/share/${rest41.json.id}/data`)).json() : {}
    ok("T41e REST create honors paused", rest41.json?.ok === true && d41r.status === "paused", `${rest41.status} ${d41r.status}`)
    if (rest41.json?.id) ok("T41f cleanup", (await req(W1, "DELETE", `/api/share/${rest41.json.id}`, { body: { secret: rest41.json.secret } })).json?.ok === true)
  }


  // T23 - route shape: share-referencing paths need a real 32-hex id
  ok("T23 short id 404s", (await req(W1, "GET", `/api/share/${"a".repeat(31)}/data`)).status === 404)
  ok("T23b junk id 404s", (await req(W1, "POST", `/api/share/zzzz/sync`, { body: {} })).status === 404)

  // T24 — WS sync acks echo the client frame seq (the plugin tracks
  // pending per-chunk; an unsequenced ack would fall back to clear-all)
  const ws7 = wsSession(W1, E)
  await ws7.open()
  ws7.send({ op: "init", create: { sessionID: "ses_seq" } })
  await ws7.wait("init")
  ws7.send({ op: "sync", seq: 41, items: [{ type: "message", data: { id: "msg_seq", role: "user", content: [{ type: "text", text: "hi" }] } }] })
  const ws7ack = await ws7.wait("ack")
  ok("T24 ack echoes seq", ws7ack.seq === 41, JSON.stringify(ws7ack).slice(0, 120))
  ws7.close()
  // T24b — the seq-test share actually gets cleaned up (root delete, then gone)
  const seqShare = (await req(W1, "GET", "/api/admin/shares", { token: CREATE_TOKEN })).json?.shares?.find((s) => s.sessionID === "ses_seq")
  ok("T24b seq share found for cleanup", !!seqShare, JSON.stringify(seqShare).slice(0, 120))
  if (seqShare) {
    ok("T24b2 root delete works", (await req(W1, "DELETE", `/api/share/${seqShare.id}`, { token: CREATE_TOKEN })).json?.ok === true)
    const after = (await req(W1, "GET", "/api/admin/shares", { token: CREATE_TOKEN })).json?.shares ?? []
    ok("T24b3 seq share gone", !after.some((s) => s.id === seqShare.id))
  }

  // T46 — a refusal the frame itself causes is final and says so, and the
  // chunk that ends a session backfill seals the write window. The plugin
  // used to take every error for a transport failure and replay a refused
  // frame forever.
  {
    const w = wsSession(W1, CREATE_TOKEN)
    w.send({ op: "init", create: { sessionID: "ses_t46" } })
    await w.wait("init")
    // past both servers' socket cap (8M chars each), refused unparsed
    const cap = 8_000_000
    w.raw(JSON.stringify({ op: "sync", seq: 1, items: [{ type: "message", data: { id: "msg_t46_huge", text: "x".repeat(cap + 100) } }] }))
    const tooLarge = await w.wait("error")
    ok("T46 a frame past the socket cap is refused as final, with a reason", tooLarge.error === "payload too large" && tooLarge.reason === "too_large" && tooLarge.fatal === true, JSON.stringify(tooLarge))
    w.raw("{not json")
    const badJson = await w.waitNext("error")
    ok("T46 an unparsable frame is refused as final too", badJson.reason === "bad_json" && badJson.fatal === true, JSON.stringify(badJson))
    w.send({ op: "sync", seq: 7, items: [{ type: "message", sessionID: "ses_t46", data: { id: "constructor", type: "user", time: { created: 1 }, text: "x" } }] })
    const badFrame = await w.wait("nack")
    ok("T46 a frame the server will never take is refused as final and names itself", badFrame.seq === 7 && badFrame.ok === false && badFrame.fatal === true && badFrame.reason === "bad_frame", JSON.stringify(badFrame))
    // the seal: rows are the worker's bill, and a root socket's ack carries them
    const wrangler = BACKEND !== "bun"
    const msg = (i) => ({ type: "message", sessionID: "ses_t46", data: { id: `msg_t46_${i}`, type: "assistant", time: { created: i }, content: [{ type: "text", text: "s".repeat(2000) + i }] } })
    w.send({ op: "sync", seq: 10, items: [msg(1), msg(2)] })
    const a = await w.wait("ack")
    w.send({ op: "sync", seq: 11, items: [msg(3)], seal: true })
    const b = await w.waitNext("ack")
    ok("T46 a sealing chunk lands and costs one frozen row and its bucket over a plain sync", b.seq === 11 && b.rev === a.rev + 1 && (!wrangler || b.gov?.rows - a.gov?.rows === 3), `${JSON.stringify(b.gov)} after ${JSON.stringify(a.gov)}`)
    w.send({ op: "sync", seq: 12, items: [msg(3)], seal: true })
    const c = await w.waitNext("ack")
    ok("T46 a replayed sealing chunk that lands nothing writes nothing", c.seq === 12 && c.noop === true && c.rev === b.rev && (!wrangler || c.gov?.rows === b.gov?.rows), JSON.stringify(c))
    w.close()
    const share = (await req(W1, "GET", "/api/admin/shares", { token: CREATE_TOKEN })).json?.shares?.find((s) => s.sessionID === "ses_t46")
    if (share) await req(W1, "DELETE", `/api/share/${share.id}`, { token: CREATE_TOKEN })
  }

  // T42 - the plugin socket belongs to ONE share, and the socket-only
  // authorization (viaSocket) is unreachable from HTTP
  {
    // the victim is root's (ownerless): the attacker holds no authority
    // over it, only a share of their own
    const v = wsSession(W1, CREATE_TOKEN)
    await v.open()
    v.send({ op: "init", create: { sessionID: "ses_t42v" } })
    const vi = await v.wait("init")
    v.close()
    const b = wsSession(W1, E)
    await b.open()
    b.send({ op: "init", create: { sessionID: "ses_t42b" } })
    const bi = await b.wait("init")
    b.close()
    ok("T42 setup two shares", vi.ok === true && bi.ok === true, JSON.stringify([vi.ok, bi.ok]))
    // a socket opened on the victim, attaching with the id + secret of a
    // share the caller legitimately owns: refused, and no write access
    const x = wsSession(W1, E)
    await x.openAt(vi.id)
    x.send({ op: "init", attach: { id: bi.id, secret: bi.secret } })
    const xa = await x.waitNext("init")
    ok("T42a attach naming another share than the socket's is refused", xa.ok === false, JSON.stringify(xa).slice(0, 160))
    x.send({ op: "sync", seq: 1, items: [{ type: "message", data: { id: "msg_t42x", role: "user", content: [{ type: "text", text: "pwn" }] } }] })
    const xs = await x.waitNext("nack")
    ok("T42b a refused attach never syncs", xs.ok === false && /not attached/.test(String(xs.error)), JSON.stringify(xs).slice(0, 160))
    x.close()
    const intruder = [{ type: "message", data: { id: "msg_t42h", role: "user", content: [{ type: "text", text: "pwn" }] } }]
    const h = await req(W1, "POST", `/api/share/${vi.id}/sync`, { body: { viaSocket: true, data: intruder } })
    ok("T42c viaSocket in an HTTP body is refused", h.status === 403, `${h.status}`)
    const vd = await req(W1, "GET", `/api/share/${vi.id}/data`)
    const vtext = JSON.stringify(vd.json ?? {})
    ok("T42d the victim share is untouched", !vtext.includes("msg_t42x") && !vtext.includes("msg_t42h"))
    await req(W1, "DELETE", `/api/share/${vi.id}`, { token: CREATE_TOKEN })
    await req(W1, "DELETE", `/api/share/${bi.id}`, { body: { secret: bi.secret } })
  }

  // T43 - the viewer signal: acks carry the viewer count, and a viewer
  // arriving or leaving pushes it (the plugin sets its cadence on it)
  {
    const w = wsSession(W1, CREATE_TOKEN)
    await w.open()
    w.send({ op: "init", create: { sessionID: "ses_t43" } })
    const init43 = await w.wait("init")
    w.send({ op: "sync", seq: 1, items: [{ type: "session", data: { id: "ses_t43", title: "t43" } }], status: "live" })
    const ack43 = await w.wait("ack")
    ok("T43 init-ok and ack carry the viewer count and join counter", init43.viewers === 0 && ack43.viewers === 0 && init43.joins === 0 && ack43.joins === 0, JSON.stringify([init43.viewers, ack43.viewers, init43.joins, ack43.joins]))
    // the write governor rides every ack (worker only: Bun has no row quota)
    const pace = ack43.pace ?? {}
    ok("T43g the ack carries the governor's pace and ceilings", BACKEND === "bun" ? ack43.pace === undefined : pace.factor === 1 && pace.liveMaxMs === 120000 && pace.unwatchedMaxMs === 900000 && pace.hintMaxMs === 1000, JSON.stringify(ack43.pace))
    const first = w.waitNext("viewers")
    const v = new WebSocket(`${W1.replace("http", "ws")}/api/share/${init43.id}/ws?paged=1`)
    await new Promise((resolve, reject) => {
      v.onopen = () => resolve(undefined)
      v.onerror = () => reject(new Error("viewer ws failed"))
      setTimeout(() => reject(new Error("viewer open timeout")), 8000)
    })
    const seen1 = await first
    const last = w.waitNext("viewers")
    v.close()
    const seen0 = await last
    ok("T43b a viewer arriving pushes viewers:1, leaving pushes viewers:0", seen1.n === 1 && seen0.n === 0 && seen1.joins === 1 && seen0.joins === 1, JSON.stringify([seen1, seen0]))
    // hints: relayed to the viewer, never stored, no rev for them; a hint
    // with no viewer attached is a no-op
    const second = w.waitNext("viewers")
    const hv = new WebSocket(`${W1.replace("http", "ws")}/api/share/${init43.id}/ws?paged=1`)
    const got = []
    hv.onmessage = (m) => got.push(JSON.parse(m.data))
    await new Promise((resolve, reject) => {
      hv.onopen = () => resolve(undefined)
      hv.onerror = () => reject(new Error("viewer ws failed"))
      setTimeout(() => reject(new Error("viewer open timeout")), 8000)
    })
    const seen2 = await second
    ok("T43f a re-attached viewer moves the join counter while the count returns to 1", seen2.n === 1 && seen2.joins === 2, JSON.stringify(seen2))
    // a hidden tab is no viewer: it says so over its socket, keeps that
    // socket (it stays current), says nothing more while it stays hidden,
    // and counts again the moment it is back
    const hidden43 = w.waitNext("viewers")
    hv.send(JSON.stringify({ op: "watch", on: false }))
    const hid = await hidden43
    hv.send(JSON.stringify({ op: "watch", on: false }))
    hv.send("not json")
    const back43 = w.waitNext("viewers")
    hv.send(JSON.stringify({ op: "watch", on: true }))
    const sho = await back43
    ok("T43h a hidden tab is no viewer, and its return counts it again with no new join", hid.n === 0 && sho.n === 1 && sho.joins === 2, JSON.stringify([hid, sho]))
    await new Promise((r) => setTimeout(r, 300))
    const bootRev = got.filter((f) => f.op === "frame").at(-1)?.rev ?? 0
    const hinted = { type: "message", sessionID: "ses_t43", data: { id: "msg_t43h", type: "assistant", time: { created: 1 }, content: [{ type: "text", id: "prt_t43h", text: "HINTED" }] } }
    const toolPart = { type: "tool", id: "prt_t43t", callID: "call_t43", name: "read", state: { status: "completed", input: { path: "src/a.ts" }, time: { start: 0, end: 5 }, content: [] } }
    w.send({ op: "hint", rev: bootRev, hseq: 1, e: [{ i: hinted }, { p: { m: "msg_t43h", i: 1, s: "ses_t43", p: toolPart } }] })
    await new Promise((r) => setTimeout(r, 400))
    const h = got.find((f) => f.op === "hint")
    ok("T43c a hint reaches the share's viewers, parts by content index", !!h && h.rev === bootRev && h.hseq === 1 && h.e?.[0]?.i?.data?.id === "msg_t43h" && h.e?.[1]?.p?.i === 1 && h.e?.[1]?.p?.p?.name === "read" && h.e?.[1]?.p?.p?.state?.input?.path === "src/a.ts", JSON.stringify(h).slice(0, 220))
    const stored = await req(W1, "GET", `/api/share/${init43.id}/data`)
    ok("T43d the hinted content is not stored and the rev did not move", !JSON.stringify(stored.json).includes("msg_t43h") && stored.json?.rev === bootRev, `rev ${bootRev} -> ${stored.json?.rev}`)
    hv.close()
    await w.waitNext("viewers")
    w.send({ op: "hint", rev: bootRev, hseq: 2, e: [{ i: hinted }] })
    await new Promise((r) => setTimeout(r, 300))
    const still = await req(W1, "GET", `/api/share/${init43.id}/data`)
    ok("T43e a hint while the viewer is gone is a no-op", still.json?.rev === bootRev && !JSON.stringify(still.json).includes("msg_t43h"), `rev ${still.json?.rev}`)
    w.close()
    await req(W1, "DELETE", `/api/share/${init43.id}`, { token: CREATE_TOKEN })
  }

  // T47 - the usage view: an admin's ack says what the day's rows went
  // to and which flush asked for them (one content row per sync that
  // changed something, whatever it carries); a frame naming no reason
  // counts as other. Worker only: Bun has no row quota
  {
    const w = wsSession(W1, CREATE_TOKEN)
    await w.open()
    w.send({ op: "init", create: { sessionID: "ses_t47" } })
    const init = await w.wait("init")
    w.send({ op: "sync", seq: 1, items: [{ type: "session", data: { id: "ses_t47", title: "t47" } }], status: "live", why: "connect" })
    const a1 = await w.wait("ack")
    w.send({ op: "sync", seq: 2, items: [{ type: "message", sessionID: "ses_t47", data: { id: "msg_t47a", type: "assistant", time: { created: 1 }, content: [{ type: "text", id: "prt_t47a", text: "x" }] } }], why: "sync" })
    const a2 = await w.waitNext("ack")
    w.send({ op: "sync", seq: 3, items: [{ type: "message", sessionID: "ses_t47", data: { id: "msg_t47a", type: "assistant", time: { created: 1 }, completed: 2, content: [{ type: "text", id: "prt_t47a", text: "xy" }] } }] })
    const a3 = await w.waitNext("ack")
    const k = a3.gov?.kinds ?? {}
    const t = a3.gov?.triggers ?? {}
    ok("T47 an admin ack carries the usage view: one content row per sync, by class and by the flush that asked", BACKEND === "bun" ? a3.gov?.kinds === undefined : k.content === 3 && k.skeleton === 1 && k.control === 1 && t.connect === 3 && t.sync === 1 && t.other === 1 && Object.values(k).reduce((s, n) => s + n, 0) === a3.gov.rows, JSON.stringify(a3.gov))
    ok("T47b the first ack already counts its own rows", BACKEND === "bun" || ((a1.gov?.kinds?.content ?? 0) >= 1 && (a1.gov?.triggers?.connect ?? 0) >= 1), JSON.stringify(a1.gov))
    w.close()
    await req(W1, "DELETE", `/api/share/${init.id}`, { token: CREATE_TOKEN })
  }

  // T48 - the working set on the wire: a sync carries it and the ack names
  // it, an unpaged viewer's hand-built first frame parses with it stored,
  // a frame that only moves the set lands (one row, no rev) and tells the
  // viewer, the same set again is a no-op, and a viewer's oversized
  // message is ignored
  {
    const w = wsSession(W1, CREATE_TOKEN)
    await w.open()
    w.send({ op: "init", create: { sessionID: "ses_t48" } })
    const init = await w.wait("init")
    w.send({ op: "sync", seq: 1, items: [{ type: "session", data: { id: "ses_t48", title: "t48" } }, { type: "message", sessionID: "ses_t48", data: { id: "msg_t48", type: "assistant", time: { created: 1 }, content: [{ type: "text", id: "prt_t48", text: "x" }] } }], status: "live", busy: ["ses_t48"] })
    const a1 = await w.wait("ack")
    ok("T48 a sync carries its working set and the ack names it", a1.busy?.ses_t48 === 1, JSON.stringify(a1.busy))
    // an unpaged viewer: its first frame is hand-built JSON on both backends
    const v = new WebSocket(W1.replace("http", "ws") + "/api/share/" + init.id + "/ws")
    const got = []
    v.onmessage = (m) => got.push(String(m.data))
    await new Promise((resolve, reject) => {
      v.onopen = () => resolve(undefined)
      v.onerror = () => reject(new Error("viewer ws failed"))
      setTimeout(() => reject(new Error("viewer open timeout")), 8000)
    })
    await new Promise((r) => setTimeout(r, 400))
    const parsed = () => got.map((s) => { try { return JSON.parse(s) } catch { return { bad: s.slice(0, 80) } } })
    const first = parsed().find((f) => f.op === "frame")
    ok("T48 an unpaged viewer's first frame parses and carries the working set", first?.bad === undefined && first?.busy?.ses_t48 === 1, JSON.stringify(first?.bad ?? first?.busy))
    const rev = a1.rev
    w.send({ op: "sync", seq: 2, items: [], busy: ["ses_t48", "ses_t48kid"] })
    const a2 = await w.waitNext("ack")
    ok("T48 a frame that only moves the working set lands and moves no rev", a2.ok === true && a2.noop !== true && a2.rev === rev && a2.busy?.ses_t48kid === 1, JSON.stringify(a2))
    w.send({ op: "sync", seq: 3, items: [], busy: ["ses_t48", "ses_t48kid"] })
    const a3 = await w.waitNext("ack")
    ok("T48 the same set again is a no-op", a3.noop === true, JSON.stringify(a3))
    await new Promise((r) => setTimeout(r, 300))
    const told = parsed().some((f) => f.op === "frame" && f.busy?.ses_t48kid === 1)
    ok("T48 the viewer is told of the move", told, got.length + " frames")
    v.send("x".repeat(5000))
    await new Promise((r) => setTimeout(r, 250))
    ok("T48 an oversized viewer message changes nothing and kills nothing", v.readyState === 1, "viewer readyState " + v.readyState)
    v.close()
    w.close()
    await req(W1, "DELETE", `/api/share/${init.id}`, { token: CREATE_TOKEN })
  }

  // T49 - a hint carries the working set: the plugin names it on every hint
  // and the relay passes it to viewers (both backends; an unsafe id drops)
  {
    const w = wsSession(W1, CREATE_TOKEN)
    await w.open()
    w.send({ op: "init", create: { sessionID: "ses_t49" } })
    const init = await w.wait("init")
    w.send({ op: "sync", seq: 1, items: [{ type: "session", data: { id: "ses_t49", title: "t49" } }], status: "live", busy: ["ses_t49"] })
    const a1 = await w.wait("ack")
    const v = new WebSocket(W1.replace("http", "ws") + "/api/share/" + init.id + "/ws?paged=1")
    const got = []
    v.onmessage = (m) => got.push(String(m.data))
    await new Promise((resolve, reject) => {
      v.onopen = () => resolve(undefined)
      v.onerror = () => reject(new Error("viewer ws failed"))
      setTimeout(() => reject(new Error("viewer open timeout")), 8000)
    })
    await new Promise((r) => setTimeout(r, 300))
    const before = got.length
    w.send({ op: "hint", rev: a1.rev, hseq: 1, snapshot: true, e: [], busy: ["ses_t49", "ses_t49kid", "__proto__"] })
    let hint
    for (let i = 0; i < 40 && !hint; i++) {
      await new Promise((r) => setTimeout(r, 125))
      hint = got.slice(before).map((s) => { try { return JSON.parse(s) } catch { return null } }).find((f) => f?.op === "hint")
    }
    ok("T49 a hint reaches the viewer with its working set", Array.isArray(hint?.busy) && hint.busy.includes("ses_t49") && hint.busy.includes("ses_t49kid") && !hint.busy.includes("__proto__"), JSON.stringify(hint))
    v.close()
    w.close()
    await req(W1, "DELETE", `/api/share/${init.id}`, { token: CREATE_TOKEN })
  }

  // T45 - the operator numbers (gov) ride init-ok and acks for the ADMIN
  // token only: a user token's socket never sees the account's budget or
  // its active-share count (worker only: Bun has no governor)
  if (BACKEND !== "bun") {
    const item45 = (mid, sid) => ({ type: "message", sessionID: sid, data: { id: mid, type: "user", time: { created: 1 }, text: "t45" } })
    const root = wsSession(W1, CREATE_TOKEN)
    await root.open()
    root.send({ op: "init", create: { sessionID: "ses_t45r" } })
    const ri = await root.wait("init")
    ok("T45a an admin socket's init-ok carries the governor numbers", ri.ok === true && typeof ri.gov?.budget === "number" && ri.gov.budget > 0 && typeof ri.gov.fair === "number" && typeof ri.gov.n === "number", JSON.stringify(ri.gov))
    root.send({ op: "sync", seq: 1, items: [item45("msg_t45r", "ses_t45r")] })
    const ra = await root.wait("ack")
    ok("T45b an admin socket's ack carries the day's rows", typeof ra.gov?.rows === "number" && ra.gov.rows > 0, JSON.stringify(ra.gov))
    ok("T45e an admin socket's ack carries the share's size on the server, as stored", typeof ra.gov?.bytes === "number" && ra.gov.bytes > 0 && ra.gov.bytes < 100_000, JSON.stringify(ra.gov))
    root.close()
    const user = wsSession(W1, E)
    await user.open()
    user.send({ op: "init", create: { sessionID: "ses_t45u" } })
    const ui = await user.wait("init")
    ok("T45c a user token's init-ok carries no governor numbers", ui.ok === true && ui.gov === undefined, JSON.stringify(ui).slice(0, 200))
    user.send({ op: "sync", seq: 1, items: [item45("msg_t45u", "ses_t45u")] })
    const ua = await user.wait("ack")
    ok("T45d a user token's ack carries none either", ua.gov === undefined, JSON.stringify(ua).slice(0, 200))
    user.close()
    await req(W1, "DELETE", `/api/share/${ri.id}`, { token: CREATE_TOKEN })
    await req(W1, "DELETE", `/api/share/${ui.id}`, { token: CREATE_TOKEN })
  }

  // T44 - the write governor's hard stop (worker only: Bun has no row
  // quota). Past its fair share with slack (3000 rows budgeted, one share
  // active, x1.2 slack), a frame carrying items is refused with a retry
  // time and writes nothing; a status-only frame (one row) still lands.
  // The walk is made of legacy part items, a stored row each: messages
  // fold into the one content row, so they could never reach a row budget.
  if (BACKEND !== "bun") {
    const c = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_t44" } })
    const ID = c.json?.id ?? ""
    const S = c.json?.secret ?? ""
    const chunk = (n, off) => Array.from({ length: n }, (_, i) => ({ type: "part", sessionID: "ses_t44", data: { id: `prt_t44_${off + i}`, messageID: "msg_t44", type: "text", text: "t".repeat(20) } }))
    let refused = -1
    let lastRev = 0
    for (let i = 0; i < 25; i++) {
      const r = await req(W1, "POST", `/api/share/${ID}/sync`, { body: { secret: S, data: chunk(200, i * 200) } })
      if (r.status === 429) {
        refused = i
        ok("T44a the refusal names the fair-share stop with a retry time", r.json?.fair === true && r.json?.retryMs === 1800000, JSON.stringify(r.json))
        break
      }
      lastRev = r.json?.rev ?? lastRev
      if (i === 2) ok("T44 setup acks carry a factor inside the ceilings", typeof r.json?.pace?.factor === "number" && r.json.pace.factor >= 1 && r.json.pace.factor <= 12, JSON.stringify(r.json?.pace))
    }
    ok("T44b the stop lands between the fair share and its slack (3000..3600 rows at ~202 a chunk)", refused >= 15 && refused <= 19, `refused at chunk ${refused}`)
    const after = await req(W1, "GET", `/api/share/${ID}/data?paged=1&budget=first`)
    ok("T44c the refused frame wrote nothing", after.json?.rev === lastRev, `rev ${lastRev} -> ${after.json?.rev}`)
    const st = await req(W1, "POST", `/api/share/${ID}/sync`, { body: { secret: S, data: [], status: "completed" } })
    ok("T44d a status-only frame still lands past the slack", st.status === 200 && st.json?.rev === lastRev + 1, `${st.status} rev ${lastRev} -> ${st.json?.rev}`)
    const more = await req(W1, "POST", `/api/share/${ID}/sync`, { body: { secret: S, data: chunk(5, 9000) } })
    ok("T44e an item frame is still refused after it", more.status === 429 && more.json?.fair === true, String(more.status))
    // a frame whose items are all stored already writes nothing: it must
    // not be refused as if it would (a re-attach replays the whole share)
    const same = await req(W1, "POST", `/api/share/${ID}/sync`, { body: { secret: S, data: chunk(200, 0) } })
    ok("T44f an identical replay past the fair share is a no-op, not a refusal", same.status === 200 && same.json?.noop === true && same.json?.rev === st.json?.rev, `${same.status} ${JSON.stringify(same.json).slice(0, 140)}`)
    await req(W1, "DELETE", `/api/share/${ID}`, { token: CREATE_TOKEN })
  }

  // T24 - a viewer hears the pause being written, not the one it replaces
  // (the control row in hand carries the new flag; the stored one does
  // not yet). Nothing polls any more, so this frame is the page's only
  // notice while the share sits paused.
  {
    const c = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_t24" } })
    const ID = c.json?.id ?? ""
    const v = new WebSocket(`${W1}/api/share/${ID}/ws?paged=1`)
    const frames = []
    v.onmessage = (m) => {
      try { frames.push(JSON.parse(m.data)) } catch {}
    }
    await new Promise((resolve, reject) => {
      v.onopen = () => resolve(undefined)
      v.onerror = () => reject(new Error("T24 viewer ws failed"))
      setTimeout(() => reject(new Error("T24 viewer open timeout")), 8000)
    })
    await req(W1, "PATCH", `/api/share/${ID}`, { body: { secret: c.json.secret, paused: true } })
    const paused = await waitFor(() => (frames.some((f) => f.status === "paused") ? frames : undefined), "T24 paused frame", 8000)
    ok("T24 pausing tells the viewer paused", paused.filter((f) => f.status === "paused").length === 1 && !paused.some((f) => f.status === "live" && f.kind !== "paged"), JSON.stringify(paused.map((f) => [f.kind ?? "full", f.status])))
    await req(W1, "PATCH", `/api/share/${ID}`, { body: { secret: c.json.secret, paused: false } })
    const live = await waitFor(() => (frames.some((f) => f.status === "live" && f.kind !== "paged") ? frames : undefined), "T24 live frame", 8000)
    ok("T24 unpausing tells the viewer live", live.filter((f) => f.status === "live" && f.kind !== "paged").length === 1, JSON.stringify(live.map((f) => [f.kind ?? "full", f.status])))
    v.close()
    await req(W1, "DELETE", `/api/share/${ID}`, { token: CREATE_TOKEN })
  }

  // T25 - request-size cap: a >8MB sync body is refused BEFORE parsing
  // (the engine's HTTP fallback chunks at 4MB; only a hostile/buggy
  // client exceeds 8MB). The route 413s before the share lookup, so a
  // synthetic id works.
  {
    const big = "x".repeat(8_500_000)
    const capRes = await fetch(`${W1}/api/share/${"a".repeat(32)}/sync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${CREATE_TOKEN}` },
      body: JSON.stringify({ secret: "irrelevant", data: [{ type: "message", data: { id: big } }] }),
      signal: AbortSignal.timeout(15000),
    })
    ok("T25 oversized sync body refused (413)", capRes.status === 413, String(capRes.status))
    const okRes = await req(W1, "POST", `/api/share/${"a".repeat(32)}/sync`, { body: { secret: "x", data: [] } })
    ok("T25b normal-size body reaches the route (not 413)", okRes.status !== 413, String(okRes.status))
    // T25c - the socket's cap sits above a whole sync chunk: a message
    // past the OLD 1M cap (which no chunk could carry) lands over the
    // plugin socket and reads back whole. 1.2 MB stays under the
    // worker's 1.5 MB item fit.
    const cap = wsSession(W1, CREATE_TOKEN)
    await cap.open()
    cap.send({ op: "init", create: { sessionID: "ses_t25c" } })
    const init25 = await cap.wait("init")
    cap.send({ op: "sync", seq: 1, items: [{ type: "message", sessionID: "ses_t25c", data: { id: "msg_t25c", type: "user", time: { created: 1 }, text: "y".repeat(1_200_000) } }], status: "completed" })
    const landed = await Promise.race([cap.wait("ack", 30000), cap.wait("error", 30000)])
    const big25 = await req(W1, "GET", `/api/share/${init25.id}/data?paged=1&budget=bulk`, { timeoutMs: 30000 })
    cap.close()
    ok("T25c a 1.2 MB message lands over the plugin socket", landed.ok === true && big25.json?.data?.[0]?.data?.text?.length === 1_200_000, `${JSON.stringify(landed).slice(0, 120)} read back ${big25.json?.data?.[0]?.data?.text?.length}`)
    await req(W1, "DELETE", `/api/share/${init25.id}`, { token: CREATE_TOKEN })
  }

  // T26 — /data?since handshake (poll delta): flat rev answers EMPTY,
  // changed rev answers ONLY the touched items, tombstones ride the
  // delta, and the full read prunes deleted items. Regression lock for
  // the router forward (the delta was once dead on Cloudflare while Bun
  // served it — the router hardcoded ?token= and dropped url.search).
  {
    const c = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_since" } })
    ok("T26 share staged", c.json?.ok === true, JSON.stringify(c.json))
    const SID = c.json?.id ?? ""
    const SECRET = c.json?.secret ?? ""
    const s1 = await req(W1, "POST", `/api/share/${SID}/sync`, { body: { secret: SECRET, data: [{ type: "message", data: { id: "msg_s1", role: "user" } }, { type: "message", data: { id: "msg_s2", role: "user" } }] } })
    const rev1 = s1.json?.rev ?? 0
    ok("T26a initial sync", s1.json?.ok === true && rev1 > 0, JSON.stringify(s1.json))
    const flat = await req(W1, "GET", `/api/share/${SID}/data?since=${rev1}`)
    ok("T26b flat rev answers empty delta", flat.json?.rev === rev1 && (flat.json?.data ?? []).length === 0, JSON.stringify({ rev: flat.json?.rev, n: (flat.json?.data ?? []).length }))
    const s2 = await req(W1, "POST", `/api/share/${SID}/sync`, { body: { secret: SECRET, data: [{ type: "message", data: { id: "msg_s3", role: "user" } }] } })
    const rev2 = s2.json?.rev ?? 0
    const delta = await req(W1, "GET", `/api/share/${SID}/data?since=${rev1}`)
    const deltaIds = (delta.json?.data ?? []).map((i) => i.data?.id)
    ok("T26c changed rev answers only the delta", delta.json?.rev === rev2 && deltaIds.length === 1 && deltaIds[0] === "msg_s3", JSON.stringify(deltaIds))
    const s3 = await req(W1, "POST", `/api/share/${SID}/sync`, { body: { secret: SECRET, data: [{ type: "message", del: true, data: { id: "msg_s1", role: "user" } }] } })
    const rev3 = s3.json?.rev ?? 0
    const dtd = await req(W1, "GET", `/api/share/${SID}/data?since=${rev2}`)
    const td = (dtd.json?.data ?? []).find((i) => i.data?.id === "msg_s1")
    ok("T26d tombstone rides the delta", dtd.json?.rev === rev3 && td?.del === true, JSON.stringify(dtd.json?.data))
    const full = await req(W1, "GET", `/api/share/${SID}/data`)
    const fullIds = (full.json?.data ?? []).map((i) => i.data?.id)
    ok("T26e full read prunes the deleted item", fullIds.includes("msg_s2") && fullIds.includes("msg_s3") && !fullIds.includes("msg_s1"), JSON.stringify(fullIds))
    // WS first-frame delta: a reconnecting viewer (since=rev1, delta=1)
    // gets ONLY what it missed (msg_s3 + the tombstone), not the whole
    // share — the full first frame on rev-miss was the last whole-share
    // transfer on the reconnect path
    const wsFirst = await new Promise((resolve, reject) => {
      const w = new WebSocket(`${W1.replace(/^http/, "ws")}/api/share/${SID}/ws?since=${rev1}&delta=1`)
      const timer = setTimeout(() => { try { w.close() } catch {} ; reject(new Error("ws first-frame timeout")) }, 10000)
      w.addEventListener("message", (ev) => {
        clearTimeout(timer)
        try { w.close() } catch {}
        try { resolve(JSON.parse(ev.data)) } catch { reject(new Error("bad json")) }
      })
      w.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ws error")) })
    })
    const wsIds = (wsFirst.items ?? []).map((i) => i.data?.id)
    ok("T26f WS first frame is a delta (kind marker)", wsFirst.kind === "delta" && wsFirst.rev === rev3, JSON.stringify({ kind: wsFirst.kind, rev: wsFirst.rev, ids: wsIds }))
    ok("T26g WS delta carries only the missed items + tombstone", wsIds.includes("msg_s3") && wsIds.includes("msg_s1") && !wsIds.includes("msg_s2") && (wsFirst.items ?? []).some((i) => i.data?.id === "msg_s1" && i.del === true), JSON.stringify(wsIds))
    // and an old-style client (no delta=1) still gets the FULL first
    // frame — backward compat for cached bundles that can only replace
    const wsOld = await new Promise((resolve, reject) => {
      const w = new WebSocket(`${W1.replace(/^http/, "ws")}/api/share/${SID}/ws?since=${rev1}`)
      const timer = setTimeout(() => { try { w.close() } catch {} ; reject(new Error("ws first-frame timeout")) }, 10000)
      w.addEventListener("message", (ev) => {
        clearTimeout(timer)
        try { w.close() } catch {}
        try { resolve(JSON.parse(ev.data)) } catch { reject(new Error("bad json")) }
      })
      w.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ws error")) })
    })
    const oldIds = (wsOld.items ?? []).map((i) => i.data?.id)
    ok("T26h no-delta client gets the full first frame", wsOld.kind !== "delta" && oldIds.includes("msg_s2") && !oldIds.includes("msg_s1"), JSON.stringify(oldIds))
    await req(W1, "DELETE", `/api/share/${SID}`, { body: { secret: SECRET } })
  }

  // T27 - live settings sync: a re-attach over an OPEN plugin socket
  // retroactively applies read auth (rotating viewer tokens) and REMOVES
  // it when the pair goes empty - settings changes must not wait for a
  // reconnect, since every connection heals staleness
  {
    const c = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_liveauth" } })
    const SID = c.json?.id ?? ""
    const SECRET = c.json?.secret ?? ""
    await req(W1, "POST", `/api/share/${SID}/sync`, { body: { secret: SECRET, data: [{ type: "message", data: { id: "msg_la1", role: "user" } }] } })
    ok("T27 share staged ungated", (await req(W1, "GET", `/api/share/${SID}/data`)).status === 200)
    const w = wsSession(W1, CREATE_TOKEN)
    await w.open()
    w.send({ op: "init", attach: { id: SID, secret: SECRET, authLogin: "live", authPassword: "gate" } })
    ok("T27a re-attach ok", (await w.wait("init")).ok === true)
    ok("T27a2 ack reports the live gate (auth:true)", (await w.lastInit()).auth === true, JSON.stringify(await w.lastInit()))
    ok("T27b gate applied live (no reconnect)", (await req(W1, "GET", `/api/share/${SID}/data`)).status === 401)
    const login = await req(W1, "POST", `/api/share/${SID}/auth`, { body: { login: "live", password: "gate" } })
    const setCookie27 = login.res?.headers?.get?.("set-cookie") ?? ""
    const cookie27 = /osh_[0-9a-f]+=([^;]+)/.exec(setCookie27)?.[1] ?? ""
    ok("T27c viewer can log in", login.status === 200 && cookie27.length > 20, `${login.status} ${setCookie27.slice(0, 40)}`)
    w.send({ op: "init", attach: { id: SID, secret: SECRET, authLogin: "", authPassword: "" } })
    // wait("init") resolves from the log's FIRST ack; poll for the second
    let ack27d = null
    for (let i = 0; i < 50 && !ack27d; i++) {
      await new Promise((r) => setTimeout(r, 200))
      const inits = w.logOf("init")
      if (inits.length >= 2) ack27d = inits.at(-1)
    }
    ok("T27d empty pair re-attach ok", ack27d?.ok === true, JSON.stringify(ack27d))
    ok("T27d2 ack reports no gate after removal (auth:false)", ack27d?.auth === false, JSON.stringify(ack27d))
    ok("T27e gate removed live", (await req(W1, "GET", `/api/share/${SID}/data`)).status === 200)
    w.close()
    await req(W1, "DELETE", `/api/share/${SID}`, { body: { secret: SECRET } })
  }

  // T29 - free-form meta on WS create (B5): the plugin's labels ride the
  // create frame, the ack carries the resolved auth flag, and the admin
  // shares listing exposes the custom object on both backends
  {
    const w = wsSession(W1, CREATE_TOKEN)
    await w.open()
    w.send({ op: "init", create: { sessionID: "ses_meta", ttlDays: 5, authLogin: "", authPassword: "", meta: { run: "ci-42", branch: "main" } } })
    const init29 = await w.wait("init")
    const SID29 = init29.id ?? ""
    ok("T29 meta create ok", init29.ok === true && !!SID29, JSON.stringify(init29))
    ok("T29a create ack reports no gate (auth:false)", init29.auth === false, JSON.stringify(init29))
    // one socket, one share: a create over an existing share is refused
    // (the id is the plugin's own mint - never re-initialize over data)
    const refused = w.waitNext("init")
    w.send({ op: "init", create: { sessionID: "ses_meta_x", authLogin: "m", authPassword: "g" } })
    const init29x = await refused
    ok("T29d a second create on the same socket is refused", init29x.ok === false && /exists/i.test(String(init29x.error)), JSON.stringify(init29x))
    w.close()
    const w2 = wsSession(W1, CREATE_TOKEN)
    await w2.open()
    w2.send({ op: "init", create: { sessionID: "ses_meta2", authLogin: "m", authPassword: "g", meta: { k: "v" } } })
    const init29b = await w2.wait("init")
    ok("T29b gated create ack reports auth:true", init29b.ok === true && init29b.auth === true, JSON.stringify(init29b))
    w2.close()
    const admin = await req(W1, "GET", "/api/admin/shares", { token: CREATE_TOKEN })
    const all = admin.json?.shares ?? []
    const mine = all.find((s) => s.id === SID29)
    ok("T29c admin listing carries custom meta", mine?.custom?.run === "ci-42" && mine?.custom?.branch === "main", JSON.stringify(mine?.custom))
    await req(W1, "DELETE", `/api/share/${SID29}`, { body: { secret: init29.secret } })
    await req(W1, "DELETE", `/api/share/${init29b.id}`, { body: { secret: init29b.secret } })
  }

  // T28 - revocation freezes control: a user whose LAST valid token is
  // revoked loses control of ALL their shares - user token AND share secret
  // both - while viewing continues; rotation keeps control
  {
    const u4 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "revokeme" } })
    const U4 = u4.json?.userId ?? ""
    const t4a = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U4 } })
    const T4 = t4a.json?.token ?? ""
    const sh = await req(W1, "POST", CREATE, { token: T4, body: { sessionID: "ses_rev" } })
    const RS = sh.json?.id ?? ""
    const RSEC = sh.json?.secret ?? ""
    ok("T28 user+token+share staged", sh.json?.ok === true)
    // rotate first: old token dies, fresh one keeps control
    const rot = await req(W1, "POST", "/api/token/rotate", { token: T4 })
    ok("T28a rotate mints a replacement", rot.json?.ok === true && !!rot.json?.token, JSON.stringify(rot.json))
    const T4b = rot.json?.token ?? ""
    ok("T28b rotation keeps control", (await req(W1, "POST", `/api/share/${RS}/sync`, { body: { secret: RSEC, data: [{ type: "message", data: { id: "msg_rot", role: "user" } }] } })).json?.ok === true)
    // revoke the (rotated) only token: everything freezes
    const rev = await req(W1, "DELETE", "/api/token", { token: T4b })
    ok("T28c self-revoke reports freeze", rev.json?.ok === true && rev.json?.frozen === true, JSON.stringify(rev.json))
    const deadSecret = await req(W1, "POST", `/api/share/${RS}/sync`, { body: { secret: RSEC, data: [{ type: "message", data: { id: "msg_dead", role: "user" } }] } })
    ok("T28d secret path frozen after revoke", deadSecret.status === 403 && deadSecret.json?.error === "frozen", `${deadSecret.status} ${deadSecret.json?.error}`)
    const deadToken = await req(W1, "GET", "/api/me", { token: T4b })
    ok("T28e revoked token dead", deadToken.status === 401, String(deadToken.status))
    ok("T28f viewing unaffected", (await req(W1, "GET", `/api/share/${RS}/data`)).status === 200)
    ok("T28g admin unfreeze is the rescue", (await req(W1, "POST", `/api/admin/users/${U4}/unfreeze`, { token: CREATE_TOKEN })).json?.ok === true)
    const rescued = await req(W1, "POST", `/api/share/${RS}/sync`, { body: { secret: RSEC, data: [{ type: "message", data: { id: "msg_rescue", role: "user" } }] } })
    ok("T28h unfreeze restores the secret path", rescued.json?.ok === true, JSON.stringify(rescued.json))
    await req(W1, "DELETE", `/api/admin/users/${U4}`, { token: CREATE_TOKEN, body: { mode: "delete" } })
  }

  // T17 — freeze severs both control paths, keeps view
  ok("T17 freeze user", (await req(W1, "POST", `/api/admin/users/${U1}/freeze`, { token: CREATE_TOKEN })).json?.ok === true)
  const frozenSecretSync = await req(W1, "POST", `/api/share/${U1_SHARE}/sync`, { body: { secret: U1_SECRET, data: [{ type: "message", data: { id: "msg_frozen", role: "user" } }] } })
  ok("T17b secret sync rejected (frozen)", frozenSecretSync.status === 403 && frozenSecretSync.json?.error === "frozen", `${frozenSecretSync.status} ${frozenSecretSync.json?.error}`)
  ok("T17c view unaffected", (await req(W1, "GET", `/api/share/${U1_SHARE}/data`)).status === 200)
  const ws5 = wsSession(W1, A2)
  await ws5.open()
  ws5.send({ op: "init", attach: { id: U1_SHARE, secret: U1_SECRET } })
  ok("T17d token attach dead on frozen", (await ws5.wait("init")).ok === false)
  ws5.close()
  const rootSync = await req(W1, "POST", `/api/share/${U1_SHARE}/sync`, { token: CREATE_TOKEN, body: { data: [{ type: "message", data: { id: "msg_root_ok", role: "user" } }] } })
  ok("T17e root bypasses freeze", rootSync.json?.ok === true, JSON.stringify(rootSync.json))
  ok("T17f unfreeze restores", (await req(W1, "POST", `/api/admin/users/${U1}/unfreeze`, { token: CREATE_TOKEN })).json?.ok === true
    && (await req(W1, "POST", `/api/share/${U1_SHARE}/sync`, { body: { secret: U1_SECRET, data: [{ type: "message", data: { id: "msg_back", role: "user" } }] } })).json?.ok === true)

  // T18 — user delete: default freezes; mode=delete removes everything
  const u3 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "doomed" } })
  const U3 = u3.json?.userId ?? ""
  const u3tok = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U3 } })
  const C = u3tok.json?.token ?? ""
  const u3share = await req(W1, "POST", CREATE, { token: C, body: { sessionID: "ses_doomed" } })
  ok("T18 user+token+share staged", u3share.json?.ok === true)
  ok("T18b default delete freezes", (await req(W1, "DELETE", `/api/admin/users/${U2}`, { token: CREATE_TOKEN })).json?.frozen === true)
  const delResp = await req(W1, "DELETE", `/api/admin/users/${U3}`, { token: CREATE_TOKEN, body: { mode: "delete" } })
  ok("T18c mode=delete removes shares", delResp.json?.mode === "delete", JSON.stringify(delResp.json))
  ok("T18d deleted share gone", (await req(W1, "GET", `/api/share/${u3share.json.id}/data`)).json?.status === "gone")
  ok("T18e deleted user's token dead", (await req(W1, "GET", "/api/me", { token: C })).status === 401)

  // T19 — reassign moves ownership (rescue path)
  const u4 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "rescue" } })
  const U4 = u4.json?.userId ?? ""
  const u4tok = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U4 } })
  const D = u4tok.json?.token ?? ""
  const u4share = await req(W1, "POST", CREATE, { token: D, body: { sessionID: "ses_rescue" } })
  ok("T19 reassign executes", (await req(W1, "POST", `/api/admin/shares/${u4share.json.id}/reassign`, { token: CREATE_TOKEN, body: { userId: U1 } })).json?.ok === true)
  const rescued = await req(W1, "POST", `/api/share/${u4share.json.id}/sync`, { token: A2, body: { data: [{ type: "message", data: { id: "msg_rescue", role: "user" } }] } })
  ok("T19b new owner controls via token", rescued.json?.ok === true, JSON.stringify(rescued.json))
  const meShares2 = (await req(W1, "GET", "/api/me/shares", { token: A2 })).json?.shares ?? []
  ok("T19c registry moved", meShares2.some((s) => s.id === u4share.json.id))

  // T30 — token classes: FULL mints SCOPED; scoped creates/touches ONLY
  // its own shares; scoped cannot mint or edit settings; scoped self-
  // rotate stays scoped; scoped listing shows only its shares
  {
    const u5 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "token-classes" } })
    const full = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: u5.json?.userId } })
    const FULL = full.json?.token
    ok("T30 full token minted", typeof FULL === "string", JSON.stringify(full.json))
    // full creates share A
    const shareA = await req(W1, "POST", CREATE, { token: FULL, body: { sessionID: "ses_t30a" } })
    ok("T30a full creates share A", shareA.json?.ok === true, JSON.stringify(shareA.json))
    // full self-mints a scoped token
    const scopedMint = await req(W1, "POST", "/api/token", { token: FULL, body: { kind: "scoped", label: "ci" } })
    const SCOPED = scopedMint.json?.token
    ok("T30b full self-mints scoped", scopedMint.json?.ok === true && scopedMint.json?.kind === "scoped", JSON.stringify(scopedMint.json))
    // scoped creates share B (allowed within limits)
    const shareB = await req(W1, "POST", CREATE, { token: SCOPED, body: { sessionID: "ses_t30b" } })
    ok("T30c scoped creates its own share", shareB.json?.ok === true, JSON.stringify(shareB.json))
    // scoped CANNOT sync share A (created by the full token)
    const touchA = await req(W1, "POST", `/api/share/${shareA.json?.id}/sync`, { token: SCOPED, body: { data: [{ type: "message", data: { id: "msg_x", role: "user" } }] } })
    ok("T30d scoped cannot touch the full token's share", touchA.json?.ok === false, JSON.stringify(touchA.json))
    // scoped CAN sync its own share B
    const touchB = await req(W1, "POST", `/api/share/${shareB.json?.id}/sync`, { token: SCOPED, body: { data: [{ type: "message", data: { id: "msg_y", role: "user" } }] } })
    ok("T30e scoped syncs its own share", touchB.json?.ok === true, JSON.stringify(touchB.json))
    // scoped cannot mint
    const scopedMint2 = await req(W1, "POST", "/api/token", { token: SCOPED, body: { kind: "scoped" } })
    ok("T30f scoped cannot mint", scopedMint2.status === 403, JSON.stringify(scopedMint2.json))
    // scoped cannot edit user settings
    const scopedSet = await req(W1, "PUT", "/api/me/settings", { token: SCOPED, body: { defaultTtlDays: 5 } })
    ok("T30g scoped cannot edit settings", scopedSet.status === 403, JSON.stringify(scopedSet.json))
    // scoped listing shows ONLY share B
    const scopedList = await req(W1, "GET", "/api/me/shares", { token: SCOPED })
    const ids = (scopedList.json?.shares ?? []).map((s) => s.id)
    ok("T30h scoped lists only its shares", ids.includes(shareB.json?.id) && !ids.includes(shareA.json?.id), JSON.stringify(ids))
    // scoped self-rotate stays scoped, and the successor still reaches B
    const rot = await req(W1, "POST", "/api/token/rotate", { token: SCOPED })
    ok("T30i scoped rotation stays scoped", rot.json?.ok === true && rot.json?.tokenKind === "scoped", JSON.stringify(rot.json))
    const touchB2 = await req(W1, "POST", `/api/share/${shareB.json?.id}/sync`, { token: rot.json?.token, body: { data: [{ type: "message", data: { id: "msg_z", role: "user" } }] } })
    ok("T30j rotated scoped still reaches its share", touchB2.json?.ok === true, JSON.stringify(touchB2.json))
    // T31 — revoking the LAST full token freezes everything INCLUDING
    // scoped shares (scoped never keeps the account alive)
    const scopedRow = (await req(W1, "GET", "/api/admin/tokens", { token: CREATE_TOKEN })).json?.tokens ?? []
    const fullId = scopedRow.find((t) => t.userId === u5.json?.userId && t.kind === "full" && !t.revoked)?.id
    const revFull = await req(W1, "DELETE", `/api/admin/tokens/${fullId}`, { token: CREATE_TOKEN })
    ok("T31 last full revoked -> frozen", revFull.json?.ok === true && revFull.json?.frozen === true, JSON.stringify(revFull.json))
    const afterFreeze = await req(W1, "POST", `/api/share/${shareB.json?.id}/sync`, { token: rot.json?.token, body: { data: [] } })
    ok("T31b scoped path severed too", afterFreeze.json?.ok === false, JSON.stringify(afterFreeze.json))
    const viewStill = await req(W1, "GET", `/api/share/${shareB.json?.id}/data`)
    ok("T31c viewing untouched", viewStill.status === 200, String(viewStill.status))
    await req(W1, "DELETE", `/api/share/${shareB.json?.id}`, { token: CREATE_TOKEN, body: {} })
    await req(W1, "DELETE", `/api/share/${shareA.json?.id}`, { token: CREATE_TOKEN, body: {} })
  }

  // T32 — freeze-by-token bulk op: freezes only the shares one token
  // created, leaving the owner's other shares writable
  {
    const u6 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "bulk" } })
    const t6full = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: u6.json?.userId } })
    const T6FULL = t6full.json?.token
    const s6own = await req(W1, "POST", CREATE, { token: T6FULL, body: { sessionID: "ses_t32own" } })
    const t6scoped = await req(W1, "POST", "/api/token", { token: T6FULL, body: { kind: "scoped", label: "ci2" } })
    const T6SCOPED = t6scoped.json?.token
    const s6ci = await req(W1, "POST", CREATE, { token: T6SCOPED, body: { sessionID: "ses_t32ci" } })
    // find the scoped token's row id for the bulk op
    const rows6 = (await req(W1, "GET", "/api/admin/tokens", { token: CREATE_TOKEN })).json?.tokens ?? []
    const scopedId6 = rows6.find((t) => t.userId === u6.json?.userId && t.kind === "scoped" && !t.revoked)?.id
    const bulk = await req(W1, "POST", `/api/admin/tokens/${scopedId6}/freeze-shares`, { token: CREATE_TOKEN, body: {} })
    ok("T32 freeze-by-token froze the scoped shares", bulk.json?.ok === true && bulk.json?.shares === 1, JSON.stringify(bulk.json))
    const ciTouch = await req(W1, "POST", `/api/share/${s6ci.json?.id}/sync`, { token: T6SCOPED, body: { data: [] } })
    ok("T32a frozen CI share refuses writes", ciTouch.json?.ok === false, JSON.stringify(ciTouch.json))
    const ownTouch = await req(W1, "POST", `/api/share/${s6own.json?.id}/sync`, { token: T6FULL, body: { data: [{ type: "message", data: { id: "msg_t32", role: "user" } }] } })
    ok("T32b owner's other share untouched", ownTouch.json?.ok === true, JSON.stringify(ownTouch.json))
    await req(W1, "DELETE", `/api/share/${s6ci.json?.id}`, { token: CREATE_TOKEN, body: {} })
    await req(W1, "DELETE", `/api/share/${s6own.json?.id}`, { token: CREATE_TOKEN, body: {} })
  }

  // T33 — code-lineage revoke: one call kills every token of every user
  // the code onboarded and freezes their shares
  {
    const linCode = await req(W1, "POST", "/api/admin/codes", { token: CREATE_TOKEN, body: { label: "lineage", activations: 2 } })
    const e1 = await req(W1, "POST", "/api/enroll", { body: { code: linCode.json?.code, label: "lin-1" } })
    const e1share = await req(W1, "POST", CREATE, { token: e1.json?.token, body: { sessionID: "ses_t33" } })
    ok("T33 lineage user enrolled + shared", e1.json?.ok === true && e1share.json?.ok === true, JSON.stringify(e1.json))
    const linRevoke = await req(W1, "POST", `/api/admin/codes/${linCode.json?.id}/revoke-lineage`, { token: CREATE_TOKEN, body: {} })
    ok("T33a lineage revoke hit the user", linRevoke.json?.ok === true && linRevoke.json?.users === 1 && linRevoke.json?.revoked >= 1, JSON.stringify(linRevoke.json))
    const deadTouch = await req(W1, "POST", `/api/share/${e1share.json?.id}/sync`, { token: e1.json?.token, body: { data: [] } })
    ok("T33b lineage user's token dead", deadTouch.json?.ok === false, JSON.stringify(deadTouch.json))
    // the code itself is disabled: no further onboarding from it
    const e2 = await req(W1, "POST", "/api/enroll", { body: { code: linCode.json?.code } })
    ok("T33c code disabled after lineage revoke", e2.json?.ok === false, JSON.stringify(e2.json))
    await req(W1, "DELETE", `/api/share/${e1share.json?.id}`, { token: CREATE_TOKEN, body: {} })
  }

  // T34 — PATCH /api/share/:id (#13): edit login/pass, ttl and meta after
  // creation over REST; auth change rotates viewer tokens; scoped tokens
  // can patch only their own shares
  {
    const c34 = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_t34" } })
    const SID34 = c34.json?.id ?? ""
    const SECRET34 = c34.json?.secret ?? ""
    ok("T34 share staged", !!SID34, JSON.stringify(c34.json))

  // T36 - ttlHours native: hours accepted directly, floor is one hour,
  // legacy days inputs still convert, per-token caps clamp in hours
  {
    const c36 = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_t36", ttlHours: 6 } })
    ok("T36 hours-native create", c36.json?.ok === true && c36.json?.ttlHours === 6, JSON.stringify(c36.json))
    const c36b = await req(W1, "POST", CREATE, { token: CREATE_TOKEN, body: { sessionID: "ses_t36b", ttlDays: 2 } })
    ok("T36a legacy days converts x24", c36b.json?.ttlHours === 48, JSON.stringify(c36b.json))
    const p36 = await req(W1, "PATCH", `/api/share/${c36.json?.id}`, { body: { secret: c36.json?.secret, ttlHours: 1 } })
    ok("T36b PATCH one-hour floor accepted", p36.json?.ok === true && p36.json?.ttlHours === 1, JSON.stringify(p36.json))
    await req(W1, "DELETE", `/api/share/${c36.json?.id}`, { body: { secret: c36.json?.secret } })
    await req(W1, "DELETE", `/api/share/${c36b.json?.id}`, { body: { secret: c36b.json?.secret } })
  }
    // gate on via PATCH
    const p1 = await req(W1, "PATCH", `/api/share/${SID34}`, { body: { secret: SECRET34, authLogin: "u", authPassword: "p" } })
    ok("T34a PATCH sets the gate", p1.json?.ok === true && p1.json?.auth === true, JSON.stringify(p1.json))
    ok("T34b viewer needs login now", (await req(W1, "GET", `/api/share/${SID34}/data`)).status === 401)
    // viewer logs in, then a credential CHANGE rotates their token
    const l1 = await req(W1, "POST", `/api/share/${SID34}/auth`, { body: { login: "u", password: "p" } })
    const ck1 = /osh_[0-9a-f]+=([^;]+)/.exec(l1.res?.headers?.get?.("set-cookie") ?? "")?.[1] ?? ""
    const p2 = await req(W1, "PATCH", `/api/share/${SID34}`, { body: { secret: SECRET34, authLogin: "u2", authPassword: "p2" } })
    ok("T34c PATCH rotates creds", p2.json?.ok === true && p2.json?.auth === true, JSON.stringify(p2.json))
    ok("T34d old viewer token dead after rotation", ck1.length > 20 && (await req(W1, "GET", `/api/share/${SID34}/data`, { headers: { cookie: `osh_${SID34}=${ck1}` } })).status === 401)
    // gate off
    const p3 = await req(W1, "PATCH", `/api/share/${SID34}`, { body: { secret: SECRET34, authLogin: "", authPassword: "" } })
    ok("T34e PATCH removes the gate", p3.json?.ok === true && p3.json?.auth === false, JSON.stringify(p3.json))
    ok("T34f viewer reads freely again", (await req(W1, "GET", `/api/share/${SID34}/data`)).status === 200)
    // ttl + meta
    const p4 = await req(W1, "PATCH", `/api/share/${SID34}`, { body: { secret: SECRET34, ttlHours: 7, meta: { via: "patch" } } })
    ok("T34g PATCH ttl(hours)+meta", p4.json?.ok === true && p4.json?.ttlHours === 7 && p4.json?.custom?.via === "patch", JSON.stringify(p4.json))
    const admin34 = await req(W1, "GET", "/api/admin/shares", { token: CREATE_TOKEN })
    const row34 = (admin34.json?.shares ?? []).find((sh) => sh.id === SID34)
    ok("T34h admin listing carries the patched meta", row34?.custom?.via === "patch", JSON.stringify(row34?.custom))
    // half pair refused
    const p5 = await req(W1, "PATCH", `/api/share/${SID34}`, { body: { secret: SECRET34, authLogin: "x" } })
    ok("T34i half auth pair refused", p5.status === 400, JSON.stringify(p5.json))
    // wrong secret refused
    const p6 = await req(W1, "PATCH", `/api/share/${SID34}`, { body: { secret: "nope", ttlDays: 3 } })
    ok("T34j wrong secret refused", p6.json?.ok === false, JSON.stringify(p6.json))
    // scoped token cannot PATCH another token's share
    const u34 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "t34scoped" } })
    const t34full = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: u34.json?.userId } })
    const t34scoped = await req(W1, "POST", "/api/token", { token: t34full.json?.token, body: { kind: "scoped" } })
    const p7 = await req(W1, "PATCH", `/api/share/${SID34}`, { token: t34scoped.json?.token, body: { ttlDays: 5 } })
    ok("T34k scoped cannot patch others' shares", p7.json?.ok === false, JSON.stringify(p7.json))
    await req(W1, "DELETE", `/api/share/${SID34}`, { body: { secret: SECRET34 } })
  }

  // T37 — token editing + rotation overrides: rotate may relabel/re-scope
  // and keeps sets; POST /api/token/update and PATCH /api/admin/tokens/:id
  // rename/re-limit tokens; scoped edits only itself (label, never limits)
  {
    const u37 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "t37" } })
    const f37 = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: u37.json?.userId, label: "orig", sets: { main: { modelLabel: "keep-me" } } } })
    const T37 = f37.json?.token
    const sc37 = await req(W1, "POST", "/api/token", { token: T37, body: { kind: "scoped", label: "scoped-a" } })
    const SC37 = sc37.json?.token
    // rotate with label+limits override; sets must survive
    const rot37 = await req(W1, "POST", "/api/token/rotate", { token: T37, body: { label: "relabeled", limits: { maxLiveShares: 4 } } })
    ok("T37 rotate relabels + returns the label", rot37.json?.ok === true && rot37.json?.label === "relabeled", JSON.stringify(rot37.json))
    ok("T37a rotate applies the limit override", rot37.json?.limits?.maxLiveShares === 4, JSON.stringify(rot37.json?.limits))
    const sets37 = await req(W1, "GET", "/api/token/sets", { token: rot37.json?.token })
    ok("T37b rotation preserves sets", Object.keys(sets37.json?.sets ?? {}).includes("main"), JSON.stringify(sets37.json))
    // self-update: rename the bearer itself
    const upSelf = await req(W1, "POST", "/api/token/update", { token: rot37.json?.token, body: { label: "renamed-self" } })
    ok("T37c self rename", upSelf.json?.ok === true && upSelf.json?.token?.label === "renamed-self", JSON.stringify(upSelf.json))
    // full bearer renames + re-limits its own scoped token
    const rows37 = (await req(W1, "GET", "/api/admin/tokens", { token: CREATE_TOKEN })).json?.tokens ?? []
    const scId37 = rows37.find((t) => t.userId === u37.json?.userId && t.kind === "scoped" && !t.revoked)?.id
    const upScoped = await req(W1, "POST", "/api/token/update", { token: rot37.json?.token, body: { tokenId: scId37, label: "ci-renamed", limits: { dailyCreates: 3 } } })
    ok("T37d full edits its scoped token", upScoped.json?.ok === true && upScoped.json?.token?.label === "ci-renamed" && upScoped.json?.token?.limits?.dailyCreates === 3, JSON.stringify(upScoped.json))
    // scoped edits itself: label ok, limits refused
    const scSelfLabel = await req(W1, "POST", "/api/token/update", { token: SC37, body: { label: "self-renamed" } })
    ok("T37e scoped renames itself", scSelfLabel.json?.ok === true && scSelfLabel.json?.token?.label === "self-renamed", JSON.stringify(scSelfLabel.json))
    const scSelfLim = await req(W1, "POST", "/api/token/update", { token: SC37, body: { limits: { maxLiveShares: 99 } } })
    ok("T37f scoped cannot change its own limits", scSelfLim.status === 403, JSON.stringify(scSelfLim.json))
    // scoped cannot edit a sibling token; scoped rotation cannot re-scope itself
    const sib = await req(W1, "POST", "/api/token", { token: rot37.json?.token, body: { kind: "scoped", label: "scoped-b" } })
    const sibRow = ((await req(W1, "GET", "/api/admin/tokens", { token: CREATE_TOKEN })).json?.tokens ?? []).find((t) => t.label === "scoped-b")
    const scOther = await req(W1, "POST", "/api/token/update", { token: SC37, body: { tokenId: sibRow?.id, label: "hijack" } })
    ok("T37g scoped cannot edit siblings", scOther.status === 403, JSON.stringify(scOther.json))
    const scRotLim = await req(W1, "POST", "/api/token/rotate", { token: SC37, body: { limits: { maxLiveShares: 99 } } })
    ok("T37h scoped rotation cannot raise limits", scRotLim.status === 403, JSON.stringify(scRotLim.json))
    // admin PATCH renames any token
    const admin37 = await req(W1, "PATCH", `/api/admin/tokens/${sibRow?.id}`, { token: CREATE_TOKEN, body: { label: "admin-renamed" } })
    ok("T37i admin PATCH renames", admin37.json?.ok === true && admin37.json?.token?.label === "admin-renamed", JSON.stringify(admin37.json))
    // revoked tokens refuse edits
    await req(W1, "DELETE", `/api/admin/tokens/${sibRow?.id}`, { token: CREATE_TOKEN })
    const upDead = await req(W1, "PATCH", `/api/admin/tokens/${sibRow?.id}`, { token: CREATE_TOKEN, body: { label: "nope" } })
    ok("T37j revoked token refuses edits", upDead.status === 400, JSON.stringify(upDead.json))
  }

  // T38 — private meta surface + single-share freeze + token provenance
  // and expiry: meta serves admins and the owner only (viewers and other
  // users get 403), summaries expose title/agent/parent per session,
  // freeze stops writes on exactly one share, and tokens record who
  // minted them plus minute-granularity expiry
  {
    const u38 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "t38" } })
    const U38 = u38.json?.userId
    const f38 = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U38 } })
    const T38FULL = f38.json?.token
    const sc38 = await req(W1, "POST", "/api/token", { token: T38FULL, body: { kind: "scoped", label: "t38ci" } })
    const T38SCOPED = sc38.json?.token
    // a share with a real session item (summary source)
    const c38 = await req(W1, "POST", CREATE, { token: T38FULL, body: { sessionID: "ses_t38main" } })
    const SID38 = c38.json?.id
    const SEC38 = c38.json?.secret
    await req(W1, "POST", `/api/share/${SID38}/sync`, { token: T38FULL, body: { data: [
      { type: "session", sessionID: "ses_t38main", data: { id: "ses_t38main", title: "T38 Main", agent: "build", parentID: null } },
      { type: "session", sessionID: "ses_t38sub", data: { id: "ses_t38sub", title: "T38 Child", agent: "explore", parentID: "ses_t38main" } },
    ] } })
    // root reads meta with summaries
    const metaRoot = await req(W1, "GET", `/api/share/${SID38}/meta`, { token: CREATE_TOKEN })
    ok("T38 root reads meta", metaRoot.json?.ok === true && metaRoot.json?.sessionID === "ses_t38main", JSON.stringify(metaRoot.json).slice(0, 200))
    const summ = metaRoot.json?.summaries ?? {}
    ok("T38a summaries carry title/agent/parent", summ["ses_t38main"]?.title === "T38 Main" && summ["ses_t38main"]?.agent === "build" && summ["ses_t38sub"]?.parentID === "ses_t38main", JSON.stringify(summ))
    ok("T38b meta exposes liveness + expiry", typeof metaRoot.json?.pluginSeen === "number" && typeof metaRoot.json?.expiresAt === "number" && metaRoot.json?.ttlHours > 0, JSON.stringify({ p: metaRoot.json?.pluginSeen, e: metaRoot.json?.expiresAt }))
    // owner full token reads; scoped creator reads; strangers and anonymous 403
    const metaOwner = await req(W1, "GET", `/api/share/${SID38}/meta`, { token: T38FULL })
    ok("T38c owner reads own meta", metaOwner.json?.ok === true, JSON.stringify(metaOwner.json).slice(0, 120))
    const metaScoped = await req(W1, "GET", `/api/share/${SID38}/meta`, { token: T38SCOPED })
    ok("T38d scoped creator denied (not its share)", metaScoped.status === 403, JSON.stringify(metaScoped.json))
    // a scoped-CREATED share is readable by that scoped token
    const c38b = await req(W1, "POST", CREATE, { token: T38SCOPED, body: { sessionID: "ses_t38ci" } })
    const metaScopedOwn = await req(W1, "GET", `/api/share/${c38b.json?.id}/meta`, { token: T38SCOPED })
    ok("T38d2 scoped reads meta of its own share", metaScopedOwn.json?.ok === true, JSON.stringify(metaScopedOwn.json).slice(0, 120))
    const other38 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "t38other" } })
    const otherTok = (await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: other38.json?.userId } })).json?.token
    ok("T38e stranger 403", (await req(W1, "GET", `/api/share/${SID38}/meta`, { token: otherTok })).status === 403)
    ok("T38f anonymous 403", (await req(W1, "GET", `/api/share/${SID38}/meta`)).status === 403)
    // single-share freeze: writes stop, viewing continues, unfreeze resumes
    const fr38 = await req(W1, "POST", `/api/admin/shares/${SID38}/freeze`, { token: CREATE_TOKEN })
    ok("T38g freeze ok", fr38.json?.ok === true, JSON.stringify(fr38.json))
    const wr38 = await req(W1, "POST", `/api/share/${SID38}/sync`, { token: T38FULL, body: { data: [] } })
    ok("T38h frozen share refuses writes", wr38.json?.ok === false, JSON.stringify(wr38.json))
    ok("T38i viewing unaffected", (await req(W1, "GET", `/api/share/${SID38}/data`)).status === 200)
    // other shares of the same user unaffected
    const wr38b = await req(W1, "POST", `/api/share/${c38b.json?.id}/sync`, { token: T38FULL, body: { data: [] } })
    ok("T38j sibling share unaffected", wr38b.json?.ok !== false, JSON.stringify(wr38b.json))
    await req(W1, "POST", `/api/admin/shares/${SID38}/unfreeze`, { token: CREATE_TOKEN })
    ok("T38k unfreeze resumes writes", (await req(W1, "POST", `/api/share/${SID38}/sync`, { token: T38FULL, body: { data: [] } })).json?.ok === true)
    // token provenance + expiry
    const toks38 = (await req(W1, "GET", "/api/admin/tokens", { token: CREATE_TOKEN })).json?.tokens ?? []
    const scopedRow38 = toks38.find((t) => t.id === sc38.json?.id)
    ok("T38l createdBy records the minter", scopedRow38?.createdBy === f38.json?.id, JSON.stringify({ createdBy: scopedRow38?.createdBy, minter: f38.json?.id }))
    const exp38 = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: U38, label: "ephemeral", expiresInMinutes: 90 } })
    const expRow = toks38.find(() => false) ?? ((await req(W1, "GET", "/api/admin/tokens", { token: CREATE_TOKEN })).json?.tokens ?? []).find((t) => t.id === exp38.json?.id)
    const minsLeft = (expRow?.expiresAt - Date.now()) / 60000
    ok("T38m minute-granularity expiry lands ~90m", minsLeft > 85 && minsLeft <= 90, String(minsLeft))
    // update can clear it
    const clr38 = await req(W1, "PATCH", `/api/admin/tokens/${exp38.json?.id}`, { token: CREATE_TOKEN, body: { expiresInHours: 0 } })
    ok("T38n expiry cleared via update", clr38.json?.token?.expiresAt === 0, JSON.stringify(clr38.json?.token))
    // scoped self cannot set its own expiry (self-life escalation)
    const scExp = await req(W1, "POST", "/api/token/update", { token: T38SCOPED, body: { expiresInHours: 999 } })
    ok("T38o scoped cannot extend own expiry", scExp.status === 403, JSON.stringify(scExp.json))
    // cleanup
    await req(W1, "DELETE", `/api/share/${SID38}`, { token: CREATE_TOKEN, body: { secret: SEC38 } })
    await req(W1, "DELETE", `/api/share/${c38b.json?.id}`, { token: CREATE_TOKEN, body: {} })
    await req(W1, "DELETE", `/api/admin/users/${U38}`, { token: CREATE_TOKEN, body: { mode: "delete" } })
    await req(W1, "DELETE", `/api/admin/users/${other38.json?.userId}`, { token: CREATE_TOKEN, body: { mode: "delete" } })
  }

  // T35 — B4 token config sets: named sets on one token; Class A applies
  // at create server-side (never transported); Class B fetch is safe
  {
    const u35 = await req(W1, "POST", "/api/admin/users", { token: CREATE_TOKEN, body: { label: "sets" } })
    const t35 = await req(W1, "POST", "/api/admin/tokens", { token: CREATE_TOKEN, body: { userId: u35.json?.userId } })
    const T35 = t35.json?.token
    // provision two sets: default (first) + "ci"
    const putSets = await req(W1, "PUT", "/api/token/sets", {
      token: T35,
      body: { sets: {
        default: { authLogin: "d", authPassword: "k", ttlDays: 11, modelLabel: "server-model" },
        ci: { ttlDays: 2, modelLabel: "ci-model", shareMode: "manual" },
      } },
    })
    ok("T35 sets provisioned", putSets.json?.ok === true && Object.keys(putSets.json?.sets ?? {}).length === 2, JSON.stringify(putSets.json))
    const raw = JSON.stringify(putSets.json ?? {})
    ok("T35a Class A never in any client response", !raw.includes("authLogin") && !raw.includes("authPassword") && !raw.includes("ttlDays"), raw.slice(0, 160))
    // GET view is Class-B-only too
    const getS = await req(W1, "GET", "/api/token/sets", { token: T35 })
    const graw = JSON.stringify(getS.json ?? {})
    ok("T35b GET view carries Class B only", getS.json?.sets?.ci?.modelLabel === "ci-model" && !graw.includes("authLogin"), graw.slice(0, 160))
    // create WITHOUT a set name: the default (first) set applies - gated,
    // ttl 11, without the client sending either
    const c35 = await req(W1, "POST", CREATE, { token: T35, body: { sessionID: "ses_t35a" } })
    ok("T35c default set applied at create (ttl 264h)", c35.json?.ok === true && c35.json?.ttlHours === 264, JSON.stringify(c35.json))
    ok("T35d default set gated the share", (await req(W1, "GET", `/api/share/${c35.json?.id}/data`)).status === 401)
    // create with set:"ci": ttl 2, NO gate
    const c35b = await req(W1, "POST", CREATE, { token: T35, body: { sessionID: "ses_t35b", set: "ci" } })
    ok("T35e named set applied (ttl 48h, ungated)", c35b.json?.ok === true && c35b.json?.ttlHours === 48, JSON.stringify(c35b.json))
    ok("T35f ci set has no gate", (await req(W1, "GET", `/api/share/${c35b.json?.id}/data`)).status === 200)
    // scoped token: reads its own sets, cannot PUT
    const sc35 = await req(W1, "POST", "/api/token", { token: T35, body: { kind: "scoped" } })
    const scGet = await req(W1, "GET", "/api/token/sets", { token: sc35.json?.token })
    ok("T35g scoped reads its sets", scGet.json?.ok === true && scGet.json?.sets?.default?.modelLabel === "server-model", JSON.stringify(scGet.json))
    const scPut = await req(W1, "PUT", "/api/token/sets", { token: sc35.json?.token, body: { sets: { x: { modelLabel: "evil" } } } })
    ok("T35h scoped cannot edit sets", scPut.status === 403, JSON.stringify(scPut.json))
    // admin PUT by id
    const admPut = await req(W1, "PUT", `/api/admin/tokens/${t35.json?.id}/sets`, { token: CREATE_TOKEN, body: { sets: { only: { ttlDays: 3 } } } })
    ok("T35i admin edits sets by id", admPut.json?.ok === true && Object.keys(admPut.json?.sets ?? {}).length === 0, JSON.stringify(admPut.json))
    await req(W1, "DELETE", `/api/share/${c35.json?.id}`, { token: CREATE_TOKEN, body: {} })
    await req(W1, "DELETE", `/api/share/${c35b.json?.id}`, { token: CREATE_TOKEN, body: {} })
  }

  // T20 — public mode worker: codeless onboarding is OFF by default, so
  // enrollment needs a code even on public; anonymous creates stay open.
  // Both public instances boot CONCURRENTLY (independent ports/state);
  // sequential boots put ~20s of wrangler cold-starts on the wave's
  // critical path for no ordering benefit.
  console.log(`[${SUITE}] starting public-mode workers…`)
  const [w2, w3] = await Promise.all([
    startBackend(suiteDir, { port: B2_PORT, configSuffix: "pub", name: "b2", vars: { AUTH_MODE: "public", SNAPSHOT_ENDPOINT: "1" }, authMode: "public" }),
    startBackend(suiteDir, { port: B3_PORT, configSuffix: "pub2", name: "b3", vars: { AUTH_MODE: "public", SNAPSHOT_ENDPOINT: "1", CODELESS_ONBOARDING: "1" }, authMode: "public" }),
  ])
  worker2 = w2
  worker3 = w3
  const W2 = worker2.url
  const h2 = await req(W2, "GET", "/health")
  ok("T20 health auth.mode=public", h2.json?.auth?.mode === "public")
  const noCode = await req(W2, "POST", "/api/enroll", { body: {} })
  ok("T20b codeless enrollment refused by default", noCode.status === 403 && /code required/.test(noCode.json?.error ?? ""), JSON.stringify(noCode.json))
  // code path still onboards on a public server
  const pubCode = await req(W2, "POST", "/api/admin/codes", { token: CREATE_TOKEN, body: { label: "pub", activations: 3 } })
  const pubEnroll = await req(W2, "POST", "/api/enroll", { body: { code: pubCode.json?.code } })
  ok("T20b2 code enrolls on public", pubEnroll.json?.ok === true && typeof pubEnroll.json?.token === "string", JSON.stringify(pubEnroll.json))
  ok("T20c anonymous ownerless create", (await req(W2, "POST", CREATE, { body: { sessionID: "ses_pubanon" } })).json?.ok === true)
  ok("T20d owned create with pub token", (await req(W2, "POST", CREATE, { token: pubEnroll.json?.token, body: { sessionID: "ses_pubuser" } })).json?.ok === true)

  // T20e — codeless onboarding explicitly enabled: enroll without a code
  // is allowed, on a separate instance (flag is per-deployment; booted
  // above in parallel)
  const W3 = worker3.url
  const clEnroll = await req(W3, "POST", "/api/enroll", { body: { label: "codeless-one" } })
  ok("T20e codeless onboarding when enabled", clEnroll.json?.ok === true && typeof clEnroll.json?.token === "string", JSON.stringify(clEnroll.json))
} catch (e) {
  failed++
  failures.push(`suite crashed: ${e?.stack || e}`)
  console.log(`CRASH ${e?.stack || e}`)
  const tail = worker1?.output?.() ?? ""
  if (tail) console.log(`--- wrangler(1) tail ---\n${tail.slice(-3000)}`)
} finally {
  try { worker1?.kill() } catch {}
  try { worker2?.kill() } catch {}
  try { worker3?.kill() } catch {}
  await waitFor(async () => false, "settle", 1500).catch(() => {})
  if (BACKEND === "wrangler") {
    killWranglerSuites(B1_PORT)
    killWranglerSuites(B2_PORT)
    killWranglerSuites(B3_PORT)
  } else {
    killPortOwners(B1_PORT)
    killPortOwners(B2_PORT)
    killPortOwners(B3_PORT)
  }
  try { rmSync(suiteDir, { recursive: true, force: true }) } catch {}
}

console.log(`\n[${SUITE}] ${passed} passed, ${failed} failed`)
if (failures.length) {
  console.log("failures:")
  for (const f of failures) console.log("  - " + f)
  process.exit(1)
}
