// Shared machinery for the Open(code)Share plugin suites. See
// regression-tests.mjs / manual-tests.mjs for the actual scenarios.
//
// Everything here is timeout-guarded: fetches abort after 8s (unless
// overridden), spawned processes are killed as trees synchronously, stale
// port owners are swept before binds, and callers own a global watchdog.

import { spawn, execSync, execFileSync, spawnSync } from "node:child_process"
import { createServer } from "node:http"
import net from "node:net"
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, cpSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const ROOT = here("../") // share-plugin/

// Ports are env-parameterized so the matrix driver can run independent
// suites in PARALLEL (wave wall-clock = slowest suite, not the sum).
const WORKER_PORT = Number(process.env.OPENSHARE_WORKER_PORT) > 0 ? Number(process.env.OPENSHARE_WORKER_PORT) : 8789
const LLM_PORT = Number(process.env.OPENSHARE_LLM_PORT) > 0 ? Number(process.env.OPENSHARE_LLM_PORT) : 8791
const SERVE_PORT = Number(process.env.OPENSHARE_SERVE_PORT) > 0 ? Number(process.env.OPENSHARE_SERVE_PORT) : 8793
const WORKER_URL = `http://127.0.0.1:${WORKER_PORT}`
const CREATE_TOKEN = "suite-create-token"
const TIMEOUT_MS = 120000
const PROVIDER = { id: "mock", model: "mock-1" }

function dirname(p) {
  return p.replace(/[\\/][^\\/]+[\\/]?$/, "") || "."
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Copy a directory's CONTENTS into dst (dst is created). Node's cpSync is
 * single-threaded and a fresh opencode config home is a 3,668-file tree:
 * 5-8s per serve on Windows, where file creation dominates. robocopy's
 * threaded copy does it in ~1.2s; POSIX cp is fast enough as it is. */
function copyTree(src, dst) {
  const copy = process.platform === "win32"
    ? spawnSync("robocopy", [src, dst, "/E", "/MT:16", "/R:1", "/W:1", "/NFL", "/NDL", "/NJH", "/NP", "/NC"], { encoding: "utf8", timeout: 120000 })
    : spawnSync("cp", ["-a", src, dst], { encoding: "utf8", timeout: 120000 })
  // robocopy exits 1 when it copied files; anything below 8 is a success
  if (copy.status !== null && (process.platform === "win32" ? copy.status < 8 : copy.status === 0)) return
  throw new Error(`copy failed (exit ${copy.status}): ${String(copy.stderr || copy.stdout).slice(-400)}`)
}

/** Boot-phase timings on stderr (OPENSHARE_SUITE_TIMING=1): where a
 * suite's wall clock goes. */
const mark = (label, t0) => {
  if (process.env.OPENSHARE_SUITE_TIMING) console.error(`[timing] ${label} ${Math.round(performance.now() - t0)}ms`)
}

const httpGet = async (url, init = {}) => {
  // 30s default: a fresh sandbox's first request spins the instance,
  // including provider-npm resolution, and 8s aborts mid-init
  const method = String(init.method ?? "GET").toUpperCase()
  // a shared worker under full-matrix load resets connections now and
  // then (DO isolate recycling). A GET is idempotent, so one retry turns
  // that transient into a slower request instead of a dead suite; a
  // write is never retried (the reset may have landed after it applied)
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30000) })
    } catch (error) {
      const transient = error?.cause?.code === "ECONNRESET" || error?.cause?.code === "ECONNREFUSED"
      if (method !== "GET" || !transient || attempt >= 2) throw error
      await sleep(500 * (attempt + 1))
    }
  }
}

/** Fast TCP probe (~1ms) — the gate for every sweep below. The unconditional
 * PowerShell sweeps cost 1-3s per spawn and ran on every serve/worker start
 * and stop; with ~40 processes per matrix run that was minutes of pure
 * overhead (live-measured 2026-10-20: matrix 700s, target <=120s). */
const isPortOpen = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" })
    socket.setTimeout(400)
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
    socket.once("timeout", () => {
      socket.destroy()
      resolve(false)
    })
  })

/** PIDs listening on the port: one `netstat` read (~100ms). The
 * Get-NetTCPConnection cmdlet costs ~2s per call and every Bun boot and
 * every sweep paid it. */
function listeningPids(port) {
  if (process.platform !== "win32") return []
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] })
    const pids = new Set()
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line)
      if (m && Number(m[1]) === port && m[2] !== "0") pids.add(m[2])
    }
    return [...pids]
  } catch {
    return []
  }
}

function killPortOwners(port) {
  for (const pid of listeningPids(port)) {
    try {
      execSync(`taskkill /PID ${pid} /T /F`, { shell: true, timeout: 10000, stdio: "ignore" })
    } catch {}
  }
}

/** Sweep only when the port is actually occupied. */
async function sweepPortIfOccupied(port) {
  if (!(await isPortOpen(port))) return
  killWranglerSuites(port)
  killPortOwners(port)
}

/** Kills leftover suite wrangler supervisors. A survived supervisor
 * respawns workerd children on the port forever; killing the listener
 * alone never ends it (empirically: probe run left PID behind, every
 * later suite dead-listened). Matches the wrangler cli process by
 * command line. The CIM query costs ~1.2s, so it runs only when
 * something listens on the port. */
function killWranglerSuites(port = WORKER_PORT) {
  if (process.platform !== "win32") return
  if (!listeningPids(port).length) return
  try {
    const out = execSync(
      `(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*wrangler*dev*--port ${port}*" } | Select-Object -ExpandProperty ProcessId) -join ','`,
      { shell: "powershell", timeout: 15000 },
    )
      .toString()
      .trim()
    for (const pid of out.split(",").filter(Boolean)) {
      try {
        execSync(`taskkill /PID ${pid} /T /F`, { shell: true, timeout: 15000, stdio: "ignore" })
      } catch {}
    }
  } catch {}
  killPortOwners(port)
}

async function waitFor(fn, label, timeout = TIMEOUT_MS) {
  const start = Date.now()
  let lastError
  while (Date.now() - start < timeout) {
    try {
      const value = await fn()
      if (value !== undefined && value !== null && value !== false) return value
    } catch (error) {
      lastError = error
    }
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}${lastError ? ` (last: ${lastError.message})` : ""}`)
}

function spawnTree(cmd, args, opts = {}) {
  const child = spawn(cmd, args, {
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  })
  const kill = () => {
    if (child.exitCode !== null) return
    try {
      if (process.platform === "win32") {
        execSync(`taskkill /PID ${child.pid} /T /F`, { shell: true, timeout: 15000, stdio: "ignore" })
        child.kill()
      } else child.kill("SIGKILL")
    } catch {
      try {
        child.kill()
      } catch {}
    }
  }
  return { child, kill }
}

// --- mock OpenAI-compatible LLM ----------------------------------------------

// Behavior markers embedded in the prompt text:
//   "RETRY_ONCE" -> the FIRST completion request containing the marker
//                   answers 429 (with retry-after) once, then streams
//                   normally — exercises opencode's real retry path
//   "FAIL_HARD"  -> every request containing the marker answers 500 —
//                   the run dies, exercising session.error -> share error
const retryOnce = new Set()

function startMockLLM() {
  const server = createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data: [{ id: PROVIDER.model, object: "model", owned_by: "suite" }] }))
      return
    }
    if (req.url === "/v1/chat/completions") {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        let marker = ""
        try {
          const text = JSON.stringify(JSON.parse(body))
          if (text.includes("RETRY_ONCE")) marker = "RETRY_ONCE"
          if (text.includes("FAIL_HARD")) marker = "FAIL_HARD"
          if (text.includes("SLOW_TURN")) marker = "SLOW_TURN"
          if (text.includes("STREAM_TURN")) marker = "STREAM_TURN"
        } catch {}
        if (marker === "FAIL_HARD") {
          // 400, NOT 500: opencode retries 5xx with its own backoff
          // (2+4+8+16+32s — the S10 probe burned 73s waiting it out);
          // a 4xx is non-retryable, the prompt fails fast with
          // finish:"error" — the exact terminal-failure path under test
          res.writeHead(400, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: { message: "suite: hard failure injected" } }))
          return
        }
        if (marker === "RETRY_ONCE" && retryOnce.size === 0) {
          // exactly one injected 429 ever: the first marked request
          retryOnce.add(marker)
          res.writeHead(429, { "content-type": "application/json", "retry-after": "1" })
          res.end(JSON.stringify({ error: { message: "suite: rate limited (injected)" } }))
          return
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
        const chunk = (delta, finish = null) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-suite",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model: PROVIDER.model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`
        res.write(chunk({ role: "assistant", content: "" }))
        if (marker === "SLOW_TURN") {
          // mid-stream stall: the turn stays OPEN long enough for the
          // scenario to queue a second prompt behind it (S13)
          setTimeout(() => {
            res.write(chunk({ content: "suite reply: slow turn complete" }))
            res.write(chunk({}, "stop"))
            res.write("data: [DONE]\n\n")
            res.end()
          }, 2500)
          return
        }
        if (marker === "STREAM_TURN") {
          // a steady run of small chunks (~4s): the turn keeps producing
          // part deltas between any two persists (S18 live hints)
          let i = 0
          const t = setInterval(() => {
            i++
            res.write(chunk({ content: i === 6 ? "key AKIAABCDEFGHIJKLMNOP " : `chunk${i} ` }))
            if (i === 16) {
              clearInterval(t)
              res.write(chunk({}, "stop"))
              res.write("data: [DONE]\n\n")
              res.end()
            }
          }, 250)
          // the client hung up mid-stream: stop writing to a dead socket
          res.on("close", () => clearInterval(t))
          return
        }
        res.write(chunk({ content: "suite reply: parity check complete" }))
        res.write(chunk({}, "stop"))
        res.write("data: [DONE]\n\n")
        res.end()
      })
      return
    }
    res.writeHead(404)
    res.end("not found")
  })
  return new Promise((resolve) => server.listen(LLM_PORT, "127.0.0.1", () => resolve(server)))
}

// --- wrangler dev ---------------------------------------------------------------

/** A tiny viewer-shaped stub both backends serve in suites: the snapshot
 * endpoint inlines whatever script/css index.html references, so the stub
 * must actually reference one of each for snapshot tests to be meaningful
 * (both the [assets] binding and VIEWER_DIR serve from the dir root, so the
 * files live in an assets/ subfolder exactly like the real dist).
 * Written only when a file's content differs: wrangler dev watches the
 * assets dir, and a rewrite (even of identical bytes) reloads the worker
 * under the sockets a running suite already holds, which go silent. */
const STUB_INDEX =
  '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8" />\n  <title>openshare suite stub</title>\n  <link rel="stylesheet" href="/assets/stub.css">\n  <script type="module" crossorigin src="/assets/stub.js"></script>\n</head>\n<body>\n  <div id="root"></div>\n</body>\n</html>\n'
function writeViewerStub(dir) {
  mkdirSync(join(dir, "assets"), { recursive: true })
  for (const [file, content] of [
    [join(dir, "index.html"), STUB_INDEX],
    [join(dir, "assets", "stub.css"), "body{margin:0}\n"],
    [join(dir, "assets", "stub.js"), "console.log('stub viewer')\n"],
  ]) {
    if (existsSync(file) && readFileSync(file, "utf8") === content) continue
    writeFileSync(file, content)
  }
  return dir
}

async function startWorker(suiteDir, opts = {}) {
  const port = Number(opts.port) > 0 ? Number(opts.port) : WORKER_PORT
  const url = `http://127.0.0.1:${port}`
  // Matrix-driver reuse: the share-tolerant suites (regression/manual/
  // tui-flow/v2/fanout) all use the default-port, no-suffix worker; one
  // long-lived worker serves the whole run instead of ~5 spawns (~7s each).
  if (process.env.OPENSHARE_TEST_WORKER_URL && !opts.vars && !opts.configSuffix && port === WORKER_PORT) {
    const reused = process.env.OPENSHARE_TEST_WORKER_URL
    await waitFor(async () => {
      try {
        return (await httpGet(`${reused}/health`)).ok
      } catch {
        return false
      }
    }, `reused worker ${reused} /health`, 90000)
    return { kill: () => {}, output: () => "(reused matrix worker)", url: reused, port, reused: true }
  }
  const extraVars = Object.entries(opts.vars ?? {}).flatMap(([k, v]) => ["--var", `${k}:${v}`])
  const attempt = async () => {
    await sweepPortIfOccupied(port) // leftover supervisors respawn workerd forever; sweep when occupied
    const assetsDir = writeViewerStub(join(suiteDir, "assets"))
    const configPath = join(suiteDir, opts.configSuffix ? `wrangler.suite.${opts.configSuffix}.toml` : "wrangler.suite.toml")
    const original = readFileSync(join(dirname(ROOT), "share-worker", "wrangler.toml"), "utf8")
    // `opts.main` runs another entry point (the migration suite boots the
    // previous layout's worker against the same persisted state)
    const main = (opts.main ? opts.main : join(dirname(ROOT), "share-worker", "worker.js")).replace(/\\/g, "/")
    const config = original
      .replace('name = "openshare-worker"', 'name = "openshare-worker-suite"')
      .replace('main = "worker.js"', `main = ${JSON.stringify(main)}`)
      .replace(/directory = "\.\.\/share-viewer\/dist"/, `directory = ${JSON.stringify(assetsDir.replace(/\\/g, "/"))}`)
    writeFileSync(configPath, config)

    // the installed wrangler, run directly: `npx wrangler` re-resolves the
    // package on every boot (measured 7.5s for a --version, 2.6s run directly)
    const wranglerJs = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js")
    const direct = existsSync(wranglerJs)
    const tBoot = performance.now()
    const { child, kill } = spawnTree(
      direct ? process.execPath : "npx",
      [
        ...(direct ? [wranglerJs] : ["wrangler"]),
        "dev",
        "--config",
        configPath,
        "--port",
        String(port),
        "--ip",
        "127.0.0.1",
        // isolated local state: two suite workers (e.g. private + public
        // auth modes) sharing the default .wrangler/state are literally the
        // same store, so KV + DOs collide across ports (the "public" worker
        // answers with the private one's users)
        "--persist-to",
        join(suiteDir, `wrangler-state-${opts.configSuffix ?? "main"}`),
        "--var",
        `CREATE_TOKEN:${CREATE_TOKEN}`,
        // suite-tuned server policy: TURN mode forced (wrangler dev runs
        // on workerd, so auto would resolve persistent — the suites
        // simulate the VPS deployment shape), fast turn lifecycle +
        // finalize for S11/S12, low debounce floor so the suites' 300ms
        // cadence survives the server clamp
        "--var",
        "SOCKET_POLICY:turn",
        "--var",
        "TURN_GRACE_MS:1200",
        "--var",
        "FINALIZE_AFTER_MS:2400",
        "--var",
        "DEBOUNCE_MIN_MS:100",
        ...extraVars,
      ],
      { cwd: join(dirname(ROOT), "share-worker"), ...(direct ? { shell: false } : {}) },
    )
    let output = ""
    child.stdout.on("data", (d) => (output += d))
    child.stderr.on("data", (d) => (output += d))
    let childGone = false
    child.on("exit", () => (childGone = true))
    const fail = async (error) => {
      kill()
      await sleep(1500)
      killPortOwners(port)
      return new Error(`${error.message}\n--- wrangler output ---\n${output.slice(-4000)}`)
    }
    try {
      // fail FAST on bind errors and dead children: polling /health for
      // the full window on a wrangler that already exited doubles every
      // boot failure (startWorker retries once on the same port). The
      // window itself stays generous - cold CI runners spend ~60s+
      // bundling before the first /health answer.
      const deadline = Date.now() + 180000
      for (;;) {
        if (/Address already in use/.test(output)) throw new Error(`wrangler dev could not bind 127.0.0.1:${port}`)
        if (childGone) throw new Error(`wrangler dev exited before /health answered`)
        try {
          if ((await httpGet(`${url}/health`)).ok) break
        } catch {}
        if (Date.now() > deadline) throw new Error("timeout waiting for wrangler dev /health")
        await sleep(200)
      }
      mark(`worker boot ${port}${direct ? "" : " (npx)"}`, tBoot)
    } catch (error) {
      // workerd children sometimes survive the tree-kill and re-bind the
      // port late; one full sweep + fresh retry resolves it
      throw await fail(error)
    }
    return { kill, output: () => output, url, port }
  }

  try {
    return await attempt()
  } catch (error) {
    // the same-port retry exists for orphaned-workerd cleanup (a crashed
    // child leaves the port swept by killPortOwners, and the fresh boot
    // succeeds). A HEALTH-POLL TIMEOUT means the child is still alive and
    // hung - retrying the same port would only collide with it and
    // surface as a misleading bind error.
    if (/timeout waiting for wrangler dev \/health/.test(String(error.message))) throw error
    return await attempt()
  }
}

/** The portable Bun backend (../share-server/server.ts) — used by the
 * parity suites: the SAME protocol tests run against both backends.
 * Fresh SQLite file per start; port swept first like every spawn. */
async function startBunServer(suiteDir, opts = {}) {
  const port = Number(opts.port) > 0 ? Number(opts.port) : 8795
  const url = `http://127.0.0.1:${port}`
  killPortOwners(port)
  const db = join(suiteDir, `bun-${opts.name ?? port}.db`)
  // keepDb: a restart that must SURVIVE (remote-outage scenarios) skips
  // the wipe; default wipes so every scenario starts from empty state
  if (!opts.keepDb) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        rmSync(db + suffix, { force: true })
      } catch {}
    }
  }
  const { child, kill } = spawnTree(
    "bun",
    // relative script path: the repo path contains a space and
    // shell-spawn concatenation would split it (bun "C:\…\OC Plugins\…")
    ["server.ts"],
    {
      cwd: join(dirname(ROOT), "share-server"),
      env: {
        ...process.env,
        PORT: String(port),
        CREATE_TOKEN: opts.createToken ?? CREATE_TOKEN,
        OPENSHARE_DB: db,
        AUTH_MODE: opts.authMode ?? "private",
        // serve the suite stub like the wrangler workers do: without this
        // the bun server falls back to ../share-viewer/dist, silently
        // coupling suite results to whatever the developer last built
        VIEWER_DIR: writeViewerStub(join(suiteDir, "assets")),
        ...(opts.vars ?? {}),
      },
    },
  )
  let output = ""
  child.stdout.on("data", (d) => (output += d))
  child.stderr.on("data", (d) => (output += d))
  try {
    await waitFor(async () => {
      try {
        return (await httpGet(`${url}/health`)).ok
      } catch {
        return false
      }
    }, "bun server /health", 30000)
  } catch (error) {
    kill()
    killPortOwners(port)
    throw new Error(`bun server failed: ${error.message}\n--- output ---\n${output.slice(-3000)}`)
  }
  return { kill, output: () => output, url, port }
}

/** Resolves when nothing listens on the port (or after timeout). */
async function waitForPortFree(port, timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (!(await isPortOpen(port))) return true
    await sleep(100)
  }
  return false
}

/** Resolves when the port can actually be BOUND again. Listener-based
 * checks miss TIME_WAIT sockets: Windows keeps them after a kill, and a
 * spawned `opencode serve --port N` then silently bumps to N+1 instead of
 * failing — which orphans every subsequent probe on N. A real bind probe
 * is the only reliable signal. */
let startServeSeq = 0
// XDG_CONFIG_HOME/opencode/node_modules on first instance init — a fresh
// sandbox pays a full npm install (~70s live-measured after the 1.18.31
// update). The first serve warms it once; every later serve copies the
// warmed tree in.
let warmedConfigOpencode = process.env.OPENSHARE_WARMED_CONFIG && existsSync(join(process.env.OPENSHARE_WARMED_CONFIG, "node_modules")) ? process.env.OPENSHARE_WARMED_CONFIG : null
function portBindable(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once("error", () => resolve(false))
    srv.once("listening", () => srv.close(() => resolve(true)))
    srv.listen(port, "127.0.0.1")
  })
}
async function waitForPortBindable(port, timeoutMs = 30000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await portBindable(port)) return true
    await sleep(100)
  }
  return false
}

// --- opencode serve --------------------------------------------------------------

function opencodeConfig(variant, sandbox, extra = {}) {
  const pluginEntry = variant.options ? [variant.path.replace(/\\/g, "/"), variant.options] : variant.path.replace(/\\/g, "/")
  return JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      ...(variant.pluginless ? {} : { plugin: [pluginEntry] }),
      provider: {
        mock: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: `http://127.0.0.1:${LLM_PORT}/v1`, apiKey: "mock" },
          models: { [PROVIDER.model]: { name: "Mock 1" } },
        },
      },
      model: `${PROVIDER.id}/${PROVIDER.model}`,
      ...extra,
    },
    null,
    2,
  )
}

function openShareEnv(sandbox, extra = {}) {
  return {
    ...process.env,
    OPENSHARE_WORKER_URL: WORKER_URL,
    OPENSHARE_CREATE_TOKEN: CREATE_TOKEN,
    OPENSHARE_URL_FILE: join(sandbox, "share-url.txt"),
    OPENSHARE_SPOOL_DIR: join(sandbox, "spool"),
    OPENSHARE_DEBOUNCE_MS: "300",
    // fast completed debounce for the suites (S10 overrides this to test
    // the debounce semantics at a realistic delay)
    OPENSHARE_COMPLETED_DELAY_MS: "300",
    ...extra,
  }
}

async function startServe(variant, sandbox, projectDir, extraEnv = {}, servePort = SERVE_PORT) {
  await sweepPortIfOccupied(servePort)
  const configPath = join(sandbox, "opencode.json")
  writeFileSync(configPath, opencodeConfig(variant, sandbox))
  // hermetic, in three dimensions (all three are required — learned the
  // hard way: XDG_CONFIG_HOME alone still lands test sessions in the
  // machine-wide session DB at the data root, flooding the user's TUI
  // browser with sessions whose dead project configs load zombie plugins):
  //  - XDG_CONFIG_HOME: opencode MERGES the global config's plugins with
  //    OPENCODE_CONFIG — keeps the machine's registrations out
  //  - XDG_DATA_HOME: v1.18 keeps ALL sessions in one SQLite at the data
  //    root — keeps test sessions in the disposable sandbox
  //  - XDG_STATE_HOME: per-serve unique dir. The state home carries the
  //    instance lock (locks/<hash>.lock with heartbeat): a sequentially
  //    restarted serve sees the KILLED predecessor's stale lock as live
  //    and silently binds port+1 — every probe on the pinned port then
  //    times out. Unique state dirs sidestep the stale-lock bump; the
  //    port is additionally bind-probed before each spawn.
  const serveSeq = ++startServeSeq
  const tServe = performance.now()
  mkdirSync(join(sandbox, "xdg"), { recursive: true })
  mkdirSync(join(sandbox, "xdg-data"), { recursive: true })
  if (warmedConfigOpencode) {
    // ONLY the install tree: the warm tree may belong to a DIFFERENT
    // sandbox (concurrent chains in one process), and copying its whole
    // config home would clobber this sandbox's persisted plugin settings.
    // The tree itself is LINKED, not copied: it is one package every serve
    // installs identically (3,668 files; fifteen copies per matrix run
    // was ~800 MB of file creation). The manifest and lockfile ride along
    // (when absent): without them opencode's first request re-resolves the
    // whole tree (~7s) instead of seeing the install already satisfied.
    const home = join(sandbox, "xdg", "opencode")
    const tree = join(home, "node_modules")
    mkdirSync(home, { recursive: true })
    try {
      symlinkSync(join(warmedConfigOpencode, "node_modules"), tree, process.platform === "win32" ? "junction" : "dir")
      mark(`serve ${servePort}: tree linked`, tServe)
    } catch {
      // the link exists already (a later serve in this sandbox) or the
      // platform refused it: a copy is always correct
      try {
        copyTree(join(warmedConfigOpencode, "node_modules"), tree)
      } catch {
        cpSync(join(warmedConfigOpencode, "node_modules"), tree, { recursive: true })
      }
      mark(`serve ${servePort}: provider tree copy`, tServe)
    }
    for (const file of ["package.json", "package-lock.json"]) {
      const from = join(warmedConfigOpencode, file)
      if (existsSync(from) && !existsSync(join(home, file))) cpSync(from, join(home, file))
    }
  }
  const stateDir = join(sandbox, `xdg-state-${serveSeq}`)
  mkdirSync(stateDir, { recursive: true })
  if (!(await waitForPortBindable(servePort, 30000))) {
    throw new Error(`[${variant.name}] port ${servePort} not bindable before spawn`)
  }
  mark(`serve ${servePort}: bindable`, tServe)

  const { child, kill } = spawnTree("opencode", ["serve", "--port", String(servePort), "--hostname", "127.0.0.1"], {
    cwd: projectDir,
    // opencode is a real binary (c:\tools\opencode.exe, /usr/bin on CI):
    // a direct spawn skips the cmd.exe hop of a shell spawn
    shell: false,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(sandbox, "xdg"),
      XDG_DATA_HOME: join(sandbox, "xdg-data"),
      XDG_STATE_HOME: stateDir,
      OPENCODE_CONFIG: configPath,
      ...openShareEnv(sandbox),
      ...extraEnv,
    },
  })
  let output = ""
  child.stdout.on("data", (d) => (output += d))
  child.stderr.on("data", (d) => (output += d))
  const base = `http://127.0.0.1:${servePort}`
  await waitFor(async () => {
    try {
      // /health (NOT /config): 1.18.31 requires the workspace routing
      // query on /config, and bare /config stops answering ok after an
      // opencode auto-update (every serve spawn then "times out" while the
      // server is up and fine)
      return (await httpGet(`${base}/health`)).ok
    } catch {
      return false
    }
  }, `[${variant.name}] opencode serve`, 60000).catch(async (error) => {
    kill()
    killPortOwners(servePort)
    await waitForPortFree(servePort)
    throw new Error(`[${variant.name}] serve failed: ${error.message}\n--- serve output ---\n${output.slice(-4000)}`)
  })
  mark(`serve ${servePort}: health`, tServe)
  // warm-up: the FIRST request spins the instance (provider npm install
  // into the fresh config home, ~70s on 1.18.31) — pay it here with a
  // long budget so the tests' normal timeouts stay tight. GET (list):
  // triggers init WITHOUT creating a session the plugin would share
  await httpGet(`${base}/session`, { timeoutMs: 150000 }).catch(() => {})
  mark(`serve ${servePort}: warm`, tServe)
  if (!warmedConfigOpencode) {
    const warmed = join(sandbox, "xdg", "opencode")
    if (existsSync(join(warmed, "node_modules"))) warmedConfigOpencode = warmed
  }
  return { base, kill, output: () => output, configPath, port: servePort }
}

/** Kills a serve instance and waits for the port to actually free (a
 * half-dead predecessor races its successor's session events). */
async function stopServe(serve) {
  const port = serve.port ?? SERVE_PORT
  serve.kill()
  const start = Date.now()
  while (Date.now() - start < 30000) {
    if (!(await isPortOpen(port))) break
    await sleep(100)
  }
  if (await isPortOpen(port)) await sweepPortIfOccupied(port)
}

// --- share data normalization ------------------------------------------------------

function normalizeItem(item, sandboxRoot) {
  const clone = JSON.parse(JSON.stringify(item))
  const strip = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    delete value.time
    if (value.metadata) {
      delete value.metadata.openshare
      // a message that carried ONLY the plugin's request stamp is otherwise
      // left with an empty `metadata` the unstamped variant never had
      if (Object.keys(value.metadata).length === 0) delete value.metadata
    }
    if ("slug" in value) delete value.slug // random word pair per session
    if ("path" in value && typeof value.path === "string") delete value.path // relative sandbox path per variant
    for (const key of Object.keys(value)) {
      if (typeof value[key] === "object") strip(value[key])
    }
  }
  strip(clone)
  // request-capture items: `id` is a content hash (the system prompt embeds
  // the per-variant sandbox path), `created` a clock reading. The prompt
  // text and the tool list themselves still compare.
  if (clone.type === "system_prompt" || clone.type === "tools") {
    delete clone.data.id
    delete clone.data.created
  }
  if (sandboxRoot) {
    const forms = [sandboxRoot, sandboxRoot.replace(/\\/g, "/")]
    const neutralize = (v) => {
      if (typeof v === "string") {
        let out = v
        for (const form of forms) out = out.split(form).join("<sandbox>")
        return out
      }
      if (!v || typeof v !== "object") return v
      if (Array.isArray(v)) return v.map(neutralize)
      const out = {}
      for (const [key, entry] of Object.entries(v)) out[key] = neutralize(entry)
      return out
    }
    return neutralize(clone)
  }
  return clone
}

// run-generated ids (ses_/msg_/prt_ + timestamp) differ per run —
// canonicalize them (lexicographic sort within prefix = chronological) so
// structurally identical shares compare equal
const ID_PATTERN = /^(ses|msg|prt)_[A-Za-z0-9]+$/

function canonicalizeIds(value) {
  const found = new Set()
  const collect = (v) => {
    if (typeof v === "string") {
      if (ID_PATTERN.test(v)) found.add(v)
      return
    }
    if (!v || typeof v !== "object") return
    for (const entry of Array.isArray(v) ? v : Object.values(v)) collect(entry)
  }
  collect(value)
  const byPrefix = { ses: [], msg: [], prt: [] }
  for (const id of found) byPrefix[id.slice(0, 3)].push(id)
  const map = new Map()
  for (const prefix of ["ses", "msg", "prt"]) {
    byPrefix[prefix].sort()
    byPrefix[prefix].forEach((id, index) => map.set(id, `${prefix.toUpperCase()}_${index + 1}`))
  }
  const apply = (v) => {
    if (typeof v === "string") return map.get(v) ?? v
    if (!v || typeof v !== "object") return v
    if (Array.isArray(v)) return v.map(apply)
    const out = {}
    for (const [key, entry] of Object.entries(v)) out[key] = apply(entry)
    return out
  }
  return apply(value)
}

function normalizeShare(body, sandboxRoot) {
  const items = (body.data ?? []).map((i) => canonicalizeIds(normalizeItem(i, sandboxRoot)))
  items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return { status: body.status, items }
}

function diffSummary(a, b) {
  if (a === b) return ""
  const pa = JSON.parse(a)
  const pb = JSON.parse(b)
  const diffs = []
  if (pa.status !== pb.status) diffs.push(`status ${pa.status} != ${pb.status}`)
  const la = pa.items.map((i) => JSON.stringify(i))
  const lb = pb.items.map((i) => JSON.stringify(i))
  for (const item of la) if (!lb.includes(item)) diffs.push(`only in A: ${item.slice(0, 160)}`)
  for (const item of lb) if (!la.includes(item)) diffs.push(`only in B: ${item.slice(0, 160)}`)
  return diffs.slice(0, 5).join(" | ")
}

/** True when an item's data carries the session BINDING (server map, write
 *  secret) under metadata.openshare - the leak the suites guard against.
 *  The request stamp the plugin writes on assistant messages
 *  (`metadata.openshare.req`) shares the namespace and is not a binding. */
export function carriesBinding(item) {
  const value = item?.data?.metadata?.openshare
  return !!value && typeof value === "object" && ["servers", "secret", "url", "enabled", "rev", "collided"].some((k) => k in value)
}

/** Primary share URL from a raw metadata.openshare record — v2 map
 * ({v:2, servers:{url:{...,url}}}) or legacy flat ({url}). Suites use this
 * so both binding generations assert identically. */
export function bindingUrlOf(raw) {
  if (!raw || typeof raw !== "object") return undefined
  if (raw.servers && typeof raw.servers === "object") {
    for (const e of Object.values(raw.servers)) {
      if (e && typeof e.url === "string" && e.url) return e.url
    }
    return undefined
  }
  return typeof raw.url === "string" && raw.url ? raw.url : undefined
}

export {
  sleep,
  waitFor,
  spawnTree,
  copyTree,
  httpGet,
  killPortOwners,
  killWranglerSuites,
  waitForPortFree,
  startMockLLM,
  startWorker,
  startBunServer,
  startServe,
  stopServe,
  normalizeItem,
  canonicalizeIds,
  normalizeShare,
  diffSummary,
  dirname,
  WORKER_PORT,
  LLM_PORT,
  SERVE_PORT,
  WORKER_URL,
  CREATE_TOKEN,
  PROVIDER,
}
