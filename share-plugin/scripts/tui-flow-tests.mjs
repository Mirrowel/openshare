// OpenShare TUI flow tests — headless end-to-end for the share/unshare
// logic (the real share-flow.ts code paths) against a real `opencode serve`
// instance with the real server plugin, the mock LLM, and a local worker.
//
// The terminal surface (palette commands, dialog rendering, sidebar slot)
// is exercised live by the user; this suite drives the SAME flows with a
// scripted mock host (auto-consent dialogs, captured toasts/clipboard).
//
//   F1 share (first run): consent gate -> confirmShare -> binding URL +
//      clipboard capture -> backfilled share data on the worker
//   F2 share again: copies the existing link (no new share)
//   F3 unshare: flag cleared + worker page deleted (404)
//   F4 config round-trip: saveConfig writes the sandbox config file with
//      $comment preserved; currentConfig reads it back

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  sleep,
  waitFor,
  httpGet,
  killPortOwners,
  killWranglerSuites,
  startMockLLM,
  startWorker,
  startBunServer,
  startServe,
  stopServe,
  CREATE_TOKEN,
  WORKER_URL,
  WORKER_PORT,
  SERVE_PORT,
  LLM_PORT,
  PROVIDER,
  bindingUrlOf,
} from "./suite-lib.mjs"

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const ROOT = here("../")
const distUrl = (name) => new URL(`../dist/${name}`, import.meta.url).href

const WATCHDOG_MS = 10 * 60 * 1000
const watchdog = setTimeout(() => {
  console.error("WATCHDOG: suite exceeded hard time limit — aborting")
  process.exit(124)
}, WATCHDOG_MS)

const failures = []
const t0 = Date.now()
const check = (label, ok, detail) => {
  const at = `[+${((Date.now() - t0) / 1000).toFixed(1)}s]`
  if (ok) console.log(`PASS ${label} ${at}`)
  else {
    console.log(`FAIL ${label}${detail ? `: ${detail}` : ""} ${at}`)
    failures.push(label)
  }
}

// a scripted ShareHostApi: dialogs auto-answer from a queue, toasts and
// clipboard writes are captured for assertions
function mockHost(client, { consent = true } = {}) {
  const state = {
    toasts: [],
    clipboard: [],
    kv: new Map(),
    dialogAnswers: [],
    promptAnswers: [],
    menuAnswers: [],
    menus: [],
    prompts: [],
    alerts: [],
    sizePickerAnswers: [],
  }
  const confirmAnswer = () => state.dialogAnswers.shift() ?? consent
  return {
    state,
    host: {
      client,
      kv: {
        get(key, fallback) {
          return state.kv.has(key) ? state.kv.get(key) : fallback
        },
        set(key, value) {
          state.kv.set(key, value)
        },
      },
      lifecycle: { onDispose() {} },
      theme: { current: {} },
      ui: {
        toast(input) {
          state.toasts.push(input)
        },
        dialog: {
          // scripted flows drive the Dialog* components directly; the
          // stack itself is a no-op in the mock
          replace() {},
          clear() {},
          setSize() {},
        },
        showBusy() {
          return () => {}
        },
        async showMenu(props) {
          state.menus.push(props)
          return state.menuAnswers.shift() ?? props.options[0]?.value
        },
        async showConfirm(props) {
          return confirmAnswer()
        },
        async showAlert(props) {
          state.alerts.push(props)
        },
        async showPrompt(props) {
          state.prompts.push(props)
          return state.promptAnswers.shift() ?? ""
        },
        async showSizePicker() {
          return state.sizePickerAnswers.shift()
        },
        DialogSelect(props) {
          props.onSelect(props.options[0])
        },
        DialogPrompt(props) {
          props.onConfirm("")
        },
        DialogConfirm(props) {
          if (confirmAnswer()) props.onConfirm()
          else props.onCancel?.()
        },
        DialogAlert(props) {
          props.onConfirm?.()
        },
      },
      keymap: {
        registerLayer() {
          return () => {}
        },
      },
      sessionInfo: () => undefined,
      currentSessionID: () => undefined,
      clipboard: {
        async write(text) {
          state.clipboard.push(text)
          return true
        },
      },
    },
  }
}

// v1-shaped client over the serve HTTP API
function httpClient(base) {
  const call = async (method, path, body) => {
    const res = await httpGet(`${base}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`)
    return { data: await res.json() }
  }
  return {
    session: {
      get: ({ path }) => call("GET", `/session/${path.id}`),
      update: ({ path, body }) => call("PATCH", `/session/${path.id}`, body),
    },
  }
}

const suiteDir = mkdtempSync(join(tmpdir(), "openshare-tuiflow-"))
console.log(`suite dir: ${suiteDir}`)

// the flows read config through the same precedence as production; env
// wins over the (unconfigured) real config file
process.env.OPENSHARE_WORKER_URL = WORKER_URL
process.env.OPENSHARE_CREATE_TOKEN = "suite-create-token"

let worker
let llm
try {
  llm = await startMockLLM()
  // configSuffix forces this suite onto its OWN worker even under matrix
  // reuse: F7/F8 call admin.purge(), which empties the WHOLE backend -
  // running that on the shared worker wipes other suites' shares out
  // from under them (the v2-mock in-wave flake)
  worker = await startWorker(suiteDir, { configSuffix: "tui" })
  console.log("worker ready")

  const sandbox = join(suiteDir, "tui")
  const projectDir = join(sandbox, "project")
  mkdirSync(projectDir, { recursive: true })
  // In-process flow calls (saveConfig default target = configHomePath)
  // must NEVER write the real settings home — redirect XDG for the whole
  // suite process, or a flow writes the user's own openshare.config.json
  // with sandbox values.
  const homeDir = join(sandbox, "xdghome")
  mkdirSync(join(homeDir, "opencode"), { recursive: true })
  process.env.XDG_CONFIG_HOME = homeDir
  // the engine's spool root for this process too: the dashboard reads the
  // sync-state files the engine writes next to it, and the suite must never
  // touch the user's own spool (the serve child gets the same path)
  process.env.OPENSHARE_SPOOL_DIR = join(sandbox, "spool")
  // TUI presence -> manual mode on the server
  writeFileSync(join(projectDir, "tui.json"), JSON.stringify({ plugin: [join(ROOT, "dist", "tui.js").replace(/\\/g, "/")] }))

  const flowEnv = {
    OPENSHARE_WORKER_URL: WORKER_URL,
    OPENSHARE_CREATE_TOKEN: "suite-create-token",
    OPENSHARE_DEBOUNCE_MS: "300",
  }
  const serve = await startServe({ name: "tuiflow", path: join(ROOT, "dist", "server.js") }, sandbox, projectDir, flowEnv)

  const flows = await import(distUrl("share-flow.js"))
  const settings = await import(distUrl("settings.js"))
  const client = httpClient(serve.base)

  try {
    // session + real prompt (idle by the time we share)
    const created = await httpGet(`${serve.base}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "tui flow" }),
    })
    const session = await created.json()
    const sid = session.id
    await httpGet(`${serve.base}/session/${sid}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: { providerID: PROVIDER.id, modelID: PROVIDER.model },
        parts: [{ type: "text", text: "tui flow prompt" }],
      }),
      timeoutMs: 60000,
    })

    const { host, state } = mockHost(client)

    // F1: consent is EXPLICIT every time (no remembered consent). Declining
    // must not create anything; consenting creates + copies the URL.
    {
      const declinedHost = mockHost(client, { consent: false })
      const declined = await flows.shareWithConsent(declinedHost.host, sid)
      check("F1: declined consent does not share", declined.ok === false && !declined.url, declined.message)
    }
    const shared = await flows.shareWithConsent(host, sid)
    check("F1: consented share succeeds", shared.ok === true && !!shared.url, shared.message)
    check("F1: URL copied to clipboard", state.clipboard.at(-1) === shared.url, `${state.clipboard.at(-1)} vs ${shared.url}`)

    const shareId = shared.url.split("/").pop()
    const body = await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      if (!r.ok) throw new Error(`${r.status}`)
      const parsed = await r.json()
      const hasContent = (parsed.data ?? []).some((i) => i.type === "message" && Array.isArray(i.data?.content) && i.data.content.length > 0)
      return parsed.status === "completed" && hasContent && (parsed.data ?? []).some((i) => i.type === "model") ? parsed : undefined
    }, "F1: share data backfilled")
    check("F1: worker carries the backfilled share", !!body)

    // F2: share again copies the link (already-shared short-circuits the
    // consent gate — nothing new is being published), no new share
    const again = await flows.shareWithConsent(host, sid)
    check("F2: second share copies existing link", again.ok === true && again.url === shared.url, again.message)
    const after = await httpGet(`${serve.base}/session/${sid}`)
    const bindingNow = (await after.json())?.metadata?.openshare
    check("F2: no duplicate share created", bindingUrlOf(bindingNow)?.split("/").pop() === shareId)

    // F12a: opts persistence NEVER publishes (D1). The TTL/read-auth
    // editors once routed through setShareFlag, which stamps enabled:true
    // - editing a preference on an unshared session published it with no
    // consent. On a live share the opts must land without touching
    // enabled or the share id.
    {
      const set = await flows.setShareOpts(client, sid, { ttlDays: 33 })
      check("F12a: setShareOpts ok", set === true)
      const rec = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      check("F12a: opts stored", rec?.opts?.ttlDays === 33, JSON.stringify(rec?.opts))
      check("F12a: enabled state untouched", rec?.enabled === true, JSON.stringify({ enabled: rec?.enabled }))
      check("F12a: no new share", bindingUrlOf(rec)?.split("/").pop() === shareId, bindingUrlOf(rec))
    }

    // F3: unshare deletes the page and clears the flag
    const unshared = await flows.runUnshareFlow(host, sid)
    check("F3: unshare flow reports deletion", unshared.ok === true, unshared.message)
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId}/data`)
      return r.status === 404 || r.status === 410
    }, "F3: worker page gone")
    check("F3: worker page deleted", true)
    const cleared = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata
    check("F3: flag cleared from metadata", !cleared?.openshare)

    // F12b: on an UNSHARED session, opts sit dormant - no enabled, no
    // share. This is the D1 consent-bypass lock: the editor saves the
    // preference and publishes nothing.
    {
      check("F12b: setShareOpts ok (unshared)", (await flows.setShareOpts(client, sid, { ttlDays: 21 })) === true)
      const rec = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      check("F12b: opts stored dormant", rec?.opts?.ttlDays === 21 && rec?.enabled !== true, JSON.stringify(rec))
      check("F12b: no binding url (nothing published)", bindingUrlOf(rec) === undefined, bindingUrlOf(rec))
    }

    // F13: read-auth editor enforces both-or-none (D2). A login without a
    // password rendered "protected" while the server never built a gate.
    {
      const h2 = mockHost(client)
      h2.state.menuAnswers.push("group:session", "session:auth", "__back", "action:exit")
      h2.state.promptAnswers.push("alice", "")
      await settings.settingsDialog(h2.host, sid)
      check("F13: half pair rejected with an explicit toast", h2.state.toasts.some((t) => /both a login and a password/i.test(t.message ?? "")), JSON.stringify(h2.state.toasts.map((t) => t.message)))
      const rec = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      check("F13: opts unchanged after rejection", rec?.opts?.authLogin === undefined && rec?.opts?.ttlDays === 21, JSON.stringify(rec?.opts))
      const h3 = mockHost(client)
      h3.state.menuAnswers.push("group:session", "session:auth", "__back", "action:exit")
      h3.state.promptAnswers.push("alice", "wonderland")
      await settings.settingsDialog(h3.host, sid)
      const rec2 = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      check("F13b: full pair saved", rec2?.opts?.authLogin === "alice" && rec2?.opts?.authPassword === "wonderland", JSON.stringify(rec2?.opts))
    }

    // F16: the share dashboard — one screen for per-share settings with
    // tier provenance. Rows: read auth, TTL, title, pause + link +
    // destinations + danger; title writes BOTH stores (config shares{}
    // authoritative + binding mirror) and PATCHes the live page; pause
    // flips the page write-gate and unpause reopens it.
    {
      const h16 = mockHost(client)
      // this block's own live share (consent), then the dashboard edits
      h16.state.dialogAnswers.push(true, true)
      const shared16 = await flows.shareWithConsent(h16.host, sid)
      check("F16: own share for the dashboard", shared16.ok === true && !!shared16.url, shared16.message)
      h16.state.menuAnswers.push("session:title", "session:paused", "__back", "action:exit")
      h16.state.promptAnswers.push("Renamed Dashboard Title")
      await settings.settingsDialog(h16.host, sid, "session")
      const dash = h16.state.menus.findLast((m) => /This session/.test(m.title))
      const rowValues = dash?.options.map((o) => o.value) ?? []
      check(
        "F16a: dashboard rows (settings + link + destinations + danger)",
        ["session:auth", "session:ttl", "session:title", "session:paused"].every((v) => rowValues.includes(v)) && rowValues.includes("session:unshare") && rowValues.includes("session:copy"),
        JSON.stringify(rowValues),
      )
      const rec16 = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      check("F16b: title set wrote the binding mirror", rec16?.opts?.title === "Renamed Dashboard Title", JSON.stringify(rec16?.opts))
      const homePath16 = join(homeDir, "opencode", "openshare.config.json")
      const cfg16 = JSON.parse(readFileSync(homePath16, "utf8"))
      check("F16c: title set wrote the config shares section (authoritative)", cfg16?.shares?.[sid]?.title === "Renamed Dashboard Title", JSON.stringify(cfg16?.shares?.[sid] ?? null))
      const shareId16 = shared16.url.split("/").pop()
      // the share inherits F13b's per-share gate (tier model end to end):
      // log in as the viewer, then read through the gate
      const login16 = await fetch(`${WORKER_URL}/api/share/${shareId16}/auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ login: "alice", password: "wonderland" }),
      })
      const cookie16 = (login16.headers.get("set-cookie") ?? "").split(";")[0]
      const raw16 = await (await fetch(`${WORKER_URL}/api/share/${shareId16}/data`, { headers: { cookie: cookie16 } })).text()
      const pg16 = JSON.parse(raw16)
      check("F16d: gated share inherited F13b's per-share gate", login16.status === 200 && !raw16.includes("authRequired"), `${login16.status}`)
      check("F16d: live page serves the custom title", pg16.title === "Renamed Dashboard Title", `raw=${raw16.slice(0, 140)}`)
      const gate16 = await fetch(`${WORKER_URL}/api/share/${shareId16}/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: shared16.secret ?? rec16?.servers?.[WORKER_URL]?.secret, status: "live", data: [] }),
      })
      check("F16e: pause gated the page (sync 423)", gate16.status === 423, `${gate16.status}`)
      const ungate16 = await fetch(`${WORKER_URL}/api/share/${shareId16}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: shared16.secret ?? rec16?.servers?.[WORKER_URL]?.secret, paused: false }),
      })
      const re16 = await fetch(`${WORKER_URL}/api/share/${shareId16}/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: shared16.secret ?? rec16?.servers?.[WORKER_URL]?.secret, status: "live", data: [] }),
      })
      check("F16f: unpause reopens writes", ungate16.ok && re16.status === 200, `${ungate16.status}/${re16.status}`)
      // restore: drop the title override both stores (later flows assert plain titles)
      const cfgMod16 = await import(distUrl("config.js"))
      cfgMod16.saveShareOverrides(sid, { title: undefined, paused: undefined })
      const opts16 = { ...(rec16?.opts ?? {}) }
      delete opts16.title
      delete opts16.paused
      await flows.setShareOpts(client, sid, opts16)
    }

    // F17: read-auth CLEAR must reach the server. A clear-only patch once
    // returned before the REST PATCH (the dashboard said "cleared", the
    // page stayed gated): setting a gate, then clearing it, must leave the
    // page anonymously readable and the dashboard row gate-free.
    {
      const h17 = mockHost(client)
      h17.state.dialogAnswers.push(true)
      const shared17 = await flows.shareWithConsent(h17.host, sid)
      check("F17: own share for the auth round-trip", shared17.ok === true && !!shared17.url, shared17.message)
      const shareId17 = shared17.url.split("/").pop()
      const secret17 = shared17.secret ?? null
      // set: dashboard auth row, alice/wonderland
      h17.state.menuAnswers.push("session:auth", "__back", "action:exit")
      h17.state.promptAnswers.push("alice17", "wonderland17")
      await settings.settingsDialog(h17.host, sid, "session")
      const gated = await waitFor(async () => {
        const r = await httpGet(`${WORKER_URL}/api/share/${shareId17}/data`)
        return r.status === 401 ? true : undefined
      }, "F17: gate applied after set")
      check("F17: set gated the page", gated === true)
      // reopen: the row shows the set override
      const h17b = mockHost(client)
      h17b.state.menuAnswers.push("__back", "action:exit")
      await settings.settingsDialog(h17b.host, sid, "session")
      const dash17 = h17b.state.menus.findLast((m) => /This session/.test(m.title))
      const authRow17 = dash17?.options.find((o) => o.value === "session:auth")
      check("F17a: row shows the set gate", /alice17/.test(authRow17?.description ?? ""), authRow17?.description ?? "")
      // clear: empty login, empty password
      const h17c = mockHost(client)
      h17c.state.menuAnswers.push("session:auth", "__back", "action:exit")
      h17c.state.promptAnswers.push("", "")
      await settings.settingsDialog(h17c.host, sid, "session")
      const rec17 = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      check("F17b: clear dropped the binding mirror", rec17?.opts?.authLogin === undefined, JSON.stringify(rec17?.opts))
      const home17 = join(homeDir, "opencode", "openshare.config.json")
      const cfg17 = JSON.parse(readFileSync(home17, "utf8"))
      check("F17c: clear dropped the config shares entry", !cfg17?.shares?.[sid]?.authLogin, JSON.stringify(cfg17?.shares?.[sid] ?? null))
      const ungated = await waitFor(async () => {
        const r = await httpGet(`${WORKER_URL}/api/share/${shareId17}/data`)
        return r.status === 200 ? true : undefined
      }, "F17d: server gate dropped after clear")
      check("F17d: server gate dropped (anonymous read 200)", ungated === true)
      // reopen: the row must NOT resolve a gate anymore
      const h17d = mockHost(client)
      h17d.state.menuAnswers.push("__back", "action:exit")
      await settings.settingsDialog(h17d.host, sid, "session")
      const dash17b = h17d.state.menus.findLast((m) => /This session/.test(m.title))
      const authRow17b = dash17b?.options.find((o) => o.value === "session:auth")
      check("F17e: row shows no gate after clear", /no gate/.test(authRow17b?.description ?? "") && !/alice17/.test(authRow17b?.description ?? ""), authRow17b?.description ?? "")
      void secret17
    }

    // F18: the dashboard reads the engine's published sync state (a local
    // file - no server request), shows the operator numbers only when the
    // server attached them to its acks, and the config group carries the
    // cadence keys. The hints row writes a boolean.
    {
      const { spoolDirFor } = await import(new URL("../dist/config.js", import.meta.url).href)
      const { currentConfig } = await import(new URL("../dist/share-flow.js", import.meta.url).href)
      // A session with a page and no share flag: the engine never shares
      // it, so nothing republishes over the state the dashboard reads (the
      // engine of a shared session writes its own state into the file)
      const made18 = await httpGet(`${serve.base}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "f18 dashboard" }),
      })
      const sid18 = (await made18.json()).id
      const page18 = `f18${"0".repeat(29)}`
      await httpGet(`${serve.base}/session/${sid18}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: { openshare: { servers: { [WORKER_URL]: { id: page18, secret: "f18-page-secret", url: `${WORKER_URL}/s/${page18}` } } } } }),
      })
      const file18 = join(spoolDirFor(currentConfig()), `${sid18}.sync-state.json`)
      check("F18a0: the dashboard's sync-state dir is the engine's (sandboxed) spool", file18.startsWith(sandbox), file18)
      mkdirSync(dirname(file18), { recursive: true })
      const srv18 = { url: WORKER_URL, status: "live", mode: "live", watched: true, viewers: 1, busy: true, working: 0, intervalMs: 10000, baseMs: 10000, lastFlushAt: Date.now() - 2000, queued: false, pending: 0, pace: 2.5, hintMs: 500, paused: false, quotaUntil: null, socket: "ws", error: null, frozen: false, rev: 5, gov: { rows: 1240, fair: 8000, n: 7, budget: 70000 } }
      const publish18 = (gov) => {
        const text = JSON.stringify({ v: 1, sessionID: sid18, status: "live", busy: true, at: Date.now(), servers: [{ ...srv18, gov }] })
        writeFileSync(file18, text)
        return text
      }
      publish18(srv18.gov)
      const h18 = mockHost(client)
      h18.state.menuAnswers.push("__back", "action:exit")
      await settings.settingsDialog(h18.host, sid18, "session")
      const dash18 = h18.state.menus.findLast((m) => /This session/.test(m.title))
      const syncRow18 = dash18?.options.find((o) => o.value === "__sync")
      check("F18a: the dashboard carries the Sync row", !!syncRow18, JSON.stringify(dash18?.options.map((o) => o.value)))
      check("F18b: the Sync row reads watched, the interval and the stretch", syncRow18?.description === "watched · 1 viewer · up to date · every 10s · stretched ×2.5", syncRow18?.description)
      const govRow18 = dash18?.options.find((o) => o.value === "__gov")
      check("F18c: operator numbers on the state show the budget row with a help page", /1,240 \/ 8,000 rows today · 7 active · pace ×2\.5/.test(govRow18?.description ?? "") && /## Server write budget/.test(govRow18?.help ?? ""), `${govRow18?.description} | ${(govRow18?.help ?? "").slice(0, 40)}`)
      check("F18d: the Sync help page explains watched/unwatched", /Watched \(a viewer has the page open\): every \d+s/.test(syncRow18?.help ?? "") && /Unwatched: every 4m/.test(syncRow18?.help ?? ""), (syncRow18?.help ?? "").slice(0, 80))
      publish18(null)
      const h18b = mockHost(client)
      h18b.state.menuAnswers.push("__back", "action:exit")
      await settings.settingsDialog(h18b.host, sid18, "session")
      const dash18b = h18b.state.menus.findLast((m) => /This session/.test(m.title))
      check("F18e: without operator numbers there is no budget row", !dash18b?.options.some((o) => o.value === "__gov") && !!dash18b?.options.find((o) => o.value === "__sync"), JSON.stringify({ rows: dash18b?.options.map((o) => o.value), file: readFileSync(file18, "utf8").slice(0, 240) }))
      const h18c = mockHost(client)
      h18c.state.menuAnswers.push("group:config", "key:syncMode", "turn", "key:hints", "false", "__back", "__back", "action:exit")
      await settings.settingsDialog(h18c.host)
      const cfgMenu18 = h18c.state.menus.findLast((m) => m.options.some((o) => o.value === "key:shareMode"))
      const keyValues18 = cfgMenu18?.options.map((o) => o.value) ?? []
      check("F18f: the config group carries the cadence keys", ["key:syncMode", "key:debounceMs", "key:unwatchedDebounceMs", "key:hints", "key:hintMs"].every((v) => keyValues18.includes(v)), JSON.stringify(keyValues18))
      const cfgPath18 = join(homeDir, "opencode", "openshare.config.json")
      const cfg18 = JSON.parse(readFileSync(cfgPath18, "utf8"))
      check("F18g: sync mode and hints persist as their own types", cfg18.syncMode === "turn" && cfg18.hints === false, JSON.stringify({ syncMode: cfg18.syncMode, hints: cfg18.hints }))
      // the live serve re-reads its config: leave the cadence as the suite expects it
      writeFileSync(cfgPath18, JSON.stringify({ ...cfg18, syncMode: "live", hints: true }, null, 2) + "\n")
      rmSync(file18, { force: true })
    }

    // F14: leave-as-is keeps control (D4). The snapshot path once dropped
    // id/secret - the page could never be deleted or re-shared from the
    // TUI again. Now the entry keeps both under an optedOut marker, a
    // fully opted-out session re-asks consent, and re-share re-attaches
    // the SAME page.
    {
      // F17 cleared the inherited gate; set one explicitly so share #2 is
      // gated on create (the gate applying at create is itself D1/D3
      // coverage)
      await flows.setShareOpts(client, sid, { authLogin: "alice", authPassword: "wonderland" })
      const reshared = await flows.shareWithConsent(host, sid)
      check("F14: re-share after unshare works", reshared.ok === true && !!reshared.url, reshared.message)
      const shareId2 = reshared.url.split("/").pop()
      await waitFor(async () => {
        const r = await httpGet(`${WORKER_URL}/api/share/${shareId2}/data`)
        if (r.status === 404) throw new Error("not there yet")
        return r.status === 401 ? true : undefined
      }, "F14: share #2 live and gated")
      const h4 = mockHost(client)
      h4.state.menuAnswers.push("group:session", "session:unshare", "leave", "__back", "action:exit")
      await settings.settingsDialog(h4.host, sid)
      const rec = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      const entry = Object.values(rec?.servers ?? {})[0]
      check("F14a: snapshot keeps id+secret+optedOut", entry?.id === shareId2 && typeof entry?.secret === "string" && entry?.optedOut === true, JSON.stringify(entry))
      const bindings = await flows.readBindings(client, sid)
      check("F14b: TUI still sees the snapshot (deletable later)", bindings.length === 1 && bindings[0].optedOut === true, JSON.stringify(bindings))
      const declinedSnap = await flows.shareWithConsent(mockHost(client, { consent: false }).host, sid)
      check("F14c: opted-out session re-asks consent (decline = nothing)", declinedSnap.ok === false && !declinedSnap.url, declinedSnap.message)
      const again2 = await flows.shareWithConsent(host, sid)
      check("F14d: re-share after snapshot succeeds", again2.ok === true && !!again2.url, again2.message)
      const rec2 = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
      const entry2 = Object.values(rec2?.servers ?? {})[0]
      check("F14e: same page re-attached, marker cleared", again2.url.endsWith(shareId2) && entry2?.optedOut !== true, `${again2.url} entry=${JSON.stringify(entry2)}`)
    }

    // F4: config round-trip in a sandbox base dir ($comment preserved).
    // env is set for the flows, so assert on a non-env key (ttlHours).
    // The legacy days-shaped key converts x24 at load (Wave 3).
    const cfgDir = join(sandbox, "cfg")
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, "openshare.config.json"), JSON.stringify({ $comment: "keep me", ttlDays: 42 }, null, 2))
    const cfg = flows.currentConfig(cfgDir)
    check("F4: currentConfig reads sandbox file (legacy days -> hours)", cfg.ttlHours === 42 * 24 && cfg.ttlDays === undefined, `ttlHours=${cfg.ttlHours} ttlDays=${cfg.ttlDays}`)
    const saved = flows.saveConfig({ ...cfg, workerUrl: "https://new.example", createToken: "tok" }, join(cfgDir, "openshare.config.json"), cfgDir)
    check("F4: saveConfig writes", !!saved?.path && existsSync(saved.path))
    const raw = JSON.parse(readFileSync(saved.path, "utf8"))
    check("F4: $comment preserved", raw.$comment === "keep me")
    check("F4: values written", raw.workerUrl === "https://new.example" && raw.createToken === "tok")

    // F5: write-target rules: default is ALWAYS the
    // global settings home — never the first existing file in the read
    // chain (the adjacent template must not absorb TUI edits) — and an
    // explicit target is honored. XDG_CONFIG_HOME is suite-redirected
    // (see setup), so configHomePath() is the sandbox home.
    const expectedHome = join(homeDir, "opencode", "openshare.config.json")
    const byDefault = flows.saveConfig({ ...cfg, ttlHours: 168 }, undefined, cfgDir)
    check("F5: default target is the global home", byDefault?.path === expectedHome, `got ${byDefault?.path}`)
    check("F5: adjacent template NOT written", !readFileSync(join(cfgDir, "openshare.config.json"), "utf8").includes('"ttlHours": 168'))
    const explicitPath = join(cfgDir, "chosen.config.json")
    writeFileSync(explicitPath, "{}")
    const byExplicit = flows.saveConfig({ ...cfg, ttlHours: 216 }, explicitPath, cfgDir)
    check("F5: explicit target honored", byExplicit?.path === explicitPath && JSON.parse(readFileSync(explicitPath, "utf8")).ttlHours === 216)
    const candidates = (await import(distUrl("config.js"))).writeCandidates(cfgDir)
    check("F5: writeCandidates lists global + existing adjacent only", candidates[0].path === expectedHome && candidates.some((c) => c.path === join(cfgDir, "openshare.config.json")) && !candidates.some((c) => c.path === explicitPath), candidates.map((c) => c.path).join(" | "))

    // F5b: TUI-presence detection accepts every documented spec form.
    // The docs once shipped the /tui subpath while detection matched only
    // the bare name — presence silently failed and all-mode kept
    // auto-sharing while the user believed they were in manual mode
    // (review-caught 2026-10-20). Lock every form: bare, @version,
    // subpath, @version+subpath — and a lookalike stays negative.
    const isOpenShareSpec = (await import(distUrl("config.js"))).isOpenShareSpec
    const specs = [
      ["@mirrowel/opencode-openshare", true],
      ["@mirrowel/opencode-openshare@0.1.0", true],
      ["@mirrowel/opencode-openshare/tui", true],
      ["@mirrowel/opencode-openshare@0.1.0/tui", true],
      ["file:///C:/dir/share-plugin", true],
      ["@mirrowel/opencode-openshare-fork", false],
      ["@other/openshare", false],
    ]
    for (const [spec, expected] of specs) {
      check(`F5b: presence detection ${expected ? "accepts" : "rejects"} ${spec}`, isOpenShareSpec(spec) === expected)
    }

    // F6: connect flow — the /share first-run path against the real
    // worker: prompt URL, probe (private), prompt code, enroll, persist
    // token as the active server; rotate afterwards revokes the old token
    const codeRes = await httpGet(`${WORKER_URL}/api/admin/codes`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${CREATE_TOKEN}` },
      body: JSON.stringify({ label: "tuiflow", activations: 1 }),
    })
    const CODE = (await codeRes.json()).code
    state.promptAnswers.push(WORKER_URL, CODE)
    const connected = await settings.connectServerFlow(host)
    check("F6: connect flow enrolls", connected.ok === true && !!connected.url, connected.message)
    const homeCfg = JSON.parse(readFileSync(expectedHome, "utf8"))
    const savedTok = homeCfg.servers?.[WORKER_URL]?.token
    check("F6: token persisted as active server", typeof savedTok === "string" && savedTok.startsWith("osk_") && homeCfg.servers?.[WORKER_URL]?.active === true, JSON.stringify(homeCfg.servers ?? null))
    const usersNow = await (await httpGet(`${WORKER_URL}/api/admin/users`, { headers: { authorization: `Bearer ${CREATE_TOKEN}` } })).json()
    check("F6: enrollment visible on the worker", (usersNow.users ?? []).some((u) => u.label === "tuiflow-1"), JSON.stringify(usersNow.users?.map((u) => u.label)))
    const entries = flows.serverEntries()
    check("F6: serverEntries lists it active", entries.some((s) => s.url === WORKER_URL && s.active))
    const rotated = await flows.rotateAtServer(WORKER_URL, savedTok)
    check("F6: rotate issues a new token", rotated.ok === true && rotated.token?.startsWith("osk_") && rotated.token !== savedTok, JSON.stringify(rotated))
    // persist the rotated token like the real serverMenu rotate handler;
    // otherwise the engine's credential stays the now-REVOKED token and
    // every later create is refused
    flows.saveServerEntry(WORKER_URL, { token: rotated.token })
    const oldMe = await httpGet(`${WORKER_URL}/api/me`, { headers: { authorization: `Bearer ${savedTok}` } })
    const newMe = await httpGet(`${WORKER_URL}/api/me`, { headers: { authorization: `Bearer ${rotated.token}` } })
    check("F6: old token revoked, new valid", oldMe.status === 401 && newMe.status === 200, `${oldMe.status}/${newMe.status}`)

    // F7: admin console — legacy createToken resolves as the admin
    // credential; the underlying admin surface round-trips end to end.
    // Server info must render the policy FORMATTED (no raw JSON blob) and
    // explain what "private" auth needs.
    state.menuAnswers.push(WORKER_URL, "info", "__back", "__back")
    await settings.adminConsole(host)
    check("F7: admin console walks (legacy root token, info, back)", true)
    const infoAlert = state.alerts.find((a) => a.title === "Server info")
    check("F7: server info formats policy lines", !!infoAlert && /turnGraceMs: \d/.test(infoAlert.message) && !infoAlert.message.includes('{"mode"'), infoAlert?.message.slice(0, 120))
    check("F7: server info explains private auth", !!infoAlert && infoAlert.message.includes("private — joining needs an access code"), infoAlert?.message.slice(0, 200))
    const admin = flows.adminClient(WORKER_URL, CREATE_TOKEN)
    const made = await admin.createUser("adminmade")
    check("F7: admin creates user", made.ok === true && !!made.data?.userId, JSON.stringify(made))
    const minted = await admin.mintToken(made.data.userId, "console-mint")
    check("F7: admin mints token", minted.ok === true && minted.data?.token?.startsWith("osk_"))
    const mintMe = await httpGet(`${WORKER_URL}/api/me`, { headers: { authorization: `Bearer ${minted.data.token}` } })
    check("F7: minted token is live", mintMe.status === 200)
    const ownedRes = await httpGet(`${WORKER_URL}/api/share/00`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${minted.data.token}` },
      body: JSON.stringify({ sessionID: "ses_adminflow" }),
    })
    const ownedShare = await ownedRes.json()
    check("F7: minted token creates owned share", ownedShare.ok === true)
    const froze = await admin.freeze(made.data.userId)
    check("F7: freeze reports share count", froze.ok === true && froze.data?.shares === 1, JSON.stringify(froze))
    const frozenSync = await httpGet(`${WORKER_URL}/api/share/${ownedShare.id}/sync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: ownedShare.secret, data: [{ type: "message", data: { id: "m_frozen", role: "user" } }] }),
    })
    check("F7: frozen user cannot sync", frozenSync.status === 403 && (await frozenSync.json())?.error === "frozen")
    const adminCode = await admin.createCode("console-invite", 1)
    check("F7: admin creates invite code", adminCode.ok === true && adminCode.data?.code?.startsWith("osc_"))
    const invited = await flows.enrollAtServer(WORKER_URL, adminCode.data.code)
    check("F7: invite code enrolls a user", invited.ok === true && !!invited.token, JSON.stringify(invited))
    const gone = await admin.deleteUser(made.data.userId, "delete")
    check("F7: user delete removes shares", gone.ok === true && gone.data?.shares === 1, JSON.stringify(gone))
    const purged = await admin.purge()
    const sharesAfterPurge = (await admin.shares()).data?.shares ?? []
    check("F7: purge leaves the server empty", purged.ok === true && sharesAfterPurge.length === 0, JSON.stringify(purged))

    // F15: connect flow on a PUBLIC server asks ONCE (onboard or stay
    // anonymous); anonymous saves the declined flag with no token
    const PUB_PORT = 8961
    const pubSrv = await startBunServer(suiteDir, { port: PUB_PORT, name: "tuiflow-pub", authMode: "public", vars: { AUTH_MODE: "public" } })
    const PUB_URL = pubSrv.url
    // menu -> "Stay anonymous"
    const hostA = mockHost()
    hostA.state.promptAnswers.push(PUB_URL)
    hostA.state.menuAnswers.push("anon")
    const connectedA = await settings.connectServerFlow(hostA.host)
    check("F15: anonymous connect ok", connectedA.ok === true && /anonymously/.test(connectedA.message), connectedA.message)
    const pubA = flows.serverEntries().find((sv) => sv.url === PUB_URL)
    check("F15: anonymous entry saved (flag, active, no token)", pubA?.active === true && pubA?.entry?.anonymous === true && !pubA?.entry?.token, JSON.stringify(pubA?.entry ?? null))
    // onboard on the same public server (codeless off): menu -> onboard ->
    // codeless enroll refused -> code prompt -> enroll with the code
    const codeA = await (await httpGet(`${PUB_URL}/api/admin/codes`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + CREATE_TOKEN },
      body: JSON.stringify({ label: "pubcode", activations: 2 }),
    })).json()
    const hostB = mockHost()
    hostB.state.promptAnswers.push(PUB_URL, codeA.code)
    hostB.state.menuAnswers.push("onboard")
    const connectedB = await settings.connectServerFlow(hostB.host)
    check("F15b: onboard via code connects", connectedB.ok === true && /as "/.test(connectedB.message), connectedB.message)
    const pubB = flows.serverEntries().find((sv) => sv.url === PUB_URL)
    check("F15b: token saved, anonymous flag cleared", pubB?.entry?.token?.startsWith("osk_") && pubB?.entry?.anonymous !== true, JSON.stringify(pubB?.entry ?? null))
    flows.saveServerEntry(PUB_URL, { active: undefined, token: undefined, anonymous: undefined, code: undefined })
    try { pubSrv.kill() } catch {}
    killPortOwners(PUB_PORT)

    // F8: gone detection — a binding whose page died server-side (purge /
    // TTL / delete) is auto-cleared when /share opens, with a
    // "Share is gone" modal; the probe is credential-free (/data 404 before
    // the read-auth gate). shareWithConsent itself does NOT probe liveness
    // (the /share command's gone sweep owns that) - clear the stale
    // binding the way the sweep does, then a consented re-share creates
    // the fresh page.
    await flows.clearShareFlag(client, sid)
    // drop the inherited read-auth override so F8's plain reads work —
    // BOTH stores: the config shares{} section is authoritative over the
    // binding mirror, so clearing the mirror alone would re-resolve gated
    const cfgMod = await import(distUrl("config.js"))
    cfgMod.saveShareOverrides(sid, { authLogin: undefined, authPassword: undefined })
    await flows.setShareOpts(client, sid, { ttlDays: 21 })
    const reshard = await flows.shareWithConsent(host, sid)
    check("F8: re-share after purge creates a fresh page", reshard.ok === true && !!reshard.url, reshard.message)
    const shareId2 = reshard.url.split("/").pop()
    await waitFor(async () => {
      const r = await httpGet(`${WORKER_URL}/api/share/${shareId2}/data`)
      if (!r.ok) throw new Error(`${r.status}`)
      return (await r.json()).status === "completed" ? true : undefined
    }, "F8: fresh share completed")
    check("F8: verifyShare says live before the purge", (await flows.verifyShare(WORKER_URL, shareId2)) === "live")
    await admin.purge()
    check("F8: verifyShare says gone after the purge", (await flows.verifyShare(WORKER_URL, shareId2)) === "gone")
    const commands = await import(distUrl("commands.js"))
    const shareCommand = commands.buildShareCommand(host, () => sid)
    state.menuAnswers.push("close")
    await shareCommand.run({})
    const goneMenu = state.menus.at(-1)
    check("F8: gone modal shown", goneMenu?.title === "Share is gone", goneMenu?.title ?? "(no menu)")
    const metaAfter = (await (await httpGet(`${serve.base}/session/${sid}`)).json())?.metadata?.openshare
    check("F8: gone binding entry auto-cleared", !(metaAfter?.servers ?? {})[WORKER_URL], JSON.stringify(metaAfter?.servers ?? null))

    // F9: interface prefs — one combined "Menu size…" row (the config-studio
    // picker is facade-driven; the mock scripts its result). Root lists
    // GROUPS only; every group row carries [i] help.
    state.sizePickerAnswers.push({ width: "xlarge", heightPercent: 66 })
    state.menuAnswers.push("group:interface", "ui:size", "__back", "action:exit")
    await settings.settingsDialog(host)
    check("F9: size picker persisted both dims in kv", state.kv.get("openshare.ui-width") === "xlarge" && state.kv.get("openshare.ui-height-percent") === 66, JSON.stringify([...state.kv]))
    const rootMenu = state.menus.findLast((m) => /^OpenShare v.* · settings$/.test(m.title))
    check("F9: root is compact groups only", !!rootMenu && rootMenu.options.length <= 9 && !rootMenu.options.some((o) => o.value.startsWith("key:")), JSON.stringify(rootMenu?.options.map((o) => o.value)))
    check("F9: no separate connection group", !rootMenu?.options.some((o) => o.value === "group:connection"))
    // no-session root: This session only appears with a session context
    check("F9: group rows carry [i] help", rootMenu?.options.filter((o) => o.value.startsWith("group:")).length === 3 && rootMenu?.options.filter((o) => o.value.startsWith("group:")).every((o) => typeof o.help === "string" && o.help.length > 40), JSON.stringify(rootMenu?.options.map((o) => [o.value, !!o.help])))
    const interfaceMenu = state.menus.findLast((m) => m.title === "OpenShare — Interface")
    check("F9: interface group is the single size row", !!interfaceMenu && interfaceMenu.options.filter((o) => o.value === "ui:size").length === 1, JSON.stringify(interfaceMenu?.options.map((o) => o.value)))

    // F10: root-token holder adopts a user identity — the "admin can't be
    // a user" fix. Craft the legacy-synthesis state (token === root), then
    // Servers → server → "Get a user token" (label prompt, prefilled) →
    // minted osk_ saved as token, root stays in adminToken.
    flows.saveServerEntry(WORKER_URL, { token: CREATE_TOKEN, adminToken: CREATE_TOKEN, active: true })
    state.menuAnswers.push("group:servers", `server:${WORKER_URL}`, "adopt", "__back", "__back", "action:exit")
    state.promptAnswers.push("boss")
    await settings.settingsDialog(host)
    const adoptCfg = JSON.parse(readFileSync(expectedHome, "utf8"))
    const adopted = adoptCfg.servers?.[WORKER_URL]
    check("F10: user token adopted (osk_, not root)", typeof adopted?.token === "string" && adopted.token.startsWith("osk_") && adopted.token !== CREATE_TOKEN, JSON.stringify(adopted ?? null))
    check("F10: root stays as adminToken", adopted?.adminToken === CREATE_TOKEN)
    const adoptPrompt = state.prompts.find((p) => p.title.includes("user label"))
    check("F10: label prompt prefilled with admin-<host>", !!adoptPrompt && /admin-/.test(String(adoptPrompt.value)), JSON.stringify(adoptPrompt?.value))
    const serverMenuShown = state.menus.filter((m) => m.title === "Share server")
    check("F10: root holder sees Get a user token", serverMenuShown.some((m) => m.options.some((o) => o.value === "adopt")), JSON.stringify(serverMenuShown.at(-1)?.options.map((o) => o.value)))

    // F11: fixed-vocabulary settings edit via SELECTION, not typing:
    // shareMode → auto/all/manual menu; saved through Save & exit.
    const homeBefore = existsSync(expectedHome) ? JSON.parse(readFileSync(expectedHome, "utf8")) : {}
    delete homeBefore.shareMode
    writeFileSync(expectedHome, JSON.stringify(homeBefore, null, 2))
    state.menuAnswers.push("group:config", "key:shareMode", "manual", "__back", "__back", "action:exit")
    await settings.settingsDialog(host)
    const modeCfg = JSON.parse(readFileSync(expectedHome, "utf8"))
    check("F11: share mode set via selection", modeCfg.shareMode === "manual", JSON.stringify(modeCfg.shareMode))
    const modeMenu = state.menus.findLast((m) => m.title === "Share mode")
    check("F11: selection menu offers auto/all/manual", !!modeMenu && ["auto", "all", "manual"].every((v) => modeMenu.options.some((o) => o.value === v)), JSON.stringify(modeMenu?.options.map((o) => o.value)))
  } finally {
    await stopServe(serve);
  }
} catch (error) {
  console.error("SUITE ERROR:", error.message)
  failures.push(`suite-error: ${error.message}`)
} finally {
  try {
    worker?.kill()
  } catch {}
  try {
    llm?.close()
  } catch {}
  if (!worker?.reused) killWranglerSuites() // own worker (purge isolation): always sweep; reused: never
  killPortOwners(SERVE_PORT)
  killPortOwners(LLM_PORT)
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s) — suite FAILED`)
  console.error(`suite dir kept for inspection: ${suiteDir}`)
  clearTimeout(watchdog)
  process.exit(1)
}
console.log("\nall checks passed")
rmSync(suiteDir, { recursive: true, force: true })
clearTimeout(watchdog)
process.exit(0)
