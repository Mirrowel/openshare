// Matrix driver — fast by construction:
//  - ONE long-lived wrangler worker shared by the reuse-eligible suites
//    (regression / manual / tui-flow / v2) via OPENSHARE_TEST_WORKER_URL
//  - suites run in two PARALLEL waves with disjoint port ranges (suite-lib
//    reads OPENSHARE_*_PORT), so wall-clock = slowest suite, not the sum
//  - auth + enroll + fanout keep their own workers (they assert global
//    user/token counts or need two isolated backends) on their own ports
import { mkdtempSync, mkdirSync, readdirSync, existsSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn, execFileSync } from "node:child_process"
import { performance } from "node:perf_hooks"

// Port bases 20 apart; within a suite: worker(+0), serve(+4), llm(+6),
// second worker (+10) — all derived from the suite-lib constants.
const suite = (name, base, reuse, extraEnv = {}) => ({
  name,
  reuse,
  env: {
    OPENSHARE_WORKER_PORT: String(base),
    OPENSHARE_SERVE_PORT: String(base + 4),
    OPENSHARE_LLM_PORT: String(base + 6),
    ...extraEnv,
  },
})

const SHARED = 8789 // the shared matrix worker's port
const manualShard = (shard, base) => suite(`manual-${shard}`, base, true, { OPENSHARE_MANUAL_SHARD: shard })
const enrollShard = (shard, base) => suite(`enroll-${shard}`, base, false, { OPENSHARE_ENROLL_SHARD: shard })
// Every suite in ONE wave: each owns a disjoint port block, so the wall
// clock is the slowest single suite instead of the sum of two halves.
// big-tests keeps its OWN worker on its own ports (3000-item syncs would
// monopolize the shared isolate and stall the reuse suites' handshakes).
const ALL = [
  manualShard("core", 8970),
  manualShard("allmode", 8930),
  manualShard("engine1", 8950),
  manualShard("engine2", 9010),
  // its own shard: one engine behind a stalling proxy, timed in seconds
  suite("manual-engine3", 9090, true, { OPENSHARE_MANUAL_SHARD: "engine3", OPENSHARE_STALL_PROXY_PORT: "9098" }),
  enrollShard("a", 8810),
  enrollShard("b", 9030),
  enrollShard("public", 9070),
  suite("fanout-tests", 8830, false),
  suite("auth-tests", 8850, false),
  suite("regression-tests", 9110, true),
  // NOT reuse: this suite purges the whole backend, so it runs on its
  // own worker (the matrix reuse env would otherwise point it - and its
  // port sweep - at the shared 8789 instance, killing it for everyone)
  suite("tui-flow-tests", 8890, false),
  suite("v2-mock-tests", 8910, true),
  suite("big-tests", 8990, false),
  // no worker of its own: the message-index unit checks plus one Bun
  // server on the block's base port
  suite("index-tests", 9130, false),
  // the paged read protocol on the worker (Bun in the fast and quick
  // tiers): it seeds ~2 MB, so it keeps its own backend
  suite("paging-tests", 9150, false),
  // no ports at all: the pure in-process blocks
  suite("unit-tests", 9170, false),
  // the content-row store against an in-memory storage with rollback
  suite("store-tests", 9171, false),
  // two wrangler boots (the previous layout's worker, then the current
  // one) against one persisted state: the full tier only
  suite("migration-tests", 9172, false),
]

// Tiers. `fast` is the dev loop (`npm test`): everything that needs a
// backend rides the Bun server (boots in ~2s, no workerd) and the one
// real-host smoke is manual-core. `quick` is the CI gate: fast plus the
// three-variant parity and the TUI flows, backends split Bun/wrangler.
// `serve` is the rest of the real-host coverage, on demand. No argument
// is the full matrix on wrangler, the production runtime.
const TIERS = {
  fast: ["unit-tests", "store-tests", "index-tests", "paging-tests", "auth-tests", "v2-mock-tests", "manual-core"],
  quick: ["unit-tests", "store-tests", "manual-core", "manual-engine3", "regression-tests", "tui-flow-tests", "v2-mock-tests", "auth-tests", "index-tests", "paging-tests"],
  serve: ["manual-allmode", "manual-engine1", "manual-engine2", "manual-engine3", "fanout-tests", "tui-flow-tests", "regression-tests", "enroll-a", "enroll-b", "enroll-public"],
}
const args = process.argv.slice(2)
const tier = args.length === 1 && TIERS[args[0]] ? args[0] : null
// explicit names = a curated one-wave run; no args = the full matrix
const requested = tier ? TIERS[tier] : args.length ? args : ALL.map((s) => s.name)
//
// Backend per tier: `fast` runs every backend on the Bun server; `quick`
// swaps auth and paging to Bun and keeps the shared wrangler worker; the
// full matrix is all wrangler - the production runtime - so workerd/KV/DO
// parity is checked before every push.
const BUN_EVERYWHERE = tier === "fast" || process.env.OPENSHARE_MATRIX_BACKEND === "bun"
// suites inherit the marker: a check that depends on the runtime (the
// worker's write governor has no Bun counterpart) branches on it
if (BUN_EVERYWHERE) process.env.OPENSHARE_MATRIX_BACKEND = "bun"
const QUICK_ENV = {
  "auth-tests": { OPENSHARE_BACKEND: "bun" },
  "paging-tests": { OPENSHARE_BACKEND: "bun" },
}
const active = [ALL.filter((s) => requested.includes(s.name)).map((s) => ({ ...s, env: { ...s.env, ...(QUICK_ENV[s.name] ?? {}) } }))]
const needsShared = active.some((w) => w.some((s) => s.reuse))

// CI runners can hold arbitrary localhost ports (the first hosted-runner
// run met a service on 8789 and the shared worker died on EADDRINUSE).
// Probe the planned block and slide the WHOLE scheme until it is free -
// every port reaches the suites through env, so one offset covers all.
const portFree = (port) =>
  new Promise((resolveFree) => {
    const probe = net.createServer()
    probe.once("error", () => resolveFree(false))
    probe.once("listening", () => probe.close(() => resolveFree(true)))
    probe.listen(port, "127.0.0.1")
  })
const plannedPorts = (offset) =>
  active.flat().flatMap((s) => [Number(s.env.OPENSHARE_WORKER_PORT), Number(s.env.OPENSHARE_SERVE_PORT), Number(s.env.OPENSHARE_LLM_PORT), Number(s.env.OPENSHARE_STALL_PROXY_PORT)]).filter((p) => p > 0).concat(SHARED).map((p) => p + offset)
let offset = 0
while (!(await Promise.all(plannedPorts(offset).map(portFree))).every(Boolean) && offset < 2000) offset += 400
if (offset) {
  console.log(`[matrix] planned port block busy; sliding everything by ${offset}`)
  for (const w of active) for (const s of w) {
    s.env.OPENSHARE_WORKER_PORT = String(Number(s.env.OPENSHARE_WORKER_PORT) + offset)
    s.env.OPENSHARE_SERVE_PORT = String(Number(s.env.OPENSHARE_SERVE_PORT) + offset)
    s.env.OPENSHARE_LLM_PORT = String(Number(s.env.OPENSHARE_LLM_PORT) + offset)
    if (Number(s.env.OPENSHARE_STALL_PROXY_PORT) > 0) s.env.OPENSHARE_STALL_PROXY_PORT = String(Number(s.env.OPENSHARE_STALL_PROXY_PORT) + offset)
  }
}
const sharedPort = SHARED + offset

const lib = await import("./suite-lib.mjs")
const sandbox = mkdtempSync(join(tmpdir(), "openshare-matrix-"))
let worker = null
const t0 = performance.now()

const runSuite = (s) =>
  new Promise((resolve) => {
    const start = performance.now()
    const file = s.name.startsWith("manual-") ? "manual-tests" : s.name.startsWith("enroll-") ? "enroll-tests" : s.name
    const child = spawn(process.execPath, [join("scripts", `${file}.mjs`)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...s.env },
    })
    child.stdout.on("data", (d) => process.stdout.write(`[${s.name}] ${d}`))
    child.stderr.on("data", (d) => process.stderr.write(`[${s.name}] ${d}`))
    child.on("close", (code) => {
      const seconds = ((performance.now() - start) / 1000).toFixed(1)
      console.log(`[matrix] ${s.name} ${code === 0 ? "ok" : "FAILED"} (${seconds}s)`)
      // a suite on the shared worker fails with the worker's own account of
      // the run: a reload there silences every socket the wave holds, and
      // wrangler reloads on any write in the assets directory
      if (code !== 0 && s.reuse && worker) {
        // page reads are the suites' polling; everything else is the account
        const lines = String(worker.output?.() ?? "")
          .split("\n")
          .filter((l) => l.trim() && !/GET \/api\/share\/[0-9a-f]+\/data 200 OK/.test(l))
        console.log(`[matrix] shared worker, last ${Math.min(lines.length, 60)} lines:\n${lines.slice(-60).join("\n")}`)
      }
      resolve({ name: s.name, seconds, code })
    })
  })

try {
  // Provider-config pre-warm: opencode installs the config's provider npm
  // package into XDG_CONFIG_HOME/opencode/node_modules on the first
  // instance init. Paid per SUITE PROCESS it means ten parallel npm
  // installs; paid once per opencode version it is a directory copy.
  // Cache key = `opencode --version`; stale caches fall away on update.
  // Only suites that start an `opencode serve` need it.
  const needsServe = active.flat().some((s) => /^(manual|enroll)-/.test(s.name) || ["regression-tests", "tui-flow-tests", "fanout-tests"].includes(s.name))
  let warmedConfig
  if (needsServe) {
    try {
      const version = execFileSync("opencode", ["--version"], { encoding: "utf8", timeout: 30000 }).trim().replace(/[^\w.-]/g, "")
      const cacheDir = join(tmpdir(), "opencode", "osh-provider-cache", version)
      if (!existsSync(join(cacheDir, "node_modules", "@opencode-ai", "plugin", "package.json"))) {
        const warmDir = join(tmpdir(), "opencode", "osh-warm")
        if (warmDir.startsWith(tmpdir()) && existsSync(warmDir)) rmSync(warmDir, { recursive: true, force: true })
        mkdirSync(warmDir, { recursive: true })
        const t0 = performance.now()
        // opencode installs its own @opencode-ai/plugin package (53 MB,
        // 3,668 files) into every fresh config home on the first request,
        // and GET /session answers before that finishes. Killing the serve
        // there cached a partial tree, so every suite's first serve paid
        // the install (~14s). The warm serve stays up until the package is
        // there and the tree has stopped growing.
        const warm = await lib.startServe({ name: "warm", path: "", pluginless: true }, warmDir, warmDir, {})
        const tree = join(warmDir, "xdg", "opencode", "node_modules")
        const count = () => { try { return readdirSync(tree, { recursive: true }).length } catch { return -1 } }
        await lib.waitFor(() => (existsSync(join(tree, "@opencode-ai", "plugin", "package.json")) ? true : undefined), "opencode plugin package installed", 150000).catch((e) => console.log(`[matrix] provider install not observed: ${e.message}`))
        await lib.waitFor(async () => {
          const before = count()
          await lib.sleep(1500)
          return before > 0 && before === count() ? true : undefined
        }, "install settled", 60000).catch(() => {})
        await lib.stopServe(warm)
        mkdirSync(join(tmpdir(), "opencode", "osh-provider-cache"), { recursive: true })
        lib.copyTree(join(warmDir, "xdg", "opencode"), cacheDir)
        console.log(`[matrix] provider cache built in ${((performance.now() - t0) / 1000).toFixed(1)}s (${count()} entries)`)
      }
      warmedConfig = cacheDir
      console.log(`[matrix] provider cache: ${cacheDir}`)
    } catch (e) {
      console.log(`[matrix] provider pre-warm skipped: ${e.message}`)
    }
  }
  if (needsShared) {
    // the runner's own bind is the only oracle for a busy port (probes
    // can disagree with workerd's socket options), so a failed BIND
    // slides the shared worker and retries on the next block. Any other
    // failure (workerd cannot start on this machine) aborts immediately
    // with the full wrangler output - sliding cannot help it
    for (let tries = 0; tries < 4 && !worker; tries++) {
      const tryPort = sharedPort + tries * 40
      try {
        // the fast tier's shared backend is the Bun server, with the same
        // suite-tuned policy the wrangler workers get
        worker = BUN_EVERYWHERE
          ? await lib.startBunServer(sandbox, { port: tryPort, name: "shared", vars: { SOCKET_POLICY: "turn", TURN_GRACE_MS: "1200", FINALIZE_AFTER_MS: "2400", DEBOUNCE_MIN_MS: "100" } })
          : await lib.startWorker(sandbox, { port: tryPort })
      } catch (error) {
        if (!/could not bind/.test(String(error.message))) {
          console.error(`[matrix] shared worker boot failed on ${tryPort} (not a port conflict; aborting):`)
          console.error(error)
          throw error
        }
        console.log(`[matrix] shared worker boot failed on ${tryPort}: bind conflict, sliding`)
      }
    }
    if (!worker) throw new Error("shared worker boot failed on every port block")
    for (const w of active) {
      for (const s of w) {
        if (s.reuse) {
          s.env.OPENSHARE_TEST_WORKER_URL = worker.url
          s.env.OPENSHARE_WORKER_PORT = String(worker.port)
        }
      }
    }
  }
  let failed = null
  const timings = []
  // Bounded scheduler: launching every suite at once oversubscribes the
  // machine. Suites run longest-first through a fixed-size window; 6
  // measured fastest on the 12-logical-core box (4 serialized the queue
  // tail, 13 thrashed) once the manual shards stopped booting their own
  // workers and the enroll teardown stopped killing a foreign port. The
  // fast tier keeps the box free for the dev loop on top of it: 4.
  // Costs are the measured in-wave seconds of a full run on that box.
  const costs = {
    "manual-engine2": 95,
    "manual-engine1": 80,
    "manual-engine3": 45,
    "tui-flow-tests": 80,
    "fanout-tests": 55,
    "enroll-b": 50,
    "regression-tests": 45,
    "v2-mock-tests": 40,
    "manual-allmode": 40,
    "enroll-a": 30,
    "enroll-public": 30,
    "auth-tests": 25,
    "manual-core": 25,
    "big-tests": 16,
    "paging-tests": 12,
    "index-tests": 3,
    "unit-tests": 1,
  }
  const queue = active.flat().sort((a, b) => (costs[b.name] ?? 30) - (costs[a.name] ?? 30))
  const limit = Math.max(1, Number(process.env.OPENSHARE_MATRIX_CONCURRENCY) || (tier === "fast" ? 4 : 6))
  const running = new Set()
  const tWave = performance.now()
  await new Promise((resolve) => {
    const pump = () => {
      if (failed || !queue.length) {
        if (!running.size) resolve()
        return
      }
      while (!failed && running.size < limit && queue.length) {
        const s = queue.shift()
        const env = warmedConfig ? { ...s.env, OPENSHARE_WARMED_CONFIG: warmedConfig } : s.env
        const task = runSuite({ ...s, env }).then((result) => {
          running.delete(task)
          timings.push(result)
          if (result.code !== 0 && !failed) failed = result
          pump()
        })
        running.add(task)
      }
    }
    pump()
  })
  console.log("\n[matrix] suite timings:")
  for (const t of timings) console.log(`  ${t.name}: ${t.seconds}s (${t.code === 0 ? "ok" : "FAILED"})`)
  const totalS = (performance.now() - t0) / 1000
  const waveS = (performance.now() - tWave) / 1000
  console.log(`[matrix] wave ${waveS.toFixed(1)}s (all suites) · total ${totalS.toFixed(1)}s (incl. warm-up)`)
  // Wall-clock budget on the WAVE span (pre-warm and worker boot are
  // environment noise, not suite cost): every test is a perpetual tax, so
  // growth must pay for itself by deleting/merging time elsewhere. The
  // budgets sit ~30% above the measured waves on the reference box (fast
  // ~45s, quick ~65s, serve ~125s, full ~115s; DEVELOPMENT.md has the
  // table), so a hit means a real regression, not a busy box.
  // OSH_MATRIX_BUDGET_S overrides (0 disables) for one-off diagnostics.
  const full = !tier && requested.length === ALL.length
  const budget = Number(process.env.OSH_MATRIX_BUDGET_S ?? ({ fast: 60, quick: 75, serve: 160 }[tier] ?? (full ? 150 : 90)))
  if (budget > 0 && waveS > budget) {
    console.error(`[matrix] BUDGET EXCEEDED: wave ${waveS.toFixed(1)}s > ${budget}s budget - trim suites or move coverage to on-demand runs`)
    process.exitCode = 1
  }
  process.exitCode = failed ? 1 : process.exitCode
} finally {
  if (worker?.kill) worker.kill()
  await new Promise((resolve) => setTimeout(resolve, 300))
  // the driver's own sandbox (wrangler state, the shared Bun db): a run
  // leaked one per invocation. A file the killed backend still holds
  // keeps the directory; the next run does not depend on it being gone
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {}
}
// On Linux the killed workers leave orphaned esbuild/workerd grandchildren
// holding the stdio pipes open; the event loop never drains and the CI step
// hangs to its timeout with the report already printed. Exit hard.
process.exit(process.exitCode ?? 0)
