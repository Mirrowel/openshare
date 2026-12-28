// Vendor the opencode v2 (beta) UI kit into share-viewer/vendor.
// Deterministic + re-runnable; records the source git rev for provenance.
//
//   node scripts/vendor-v2.mjs          regenerate vendor/ at the PIN below
//   node scripts/vendor-v2.mjs --check  dry-run the port against the PIN
//                                       (no repo file is touched)
//
// THE PIN is the whole point: vendor/ is a committed, pinned copy of
// upstream (like a library version in package.json), patched by this
// script. The pin is a full commit sha of anomalyco/opencode's dev branch;
// the script downloads EXACTLY that from GitHub, caches it briefly, and
// deletes the cache again once the port succeeds (kept only on failure, for
// debugging; older cache entries are always removed). A local checkout is
// NOT needed - OPENSHARE_BETA_SRC=<path> overrides the download for working
// against a checkout (documented in VENDOR.md), but the ambient checkout is
// never read implicitly again, and the override must sit exactly at the PIN
// (git HEAD == PIN.ref) so no random tree state can become the vendored
// source; --force-src opts out for deliberate experiments.
//
// Sources (per VENDOR.md - the patch catalogue lives there):
//   packages/session-ui  -> vendor/session-ui-v2  (@opencode/session-ui)
//   packages/ui          -> vendor/ui-v2          (@opencode/ui)
//   packages/client      -> vendor/client-v2      (@opencode/client, types only)
//   packages/util        -> vendor/util-v2        (@opencode/util, path+encode)
//
// Stories/tests are excluded (storybook/test deps are not vendored).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync as writeFileImpl, existsSync, readdirSync, statSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir, homedir } from "node:os"
import { execSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const DRY = process.argv.includes("--check")

const REAL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const ROOT = DRY ? mkdtempSync(join(tmpdir(), "osh-vendor-check-")) : REAL_ROOT
const writeFileSync = writeFileImpl

/** THE PIN. Bump this one line to update the vendored kit; every patch
 *  block below then either re-applies or throws "upstream drifted" at the
 *  exact spot that needs adapting (VENDOR.md describes the ritual). */
const PIN = {
  repo: "anomalyco/opencode",
  ref: "c1b5f1b416c2bff799a4be6a75d640e9ba28d42f", // dev head, 2026-10-29
}

const CACHE_ROOT = join(homedir(), "AppData", "Local", "openshare", "vendor-src")

/** Resolve the source tree for the PIN: an explicit OPENSHARE_BETA_SRC
 *  checkout wins (documented override); otherwise download the pinned
 *  commit tarball from GitHub into the cache, reusing an existing download
 *  of the same sha. Returns { src, fromDownload, cacheDir? }. */
async function resolveSource() {
  const override = process.env.OPENSHARE_BETA_SRC
  if (override) {
    if (!existsSync(join(override, "packages/session-ui"))) {
      console.error(`vendor-v2: OPENSHARE_BETA_SRC checkout has no packages/session-ui: ${override}`)
      process.exit(1)
    }
    // the override must sit exactly at the PIN: an ambient checkout left on
    // another branch, a stale tip or a detached experiment must never become
    // the vendored source
    let head = ""
    try {
      head = execSync("git rev-parse HEAD", { cwd: override, encoding: "utf8" }).trim()
    } catch {
      head = ""
    }
    if (!head || (head !== PIN.ref && !process.argv.includes("--force-src"))) {
      const got = head ? head.slice(0, 10) : "not a git repo"
      console.error(`vendor-v2: OPENSHARE_BETA_SRC must sit at the PIN ${PIN.ref.slice(0, 10)} - it is at ${got}`)
      console.error(`vendor-v2: sync it:  git -C <checkout> fetch origin && git -C <checkout> checkout ${PIN.ref}`)
      console.error(`vendor-v2: deliberate experiment:  add --force-src`)
      process.exit(1)
    }
    return { src: override, fromDownload: false }
  }
  const cacheDir = join(CACHE_ROOT, PIN.ref)
  const findSrc = () => {
    if (!existsSync(cacheDir)) return undefined
    // reuse: either a prior rename or the as-extracted GitHub top dir
    for (const e of readdirSync(cacheDir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      if (existsSync(join(cacheDir, e.name, "packages/session-ui"))) return join(cacheDir, e.name)
    }
    return undefined
  }
  const cached = findSrc()
  if (cached) return { src: cached, fromDownload: true, cacheDir }
  rmSync(CACHE_ROOT, { recursive: true, force: true }) // never keep older pins
  mkdirSync(cacheDir, { recursive: true })
  const url = `https://codeload.github.com/${PIN.repo}/tar.gz/${PIN.ref}`
  console.log(`vendor-v2: fetching pin ${PIN.ref.slice(0, 10)} from ${url}`)
  const res = await fetch(url)
  if (!res.ok) {
    console.error(`vendor-v2: download failed (${res.status} ${res.statusText})`)
    process.exit(1)
  }
  const bundle = join(cacheDir, "src.tar.gz")
  writeFileSync(bundle, Buffer.from(await res.arrayBuffer()))
  execSync(`tar -xzf "${bundle}" -C "${cacheDir}"`, { stdio: "inherit" })
  rmSync(bundle, { force: true })
  const src = findSrc()
  if (!src) {
    console.error("vendor-v2: tarball layout unexpected - no packages/session-ui after extract")
    process.exit(1)
  }
  return { src, fromDownload: true, cacheDir }
}

// resolve the source, then run the port; the download cache is deleted on
// SUCCESS (both real and --check runs) and kept only when the port throws
const { src: SRC, fromDownload, cacheDir } = await resolveSource()
const rev = fromDownload ? PIN.ref : execSync("git log -1 --format=%H", { cwd: SRC }).toString().trim()
const describe = fromDownload ? `${PIN.repo}@${PIN.ref.slice(0, 10)}` : execSync("git describe --tags", { cwd: SRC }).toString().trim()
console.log(`vendoring from ${SRC} @ ${describe}`)

const EXCLUDE = /\.(stories|test)\.[ttsx]+$/

const copyTree = (from, to) => {
  rmSync(to, { recursive: true, force: true })
  mkdirSync(to, { recursive: true })
  const walk = (rel) => {
    const abs = join(from, rel)
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const r = join(rel, entry.name)
      if (entry.isDirectory()) walk(r)
      else if (EXCLUDE.test(entry.name)) continue
      else {
        const dest = join(to, r)
        mkdirSync(dirname(dest), { recursive: true })
        cpSync(join(abs, entry.name), dest)
      }
    }
  }
  walk(".")
}

// dependency versions are taken from the beta package itself, resolving
// `catalog:` entries through its workspace catalog (see betaDeps below)
const betaRoot = JSON.parse(readFileSync(join(SRC, "package.json"), "utf8"))
const betaCatalog = betaRoot.workspaces?.catalog ?? betaRoot.catalog ?? {}
const betaDeps = (pkg) => {
  const source = JSON.parse(readFileSync(join(SRC, "packages", pkg, "package.json"), "utf8"))
  return Object.fromEntries(
    Object.entries(source.dependencies ?? {}).map(([name, version]) => [
      name,
      version === "catalog:" ? (betaCatalog[name] ?? version) : version,
    ]),
  )
}

// --- session-ui ---
copyTree(join(SRC, "packages/session-ui/src"), join(ROOT, "vendor/session-ui-v2/src"))
// (the ./tools/tool-renderer export is added in the package.json written below)
// vendor fork: projection.ts groups per ASSISTANT MESSAGE (one response) and
// our explicit detail forces content spacing.
//
// SURGICAL on purpose: upstream's appendAssistantSegment keeps growing
// (thoughtOnly guard, live Thinking row, Retry/Error notices). Replacing the
// whole function dropped those silently when the beta moved from
// v2.0.0-607 to v2.0.0-1105, so we only insert a per-message splitter and
// redirect the two call sites. Re-applied after copyTree; fails loudly if
// upstream anchors drift.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/timeline/projection.ts")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    const fail = (what) => {
      throw new Error(`vendor-v2: projection fork anchor missing (${what}) - upstream drifted`)
    }
    const nl = "\n"
    const patch = (from, to, what) => {
      const next = s.replace(from, to)
      if (next === s) fail(what)
      s = next
    }

    // openshare fork: row rhythm between messages. ONE guarded unit: a
    // two-guard encoding silently skips the whole fork when the module var
    // insert runs first, leaving the built bundle on upstream spacing while
    // regen restores the var and not the fork. All anchors throw, so upstream
    // drift is loud.
    if (!s.includes("openshare fork: each segment call starts")) {
      patch(
        /(^import \{ TimelineRow[^\r\n]*\r?\n)/m,
        "$1\n// openshare module: segment marker\nlet openshareSegmentStart = false\n",
        "segment marker",
      )
      // insert at the head of appendAssistantSegment; older revs guard
      // thoughtOnly segments first (the marker arms AFTER the guard,
      // matching the tested behavior exactly), newer revs have no guard
      patch(
        /(const appendAssistantSegment = \(messages: SessionMessageAssistant\[\]\) => \{\r?\n)( {6}if \(thoughtOnly\) return\r?\n)?/,
        (m, head, guard) =>
          head +
          (guard ?? "") +
          "      // openshare fork: each segment call starts a NEW assistant message -\n      // its first row gets the \"message\" break (consumed by appendGroups)\n      openshareSegmentStart = true\n\n",
        "segment marker set",
      )
      patch(
        /( {6}appendGroups\(before\)\r?\n)/,
        [
          "      // openshare fork: grouping per assistant message - one response's",
          "      // badge must never absorb another response's tools, and every message",
          "      // boundary re-arms the \"message\" spacing break",
          "      const appendSegments = (items: typeof refs) => {",
          "        let start = 0",
          "        while (start < items.length) {",
          "          const messageID = items[start]!.messageID",
          "          let end = start",
          "          while (end < items.length && items[end]!.messageID === messageID) end += 1",
          "          if (start > 0) openshareSegmentStart = true",
          "          appendGroups(items.slice(start, end))",
          "          start = end",
          "        }",
          "      }",
          "",
          "      appendSegments(before)",
        ].join("\n"),
        "appendGroups(before)",
      )
      patch(/ {8}appendGroups\(after\)/, "        appendSegments(after)", "appendGroups(after)")
      // openshare fork: row rhythm between messages. THREE narrow
      // single-line patches (was ONE 6-line whitespace-exact regex that
      // broke on any upstream reordering - each line below is verified
      // unique in pristine projection.ts).
      patch(
        / {10}offset \+= group\.type === "part" \? 1 : group\.refs\.length/,
        [
          '          offset += group.type === "part" ? 1 : group.refs.length',
          "          // openshare fork: the first row of every assistant message (after",
          "          // the turn's first) carries the \"message\" break, whatever the",
          "          // previous message ended on and this one starts with: ONE gap",
          "          // between any two messages (tool->tool clusters used to hug)",
          "          const messageStart = openshareSegmentStart && assistantGroupIndex > 0",
          "          openshareSegmentStart = false",
        ].join("\n"),
        "assistant messageStart",
      )
      patch(
        / {14}spacing: assistantGroupIndex > 0 \? \(previousAssistantTool && tool \? "tool" : "content"\) : undefined,/,
        [
          "              spacing: messageStart",
          '                ? ("message" as const)',
          "                : assistantGroupIndex > 0",
          "                  ? previousAssistantTool && tool",
          '                    ? "tool"',
          '                    : "content"',
          "                  : undefined,",
        ].join("\n"),
        "assistant spacing",
      )
    }

    if (!s.includes("never merge groups across assistant messages")) {
      patch(
        / {6}previous\.userMessageID === current\.userMessageID\r?\n {4}\) \{/,
        [
          "      previous.userMessageID === current.userMessageID &&",
          "      // openshare fork: never merge groups across assistant messages",
          "      previous.group.refs.at(-1)?.messageID === current.group.refs[0]?.messageID",
          "    ) {",
        ].join("\n"),
        "groupMessages guard",
      )
      // openshare fork: ONE gap between any two messages. A grouped
      // shell/notice (the context-group row) opening a message breaks like
      // every other boundary; upstream recomputed "tool" here regardless
      // of the row above, so a message opening on a grouped shell hugged
      // the previous message's last row
      patch(
        / {12}spacing:\r?\n {14}Predicate\.isTagged\(above, "AssistantPart"\) \|\| Predicate\.isTagged\(above, "Error"\) \? "tool" : undefined,\r?\n {12}group: \{\r?\n {14}type: "context",/,
        [
          "            // openshare fork: ONE gap between any two messages - a grouped",
          "            // shell/notice opening a message (the row above belongs to a",
          "            // different one, or ended the previous message with an error)",
          "            // breaks like every other message boundary",
          "            spacing:",
          '              Predicate.isTagged(above, "Error") ||',
          '              (Predicate.isTagged(above, "Shell") && above.messageID !== row.messageID) ||',
          '              (Predicate.isTagged(above, "AssistantPart") &&',
          '                (above.group.type === "part" ? above.group.ref.messageID : above.group.refs.at(-1)?.messageID) !== row.messageID)',
          '                ? "message"',
          '                : Predicate.isTagged(above, "AssistantPart")',
          '                  ? "tool"',
          "                  : undefined,",
          "            group: {",
          '              type: "context",',
        ].join("\n"),
        "context group message break",
      )
    }

    // a lone tool call is not a group - render it as a normal part row
    if (!s.includes("openshare fork: a lone tool call is not a group")) {
      patch(
        /( {2}flush\(\)\r?\n\r?\n {2}return groups)/,
        `  flush()

  // openshare fork: a lone tool call is not a group - render it as a normal row
  return groups.map((group) =>
    group.type === "context" && group.refs.length === 1
      ? { type: "part" as const, key: \`part:\${group.refs[0]!.messageID}:\${group.refs[0]!.partID}\`, ref: group.refs[0]! }
      : group,
  )`,
        "singleton grouping",
      )
    }

    // a category may refine grouping to specific tools (v1 scope)
    if (!s.includes("a category may refine grouping")) {
      patch(
        /( {4}const category = timelineCategory\(content\)!\r?\n)(\r?\n)?( {4}if \(detail\[category\]\.placement === "grouped"\) return "context")/,
        [
          "    const category = timelineCategory(content)!",
          '    if (detail[category].placement === "grouped") {',
          "      // openshare fork: a category may refine grouping to specific tools",
          "      // (v1 scope grouped reads/searches only; shell/edit kept their rows)",
          "      const only = (detail[category] as { only?: readonly string[] }).only",
          '      if (!only || only.includes(content.name)) return "context"',
          "    }",
        ].join("\n"),
        "toolGroupType grouping refinement",
      )
    }

    // 5) with an explicit detail, a read is never a top-level "read" group:
    //    grouping off must give every read its own expandable row
    if (!s.includes("never a top-level read group")) {
      patch(
        /( {4}if \(currentToolGroupedRead\(content\)\) return "read")/,
        `    // openshare fork: with an explicit detail, never a top-level read group
    if (!detail && currentToolGroupedRead(content)) return "read"`,
        "read group gate",
      )
    }

    // 6) file edits are ordinary rows too: the "file" group renderer
    //    (CurrentFileToolGroup) bypasses ToolRegistry, so our edit/write
    //    card never ran. Let them fall through to ToolDisplay.
    if (!s.includes("never a top-level file group")) {
      patch(
        /( {4}if \(content\.name === "patch" \|\| content\.name === "edit" \|\| content\.name === "write"\) return "file")/,
        `    // openshare fork: never a top-level file group (our edit/write card owns it)`,
        "file group gate",
      )
    }

    // 7) todos are part of a shared session: the app hides them because it
    //    renders a todo dock, a share page has nowhere else to put them
    if (!s.includes("openshare fork: todos are renderable")) {
      patch(
        /( {2}if \(content\.name === "todowrite"\) return false\r?\n)/,
        `  // openshare fork: todos are renderable in a share page\n`,
        "todowrite renderable",
      )
    }

    if (nl === "\r\n") s = s.replace(/\r?\n/g, "\r\n")
    writeFileSync(p, s)
  }
}

// The `timelineDetail` prop we used to fork into session-timeline.tsx is
// upstream's own API as of v2.0.0-1105 (it forwards it to both the
// projection and the row renderer) - no patch needed.

// vendor fork: todo lists belong in the transcript on a share page. The app
// hides them (it renders a todo dock instead), but ToolDisplay returns null
// BEFORE consulting the registry, so no override can ever see them.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: todos render in the transcript")) {
      const before = s
      s = s.replace(
        /  if \(props\.tool === "todowrite"\) return null/,
        '  // openshare fork: todos render in the transcript (the app hides them here)',
      )
      if (s === before) throw new Error("vendor-v2: todowrite anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: NO silent degradation. A markdown block that fails is an
// error, not a quiet plain-text swap: the reason is logged with its stack
// and the failure reaches the render boundary, which shows the trace.
// (The projection fetcher is left upstream-exact for the same reason.)
{
  const p = join(ROOT, "vendor/session-ui-v2/src/components/markdown.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: a failed block is an error")) {
      const before = s
      const anchor = [
        "        .catch(",
        "          () =>",
        "            (lifetime.signal.aborted",
        "              ? { text: src.text, blocks: [], ready: false }",
        "              : {",
        "                  text: src.text,",
        "                  ready: true,",
        "                  blocks: [",
        "                    {",
        '                      key: base ?? "fallback",',
        '                      mode: "full" as const,',
        "                      raw: src.text,",
        '                      hash: checksum(src.text) ?? "",',
        "                      html: fallback(src.text),",
        "                    },",
        "                  ],",
        "                }) satisfies RenderResult,",
        "        )",
      ].join("\n")
      const replacement = [
        "        // openshare fork: a failed block is an error, not a silent",
        "        // plain-text fallback - keep only the aborted case (row unmounted)",
        "        .catch((error: unknown) => {",
        "          if (lifetime.signal.aborted) return { text: src.text, blocks: [], ready: false } satisfies RenderResult",
        '          console.error("[openshare] markdown block failed:", error)',
        "          throw error",
        "        })",
      ].join("\n")
      if (!s.includes(anchor)) throw new Error("vendor-v2: markdown.tsx settled-block fallback anchor missing - upstream drifted")
      s = s.replace(anchor, replacement)
      if (s === before) throw new Error("vendor-v2: markdown.tsx error-for-fallback fork failed")
      writeFileSync(p, s)
    }
  }
}

// vendor copy: the markdown worker module, importable on the main thread.
// Offline snapshot files (file://) cannot spawn workers, so the same
// module runs in-page behind a Worker-shaped shim: the handler is exported
// and replies route through a bound callback instead of self.postMessage.
{
  const src = join(ROOT, "vendor/session-ui-v2/src/components/markdown.worker.ts")
  const out = join(ROOT, "vendor/session-ui-v2/src/components/markdown.worker-main.ts")
  if (existsSync(src)) {
    let s = readFileSync(src, "utf8").replace(/\r\n/g, "\n")
    const onMessage = "self.onmessage = (event: MessageEvent<MarkdownWorkerRequest>) => {"
    if (!s.includes(onMessage)) throw new Error("vendor-v2: markdown worker onmessage anchor missing - upstream drifted")
    s = s.replace(onMessage, "export const handleMessage = (event: MessageEvent<MarkdownWorkerRequest>) => {")
    const postFn = "function post(response: MarkdownWorkerResponse) {\n  self.postMessage(response)\n}"
    if (!s.includes(postFn)) throw new Error("vendor-v2: markdown worker post anchor missing - upstream drifted")
    s = s.replace(
      postFn,
      "let __oshMarkdownReply: ((response: MarkdownWorkerResponse) => void) | undefined\nexport function __setMarkdownReply(fn: (response: MarkdownWorkerResponse) => void) {\n  __oshMarkdownReply = fn\n}\nfunction post(response: MarkdownWorkerResponse) {\n  if (__oshMarkdownReply) __oshMarkdownReply(response)\n}",
    )
    writeFileSync(
      out,
      "// @ts-nocheck - openshare vendored copy of markdown.worker.ts for\n// MAIN-THREAD use (generated by scripts/vendor-v2.mjs)\n" + s,
    )
  }
}

// vendor fork: the markdown worker's unavailable-throw is synchronous —
// parseMarkdown/projectMarkdown/highlightStreamingCode must REJECT so
// consumers take their fallback paths instead of the render boundary
// dying mid-effect (offline snapshot files run from file://, where
// Worker construction throws SecurityError).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/components/markdown-worker.ts")
  if (existsSync(p)) {
    // normalize to LF: the guard insert anchors on a literal \n line, and
    // upstream files are CRLF — a missed replace wrote the call-site
    // patches WITHOUT the guard (half-applied fork, typecheck-caught)
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: getWorker() THROWS synchronously")) {
      const before = s
      const helper = `// openshare fork: workers unavailable (file:// snapshots) -> the same
// markdown module runs in-page behind a Worker-shaped shim; identical
// output, no worker (see scripts/vendor-v2.mjs)
function mainThreadWorker(): Worker {
  type Listener = (event: { data: MarkdownWorkerResponse }) => void
  const listeners: Listener[] = []
  const queue: MarkdownWorkerRequest[] = []
  let real: { handleMessage: (event: any) => unknown; __setMarkdownReply: (fn: Listener) => void } | undefined
  let dead = false
  let onmessage: Listener | null = null
  const emit: Listener = (event) => {
    for (const listener of [...listeners]) listener(event)
  }
  void import("./markdown.worker-main").then((m) => {
    if (dead) return
    m.__setMarkdownReply((data: unknown) => emit({ data } as { data: MarkdownWorkerResponse }))
    real = m as any
    for (const request of queue.splice(0)) void (m.handleMessage as any)({ data: request })
  })
  const fake = {
    postMessage: (request: MarkdownWorkerRequest) => {
      if (real) void real.handleMessage({ data: request })
      else queue.push(request)
    },
    addEventListener: (_type: string, listener: Listener) => {
      listeners.push(listener)
    },
    removeEventListener: (_type: string, listener: Listener) => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    },
    terminate: () => {
      dead = true
      real = undefined
    },
    get onmessage() {
      return onmessage
    },
    set onmessage(listener: Listener | null) {
      if (onmessage) {
        const index = listeners.indexOf(onmessage)
        if (index >= 0) listeners.splice(index, 1)
      }
      onmessage = listener
      if (listener) listeners.push(listener)
    },
    onerror: null,
    dispatchEvent: () => false,
  }
  return fake as unknown as Worker
}

`
      s = s.replace("export function parseMarkdown(text: string, signal: AbortSignal) {\n", helper + "export function parseMarkdown(text: string, signal: AbortSignal) {\n")
      // workers unavailable -> main-thread instead of unavailable errors
      // workers unavailable -> main-thread instead of unavailable errors.
      // The shim MUST get the same onmessage handler as a real worker: the
      // handler is attached after this block, so the shim path has to fall
      // through instead of returning early (it never received a single reply).
      const workerTry = `  try {\n    worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" })\n  } catch (error) {`
      const snapshotTry =
        '  // offline snapshot files and data: module pages cannot run workers\n' +
        '  if (location.protocol === "file:" || (typeof window !== "undefined" && (window as any).__MIRROBOT_SNAPSHOT__)) {\n' +
        '    worker = mainThreadWorker()\n' +
        '  } else {\n' +
        '    try {\n' +
        '      worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" })\n' +
        '    } catch {\n' +
        '      worker = mainThreadWorker()\n' +
        '    }\n' +
        '  }\n' +
        '  if (!worker) throw new MarkdownWorkerUnavailableError("markdown worker unavailable")\n'
      if (s.includes(workerTry)) s = s.replace(workerTry, snapshotTry)
      const catchAnchor = `    disabled = error instanceof Error ? error : new Error(String(error))\n    throw new MarkdownWorkerUnavailableError(disabled.message)\n  }`
      if (s.includes(catchAnchor)) s = s.replace(catchAnchor, "")
      const guard = `// openshare fork: getWorker() THROWS synchronously once the worker is\n// known-unavailable (offline snapshot files run from file://, where\n// Worker construction throws SecurityError). The exports below turn\n// that throw into a normal promise rejection so consumers take their\n// fallback paths instead of the render boundary dying mid-effect.\nfunction workerOrNull(): Worker | null {\n  try {\n    return getWorker()\n  } catch {\n    return null\n  }\n}\n\n`
      s = s.replace("export function parseMarkdown(text: string, signal: AbortSignal) {\n", guard + "export function parseMarkdown(text: string, signal: AbortSignal) {\n")
      s = s.replace(
        /  if \(signal\.aborted\) return Promise\.reject\(new MarkdownWorkerDisposedError\(\)\)\r?\n  const instance = getWorker\(\)/,
        `  if (signal.aborted) return Promise.reject(new MarkdownWorkerDisposedError())\n  const instance = workerOrNull()\n  if (!instance) return Promise.reject(new MarkdownWorkerUnavailableError("markdown worker unavailable"))`,
      )
      s = s.replace(
        /export function projectMarkdown\(key: string, text: string, live: boolean\) \{\r?\n  getWorker\(\)/,
        `export function projectMarkdown(key: string, text: string, live: boolean) {\n  if (!workerOrNull()) return Promise.reject(new MarkdownWorkerUnavailableError("markdown worker unavailable"))\n  getWorker()`,
      )
      s = s.replace(
        /export function highlightStreamingCode\(key: string, text: string, language: string, complete = false\) \{\r?\n  getWorker\(\)/,
        `export function highlightStreamingCode(key: string, text: string, language: string, complete = false) {\n  if (!workerOrNull()) return Promise.reject(new MarkdownWorkerUnavailableError("markdown worker unavailable"))\n  getWorker()`,
      )
      if (s === before) throw new Error("vendor-v2: markdown-worker anchors missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: the markdown worker's unavailable-throw is synchronous —
// startMarkdown must defer the call into its promise chain so the
// rejection lands on consumers' escaped-text fallback instead of killing
// the render boundary (offline snapshot files run from file://, where
// Worker construction throws SecurityError).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/components/markdown-cache.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: parseMarkdown THROWS synchronously")) {
      const before = s
      s = s.replace(
        /  const promise = parseMarkdown\(block\.src, controller\.signal\)\r?\n    \.then\(\(html\) => \{/,
        `  // openshare fork: parseMarkdown THROWS synchronously when the worker is\n  // unavailable (offline snapshot files run from file://, where Worker\n  // construction throws) — deferring the call turns that throw into a\n  // normal rejection so consumers take the escaped-text fallback instead\n  // of the render boundary\n  const promise = Promise.resolve()\n    .then(() => parseMarkdown(block.src, controller.signal))\n    .then((html) => {`,
      )
      if (s === before) throw new Error("vendor-v2: markdown-cache startMarkdown anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: pierre's worker module, importable on the main thread.
// Offline snapshot files run from file://, where Worker construction throws
// SecurityError; instead of degrading rendering to plain text, the same
// module runs in-page behind a Worker-shaped shim (identical output, no
// parallelism). Two copies exist because the kit builds two pools with
// different render options.
{
  const pierreDir = join(ROOT, "vendor/session-ui-v2/src/pierre")
  // the installed package the copies are made from: the real root's in a
  // regen, and the real root's in --check too (its temp root has no
  // node_modules) - a dry run that skipped this block left these files
  // forever unverified
  const workerSrcDir = join(REAL_ROOT, "node_modules/@pierre/diffs/dist/worker")
  if (existsSync(workerSrcDir)) {
    const chunkFiles = readdirSync(workerSrcDir).filter((f) => f.endsWith(".js"))
    const selfListen = 'self.addEventListener("message", (event) => {\n\thandleMessage(event.data);\n});\n'
    const prependMain =
      "// @ts-nocheck - openshare vendored copy of @pierre/diffs/dist/worker for\n" +
      "// MAIN-THREAD use (generated by scripts/vendor-v2.mjs; the real worker\n" +
      "// asset is the untouched package file). Replies route through a bound\n" +
      "// callback instead of the worker postMessage.\n" +
      "var __oshReply\n" +
      "var postMessage = function (data) {\n" +
      "  if (__oshReply) __oshReply(data)\n" +
      "}\n\n"
    const appendMain =
      "\n// openshare: main-thread entry points (see ../worker-shim.ts)\n" +
      "export function __setMainThreadReply(fn) {\n" +
      "  __oshReply = fn\n" +
      "}\n" +
      "export { handleMessage }\n"
    for (const dir of ["diffs-main", "diffs-main-none"]) {
      const target = join(pierreDir, dir)
      mkdirSync(target, { recursive: true })
      for (const f of chunkFiles) {
        let s = readFileSync(join(workerSrcDir, f), "utf8").replace(/\r\n/g, "\n")
        s = s.replace(/(\.\/[A-Za-z0-9_-]+)\.js/g, "$1")
        const header = `// @ts-nocheck - openshare vendored copy of @pierre/diffs/dist/worker/${f} (generated by scripts/vendor-v2.mjs)\n`
        if (f === "worker.js") {
          if (!s.includes(selfListen)) throw new Error(`vendor-v2: pierre worker self-listener anchor missing in ${dir} - package layout changed`)
          s = s.replace(selfListen, "")
          s = prependMain + s + appendMain
        }
        writeFileSync(join(target, f.replace(/\.js$/, ".ts")), header + s)
      }
    }
    // Worker-shaped shim driving both module instances. Replies are routed by
    // request id to the fake worker that sent the request, delivered async
    // like a real worker, and event types stay apart: the pool registers BOTH
    // message and error listeners, so a message handed to the error listener
    // read as a worker failure on every reply.
    writeFileSync(
      join(pierreDir, "worker-shim.ts"),
      [
        "// openshare fork file (generated by scripts/vendor-v2.mjs - regen rewrites",
        "// it): drives the pierre diffs worker module on the main thread when real",
        "// Workers are unavailable (file:// snapshots). Each pool type gets its own",
        "// module instance so per-pool render options never cross.",
        'import { handleMessage as handleWordLine, __setMainThreadReply as bindWordLine } from "./diffs-main/worker"',
        'import { handleMessage as handleNone, __setMainThreadReply as bindNone } from "./diffs-main-none/worker"',
        "",
        "type MsgListener = (ev: { data: unknown }) => void",
        "",
        "interface FakeWorker {",
        "  listeners: Map<string, MsgListener[]>",
        "  deliver: (data: unknown) => void",
        "}",
        "",
        "const fakes = new Set<FakeWorker>()",
        "const bound = new Set<string>()",
        "// request id -> the fake worker that sent it (replies route back there)",
        "const owner = new Map<unknown, FakeWorker>()",
        "",
        "function ensureBound(kind: string, bind: (fn: (data: unknown) => void) => void) {",
        '  if (bound.has(kind)) return',
        "  bound.add(kind)",
        "  bind((data) => {",
        "    const id = (data as { id?: unknown })?.id",
        "    const target = id === undefined ? undefined : owner.get(id)",
        "    if (target) {",
        "      owner.delete(id)",
        "      queueMicrotask(() => target.deliver(data))",
        "      return",
        "    }",
        "    queueMicrotask(() => {",
        "      for (const f of [...fakes]) f.deliver(data)",
        "    })",
        "  })",
        "}",
        "",
        'export function createMainThreadWorker(lineDiffType: "none" | "word-line"): Worker {',
        '  if (lineDiffType === "none") {',
        '    ensureBound("none", bindNone)',
        "  } else {",
        '    ensureBound("word-line", bindWordLine)',
        "  }",
        "  const fake: FakeWorker = {",
        "    listeners: new Map(),",
        "    deliver: (data) => {",
        "      for (const l of [...(fake.listeners.get(\"message\") ?? [])]) l({ data })",
        "    },",
        "  }",
        "  fakes.add(fake)",
        "  return {",
        "    addEventListener: (type: string, cb: MsgListener) => {",
        "      const list = fake.listeners.get(type) ?? []",
        "      list.push(cb)",
        "      fake.listeners.set(type, list)",
        "    },",
        "    removeEventListener: (type: string, cb: MsgListener) => {",
        "      const list = fake.listeners.get(type) ?? []",
        "      const i = list.indexOf(cb)",
        "      if (i >= 0) list.splice(i, 1)",
        "    },",
        "    postMessage: (request: unknown) => {",
        "      const id = (request as { id?: unknown })?.id",
        "      if (id !== undefined) owner.set(id, fake)",
        "      queueMicrotask(() => {",
        '        const handle = lineDiffType === "none" ? handleNone : handleWordLine',
        "        void handle(request as never).catch((e) => {",
        '          console.error("[openshare] main-thread pierre task failed", e)',
        "        })",
        "      })",
        "    },",
        "    terminate: () => {",
        "      fakes.delete(fake)",
        "    },",
        "    onmessage: null,",
        "    onerror: null,",
        "    dispatchEvent: () => false,",
        "  } as unknown as Worker",
        "}",
        "",
      ].join("\n"),
    )
  }

  // wire the fork into the kit's pool factory
  const p = join(pierreDir, "worker.ts")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: main-thread pierre pool")) {
      const before = s
      const factoryAnchor = 'workerFactory: () => new Worker(DiffsWorkerUrl, { type: "module" }),'
      if (!s.includes(factoryAnchor)) throw new Error("vendor-v2: pierre workerFactory anchor missing - upstream drifted")
      s = s.replace(factoryAnchor, "workerFactory: () => pierreWorkerFactory(lineDiffType),")
      const poolAnchor = "poolSize: 2,"
      if (!s.includes(poolAnchor)) throw new Error("vendor-v2: pierre poolSize anchor missing - upstream drifted")
      // openshare fork: bound the per-pool render caches. Upstream defaults
      // totalASTLRUCacheSize to 100 per cache (fileCache + diffCache), per
      // pool - full-file render results retained indefinitely. 24 entries
      // bounds the retention while keeping re-expansions cache-hit fast.
      // poolSize 1: each pierre worker compiles the full grammar engine
      // (~60-90MB native per process); the viewer renders sequentially
      // anyway, so a second worker buys latency it does not need.
      s = s.replace(
        poolAnchor,
        ["      poolSize: 1,", "      totalASTLRUCacheSize: 24,"].join("\r\n"),
      )
      const initAnchor = "void pool.initialize()"
      if (s.includes(initAnchor)) {
        s = s.replace(initAnchor, 'void pool.initialize().catch((e) => console.warn("[openshare] pierre pool init failed", e))')
      }
      const helpers = [
        "// openshare fork: main-thread pierre pool. Offline snapshot files run from",
        "// file://, where Worker construction throws SecurityError; instead of",
        "// degrading rendering to plain text, the same worker module code runs",
        '// in-page (./worker-shim, lazy-loaded so http pages never ship it):',
        "// identical output, no parallelism.",
        "let oshMainThreadPool: boolean | undefined",
        "function pierreMainThreadPool(): boolean {",
        "  if (oshMainThreadPool === undefined) {",
        "    // offline snapshot files and data: module pages cannot run workers",
        '    if (location.protocol === "file:" || !!(window as any).__MIRROBOT_SNAPSHOT__) return (oshMainThreadPool = true)',
        "    oshMainThreadPool = false",
        "  }",
        "  return oshMainThreadPool",
        "}",
        'function lazyMainThreadWorker(lineDiffType: "none" | "word-line"): Worker {',
        "  const listeners: Array<[string, unknown]> = []",
        "  const queue: unknown[] = []",
        "  let real: Worker | undefined",
        "  let dead = false",
        '  void import("./worker-shim").then((m) => {',
        "    if (dead) return",
        "    real = m.createMainThreadWorker(lineDiffType)",
        "    for (const [t, cb] of listeners) real.addEventListener(t, cb as never)",
        "    for (const req of queue) real.postMessage(req)",
        "    listeners.length = 0",
        "    queue.length = 0",
        '  }).catch((e) => console.error("[openshare] main-thread pierre shim failed to load", e))',
        "  return {",
        "    addEventListener: (t: string, cb: unknown) => {",
        "      if (real) real.addEventListener(t, cb as never)",
        "      else listeners.push([t, cb])",
        "    },",
        "    removeEventListener: (t: string, cb: unknown) => {",
        "      real?.removeEventListener(t, cb as never)",
        "      const i = listeners.findIndex(([t2, cb2]) => t2 === t && cb2 === cb)",
        "      if (i >= 0) listeners.splice(i, 1)",
        "    },",
        "    postMessage: (req: unknown) => {",
        "      if (real) real.postMessage(req)",
        "      else queue.push(req)",
        "    },",
        "    terminate: () => {",
        "      dead = true",
        "      real?.terminate()",
        "    },",
        "    onmessage: null,",
        "    onerror: null,",
        "    dispatchEvent: () => false,",
        "  } as unknown as Worker",
        "}",
        'function pierreWorkerFactory(lineDiffType: "none" | "word-line"): Worker {',
        "  if (!pierreMainThreadPool()) {",
        "    try {",
        '      return new Worker(DiffsWorkerUrl, { type: "module" })',
        "    } catch {",
        "      oshMainThreadPool = true",
        '      console.warn("[openshare] workers unavailable; pierre renders on the main thread")',
        "    }",
        "  }",
        "  return lazyMainThreadWorker(lineDiffType)",
        "}",
        "",
        "",
      ].join("\n")
      const fnAnchor = 'function createPool(lineDiffType: "none" | "word-line")'
      if (!s.includes(fnAnchor)) throw new Error("vendor-v2: pierre createPool anchor missing - upstream drifted")
      s = s.replace(fnAnchor, helpers + fnAnchor)
      if (s === before) throw new Error("vendor-v2: pierre worker.ts main-thread fork failed")
      writeFileSync(p, s)
    }
  }
}
// vendor fork: prompt timestamps come from the host clock. The kit renders
// "now" / "3 minutes ago" / "1 day ago", which reads wrong on a shared
// session; ours shows the time as recorded and switches the whole session to
// the reader's timezone from the header toggle (src/timefmt.ts).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/message/message-content.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: the host owns the clock")) {
      const anchor = [
        "  const stamp = createMemo(() => {",
        "    const created = props.message.time.created",
        "    const relative = relativeTime(created, now())",
        "",
        '    if (relative.unit === "now") return i18n.t("ui.message.time.justNow")',
        "",
        '    if (relative.unit === "date") return datefmt().format(created)',
        "",
        "    return i18n.t(RELATIVE_TIME_KEYS[relative.unit], { count: numfmt().format(relative.count) })",
        "  })",
      ].join("\n")
      const body = [
        "  const stamp = createMemo(() => {",
        "    const created = props.message.time.created",
        "    // openshare fork: the host owns the clock. Default is the time as",
        "    // recorded; the header toggle switches every stamp to the reader's",
        "    // timezone (both formats live in src/timefmt.ts).",
        '    return ((globalThis as any).__oshStamp?.(created) as string | undefined) ?? new Date(created).toISOString().slice(11, 16)',
        "  })",
      ].join("\n")
      if (!s.includes(anchor)) throw new Error("vendor-v2: message stamp anchor missing - upstream drifted")
      s = s.replace(anchor, body)
    }
    writeFileSync(p, s)
  }
}

// vendor fork: the shell card opts into the shared output-surface behavior
// (drag handle, clipped fade, resize listener) with data attributes; the
// scroller is named so the delegated code can find it.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    const before = s
    s = s.replace(
      '<div data-component="bash-output" data-variant="shell" dir="ltr">',
      '<div data-component="bash-output" data-variant="shell" dir="ltr" data-osh-out="shell">',
    )
    s = s.replace(
      '<div data-component="bash-output" data-variant="shell" dir="ltr" data-osh-out="shell">\n',
      '<div data-component="bash-output" data-variant="shell" dir="ltr" data-osh-out="shell">\n      <div class="osh-out-grip" data-osh-out-grip title="drag to resize - double-click resets" />\n',
    )
    s = s.replace('        data-slot="bash-scroll"\n', '        data-slot="bash-scroll"\n        data-osh-scroll\n')
    if (s === before) throw new Error("vendor-v2: shell card anchors missing - upstream drifted")
    writeFileSync(p, s)
  }
}
// vendor fork: calmer word emphasis inside diffs. On a rewritten line every
// word counts as changed, so the 0.4 (dark) / 0.2 (light) fill painted the
// whole line as a saturated band; 0.3 / 0.16 keeps the changed words
// distinct without turning the card into a colour block.
{
   const p = join(ROOT, "vendor/session-ui-v2/src/pierre/index.ts")
   if (existsSync(p)) {
     let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
     if (!s.includes("rgb(from var(--v2-green-600) r g b / 0.16)")) {
       const before = s
       s = s
         .replace(
           "    rgb(from var(--v2-green-600) r g b / 0.2),\n    rgb(from var(--v2-green-600) r g b / 0.4)",
           "    rgb(from var(--v2-green-600) r g b / 0.16),\n    rgb(from var(--v2-green-600) r g b / 0.3)",
         )
         .replace(
           "    rgb(from var(--v2-red-600) r g b / 0.2),\n    rgb(from var(--v2-red-600) r g b / 0.4)",
           "    rgb(from var(--v2-red-600) r g b / 0.16),\n    rgb(from var(--v2-red-600) r g b / 0.3)",
         )
       if (s === before) throw new Error("vendor-v2: diff emphasis anchor missing - upstream drifted")
       writeFileSync(p, s)
     }
   }
 }

// The light-mode text/separator overrides are ordinary outer CSS declarations
// in app.css targeting `diffs-container`; no :host self referential override is
// needed here (outer declarations win over the shadow host's normal styles).

// vendor fork: aliasing the library's default theme names. A worker bundle can
// evaluate its module graph twice (vite dev serves the entry and a plain copy
// under different URLs), leaving a copy that renders with DEFAULT_THEMES
// ("pierre-dark"/"pierre-light") instead of the pool theme; every task in that
// copy throws "Theme ... has not been resolved". Registering the default names
// as aliases of the same palette and initializing with them means every copy
// resolves, handshake or not. Palette unchanged; only the names differ.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/pierre/index.ts")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: default theme aliases")) {
      const before = s
      s = s.replace(
        'registerCustomTheme(OpenCodeTheme.name, () => Promise.resolve(OpenCodeTheme), "zed")\n',
        'registerCustomTheme(OpenCodeTheme.name, () => Promise.resolve(OpenCodeTheme), "zed")\n' +
          "// openshare fork: default theme aliases (see VENDOR.md)\n" +
          'const oshAliasedTheme = (name: string) => ({ ...OpenCodeTheme, name })\n' +
          'registerCustomTheme("pierre-dark", () => Promise.resolve(oshAliasedTheme("pierre-dark")), "zed")\n' +
          'registerCustomTheme("pierre-light", () => Promise.resolve(oshAliasedTheme("pierre-light")), "zed")\n',
      )
      s = s.replace(
        "export const highlightOptions = { theme: OpenCodeTheme.name, preferredHighlighter: \"highlights\" } as const",
        "export const highlightOptions = {\n  theme: { dark: \"pierre-dark\", light: \"pierre-light\" },\n  preferredHighlighter: \"highlights\",\n} as const",
      )
      if (s === before || !s.includes("oshAliasedTheme")) throw new Error("vendor-v2: theme alias anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: file-change tools never merge with each other inside a
// context group. Grouping groups individual tools, so edit/write/patch each
// render as their own expandable card; the merged CurrentFileToolGroup
// showed one aggregate row for N edits with broken expansion. Literal
// anchors; throws on upstream drift.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: file-change tools NEVER merge")) {
      const nl = "\n"
      const A = ["      if (isFileChangeTool(tool) && Array.isArray(previous) && previous[0] && isFileChangeTool(previous[0])) {", "        previous.push(tool)", "", "        return groups", "      }"].join(nl)
      const B = ["      // openshare fork: file-change tools NEVER merge with each other - each", "      // edit/write/patch renders as its own expandable card inside the group,", "      // exactly like every other tool", "      if (isFileChangeTool(tool)) {", "        groups.push([tool])", "", "        return groups", "      }"].join(nl)
      if (!s.includes(A)) throw new Error("vendor-v2: file-tools-merge anchor missing - upstream drifted")
      s = s.replace(A, B)
      writeFileSync(p, s)
    }
  }
}

// vendor fork: grouped rows all EXPAND. Upstream renders glob/grep/list
// inside a context group as a STATIC trigger row (no Collapsible at all, so
// grouped searches cannot expand) and file-change tools as an aggregate
// CurrentFileToolGroup accordion. Both branches now fall through to
// ToolDisplay + our registry renderers: real expandable bodies, patch
// diffs, per-card toggles, and each tool expands like its ungrouped self.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: glob/grep/list expand like every other grouped tool")) {
      const A = 'when={tool().state.status !== "error" && ["glob", "grep", "list"].includes(tool().name)}'
      const B = 'when={false /* openshare fork: glob/grep/list expand like every other grouped tool - the upstream static trigger row has NO collapsible, so grouped searches can never expand. ToolDisplay + our registry renderers give them real bodies. The static-row markup below stays unreachable for reference. */}'
      if (!s.includes(A)) throw new Error("vendor-v2: glob/grep static-row anchor missing - upstream drifted")
      s = s.replace(A, B)
      const C = "when={isFileChangeTool(tool())}"
      const D = 'when={false /* openshare fork: file-change tools render as their own ToolDisplay cards - CurrentFileToolGroup is an aggregate accordion that does not fit single edit/write cards with patch diffs */}'
      if (!s.includes(C)) throw new Error("vendor-v2: file group render anchor missing - upstream drifted")
      s = s.replace(C, D)
      writeFileSync(p, s)
    }
  }
}

// vendor fork: reads keep their own renderer so their output can expand.
// Upstream (fresh) routes every `read` inside a context group into
// CurrentReadToolGroup, whose expanded state only lists filenames; and a
// detail-less read becomes a top-level "read" group. Our share pages want
// the file body available, so: reads use the ordinary ToolDisplay row
// (which our viewer overrides), inside groups and outside them.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: reads stay ordinary rows")) {
      const before = s
      s = s.replace(
        / {26}when=\{!currentToolGroupedRead\(tool\(\)\)\}/,
        `                          when={true /* openshare fork: reads stay ordinary rows so their output can expand */}`,
      )
      if (s === before) throw new Error("vendor-v2: context read-group anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: read-of-image attachments reach the renderers. The v1 host
// stores an image read as state.attachments (data URLs); upstream never
// forwards state attachments, so the viewer's read renderer can never show
// the picture. Three edits: ToolProps gains `attachments?: unknown`, and
// both ToolDisplay call sites (grouped tools in tool-renderer.tsx, lone
// tools in current-message.tsx) pass tool().state.attachments through.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("attachments?: unknown")) {
      const before = s
      s = s.replace(
        "  status?: string\n  hideDetails?: boolean",
        "  status?: string\n  /** read-of-image carries the file as v1 attachments (data URLs) */\n  attachments?: unknown\n  hideDetails?: boolean",
      )
      s = s.replace(
        /(\n {40}status=\{tool\(\)\.state\.status\})/,
        `$1\n                                        attachments={(tool().state as { attachments?: unknown }).attachments}`,
      )
      if (!s.includes("attachments?: unknown") || !s.includes(".state as { attachments?: unknown }).attachments")) {
        throw new Error("vendor-v2: attachments fork anchors missing - upstream drifted")
      }
      if (s === before) throw new Error("vendor-v2: attachments fork did not change anything")
      writeFileSync(p, s)
    }
  }
}
{
  const p = join(ROOT, "vendor/session-ui-v2/src/message/current-message.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("attachments={(tool().state")) {
      const before = s
      s = s.replace(
        /(\n {12}error=\{currentToolError\(tool\(\)\)\}\n)/,
        "$1            attachments={(tool().state as { attachments?: unknown }).attachments}\n",
      )
      if (s === before) throw new Error("vendor-v2: current-message attachments anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}
// vendor fork (current-message.tsx): a lone thought streams too. Upstream
// passes `streaming={false}` to the ungrouped reasoning part; only the
// context group (session-timeline-row.tsx) computes it, so a thought that
// is not grouped with tools never showed the live line under "Thinking".
// The group's rule, with the session's busy state asked through the
// viewer's bridge (share-viewer src/working-known.ts).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/message/current-message.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("oshThoughtStreaming")) {
      const before = s
      s = s.replace(
        ["          <AssistantReasoningContent", "            id={props.contentID}", "            content={content()}", "            streaming={false}"].join("\n"),
        ["          <AssistantReasoningContent", "            id={props.contentID}", "            content={content()}", "            streaming={oshThoughtStreaming(props.message, content())}"].join("\n"),
      )
      if (s === before) throw new Error("vendor-v2: lone thought streaming anchor missing - upstream drifted")
      s = s.replace(
        ["export function SessionAssistantContent(props: {"].join("\n"),
        ["// openshare fork: the context group's streaming rule (session-timeline-row.tsx)", "// for a thought that is not grouped with tools: the message is an unfinished", "// reply, the thought is its last content and unfinished itself, and the", "// session works. Upstream passed `streaming={false}` here, so a lone thought", "// never showed the live line under \"Thinking\". The session's state is asked", "// through the viewer's bridge (share-viewer src/working-known.ts: the page", "// shows one timeline at a time); where no bridge answers, the message alone", "// decides", "const oshThoughtStreaming = (message: SessionMessageAssistant, content: SessionMessageAssistant[\"content\"][number]) =>", "  message.time.completed === undefined &&", "  !message.error &&", "  !message.retry &&", "  message.content.at(-1) === content &&", "  content.type === \"reasoning\" &&", "  content.time?.completed === undefined &&", "  ((globalThis as { __oshSessionBusy?: () => boolean }).__oshSessionBusy?.() ?? true)", "export function SessionAssistantContent(props: {"].join("\n"),
      )
      if (!s.includes("const oshThoughtStreaming")) throw new Error("vendor-v2: lone thought streaming helper missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: subagent cards link to the paired CHILD PROMPT, not just
// the child session. A child can hold several prompts (later calls,
// auto-continues); metadata.promptID on the task part resolves the exact
// one (plugin stamp, with the viewer's old-share text-coverage fallback
// written onto the same field at fold time). data.tsx's href/navigate
// signatures gain the optional anchor; the task card passes it through,
// so plain clicks SPA-navigate and middle/ctrl-click opens the anchored
// URL.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/context/data.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("anchor?: string")) {
      // per-anchor assertions: a whole-block comparison passes when only
      // ONE of the two signatures applied, silently shipping the other
      // un-typed
      const a1 = "export type NavigateToSessionFn = (sessionID: string) => void"
      const a2 = "export type SessionHrefFn = (sessionID: string) => string"
      if (!s.includes(a1)) throw new Error("vendor-v2: data.tsx NavigateToSessionFn anchor missing - upstream drifted")
      if (!s.includes(a2)) throw new Error("vendor-v2: data.tsx SessionHrefFn anchor missing - upstream drifted")
      s = s.replace(a1, "export type NavigateToSessionFn = (sessionID: string, anchor?: string) => void")
      s = s.replace(a2, "export type SessionHrefFn = (sessionID: string, anchor?: string) => string")
      writeFileSync(p, s)
    }
  }
  const t = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(t)) {
    let s = readFileSync(t, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: the paired child prompt anchors the card's link")) {
      const A = `    const childSessionId = createMemo(
      () => metadata().sessionID || taskSession(input().description, data.sessionID, data.store.session),
    )`
      if (!s.includes(A)) throw new Error("vendor-v2: task childSessionId memo anchor missing - upstream drifted")
      s = s.replace(
        A,
        A + `

    // openshare fork: the paired child prompt anchors the card's link
    // (metadata.promptID - plugin stamp, or the viewer's old-share
    // text-coverage fallback written onto the same field at fold time)
    const promptAnchor = createMemo(() =>
      typeof metadata().promptID === "string" ? (metadata().promptID as string) : undefined,
    )`,
      )
      const B = "    const href = createMemo(() => sessionLink(childSessionId(), data.sessionHref))"
      if (!s.includes(B)) throw new Error("vendor-v2: task href memo anchor missing - upstream drifted")
      s = s.replace(
        B,
        `    const href = createMemo(() => {
      // openshare fork: sessionHref takes the prompt anchor so
      // middle/ctrl-click lands on the paired prompt too
      const id = childSessionId()
      if (!id) return undefined
      return data.sessionHref?.(id, promptAnchor())
    })`,
      )
      const C = `    const open = () => {
      const id = childSessionId()

      if (!id) return
      data.navigateToSession?.(id)
    }`
      if (!s.includes(C)) throw new Error("vendor-v2: task open() anchor missing - upstream drifted")
      s = s.replace(C, C.replace("data.navigateToSession?.(id)", "data.navigateToSession?.(id, promptAnchor())"))
      // the metadata schema keeps the promptID field through decoding
      const E = "    name: optional(Schema.String),\n    provider: optional(Schema.String),\n    sessionID: optional(Schema.String),"
      if (!s.includes(E)) throw new Error("vendor-v2: toolMetadata schema anchor missing - upstream drifted")
      s = s.replace(E, E + "\n    promptID: optional(Schema.String),")
      // the subagent card anchors to its paired child prompt the same
      // way (the viewer's fallback writes promptID onto subagent parts)
      const F = "  const taskHref = createMemo(() => sessionLink(taskId(), data.sessionHref))"
      if (!s.includes(F)) throw new Error("vendor-v2: subagent taskHref anchor missing - upstream drifted")
      s = s.replace(
        F,
        `  const taskHref = createMemo(() => {
    // openshare fork: the subagent card anchors to the paired child
    // prompt like the task card does (plugin promptID stamp or the
    // viewer's old-share fallback writes it onto this part too).
    // toolMetadata directly - the \`metadata\` memo is declared further
    // down and solid memos evaluate eagerly (TDZ)
    const meta = toolMetadata(props.metadata)
    const anchor = props.tool === "subagent" && typeof meta.promptID === "string" ? (meta.promptID as string) : undefined
    return sessionLink(taskId(), data.sessionHref, anchor)
  })`,
      )
      const G = `function sessionLink(id: string | undefined, href?: (id: string) => string | undefined) {
  if (!id) return undefined

  return href?.(id)
}`
      if (!s.includes(G)) throw new Error("vendor-v2: sessionLink anchor missing - upstream drifted")
      s = s.replace(
        G,
        `// openshare fork: optional prompt anchor rides the link hash so the
// subagent card lands on the paired child prompt (same contract as the
// task card's sessionHref)
function sessionLink(id: string | undefined, href?: (id: string, anchor?: string) => string | undefined, anchor?: string) {
  if (!id) return undefined

  return href?.(id, anchor)
}`,
      )
      writeFileSync(t, s)
    }
  }
}

// vendor fork: reads no longer MERGE inside a context group. Upstream
// collapses consecutive reads into one inner array, rendered as the inline
// CurrentReadToolGroup subtitle row, but our forks bypass that renderer, so
// the merged array flows into a single ToolDisplay row that shows only
// group()[0] ("Used 4 Read" expands to one row, three reads invisible).
// Reads render as individual expandable rows, like every other grouped
// tool.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: reads no longer merge inside a context group")) {
      const nl = "\n"
      const A = [
        "      if (",
        "        currentToolGroupedRead(tool) &&",
        "        Array.isArray(previous) &&",
        "        previous[0] &&",
        "        currentToolGroupedRead(previous[0])",
        "      ) {",
        "        previous.push(tool)",
        "",
        "        return groups",
        "      }",
      ].join(nl)
      const B = [
        "      // openshare fork: reads no longer merge inside a context group - the",
        "      // merged array rendered through one ToolDisplay row showing only the",
        "      // first tool (\"Used 4 Read\" expands to a single row). Reads stay",
        "      // individual expandable rows, like every other grouped tool;",
        "      // CurrentReadToolGroup is bypassed below either way.",
      ].join(nl)
      if (!s.includes(A)) throw new Error("vendor-v2: read-merge anchor missing - upstream drifted")
      s = s.replace(A, B)
      writeFileSync(p, s)
    }
  }
}

// vendor fork: the subagent hover hint as a REAL element. The hint needs
// to carve room below the card without touching the card's bordered box;
// CSS-only attempts (:has() on ancestors, ::after on wrappers) broke in
// views whose nesting differs (flex-row trigger containers put the
// pseudo-element mid-page). A wrapper div + span element is deterministic
// in every view: the wrap is a block flex-item, the hint sits in-flow
// under the card, height-animated from 0 (app.css styles it).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("osh-task-wrap")) {
      const nl = "\n"
      // upstream reformatted the card div between revs (multi-line vs
      // single-line attributes) — match either shape
      const openA = s.includes('    const trigger = () => (\n      <div data-component="task-tool-card">')
        ? ['    const trigger = () => (', '      <div data-component="task-tool-card">'].join(nl)
        : ['    const trigger = () => (', '      <div', '        data-component="task-tool-card"'].join(nl)
      // card attrs: the running animation hook + the agent type color var
      const openA2 = openA.replace(
        /(      <div data-component="task-tool-card")>/,
        '$1 data-running={running() ? "" : undefined} style={{ "--osh-agent": oshAgentColor(input()?.agent) || undefined }}>',
      ).replace(
        /(      <div\n        data-component="task-tool-card")/,
        '$1\n        data-running={running() ? "" : undefined}\n        style={{ "--osh-agent": oshAgentColor(input()?.agent) || undefined }}',
      )
      const openB = openA2.replace(
        /(      <div)/,
        [
          "      // openshare fork: .osh-task-wrap carries the in-flow hint below the",
          '      // card (app.css: height 0 -> 22px on hover; the card box never grows).',
          '      // data-running drives the sweep animation; --osh-agent paints the card',
          '      // in its type color (src/agent-colors.ts).',
          '      <div class="osh-task-wrap">',
          "$1",
        ].join(nl),
      )
      // close anchor rides the task-unique `delegating()` Show that follows
      const closeA = ["      </div>", "    )", "", "    return (", "      <Show", "        when={delegating()}"].join(nl)
      const closeB = [
        "      </div>",
        "      </div>",
        "    )",
        "",
        "    return (",
        "      <Show",
        "        when={delegating()}",
      ].join(nl)
      if (!s.includes(openA)) throw new Error("vendor-v2: task trigger open anchor missing - upstream drifted")
      if (!s.includes(closeA)) throw new Error("vendor-v2: task trigger close anchor missing - upstream drifted")
      s = s.replace(openA, openB).replace(closeA, closeB)
      writeFileSync(p, s)
    }
  }
}

// vendor fork: unregistered tools fall back to the catch-all output card
// (ctx_*, MCP tools) registered under name "*"; without this upstream
// returns undefined for every unknown tool and the row renders nothing.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes('state["*"]?.render')) {
      const anchor = ["function getTool(name: string) {", "  return state[name]?.render", "}"].join("\n")
      const body = [
        "function getTool(name: string) {",
        "  // openshare fork: unregistered tools fall back to the catch-all renderer",
        '  return state[name]?.render ?? state["*"]?.render',
        "}",
      ].join("\n")
      if (!s.includes(anchor)) throw new Error("vendor-v2: getTool anchor missing - upstream drifted")
      s = s.replace(anchor, body)
      writeFileSync(p, s)
    }
  }
}

// vendor fork: per-agent colors for task cards. explore is blue, general
// dark red, every other type takes the next free palette slot in first-use
// order (stable for the page); past ten types, colors are generated by
// golden-angle hue steps so no two types ever share one. Inserted above
// taskAgentName; the card reads it through the --osh-agent style var.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    // guard on the DEFINITION, not the name: the card fork above already
    // inserts an oshAgentColor(...) usage, which would defeat a name guard
    if (!s.includes("function oshAgentColor")) {
      const anchor = "export function taskAgentName("
      const block = [
        "// openshare fork: per-agent colors. explore is blue, general dark red, and",
        "// every other type takes the next free slot in first-use order, so one",
        "// session always paints the same assignment.",
        'const OSH_AGENT_NAMED: Record<string, string> = { explore: "#5b9cf6", general: "#d65454" }',
        "const OSH_AGENT_PALETTE = [",
        '  "#5b9cf6", // blue',
        '  "#d65454", // dark red',
        '  "#e08a54", // orange',
        '  "#c9c05a", // khaki',
        '  "#8fc772", // green',
        '  "#4fc9a0", // mint',
        '  "#57b9d6", // cyan',
        '  "#a78bfa", // violet',
        '  "#d577c7", // magenta',
        '  "#e58fb0", // pink',
        "]",
        "const oshAgentAssigned = new Map<string, string>()",
        "let oshAgentSeq = 0",
        "function oshAgentColor(agent: string | undefined): string {",
        '  if (!agent) return ""',
        "  const hit = oshAgentAssigned.get(agent)",
        "  if (hit) return hit",
        "  const used = new Set(oshAgentAssigned.values())",
        "  // past the base palette, colors are GENERATED (golden-angle hue steps)",
        "  // so two types never share a color, however many appear",
        "  const generated = () => {",
        "    oshAgentSeq += 1",
        "    return `hsl(${(oshAgentSeq * 137) % 360} 62% 64%)`",
        "  }",
        "  const color = OSH_AGENT_NAMED[agent] ?? OSH_AGENT_PALETTE.find((c) => !used.has(c)) ?? generated()",
        "  oshAgentAssigned.set(agent, color)",
        "  return color",
        "}",
        "// openshare fork: the footers tint an agent's name the same way (message-content.tsx",
        "// reads this bridge: a cross-import between the two vendored modules would cycle)",
        ";(globalThis as any).__oshAgentColor = oshAgentColor",
        "",
        "",
      ].join("\n")
      if (!s.includes(anchor)) throw new Error("vendor-v2: taskAgentName anchor missing - upstream drifted")
      s = s.replace(anchor, block + anchor)
      writeFileSync(p, s)
    }
  }
}

// vendor fork: grouped task rows label the agent that ACTUALLY ran.
// Upstream's toolTitle switch ignores the task input's agent entirely
// (always ui.tool.agent.default). The viewer's fold (subagent-map.ts)
// rewrites part.input.agent from the plugin-stamped metadata.agent
// (authoritative) or the old-share fallback; subagent_type stays as a
// last-resort fallback. The task ROW itself reads the agent natively
// since v2.0.18 (taskAgentName at the call site).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: grouped label prefers the stamped agent")) {
      const before = s
      // two upstream shapes: the ternary in the group label (older revs)
      // and the toolTitle switch case (newer revs)
      s = s.replace(
        /    case "subagent":\r?\n      return i18n\.t\("ui\.tool\.agent\.default"\)/,
        '    case "subagent":\n      // openshare fork: grouped label prefers the stamped agent (the fold\n      // rewrites state.input.agent from metadata.agent)\n      return taskAgentName((tool as any).state?.input?.agent ?? (tool as any).state?.input?.subagent_type, undefined) ?? i18n.t("ui.tool.agent.default")',
      )
      s = s.replace(
        /: part\.name === "subagent"\r?\n\s*\? i18n\.t\("ui\.tool\.agent\.default"\)/,
        ': part.name === "subagent"\n                  // openshare fork: grouped label prefers the stamped agent\n                  // (fold rewrites state.input.agent from metadata.agent)\n                  ? taskAgent((part as any).state?.input?.agent ?? (part as any).state?.input?.subagent_type, undefined).name ?? i18n.t("ui.tool.agent.default")',
      )
      if (s === before) throw new Error("vendor-v2: grouped agent label anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// vendor fork: the generic fallback (mcp tools, plugin tools like ctx_*)
// showed only "Called <tool>" and its input summary - the OUTPUT was dropped,
// so those calls were unreadable on a share page.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/components/basic-tool.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: generic tools show output")) {
      let before = s
      s = s.replace(/export function GenericTool\(props: \{[^}]*\}\) \{/, (m) =>
        m.replace(
          /input\?: (GenericToolInput|Record<string, unknown>)/,
          "input?: $1\n  /** openshare fork: generic tools show output */\n  output?: string\n  metadata?: Record<string, unknown>",
        ),
      )
      if (s === before) throw new Error("vendor-v2: GenericTool signature anchor missing")
      before = s
      // openshare fork: generic rows read like shell rows - BOLD tool name
      // as the title ("ctx_reduce"), args stay in subtitle/args slots
      s = s.replace('title: i18n.t("ui.basicTool.called", { tool: props.tool }),', "title: props.tool,")
      if (s === before) throw new Error("vendor-v2: GenericTool title anchor missing")
      before = s
      s = s.replace(/(\r?\n      hideDetails=\{props\.hideDetails\}\r?\n    \/>\r?\n  \)\r?\n\})/, `
      hideDetails={props.hideDetails}
    >
      <Show when={typeof props.output === "string" && props.output}>
        <pre data-component="tool-output" data-scrollable tabIndex={0} class="osh-pre">
          {props.output}
        </pre>
      </Show>
    </BasicTool>
  )
}`)
      if (s === before) throw new Error("vendor-v2: GenericTool body anchor missing")
      writeFileSync(p, s)
    }

    // openshare fork: keepMounted keeps the collapsible content MOUNTED
    // when closed (forceMount) - the reasoning panel animates its collapse,
    // which Kobalte otherwise makes impossible by unmounting closed
    // content. The tool-pour fork below carries the mechanism for every
    // other tool; reasoning still passes keepMounted explicitly.
    if (!s.includes("openshare fork: keepMounted keeps the collapsible content MOUNTED")) {
      const nl = "\n"
      const must = (cond, what) => {
        if (!cond) throw new Error("vendor-v2: keepMounted fork failed (" + what + ") - upstream drifted")
      }
      let before = s
      s = s.replace(
        ["  locked?: boolean", "  rail?: boolean"].join(nl),
        ["  locked?: boolean", "  /** openshare fork: keepMounted keeps the collapsible content MOUNTED", "   *  when closed (forceMount) so a collapse animation can run. */", "  keepMounted?: boolean", "  /** opt out of the openshare tool-height motion for lazily rendered", "   *  file bodies (read/write/edit), which own complex pierre layout", "   *  inside shadow roots and use the kit's original instant mounting. */", "  pour?: boolean", "  rail?: boolean"].join(nl),
      )
      must(s !== before, "props decl")
      before = s
      s = s.replace(
        ["    <Collapsible", "      open={open()}", "      onOpenChange={props.locked ? undefined : handleOpenChange}"].join(nl),
        ["    <Collapsible", "      // openshare fork: forceMount is a ROOT prop (kobalte reads it in", "      // CollapsibleRoot.shouldMount); on Content it is silently ignored", "      forceMount={props.keepMounted || undefined}", "      open={open()}", "      onOpenChange={props.locked ? undefined : handleOpenChange}"].join(nl),
      )
      must(s.includes("forceMount={props.keepMounted || undefined}"), "root forceMount")
      writeFileSync(p, s)
    }

    // openshare fork (tool pour): thinking's expand/collapse on plain tool
    // cards that have ordinary Solid bodies. Pierre-driven file cards opt out:
    // they retain the kit's direct mounting, so there is no staged height.
    // The opted-in content mounts at height 0 then releases its measured
    // height; a close remains mounted for the height transition.
    if (!s.includes("openshare fork (tool pour)")) {
      const nl = "\n"
      const must = (cond, what) => {
        if (!cond) throw new Error("vendor-v2: tool-pour fork failed (" + what + ") - upstream drifted")
      }
      let before = s
      s = s.replace(
        "import {\n  createEffect,\n  createMemo,\n  For,",
        "import {\n  createEffect,\n  createMemo,\n  createRenderEffect,\n  createSignal,\n  For,",
      )
      must(s !== before, "createSignal import")
      before = s
      s = s.replace(
        ['  const open = () => props.open ?? state.open',
         "  const ready = () => state.ready",
         '  const pending = () => props.status === "streaming" || props.status === "running"',
         '  const hasChildren = () => props.hasContent ?? (props.defer ? "children" in props : props.children)'].join(nl),
        ['  const open = () => props.open ?? state.open',
         "  const ready = () => state.ready",
         '  const pending = () => props.status === "streaming" || props.status === "running"',
         '  const hasChildren = () => props.hasContent ?? (props.defer ? "children" in props : props.children)',
         "",
         "  // openshare fork (tool pour): opted-in plain tool content stays mounted",
         "  // through collapse so the height transition runs both directions. Lazy",
         "  // pierre file bodies opt out and keep upstream's immediate unmount.",
         "  const [animAlive, setAnimAlive] = createSignal(false)",
         "  let animCloseTimer: ReturnType<typeof setTimeout> | undefined",
         "  let pourRoot: HTMLElement | undefined",
         "  // true only across an OPEN->CLOSED transition: the effect below also",
         "  // runs at mount for every born-closed card, and those must not mark",
         "  // themselves as closing (no wipe ever ran)",
         "  let oshWasOpen = false",
         "  let oshWipeTimer: ReturnType<typeof setTimeout> | undefined",
         "  const pourContent = () => pourRoot?.querySelector(':scope > [data-slot=\"collapsible-content\"]') as HTMLElement | undefined",
         "  onCleanup(() => {",
         "    if (animCloseTimer) clearTimeout(animCloseTimer)",
         "    if (oshWipeTimer) clearTimeout(oshWipeTimer)",
         "  })",
         "  createRenderEffect(",
         "    on(",
         "      open,",
          "      (value) => {",
          "        if (props.pour === false) return",
          "        if (animCloseTimer) {",
          "          clearTimeout(animCloseTimer)",
         "          animCloseTimer = undefined",
         "        }",
         "        if (oshWipeTimer) {",
         "          clearTimeout(oshWipeTimer)",
         "          oshWipeTimer = undefined",
         "        }",
         "        if (value) {",
         "          pourRoot?.removeAttribute(\"data-osh-closing\")",
         "          oshWasOpen = true",
         "          if (!animAlive()) {",
         "            // stage a newly mounted body at 0 before its release below;",
         "            // lazy bodies can mount a few frames after the trigger, so the",
         "            // release retries until content has a real height",
         "            setAnimAlive(true)",
         "            pourRoot?.style.setProperty(\"--osh-pour-h\", \"0px\")",
         "            let tries = 0",
         "            const release = () => {",
         "              const el = pourContent()",
         "              const h = el?.scrollHeight ?? 0",
         "              if (h > 0 || ++tries > 36) {",
         "                if (el && h > 0) {",
         "                  // Commit the staged zero before the real height: a",
         "                  // shared mount/release frame cannot start a height",
         "                  // transition without a committed old style",
         "                  pourRoot?.style.setProperty(\"--osh-pour-h\", \"0px\")",
         "                  void el.offsetHeight",
         "                  pourRoot?.style.setProperty(\"--osh-pour-h\", `${h}px`)",
         "                  // Natural height resumes after the pour so later child",
         "                  // growth and output dragging aren't clipped by this value",
         "                  animCloseTimer = setTimeout(() => pourRoot?.style.removeProperty(\"--osh-pour-h\"), 300)",
         "                } else {",
         "                  pourRoot?.style.removeProperty(\"--osh-pour-h\")",
         "                }",
         "                return",
         "              }",
         "              requestAnimationFrame(release)",
         "            }",
         "            requestAnimationFrame(release)",
         "            return",
         "          }",
         "          setAnimAlive(true)",
         "          // reopened while the close was still running: the pinned",
         "          // close-time height must release again or later growth stays",
         "          // trapped at the old measurement",
         "          animCloseTimer = setTimeout(() => pourRoot?.style.removeProperty(\"--osh-pour-h\"), 300)",
         "        } else {",
         "          const wasOpen = oshWasOpen",
         "          oshWasOpen = false",
         "          const h = wasOpen ? (pourContent()?.scrollHeight ?? 0) : 0",
         "          if (h > 0) pourRoot?.style.setProperty(\"--osh-pour-h\", `${h}px`)",
         "          // mark the closing card LATE: the top fade mask only needs to",
         "          // exist for the sweep's final pixels (the remnant forms there),",
         "          // and arming at click fades the card top for the whole close",
         "          if (wasOpen) oshWipeTimer = setTimeout(() => pourRoot?.setAttribute(\"data-osh-closing\", \"\"), 190)",
         "          animCloseTimer = setTimeout(() => {",
         "            setAnimAlive(false)",
         "            if (oshWipeTimer) clearTimeout(oshWipeTimer)",
         "            pourRoot?.removeAttribute(\"data-osh-closing\")",
         "            pourRoot?.style.removeProperty(\"--osh-pour-h\")",
         "            if (props.defer) setState(\"ready\", false)",
         "            // the last painted frame of the shrinking box can survive the",
         "            // unmount as a 1px compositor remnant; one opacity nudge forces",
         "            // the layer to rebuild (invisible, two frames)",
         "            const row = pourRoot?.closest(\"[data-row-key],[data-timeline-row]\") as HTMLElement | undefined",
         "            if (row) {",
         "              row.style.opacity = \"0.999\"",
         "              requestAnimationFrame(() => row.style.removeProperty(\"opacity\"))",
         "            }",
         "          }, 420)",
         "        }",
         "      },",
         "      { defer: false },",
         "    ),",
         "  )"].join(nl),
      )
      must(s !== before, "animAlive block")
        // "ready" controls the lazy body independently of the content box;
        // opted-in tools finish closing before it is dropped; file cards
        // retain the kit's immediate disposal.
        before = s
        s = s.replace(
          ['        if (!value) {',
           "          cancel()",
           '          setState("ready", false)',
           "",
           "          return",
           "        }"].join(nl),
          ['        if (!value) {',
           "          cancel()",
           "          // File cards keep upstream's immediate lazy-body disposal; plain",
           "          // tool bodies stay until the collapse has finished",
           '          if (props.pour === false) setState("ready", false)',
           "          return",
           "        }"].join(nl),
        )
        must(s !== before, "defer-ready fork")
      before = s
      s = s.replace(
        ['  const handleOpenChange = (value: boolean) => {',
         '    if (pending() && !props.allowOpenWhilePending) return',
         "",
         "    if (props.locked && !value) return",
         "    setOpen(value)",
         "  }"].join(nl),
        ['  const handleOpenChange = (value: boolean) => {',
         '    if (pending() && !props.allowOpenWhilePending) return',
         "",
         "    if (props.locked && !value) return",
         "    setOpen(value)",
         "  }",
         "",
         "  // openshare fork (tool pour): the render effect above owns all staging;",
         "  // the kit's open handler also keeps its native pending/locked guards"].join(nl),
       )
       must(s !== before, "native open handler retained")
      before = s
      s = s.replace(
        ['      // openshare fork: forceMount is a ROOT prop (kobalte reads it in',
         "      // CollapsibleRoot.shouldMount); on Content it is silently ignored",
         "      forceMount={props.keepMounted || undefined}",
         "      open={open()}",
         "      onOpenChange={props.locked ? undefined : handleOpenChange}"].join(nl),
        ['      ref={(el) => (pourRoot = el)}',
         "      // openshare fork: forceMount is a ROOT prop (kobalte reads it in",
         "      // CollapsibleRoot.shouldMount); on Content it is silently ignored.",
          "      // animAlive mounts the content through close animations and the",
          "      // staged pour (see the fork block above); excluded file cards keep",
          "      // the kit's normal lifecycle",
          "      forceMount={props.keepMounted || (props.pour !== false ? animAlive() : undefined) || undefined}",
          "      data-osh-pour={props.pour === false ? undefined : \"\"}",
          "      open={open()}",
          "      onOpenChange={props.locked ? undefined : handleOpenChange}"].join(nl),
      )
      must(s.includes('forceMount={props.keepMounted || (props.pour !== false ? animAlive() : undefined) || undefined}'), "root forceMount file opt-out")
      writeFileSync(p, s)
    }
  }
}

// A tool group's parts list filtered on open; preserving it during the close
// keeps the group's height animation from dominating an empty body. The
// closing state sits ABOVE items (createMemo evaluates eagerly - a TDZ
// otherwise) and is driven by a render effect so programmatic closes
// (disclosure resets, search expansion) behave like click closes.
{
  const p = join(ROOT, "vendor/session-ui-v2/src/tools/tool-renderer.tsx")
  if (!readFileSync(p, "utf8").includes("openshare fork: closing group bodies")) {
    const nl = "\n"
    let s = readFileSync(p, "utf8").replace(/\r\n/g, nl)
    let before = s
    s = s.replace(
      "  createEffect,\n  createMemo,\n  createSignal,",
      "  createEffect,\n  createMemo,\n  createRenderEffect,\n  createSignal,",
    )
    if (s === before) throw new Error("vendor-v2: tool-renderer import anchor missing")
    before = s
    s = s.replace(
      "  const items = createMemo(() =>\n    (props.open ? props.parts : []).reduce<",
      [
        "  // openshare fork: closing group bodies stay mounted through BasicTool's",
        "  // pour, then drop with the content unmount. Declared ABOVE items (the",
        "  // eager createMemo would hit a TDZ otherwise) and driven by a render",
        "  // effect on props.open so PROGRAMMATIC closes (disclosure resets, search",
        "  // expansion) animate the same as click closes; defer:true keeps groups",
        "  // born closed from mounting their parts.",
        "  const [closing, setClosing] = createSignal(false)",
        "  let closingTimer: ReturnType<typeof setTimeout> | undefined",
        "  onCleanup(() => closingTimer && clearTimeout(closingTimer))",
        "  createRenderEffect(",
        "    on(",
        "      () => props.open,",
        "      (open) => {",
        "        setClosing(!open)",
        "        if (closingTimer) clearTimeout(closingTimer)",
        "        if (!open) closingTimer = setTimeout(() => setClosing(false), 420)",
        "      },",
        "      { defer: true },",
        "    ),",
        "  )",
        "",
        "  const items = createMemo(() =>",
        "    (props.open || closing() ? props.parts : []).reduce<",
      ].join(nl),
    )
    if (s === before) throw new Error("vendor-v2: group items anchor missing")
    writeFileSync(p, s)
  }
}

// vendor fork: the row spacing union gains "message" - the break between two
// assistant messages inside one turn (v1 separated responses; so do we).
{
  const p = join(ROOT, "vendor/session-ui-v2/src/timeline/timeline-row.ts")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: message spacing")) {
      const before = s
      s = s
        .split('spacing?: "tool" | "content"')
        .join('spacing?: "tool" | "content" | "message" /* openshare fork: message spacing */')
      if (s === before) throw new Error("vendor-v2: spacing type anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// openshare fork: agent transition chip on user rows (renders the
// plugin-stamped metadata.agentSwitch, never computes anything)
{
  const p = join(ROOT, "vendor/session-ui-v2/src/timeline/session-timeline-row.tsx")
  if (existsSync(p)) {
    {
      let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
      if (!s.includes("osh-agent-switch")) {
        const before = s
        s = s.replace(
          /(\r?\n\s*<div data-slot="session-turn-message-content" aria-live="off">\r?\n)(\s*<SessionUserMessage)/,
          `$1                    {/* openshare fork: agent transition EVENT ROW - the plugin
                        stamps metadata.agentSwitch on prompts whose segment
                        runs a different agent than the previous one; the
                        viewer renders the stamp, nothing more */}
                    <Show when={(message() as any).metadata?.agentSwitch}>
                      {(agent) => (
                        <div data-component="osh-agent-switch" role="note">
                          <span class="osh-as-label">
                            <span class="osh-as-arrow">⇄</span>
                            <span>switched to</span>
                            <span class="osh-as-agent">{String(agent())}</span>
                          </span>
                        </div>
                      )}
                    </Show>
$2`,
        )
        if (s === before) throw new Error("vendor-v2: user row anchor missing - upstream drifted")
        writeFileSync(p, s)
      }
    }

    // openshare fork: per-tool-name default-open input (the viewer's
    // auto-expand checkbox list) consulted BEFORE the category booleans,
    // in the content default-open, the group call site, and the shell
    // row's defaultOpen. Every replace asserts its OWN landing: a partial
    // no-op once shipped a half-applied fork (the type decl landed, the
    // contentDefaultOpen insert silently missed after upstream grew a line
    // between the anchor parts) and auto-expand went dead on every common
    // tool while the shell row still worked.
    {
      let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
      if (!s.includes("openshare fork: the viewer's per-tool auto-expand list wins first")) {
        const nl2 = "\n"
        const must = (cond, what) => {
          if (!cond) throw new Error("vendor-v2: toolDefaultOpen fork failed (" + what + ") - upstream drifted")
        }
        let before = s
        s = s.replace(
          ["  editToolDefaultOpen: Accessor<boolean>"].join(nl2),
          ["  editToolDefaultOpen: Accessor<boolean>", "  /** openshare fork: per-tool-name default-open (the viewer's auto-expand", "   *  checkbox list). Consulted BEFORE the category booleans; undefined =", "   *  fall through to the kit's own logic. */", "  toolDefaultOpen?: (tool: { name: string }) => boolean | undefined"].join(nl2),
        )
        must(s !== before, "input type decl")
        before = s
        s = s.replace(
          ["  function contentDefaultOpen(item: SessionMessageAssistant[\"content\"][number]) {"].join(nl2),
          ["  function contentDefaultOpen(item: SessionMessageAssistant[\"content\"][number]) {", "    // openshare fork: the viewer's per-tool auto-expand list wins first", "    if (item.type === \"tool\" && input.toolDefaultOpen) {", "      const custom = input.toolDefaultOpen(item)", "      if (custom !== undefined) return custom", "    }"].join(nl2),
        )
        must(s.includes("const custom = input.toolDefaultOpen(item)"), "contentDefaultOpen insert")
        before = s
        s = s.replace(
          ["            toolDefaultOpen={(tool) =>", "              input.timelineDetail || tool.name === \"execute\" ? contentDefaultOpen(tool) : false", "            }"].join(nl2),
          ["            toolDefaultOpen={(tool) =>", "              // openshare fork: the viewer's per-tool auto-expand list wins first", "              input.toolDefaultOpen?.(tool) ??", "              (input.timelineDetail || tool.name === \"execute\" ? contentDefaultOpen(tool) : false)", "            }"].join(nl2),
        )
        must(s.includes("input.toolDefaultOpen?.(tool) ??"), "group call site")
        before = s
        s = s.replace(
          ["    const defaultOpen = createMemo(() => {", "      if (!input.timelineDetail) return input.shellToolDefaultOpen()"].join(nl2),
          ["    const defaultOpen = createMemo(() => {", "      // openshare fork: the viewer's per-tool auto-expand list wins first", "      if (input.toolDefaultOpen) {", "        const custom = input.toolDefaultOpen({ name: \"shell\" })", "        if (custom !== undefined) return custom", "      }", "      if (!input.timelineDetail) return input.shellToolDefaultOpen()"].join(nl2),
        )
        must(s.includes("const custom = input.toolDefaultOpen({ name: \"shell\" })"), "shell defaultOpen")
        writeFileSync(p, s)
      }
    }
  }

  // vendor fork (session-timeline-row): the footer of a turn that ends
  // off its last text part. An interrupted turn can end on a tool call
  // AFTER its last text part; the kit parks the copy/model footer inside
  // that text part, carving a gap between the completion and its tool
  // call. `copyContentIDWithRelocation` suppresses the in-text footer for
  // that shape (and for a turn with no text at all), and the turn's LAST
  // assistant row renders `AssistantTurnFooter` under itself instead:
  // time, copy and request info where the turn ends. The same helpers
  // decide "still streaming" by the turn's last message (`turnIsStreaming`),
  // not by the session: on a live share the last turn stays the active one
  // until the next prompt, and the kit's `workingTurn` guard would leave a
  // closed turn there with no footer; `footerTextID` is the kit's
  // `copyContentID` without that guard. Where the share states its working
  // set (`globalThis.__oshWorkingKnown`, share-viewer src/working-known.ts)
  // the session's state is exact and `turnIsStreaming` follows it alone.
  {
    const p = join(ROOT, "vendor/session-ui-v2/src/timeline/session-timeline-row.tsx")
    if (existsSync(p)) {
      let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
      const has = s.includes("const copyContentIDWithRelocation")
      if (!has) {
        const must = (cond, what) => {
          if (!cond) throw new Error("vendor-v2: turn-footer fork failed (" + what + ") - upstream drifted")
        }
        let before = s
        s = s.replace(
          [
            "import {",
            "  AssistantReasoningContent,",
            "  SessionCompactionMessage,",
            "  SessionCompactionQueued,",
            "} from \"../message/message-content\"",
          ].join("\n"),
          [
            "import {",
            "  AssistantReasoningContent,",
            "  AssistantTurnFooter,",
            "  SessionCompactionMessage,",
            "  SessionCompactionQueued,",
            "} from \"../message/message-content\"",
          ].join("\n"),
        )
        must(s !== before, "import")
        before = s
        s = s.replace(
          '                showAssistantCopyPartID={copyContentID(row().userMessageID)}',
          '                showAssistantCopyPartID={copyContentIDWithRelocation(row().userMessageID)}',
        )
        must(s !== before, "callsite")
        before = s
        s = s.replace(
          [
            "  const copyContentID = (messageID: string) => {",
            "    if (workingTurn(messageID)) return null",
            "",
            "    const message = input.projection",
            "      .assistantMessagesByParent()",
            "      .get(messageID)",
            "      ?.findLast((message) => message.content.some((content) => content.type === \"text\" && !!content.text.trim()))",
            "",
            "    return message",
            "      ? Timeline.contentEntries(message).findLast(",
            "          (entry) => entry.content.type === \"text\" && !!entry.content.text.trim(),",
            "        )?.id",
            "      : undefined",
            "  }",
          ].join("\n"),
          [
            "  const copyContentID = (messageID: string) => {",
            "    if (workingTurn(messageID)) return null",
            "",
            "    const message = input.projection",
            "      .assistantMessagesByParent()",
            "      .get(messageID)",
            "      ?.findLast((message) => message.content.some((content) => content.type === \"text\" && !!content.text.trim()))",
            "",
            "    return message",
            "      ? Timeline.contentEntries(message).findLast(",
            "          (entry) => entry.content.type === \"text\" && !!entry.content.text.trim(),",
            "        )?.id",
            "      : undefined",
            "  }",
            "",
            "  // openshare fork: the kit's copyContentID above without its `workingTurn`",
            "  // guard: the text part that carries a closed turn's footer",
            "  const footerTextID = (messageID: string) => {",
            "    const message = input.projection",
            "      .assistantMessagesByParent()",
            "      .get(messageID)",
            "      ?.findLast((message) => message.content.some((content) => content.type === \"text\" && !!content.text.trim()))",
            "",
            "    return message",
            "      ? Timeline.contentEntries(message).findLast(",
            "          (entry) => entry.content.type === \"text\" && !!entry.content.text.trim(),",
            "        )?.id",
            "      : undefined",
            "  }",
            "",
            "  // openshare fork: a turn streams until its LAST message closes (completed,",
            "  // errored or interrupted), not until the session idles: on a live share",
            "  // the last turn stays the active, \"working\" one until the next prompt, so",
            "  // a turn that just finished or was interrupted would show no footer there.",
            "  // Where the share states its working set (the plugin's host reported it;",
            "  // share-viewer src/working-known.ts) the session's state is exact and is",
            "  // the whole rule: it stays working between two replies of one turn",
            "  const turnIsStreaming = (messageID: string) => {",
            "    if (!workingTurn(messageID)) return false",
            "    if ((globalThis as { __oshWorkingKnown?: (sessionID: string) => boolean }).__oshWorkingKnown?.(input.sessionID())) return true",
            "",
            "    const last = input.projection.assistantMessagesByParent().get(messageID)?.at(-1)",
            "",
            "    return !last || (last.time.completed === undefined && !last.error && !(last as { finish?: unknown }).finish)",
            "  }",
            "",
            "  // openshare fork: a turn can end on a tool call AFTER its last text part.",
            "  // The in-text footer then renders in a carved gap between the completion",
            "  // and its tool call - worse than no footer. So the footer moves: a turn",
            "  // whose last entry is not the text part carrying it (a tool call or",
            "  // reasoning after the text, or no text at all) shows nothing inside its",
            "  // text, and the same footer under its LAST assistant row instead",
            "  // (AssistantTurnFooter, below).",
            "  const turnEndsOffText = (messageID: string) => {",
            "    if (turnIsStreaming(messageID)) return false",
            "",
            "    const messages = input.projection.assistantMessagesByParent().get(messageID) ?? emptyAssistantMessages",
            "",
            "    let lastEntryID: string | undefined",
            "",
            "    for (const message of messages) {",
            "      for (const entry of Timeline.contentEntries(message)) lastEntryID = entry.id",
            "    }",
            "",
            "    return !!lastEntryID && footerTextID(messageID) !== lastEntryID",
            "  }",
            "",
            "  const copyContentIDWithRelocation = (messageID: string) => {",
            "    if (turnIsStreaming(messageID)) return null",
            "",
            "    return turnEndsOffText(messageID) ? null : footerTextID(messageID)",
            "  }",
          ].join("\n"),
        )
        must(s.includes("const copyContentIDWithRelocation"), "helper insert")
        before = s
        s = s.replace(
          [
            "      // Construct once per row key, not inside JSX that reruns when group refs change.",
            "      const content = renderAssistant(current, onSizeChange)",
            "",
            "      return (",
            "        <Frame row={current()}>",
            "          <div data-slot=\"session-turn-message-container\" class={`w-full ${padding()}`}>",
            "            <div data-slot=\"session-turn-assistant-content\" aria-hidden={workingTurn(current().userMessageID)}>",
            "              {content}",
            "            </div>",
            "          </div>",
            "        </Frame>",
            "      )",
          ].join("\n"),
          [
            "      // Construct once per row key, not inside JSX that reruns when group refs change.",
            "      const content = renderAssistant(current, onSizeChange)",
            "",
            "      // openshare fork: the footer of a turn that ends off its text sits under",
            "      // the turn's last assistant row. It speaks for the turn's first stamped",
            "      // message, copies its last text and shows the interrupt of its last",
            "      // message. The cheap row test comes first: `turnEndsOffText` walks the",
            "      // turn, and only the turn's last row gets the footer.",
            "      const footer = createMemo(() => {",
            "        const row = current()",
            "",
            "        if (input.projection.lastAssistantGroupKey().get(row.userMessageID) !== row.group.key || !turnEndsOffText(row.userMessageID)) return undefined",
            "",
            "        const messages = input.projection.assistantMessagesByParent().get(row.userMessageID) ?? emptyAssistantMessages",
            "        const info = messages.find((message) => (message.metadata as any)?.openshare?.req) ?? messages[0]",
            "        if (!info) return undefined",
            "",
            "        let text: string | undefined",
            "",
            "        for (const message of messages) {",
            "          for (const entry of Timeline.contentEntries(message)) {",
            "            if (entry.content.type === \"text\" && entry.content.text.trim()) text = entry.content.text",
            "          }",
            "        }",
            "",
            "        return { info, end: messages.at(-1)!, text, duration: duration(row.userMessageID) }",
            "      })",
            "",
            "      return (",
            "        <Frame row={current()}>",
            "          <div data-slot=\"session-turn-message-container\" class={`w-full ${padding()}`}>",
            "            <div data-slot=\"session-turn-assistant-content\" aria-hidden={workingTurn(current().userMessageID)}>",
            "              {content}",
            "            </div>",
            "            <Show when={footer()}>",
            "              {(footer) => (",
            "                <AssistantTurnFooter",
            "                  message={footer().info}",
            "                  end={footer().end}",
            "                  text={footer().text}",
            "                  turnDurationMs={footer().duration}",
            "                />",
            "              )}",
            "            </Show>",
            "          </div>",
            "        </Frame>",
            "      )",
          ].join("\n"),
        )
        must(s !== before, "last-row footer")
        writeFileSync(p, s)
      }
    }
  }

  // vendor fork (message-content): the footers of a prompt and of a turn.
  // The prompt's footer opens the request info of the turn it made (info
  // before copy); the turn's text footer and `AssistantTurnFooter` (the
  // footer a turn that ends off its text renders under its last assistant
  // row) open the request info of the turn they speak for. `TurnInfoButton`
  // reads what the host knows about a turn through the __oshTurn bridge
  // (vendored code must not import from src/): the turn's stamped replies
  // and whether it finished. Meta items name their fact (data-osh-seg), a
  // model's provider is a dim lead-in, an agent item carries its color
  // (--osh-agent, from tool-renderer's __oshAgentColor bridge) and the
  // prompt's stamp splits into clock and date: the hooks the viewer's
  // footer (src/app.css, "Footers") and a skin's own footer rules are built on.
  {
    const p = join(ROOT, "vendor/session-ui-v2/src/message/message-content.tsx")
    if (existsSync(p)) {
      let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
      const has = s.includes("data-osh-turn-info=")
      if (!has) {
        // a function replacement keeps `$` in the inserted code literal
        const rep = (from, to, what, all = false) => {
          const next = all ? s.replaceAll(from, () => to) : s.replace(from, () => to)
          if (next === s) throw new Error("vendor-v2: request-info footer fork failed (" + what + ") - upstream drifted")
          s = next
        }
        const FOOTER_COMPONENTS = [
          "// openshare fork: what the host knows about a message's turn (__oshTurn bridge)",
          "type TurnView = { requests?: string[]; count?: number; duration?: number; first?: string; finished?: boolean; pending?: boolean; key?: string }",
          "",
          "// openshare fork: a footer's view of its turn, read through the host's",
          "// bridge inside a memo: it changes when the view changes, not when a data",
          "// refold changes nothing (the view carries a key for that)",
          "const turnViewOf = (sessionID: string, messageID: string) =>",
          "  createMemo(() => (globalThis as any).__oshTurn?.(sessionID, messageID) as TurnView | undefined, undefined, {",
          "    equals: (a, b) => a?.key === b?.key,",
          "  })",
          "",
          "// openshare fork: a footer's request-info button. `turn` names the",
          "// turn's stamped replies; a footer's own stamped message counts even",
          "// without a turn. A captured turn gets the button, with the turn's",
          "// request count from two up; a finished turn that was never captured",
          "// gets a muted one that says so (the dialog explains); a turn still",
          "// running uncaptured, one whose replies are not loaded yet, or one",
          "// nobody answered shows nothing. `open` picks where the dialog",
          "// starts: \"own\" at the footer's own message, captured or not (a",
          "// reply that ran uncaptured is never shown as another's request),",
          "// \"first\" at the turn's first request.",
          "function TurnInfoButton(props: {",
          "  sessionID?: string",
          "  message?: SessionMessageAssistant",
          "  turn?: TurnView",
          "  finished?: boolean",
          "  open: \"own\" | \"first\"",
          "}) {",
          "  const own = () =>",
          "    props.message && !!((props.message.metadata as any)?.openshare?.req) ? props.message.id : undefined",
          "  const requests = () => (props.turn ? (props.turn.requests ?? []) : own() ? [own()!] : [])",
          "  const count = () => props.turn?.count ?? requests().length",
          "  const state = () => {",
          "    if (props.turn?.pending) return undefined",
          "    if (count() > 0) return \"captured\"",
          "    return (props.finished ?? props.turn?.finished) && (props.message || props.turn?.first) ? \"muted\" : undefined",
          "  }",
          "  const label = () =>",
          "    state() !== \"captured\"",
          "      ? \"Turn info (not captured)\"",
          "      : count() > 1",
          "        ? `Turn info · ${count()} requests in this turn`",
          "        : \"Turn info\"",
          "  const target = () =>",
          "    props.open === \"own\" ? props.message?.id : (requests()[0] ?? props.turn?.first ?? props.message?.id)",
          "",
          "  return (",
          "    <Show when={state()}>",
          "      {(state) => (",
          "        <span data-osh-turn-info={state()} data-osh-requests={count() > 1 ? count() : undefined}>",
          "          <Tooltip appearance=\"compact\" value={label()} placement=\"top\" gutter={4}>",
          "            <IconButton",
          "              icon={",
          "                <>",
          "                  <Icon name=\"info\" size=\"small\" />",
          "                  <Show when={count() > 1}>",
          "                    <span data-slot=\"osh-turn-info-count\">{count()}</span>",
          "                  </Show>",
          "                </>",
          "              }",
          "              size=\"small\"",
          "              variant=\"ghost-muted\"",
          "              onMouseDown={(event) => event.preventDefault()}",
          "              onClick={() => (globalThis as any).__oshTurnInfo?.({ sessionID: props.sessionID, messageID: target() })}",
          "              aria-label={label()}",
          "            />",
          "          </Tooltip>",
          "        </span>",
          "      )}",
          "    </Show>",
          "  )",
          "}",
          "",
          "// openshare fork: the footer of a turn that does not end on its last text",
          "// part (a tool call or reasoning closes it, or it has no text at all). The",
          "// kit parks the footer inside that text part, which carves a gap between the",
          "// completion and the tool call after it; under the turn's LAST row the",
          "// reader finds it where the turn ends. `message` opens the request info,",
          "// `end` is the turn's last message (its interrupt), `text` is what the copy",
          "// button takes.",
          "export function AssistantTurnFooter(props: {",
          "  message: SessionMessageAssistant",
          "  end: SessionMessageAssistant",
          "  text?: string",
          "  turnDurationMs?: number | null",
          "}) {",
          "  const data = useData()",
          "  const i18n = useI18n()",
          "  const numfmt = createMemo(() => new Intl.NumberFormat(i18n.locale()))",
          "  const mobile = createMediaQuery(\"(max-width: 767px)\")",
          "  const turnView = turnViewOf((props.message as any).sessionID, props.message.id)",
          "",
          "  const interrupted = () => {",
          "    const type = props.end.error?.type.toLowerCase()",
          "",
          "    return !!type && (type.includes(\"abort\") || type.includes(\"interrupt\"))",
          "  }",
          "",
          "  const labels = createMemo<MetaItem[]>(() => {",
          "    const agent = agentLabel(props.message.agent, data.agents)",
          "",
          "    return [...(agent ? [{ label: agent, kind: \"agent\", agent: props.message.agent }] : []), ...modelItems(data, props.message.model)]",
          "  })",
          "",
          "  const duration = createMemo(() => {",
          "    const completed = props.message.time.completed",
          "",
          "    // openshare fork: the kit's turn duration needs the turn's prompt in",
          "    // its projection, which holds loaded messages only; for a turn the",
          "    // first page cut, the host's turn model knows the span",
          "    const ms = props.turnDurationMs != null ? props.turnDurationMs : (turnView()?.duration ?? (props.turnDurationMs === null ? -1 : completed !== undefined ? completed - props.message.time.created : -1))",
          "",
          "    if (!(ms >= 0)) return \"\"",
          "    const total = Math.round(ms / 1000)",
          "",
          "    if (total < 60) return i18n.t(\"ui.message.duration.seconds\", { count: numfmt().format(total) })",
          "",
          "    return i18n.t(\"ui.message.duration.minutesSeconds\", {",
          "      minutes: numfmt().format(Math.floor(total / 60)),",
          "      seconds: numfmt().format(total % 60),",
          "    })",
          "  })",
          "",
          "  const meta = createMemo<MetaItem[]>(() => [",
          "    ...(mobile() ? [] : labels()),",
          "    ...(duration() ? [{ label: duration(), kind: \"duration\" }] : []),",
          "    ...(interrupted() ? [{ label: i18n.t(\"ui.message.interrupted\"), kind: \"state\" }] : []),",
          "  ])",
          "",
          "  const [copied, setCopied] = createSignal(false)",
          "",
          "  const copy = async () => {",
          "    if (!props.text || !(await writeClipboard(props.text))) return",
          "    setCopied(true)",
          "    setTimeout(() => setCopied(false), 2000)",
          "  }",
          "",
          "  return (",
          "    <div data-slot=\"text-part-copy-wrapper\" data-osh-turn-footer=\"\" data-interrupted={interrupted() ? \"\" : undefined}>",
          "      <Show when={props.text}>",
          "        <MessageActionButton",
          "          icon={copied() ? \"check\" : \"copy\"}",
          "          size=\"small\"",
          "          label={copied() ? i18n.t(\"ui.message.copied\") : i18n.t(\"ui.message.copyResponse\")}",
          "          onMouseDown={(event) => event.preventDefault()}",
          "          onClick={copy}",
          "          aria-label={copied() ? i18n.t(\"ui.message.copied\") : i18n.t(\"ui.message.copyResponse\")}",
          "        />",
          "      </Show>",
          "      <Show when={meta().length > 0}>",
          "        <span data-slot=\"text-part-meta\">",
          "          <MetaItems items={meta()} slot=\"text-part\" />",
          "        </span>",
          "      </Show>",
          "      <TurnInfoButton sessionID={(props.message as any).sessionID} message={props.message} turn={turnView()} finished open=\"first\" />",
          "    </div>",
          "  )",
          "}",
        ]
        rep(
          [
            "        </Show>",
            "      </div>",
            "    )",
            "  }",
            "}",
            "",
            "export function AssistantReasoningContent(props: {",
          ].join("\n"),
          [
            "        </Show>",
            "        <TurnInfoButton sessionID={(props.message as any).sessionID} message={props.message} turn={turnView()} finished open=\"own\" />",
            "      </div>",
            "    )",
            "  }",
            "}",
            "",
            ...FOOTER_COMPONENTS,
            "export function AssistantReasoningContent(props: {",
          ].join("\n"),
          "footer button",
        )
        rep(
          "type MetaItem = { label: string; variant?: boolean }",
          [
            "// openshare fork: `kind` names the fact (data-osh-seg), for a skin to style,",
            "// `dim` is a lead-in set weaker than the label (a model's provider), `agent`",
            "// tints the item with its agent's color (--osh-agent)",
            "type MetaItem = { label: string; variant?: boolean; kind?: string; dim?: string; agent?: string }",
          ].join("\n"),
          "meta item type",
        )
        rep(
          [
            "  if (!model.variant || model.variant === \"default\") return [{ label: name }]",
            "",
            "  return [{ label: name }, { label: model.variant[0]?.toUpperCase() + model.variant.slice(1), variant: true }]",
          ].join("\n"),
          [
            "  // openshare fork: a model id names its provider first (`provider/model`);",
            "  // the provider is a lead-in, set dimmer than the model",
            "  const provider = `${model.providerID}/`",
            "  const item: MetaItem = name.startsWith(provider)",
            "    ? { label: name.slice(provider.length), dim: provider, kind: \"model\" }",
            "    : { label: name, kind: \"model\" }",
            "",
            "  if (!model.variant || model.variant === \"default\") return [item]",
            "",
            "  return [item, { label: model.variant[0]?.toUpperCase() + model.variant.slice(1), variant: true, kind: \"variant\" }]",
          ].join("\n"),
          "model items",
        )
        rep(
          [
            "            data-variant={item.variant ? \"\" : undefined}",
            "            dir={props.slot === \"text-part\" ? \"auto\" : undefined}",
            "          >",
            "            {item.label}",
            "          </span>",
          ].join("\n"),
          [
            "            data-variant={item.variant ? \"\" : undefined}",
            "            data-osh-seg={item.kind}",
            "            style={item.agent ? ({ \"--osh-agent\": (globalThis as any).__oshAgentColor?.(item.agent) } as any) : undefined}",
            "            dir={props.slot === \"text-part\" ? \"auto\" : undefined}",
            "          >",
            "            <Show when={item.dim}>",
            "              <span data-osh-dim>{item.dim}</span>",
            "            </Show>",
            "            {item.label}",
            "          </span>",
          ].join("\n"),
          "meta item markup",
        )
        rep(
          "    return [...(agent ? [{ label: agent }] : []), ...modelItems(data, props.model)]",
          "    return [...(agent ? [{ label: agent, kind: \"agent\", agent: props.agent }] : []), ...modelItems(data, props.model)]",
          "prompt agent item",
        )
        rep(
          "    return [...(agent ? [{ label: agent }] : []), ...modelItems(data, props.message.model)]",
          "    return [...(agent ? [{ label: agent, kind: \"agent\", agent: props.message.agent }] : []), ...modelItems(data, props.message.model)]",
          "reply agent item",
        )
        rep(
          [
            "  const meta = createMemo<MetaItem[]>(() => [",
            "    ...(mobile() ? [] : labels()),",
            "    ...[duration(), interrupted() ? i18n.t(\"ui.message.interrupted\") : \"\"].flatMap((label) =>",
            "      label ? [{ label }] : [],",
            "    ),",
            "  ])",
          ].join("\n"),
          [
            "  const meta = createMemo<MetaItem[]>(() => [",
            "    ...(mobile() ? [] : labels()),",
            "    // openshare fork: each fact names itself (data-osh-seg), for a skin to style",
            "    ...(duration() ? [{ label: duration(), kind: \"duration\" }] : []),",
            "    ...(interrupted() ? [{ label: i18n.t(\"ui.message.interrupted\"), kind: \"state\" }] : []),",
            "  ])",
          ].join("\n"),
          "reply meta items",
        )
        rep(
          [
            "  const duration = createMemo(() => {",
            "    const completed = props.message.time.completed",
            "",
            "    const ms =",
            "      props.turnDurationMs === null",
            "        ? -1",
            "        : props.turnDurationMs !== undefined",
            "          ? props.turnDurationMs",
            "          : completed !== undefined",
            "            ? completed - props.message.time.created",
            "            : -1"
          ].join("\n"),
          [
            "  // openshare fork: the host's view of the reply's turn",
            "  const turnView = turnViewOf((props.message as any).sessionID, props.message.id)",
            "",
            "  const duration = createMemo(() => {",
            "    const completed = props.message.time.completed",
            "",
            "    // openshare fork: the kit's turn duration needs the turn's prompt in",
            "    // its projection, which holds loaded messages only; for a turn the",
            "    // first page cut, the host's turn model knows the span",
            "    const ms =",
            "      props.turnDurationMs != null",
            "        ? props.turnDurationMs",
            "        : turnView()?.duration ?? (props.turnDurationMs === null ? -1 : completed !== undefined ? completed - props.message.time.created : -1)"
          ].join("\n"),
          "reply turn duration",
        )
        rep(
          "  const metaLabels = createMemo(() => (mobile() ? [] : labels()))",
          [
            "  const metaLabels = createMemo(() => (mobile() ? [] : labels()))",
            "",
            "  // openshare fork: the stamp as two parts, the clock and (on any other",
            "  // day than today) the date, so a skin can set them apart",
            "  const stampParts = createMemo(",
            "    () => (globalThis as any).__oshStampParts?.(props.message.time.created) as { time?: string; date?: string } | undefined,",
            "  )",
            "  const clock = () => stampParts()?.time ?? stamp()",
            "  const date = () => stampParts()?.date",
            "",
            "  // openshare fork: the prompt's footer speaks for the turn it made. The",
            "  // host resolves that turn (__oshTurn bridge, as __oshStamp: vendored",
            "  // code must not import from src/).",
            "  const turnView = turnViewOf(props.sessionID, props.message.id)",
          ].join("\n"),
          "prompt memos",
        )
        rep(
          [
            "      </Show>",
            "      {/* Like the iOS app, a Voice message's copy also offers the full prompt the session received, on right click. */}",
            "      <Show",
            "        when={props.voice}",
            "        fallback={",
          ].join("\n"),
          [
            "      </Show>",
            "      {/* Like the iOS app, a Voice message's copy also offers the full prompt the session received, on right click. */}",
            "      <TurnInfoButton sessionID={props.sessionID} turn={turnView()} open=\"first\" />",
            "      <Show",
            "        when={props.voice}",
            "        fallback={",
          ].join("\n"),
          "prompt button",
        )
        rep(
          "              <span data-slot=\"user-message-meta-tail\">",
          "              <span data-slot=\"user-message-meta-tail\" data-osh-seg=\"time\">",
          "prompt time segment",
        )
        rep(
          [
            "                    <time dir=\"auto\" dateTime={new Date(props.message.time.created).toISOString()}>",
            "                      {stamp()}",
            "                    </time>",
          ].join("\n"),
          [
            "                    <time dir=\"auto\" dateTime={new Date(props.message.time.created).toISOString()}>",
            "                      <span data-osh-clock>{clock()}</span>",
            "                      <Show when={date()}>",
            "                        {\" \"}",
            "                        <span data-osh-date>{date()}</span>",
            "                      </Show>",
            "                    </time>",
          ].join("\n"),
          "prompt stamp parts",
        )
        rep(
          [
            "      {/* Like the TUI, a pending steer of only attachments still offers its actions. */}",
            "      <Show when={props.text || comments().length > 0 || pending()}>",
          ].join("\n"),
          [
            "      {/* Like the TUI, a pending steer of only attachments still offers its actions. A prompt of only attachments made its turn too, so its footer opens that turn's request info (openshare fork). */}",
            "      <Show when={props.text || comments().length > 0 || pending() || turnView()?.first}>",
          ].join("\n"),
          "attachment-only footer",
        )
        writeFileSync(p, s)
      }
    }
  }
  // vendor fork (markdown.tsx): paragraph-SHAPED fallback. Upstream's
  // fallback() joined the whole text with <br>, so a paragraph break
  // rendered as a full blank LINE while ready markdown uses
  // p { margin-bottom: 12px } and the fallback->ready swap visibly snapped
  // the spacing. The fork emits real <p> chunks with <br> soft breaks:
  // metrically identical to the parsed result.
  {
    const p = join(ROOT, "vendor/session-ui-v2/src/components/markdown.tsx")
    if (existsSync(p)) {
      let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
      if (!s.includes("openshare fork: paragraph-SHAPED fallback")) {
        const nl = "\n"
        const A = ["function fallback(markdown: string) {", '  return escape(markdown).replace(/\\r\\n?/g, "\\n").replace(/\\n/g, "<br>")', "}"].join(nl)
        const B = [
          "function fallback(markdown: string) {",
          "  // openshare fork: paragraph-SHAPED fallback: upstream joined everything",
          "  // with <br>, so a paragraph break (\\n\\n) rendered as a full blank LINE",
          "  // while the ready markdown uses p { margin-bottom: 12px }, visibly tighter,",
          "  // and the fallback->ready swap snapped the spacing. Emit real <p> chunks",
          "  // with <br> soft breaks so the fallback is metrically identical to the",
          "  // parsed result.",
          "  const esc = (s: string) =>",
          '    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")',
          "  return esc(markdown)",
          '    .replace(/\\r\\n?/g, "\\n")',
          "    .split(/\\n{2,}/)",
          '    .map((chunk) => `<p>${chunk.replace(/\\n/g, "<br>")}</p>`)',
          '    .join("")',
          "}",
        ].join(nl)
        if (!s.includes(A)) throw new Error("vendor-v2: markdown fallback anchor missing - upstream drifted")
        s = s.replace(A, B)
        writeFileSync(p, s)
      }
    }
  }

  // vendor fork (message-content): reasoning bodies mount ON EXPAND, and
  // Markdown deferUntilReady shows NOTHING until the markdown worker parses
  // the whole blob, so a long thought opens to a blank beat (minutes-long
  // reasoning would be a long empty wait). The fork adds a `defer` prop to
  // PacedMarkdown (default true = unchanged for load-time text) and passes
  // defer={false} from the reasoning call site only: instant plain fallback,
  // rich markdown swaps in when the worker completes.
  {
    const p = join(ROOT, "vendor/session-ui-v2/src/message/message-content.tsx")
    if (existsSync(p)) {
      let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
      if (!s.includes("openshare fork: `defer` defaults true")) {
        // per-anchor assertions: a whole-block comparison passes when any
        // SINGLE replace no-ops, silently shipping that site unfixed
        const D1 = "function PacedMarkdown(props: { text: string; cacheKey: string; streaming: boolean }) {"
        const D2 = "<Markdown text={value()} cacheKey={props.cacheKey} streaming={props.streaming} deferUntilReady />"
        const D3 = '<PacedMarkdown text={props.content.text} cacheKey={props.id} streaming={props.streaming} />'
        const D4 = '<PacedMarkdown text={props.text} cacheKey={props.id} streaming={props.message.time.completed === undefined} />'
        const D5 = '<PacedMarkdown text={props.summary} cacheKey={props.id} streaming={false} />'
        const D6 = '<PacedMarkdown\n                text={summary()}\n                cacheKey={props.message.id}\n                streaming={props.message.status === "running"}\n              />'
        for (const [n, a] of Object.entries({ D1, D2, D3, D4, D5, D6 })) {
          if (!s.includes(a)) throw new Error(`vendor-v2: message-content defer anchor ${n} missing - upstream drifted`)
        }
        s = s.replace(
          D1,
          "function PacedMarkdown(props: { text: string; cacheKey: string; streaming: boolean; defer?: boolean }) {",
        )
        s = s.replace(
          D2,
          "<Markdown text={value()} cacheKey={props.cacheKey} streaming={props.streaming} deferUntilReady={props.defer !== false} />",
        )
        s = s.replace(
          D3,
          '<PacedMarkdown text={props.content.text} cacheKey={props.id} streaming={props.streaming} defer={false} />',
        )
        // assistant text parts and summaries render the instant
        // paragraph-shaped fallback too: born-blank markdown collapses the
        // row until the worker parses, then the parse grows it back and
        // shoves every row below (the reload "completion disappears, next
        // element in its place, then everything moves" report); the
        // fallback is metrically identical, so the rich swap never reflows
        s = s.replace(
          D4,
          '<PacedMarkdown text={props.text} cacheKey={props.id} streaming={props.message.time.completed === undefined} defer={false} />',
        )
        s = s.replace(
          D5,
          '<PacedMarkdown text={props.summary} cacheKey={props.id} streaming={false} defer={false} />',
        )
        s = s.replace(
          D6,
          '<PacedMarkdown\n                text={summary()}\n                cacheKey={props.message.id}\n                streaming={props.message.status === "running"}\n                defer={false}\n              />',
        )
        // (a hidden "prewarm" copy while collapsed was tried and deleted:
        // collapsed bodies unmount inside Collapsible.Content, so the
        // prewarm unmounted with them and never prewarmed anything - it
        // was a no-op; defer={false} is the entire snap fix)
        writeFileSync(p, s)
      }

      // openshare fork: the reasoning body is a PANEL, not loose markdown:
      // a wrapper carrying data-osh-out (the shared per-card drag system,
      // default cap via --osh-out-h) around the markdown, with the same
      // bottom grip every output surface has. keepMounted rides the
      // BasicTool so the collapse animation can run (see basic-tool fork).
      // Open/close drives the CONTENT height: on open the final height is
      // written to --osh-anim-h BEFORE the disclosure flips (with the
      // height transition suppressed for two frames), so the row reserves
      // full space instantly and the panel pours in clipped - a CSS height
      // animation on the row itself reports intermediate sizes to the
      // virtualizer's ResizeObserver, which positions rows below one frame
      // behind (visible overlap mid-animation).
      if (!s.includes("openshare fork: the reasoning body is a PANEL")) {
        const nl = "\n"
        const must = (cond, what) => {
          if (!cond) throw new Error("vendor-v2: reasoning panel fork failed (" + what + ") - upstream drifted")
        }
        let before = s
        s = s.replace(
          ["        allowOpenWhilePending", "        hideDetails={!props.content.text.trim()}", "        open={open()}"].join(nl),
          ["        allowOpenWhilePending", "        keepMounted={keepAlive()}", "        // reasoning owns --osh-anim-h, so no second tool-pour timer", "        pour={false}", "        hideDetails={!props.content.text.trim()}", "        open={open()}"].join(nl),
        )
        must(s !== before, "keepMounted prop")
        before = s
        s = s.replace(
          ["        onOpenChange={(value) => {", "          setState(\"open\", value)", "          props.onOpenChange?.(value)", "          props.onContentRendered?.()", "        }}"].join(nl),
          ["        onOpenChange={(value) => {", "          setState(\"open\", value)", "          props.onOpenChange?.(value)", "          // remeasure once the async markdown lands (a remounted body", "          // parses empty first); inside the 420ms window the live body", "          // measures immediately", "          if (value) measureWhenReady()", "          props.onContentRendered?.()", "        }}"].join(nl),
        )
        must(s.includes("if (value) measureWhenReady()"), "open handler")
        before = s
        s = s.replace(
          ["        <PacedMarkdown text={props.content.text} cacheKey={props.id} streaming={props.streaming} defer={false} />"].join(nl),
          ["        {/* openshare fork: the reasoning body is a PANEL - wrapper carries the", "            shared drag system (data-osh-out + grip), the inner box scrolls", "            under its cap; styles live in share-viewer's app.css */}", "        <div data-osh-out=\"think\" class=\"osh-think-panel\" ref={(el) => (panelEl = el)}>", "          <div data-osh-scroll class=\"osh-think-body\">", "            <PacedMarkdown text={props.content.text} cacheKey={props.id} streaming={props.streaming} defer={false} />", "          </div>", "          {/* openshare fork: the closing mark - centered gradient lines", "              parting around the thought icon + label, shown at the scroll", "              end (CSS-gated on the scrolled attrs from output-resize) */}",           "          <div class=\"osh-think-end\" aria-hidden=\"true\">", "            <span class=\"osh-think-end-line\" />", "            <span class=\"osh-think-end-label\">end of thought</span>", "            <span class=\"osh-think-end-line\" />", "          </div>", "          <div class=\"osh-out-grip\" data-osh-out-grip title=\"drag to resize - double-click resets\" />", "        </div>"].join(nl),
        )
        must(s.includes('ref={(el) => (panelEl = el)}'), "panel wrapper + ref")
        before = s
        s = s.replace(
          ["  const i18n = useI18n()", "  const [state, setState] = createStore<{ open?: boolean }>({})"].join(nl),
          ["  // openshare fork: PER-INSTANCE panel ref - a module-level ref would", "  // point at whichever reasoning panel mounted last", "  let panelEl: HTMLDivElement | undefined", "  // the animated height target (CSS cannot compute min(scrollHeight,", "  // cap)); stored on the PART element, which survives the closed-state", "  // content unmount - a var on the content element dies with every", "  // remount. Measured while the body is live (open, or just before the", "  // close unmount); reopens read the cached value",           "  const measureTarget = () => {", "    const body = panelEl?.querySelector<HTMLElement>(\".osh-think-body\")", "    const part = panelEl?.closest(\"[data-component='reasoning-part']\")", "    if (!body || !(part instanceof HTMLElement)) return", "    // a freshly remounted body parses its markdown async and measures", "    // empty; caching that would collapse the box to the chrome - skip", "    // and keep the previous value until the real content lands", "    if (body.scrollHeight < 4) return", "    const cap = parseFloat(getComputedStyle(body).maxHeight) || 416",           "    part.style.setProperty(\"--osh-anim-h\", `${Math.round(Math.min(body.scrollHeight, cap))}px`)", "  }", "  // a remounted body parses its markdown async; poll cheap frames until", "  // real content exists, then cache the target", "  const measureWhenReady = () => {", "    let tries = 0", "    const tick = () => {", "      const body = panelEl?.querySelector<HTMLElement>(\".osh-think-body\")", "      if (body && body.scrollHeight >= 4) {", "        measureTarget()", "        return", "      }", "      if (++tries < 60) requestAnimationFrame(tick)", "    }", "    requestAnimationFrame(tick)", "  }", "  const [keepAlive, setKeepAlive] = createSignal(true)", "  // true only across an OPEN->CLOSED transition: the keepAlive effect runs", "  // at mount for every born-closed panel, and those must not mark", "  // themselves as closing (no wipe ever ran)", "  let oshWasOpen = false", "  let oshWipeTimer: ReturnType<typeof setTimeout> | undefined", "  let unmountTimer: ReturnType<typeof setTimeout> | undefined", "  onCleanup(() => {", "    if (unmountTimer) clearTimeout(unmountTimer)", "    if (oshWipeTimer) clearTimeout(oshWipeTimer)", "  })", "  const i18n = useI18n()", "  const [state, setState] = createStore<{ open?: boolean }>({})"].join(nl),
        )
        must(s.includes("let panelEl") && s.includes("measureTarget"), "panelEl + measureTarget decl")
        before = s
        s = s.replace(
          ["  const open = () => props.open ?? state.open ?? props.defaultOpen ?? false"].join(nl),
          ["  const open = () => props.open ?? state.open ?? props.defaultOpen ?? false", "  // openshare fork: the content stays mounted only while OPEN or while", "  // the collapse animation runs (~420ms > the 320ms transition); a", "  // resting closed panel then unmounts its markdown - measured 362 DOM", "  // nodes per closed panel otherwise (74% of page DOM at rest). The", "  // effect (defer:false) also releases panels that LOAD closed and", "  // follows programmatic opens (the reasoningOpen setting)", "  createEffect(on(open, (value) => {", "    if (unmountTimer) {", "      clearTimeout(unmountTimer)", "      unmountTimer = undefined", "    }", "    if (oshWipeTimer) {", "      clearTimeout(oshWipeTimer)", "      oshWipeTimer = undefined", "    }", "    // capture the animated-height target while the body is live, in", "    // BOTH branches (load-open measures on the first run; close", "    // measures before the unmount releases the body)", "    measureTarget()", "    if (value) {", "      panelEl?.closest(\".tool-collapsible\")?.removeAttribute(\"data-osh-closing\")", "      oshWasOpen = true", "      setKeepAlive(true)", "      measureWhenReady()", "    } else {", "      const wasOpen = oshWasOpen", "      oshWasOpen = false", "      // mark the closing panel LATE: the top fade mask only needs to", "      // exist for the sweep's final pixels (the remnant forms there), and", "      // arming at click fades the panel top for the whole close. The root", "      // is captured here, BEFORE the unmount detaches the subtree", "      const closingRoot = wasOpen ? (panelEl?.closest(\".tool-collapsible\") as HTMLElement | undefined) : undefined", "      if (wasOpen) oshWipeTimer = setTimeout(() => closingRoot?.setAttribute(\"data-osh-closing\", \"\"), 190)", "      unmountTimer = setTimeout(() => {", "        setKeepAlive(false)", "        if (oshWipeTimer) clearTimeout(oshWipeTimer)", "        closingRoot?.removeAttribute(\"data-osh-closing\")", "        // same compositor-remnant guard as the tool pour close: the last", "        // painted frame of the panel can survive the unmount as a 1px line", "        const row = closingRoot?.closest(\"[data-row-key],[data-timeline-row]\") as HTMLElement | undefined", "        if (row) {", "          row.style.opacity = \"0.999\"", "          requestAnimationFrame(() => row.style.removeProperty(\"opacity\"))", "        }", "      }, 420)",
         "    }", "  }, { defer: false }))"].join(nl),
        )
        must(s.includes("createEffect(on(open"), "keepAlive effect")
        s = s.replace(
          ["  const [keepAlive, setKeepAlive] = createSignal(true)"].join(nl),
          ["  // openshare fork: a panel that LOADS closed starts with its body", "  // unmounted. With `true` here every closed panel mounted its whole", "  // markdown on row mount and dropped it 420ms later - a long thought", "  // (100 KB+) cost a full parse and DOM build for content nobody saw,", "  // which is the stall seen around big reasoning rows while scrolling", "  const [keepAlive, setKeepAlive] = createSignal(props.open ?? props.defaultOpen ?? false)"].join(nl),
        )
        must(s.includes("createSignal(props.open ?? props.defaultOpen ?? false)"), "born-closed reasoning starts unmounted")
        before = s
        s = s.replace(
          ["  const heading = createMemo(() => (props.streaming ? reasoningHeading(props.content.text) : \"\"))"].join(nl),
          ["  const heading = createMemo(() => (props.streaming ? reasoningHeading(props.content.text) : \"\"))", "  // openshare fork: the live line under \"Thinking\" follows the reader's", "  // choice (the viewer setting `thinkingLive`, read through", "  // globalThis.__oshLivePref): the kit's last heading, the tail of the", "  // thought (what the model is writing now), or both. Plain prose rarely", "  // carries a heading, so a collapsed thought used to repeat one line", "  // for minutes while its hints streamed", "  const livePref = (name: string) => (globalThis as { __oshLivePref?: (name: string) => string | undefined }).__oshLivePref?.(name)", "  const liveMode = () => livePref(\"thinkingLive\") ?? \"tail\"", "  const tail = createMemo(() => {", "    if (!props.streaming || liveMode() === \"heading\") return \"\"", "    const paragraphs = props.content.text.replace(/\\r\\n?/g, \"\\n\").split(/\\n{2,}/)", "    for (let i = paragraphs.length - 1; i >= 0; i--) {", "      const line = paragraphs[i]", "        .replace(/`([^`]+)`/g, \"$1\")", "        .replace(/\\[([^\\]]+)\\]\\([^)]+\\)/g, \"$1\")", "        .replace(/[*_~]+/g, \"\")", "        .replace(/\\s+/g, \" \")", "        // a heading or a list bullet reads as its words (in \"both\" the line", "        // above the tail already names the heading)", "        .replace(/^\\s*(?:#{1,6}\\s+|[-*+]\\s+|\\d+[.)]\\s+|>\\s+)+/, \"\")", "        .trim()", "      if (line) return line.length > 180 ? \"…\" + line.slice(-180) : line", "    }", "    return \"\"", "  })", "  // openshare fork: an OPEN streaming thought keeps growing with what the", "  // model writes (the panel's height cache follows its body) and follows", "  // its own tail until the reader scrolls up, then follows again from the", "  // bottom (the body is a scroll container under its cap). Its content", "  // grows two ways: the paced markdown reveals what it already holds (a", "  // resize of its root) and every hint appends (a new text)", "  let followTail = true", "  let tailObserver: ResizeObserver | undefined", "  // which effect run owns the observer: one still waiting for the markdown", "  // root (a frame or two after the body mounts) stops when the panel", "  // closed, reopened or unmounted meanwhile", "  let tailRun = 0", "  const listenedBodies = new WeakSet<HTMLElement>()", "  createEffect(", "    on(keepAlive, (alive) => {", "      tailObserver?.disconnect()", "      tailObserver = undefined", "      tailRun++", "      if (!alive) return", "      const run = tailRun", "      const body = panelEl?.querySelector<HTMLElement>(\".osh-think-body\")", "      if (!body) return", "      followTail = true", "      if (!listenedBodies.has(body)) {", "        listenedBodies.add(body)", "        body.addEventListener(\"scroll\", () => {", "          followTail = body.scrollHeight - body.scrollTop - body.clientHeight < 32", "        }, { passive: true })", "      }", "      let tries = 0", "      // the markdown root mounts with the body (an instant plain-text", "      // stand-in), but a frame may sit between the two", "      const attach = () => {", "        if (run !== tailRun) return", "        const inner = body.firstElementChild", "        if (!inner) {", "          if (++tries < 30) requestAnimationFrame(attach)", "          return", "        }", "        tailObserver = new ResizeObserver(() => {", "          // the open panel is sized by the height cached when it opened: a", "          // thought still streaming grows past that, so the cache follows", "          measureTarget()", "          if (props.streaming && followTail) body.scrollTop = body.scrollHeight", "        })", "        tailObserver.observe(inner)", "      }", "      attach()", "    }),", "  )", "  createEffect(", "    on(", "      () => props.content.text.length,", "      () => {", "        if (!props.streaming || !followTail) return", "        requestAnimationFrame(() =>", "          requestAnimationFrame(() => {", "            const body = panelEl?.querySelector<HTMLElement>(\".osh-think-body\")", "            if (body && followTail) body.scrollTop = body.scrollHeight", "          }),", "        )", "      },", "    ),", "  )", "  onCleanup(() => {", "    tailRun++", "    tailObserver?.disconnect()", "  })"].join(nl),
        )
        must(s.includes("const liveMode = () => livePref(\"thinkingLive\")"), "thinking live line")
        before = s
        s = s.replace(
          ["                <span data-slot=\"basic-tool-tool-subtitle\">", "                  <TextReveal text={heading()} />", "                </span>"].join(nl),
          ["                <span data-slot=\"basic-tool-tool-subtitle\" data-osh-think-live={liveMode()}>", "                  <Show when={liveMode() === \"both\" && !!heading() && heading() !== tail()}>", "                    <span data-osh-think-heading>{heading()}</span>", "                  </Show>", "                  <TextReveal text={liveMode() === \"heading\" ? heading() : tail()} />", "                </span>"].join(nl),
        )
        must(s.includes("data-osh-think-live"), "thinking live subtitle")
        writeFileSync(p, s)
      }
    }
  }
}

// Inline line virtualization must resolve the scroll root by ACTUAL
// vertical scrollability. pierre's inline file virtualizer picks the
// nearest overflowY ancestor - a horizontal tool-output wrapper, since
// setting one overflow axis forces the other to compute "auto" - so line
// virtualization inside large files misbehaved (wrong scroll root, wrong
// content target). Preferring the transcript unconditionally fixed the
// wrappers but broke CAPPED file cards: their own body scroller is the
// real viewport for line windowing, and windowing against the transcript
// paints only the band the card occupies on the page (top-or-end, never
// the middle). The fork returns the nearest ancestor that scrolls
// vertically and is not wide-but-not-tall; the capped card body wins,
// the transcript follows when the card does not scroll itself, and
// horizontal wrappers are skipped. file.tsx drops its now-duplicate
// scrollParent walker in favor of the shared one.
{
  let p = join(ROOT, "vendor/session-ui-v2/src/pierre/virtualizer.ts")
  let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
  const patch = (from, to) => {
    const next = s.replace(from, to)
    if (next === s) throw new Error(`vendor-v2: vertical scroll-root anchor missing in ${p}`)
    s = next
  }
  if (!s.includes("openshare fork: the nearest VERTICALLY scrolling ancestor")) {
    // upstream keeps scrollRoot module-private; file.tsx (second patch
    // below) imports it, so the export is part of this fork
    if (!s.includes("export function scrollRoot")) {
      patch("function scrollRoot(container: HTMLElement) {", "export function scrollRoot(container: HTMLElement) {")
    }
    patch(
      "if (scrollable(style.overflowY)) return node",
      `if (
      scrollable(style.overflowY) &&
      // openshare fork: the nearest VERTICALLY scrolling ancestor owns line
      // windowing - a capped file card's own body scroller first, then the
      // transcript. Horizontal tool-output wrappers compute overflow-y:auto
      // too (setting one axis forces the other), so style alone misidentifies
      // them: skip anything wide but not tall.
      !(node.scrollWidth > node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1)
    ) {
      return node
    }`,
    )
    patch(
      `root.querySelector("[role='log']")`,
      `root.querySelector("[data-transcript-content], [role='log']")`,
    )
    writeFileSync(p, s)
  }

  p = join(ROOT, "vendor/session-ui-v2/src/components/file.tsx")
  s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
  if (!s.includes("scrollRoot as scrollParent")) {
    // import anchor is member-agnostic (upstream adds/removes named
    // exports from pierre/virtualizer between revisions)
    patch(
      /import \{ ([^}]*) \} from "\.\.\/pierre\/virtualizer"/,
      (m, members) => m.replace(members, members.includes("scrollRoot") ? members : `scrollRoot as scrollParent, ${members}`),
    )
    patch(/function scrollParent\(el: HTMLElement\): HTMLElement \| undefined \{[\s\S]+?\n\}\n\n/, "")
    writeFileSync(p, s)
  }
}

writeFileSync(
  join(ROOT, "vendor/session-ui-v2/package.json"),
  JSON.stringify(
    {
      name: "@opencode/session-ui",
      version: "2.0.18-vendor",
      private: true,
      type: "module",
      license: "MIT",
      // exports map copied verbatim from the beta package (minus
      // ./storybook) — explicit paths, no directory-index guessing
      exports: {
        "./actions": "./src/actions.ts",
        "./document": "./src/document.ts",
        "./message": "./src/message/current-message.tsx",
        "./timeline/projection": "./src/timeline/projection.ts",
        "./timeline/detail": "./src/timeline/detail.ts",
        "./timeline/row": "./src/timeline/session-timeline-row.tsx",
        "./timeline": "./src/timeline/session-timeline.tsx",
        "./basic-tool": "./src/components/basic-tool.tsx",
        "./dock-prompt": "./src/components/dock-prompt.tsx",
        "./file": "./src/components/file.tsx",
        "./file-media": "./src/components/file-media.tsx",
        "./file-search": "./src/components/file-search.tsx",
        "./file-ssr": "./src/components/file-ssr.tsx",
        "./line-comment": "./src/components/line-comment.tsx",
        "./line-comment-annotations": "./src/components/line-comment-annotations.tsx",
        "./markdown": "./src/components/markdown.tsx",
        "./message-part": "./src/components/message-part.tsx",
        "./message-nav": "./src/components/message-nav.tsx",
        "./session-review": "./src/components/session-review.tsx",
        "./session-retry": "./src/components/session-retry.tsx",
        "./tool-count-label": "./src/components/tool-count-label.tsx",
        // our viewer imports ToolDisplay for the custom views; upstream
        // does not export the tool renderer
        "./tools/tool-renderer": "./src/tools/tool-renderer.tsx",
        "./tool-count-summary": "./src/components/tool-count-summary.tsx",
        "./tool-error-card": "./src/components/tool-error-card.tsx",
        "./tool-status-title": "./src/components/tool-status-title.tsx",
        "./session-diff": "./src/components/session-diff.ts",
        "./message-file": "./src/components/message-file.ts",
        "./attachment-card": "./src/message/attachment-card.tsx",
        "./comment-card": "./src/message/comment-card.tsx",
        "./markdown-stream": "./src/components/markdown-stream.ts",
        "./markdown-cache": "./src/components/markdown-cache.tsx",
        "./line-comment-styles": "./src/components/line-comment-styles.ts",
        "./pierre": "./src/pierre/index.ts",
        "./pierre/*": "./src/pierre/*.ts",
        "./context": "./src/context/index.ts",
        "./context/*": "./src/context/*.tsx",
        "./styles": "./src/styles/index.css",
        "./v2/*.css": "./src/v2/components/*.css",
        "./v2/*": "./src/v2/components/*.tsx",
      },
      // dependency versions come from the BETA, with `catalog:` entries
      // resolved through its workspace catalog. Hardcoding them went stale
      // the moment the beta moved (v2.0.0-607 -> -1105 bumped
      // @pierre/diffs to 1.5.1, whose generics the new sources require).
      dependencies: {
        ...betaDeps("session-ui"),
        "@opencode/client": "file:../client-v2",
        "@opencode/ui": "file:../ui-v2",
        "@opencode/util": "file:../util-v2",
        // only when the beta carries the vendored tree (newer betas only).
        // Keyed on the SOURCE: testing the output root was true in a regen
        // only because the previous run's directory was still there, so a
        // clean checkout generated `workspace:*`, which resolves nowhere
        // outside the upstream workspace
        ...(existsSync(join(SRC, "packages/patchmark/src")) ? { "@opencode/patchmark": "file:../patchmark-v2" } : {}),
      },
    },
    null,
    2,
  ),
)

// --- ui ---
copyTree(join(SRC, "packages/ui/src"), join(ROOT, "vendor/ui-v2/src"))

// vendor fork (MUST live AFTER the ui copyTree above): keep the token
// colours the previous (shiki) engine produced. The kit's Zed palette maps
// three token classes differently from the old TextMate scopes, so code
// cards change hue after the engine swap: punctuation goes body-text to dim
// grey, JSON/property keys primitive to variable, markdown headings info to
// keyword. A fork placed BEFORE the copy edits a stale file and is then
// overwritten.
{
  const p = join(ROOT, "vendor/ui-v2/src/context/highlight-theme.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes('punctuation: "text-base"')) {
      const before = s
      s = s
        .replace('      punctuation: "syntax-punctuation",', '      punctuation: "text-base",')
        .replace('      property: "syntax-variable",', '      property: "syntax-primitive",')
        .replace('      title: { color: "syntax-keyword", font_weight: 700 },', '      title: { color: "syntax-info", font_weight: 700 },')
      if (s === before) throw new Error("vendor-v2: highlight-theme anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}

// (en locale: the kit's group label reads ui.tool.todos for todowrite
// rows, but upstream en.ts ships without the key. The key is merged in the
// viewer's OWN dictionary at src/entry.tsx: a vendor fork is not needed for
// an i18n key, the provider's t() resolves it. Upstream bug report filed:
// the raw key renders on the page as "Used 3 ui.tool.todos, Shell, Glob".)
{
  // exports map copied verbatim from the beta package — per-component
  // explicit paths across src subdirectories, no guessing
  const srcPkg = JSON.parse(readFileSync(join(SRC, "packages/ui/package.json"), "utf8"))
  writeFileSync(
    join(ROOT, "vendor/ui-v2/package.json"),
    JSON.stringify(
      {
        name: "@opencode/ui",
        version: "2.0.18-vendor",
        private: true,
        type: "module",
        license: "MIT",
        sideEffects: srcPkg.sideEffects ?? ["**/*.css"],
        exports: { ...srcPkg.exports, "./logo": "./src/components/logo.tsx", "./provider-icon": "./src/components/provider-icon.tsx" },
        dependencies: {
          // same rule as session-ui: take the beta's versions (catalog
          // resolved) so the two packages never disagree on @pierre/diffs
          ...betaDeps("ui"),
          "tw-animate-css": "1.4.0",
        },
      },
      null,
      2,
    ),
  )
}

// --- client (types + the one runtime predicate) ---
const clientSrc = join(SRC, "packages/client/src/promise/generated/types.ts")
mkdirSync(join(ROOT, "vendor/client-v2/promise/generated"), { recursive: true })
cpSync(clientSrc, join(ROOT, "vendor/client-v2/promise/generated/types.ts"))
writeFileSync(
  join(ROOT, "vendor/client-v2/promise/index.ts"),
  `// vendor shim: re-export the generated client types + the single\n// runtime helper session-ui imports (isShellNotFoundError).\nexport * from "./generated/types.js"\n// the beta re-exports Attachment/MediaFileAttachment from @opencode/schema/prompt\nexport type PromptMention = { start: number; end: number; text: string }\nexport type PromptFileSource = { type: \"inline\" } | { type: \"uri\"; uri: string }\nexport type PromptBase64 = string\nexport type PromptFileAttachment = { data: PromptBase64; mime: string; source: PromptFileSource; name?: string; description?: string; mention?: PromptMention }\nexport type PromptMediaFileAttachment = { mime: string; source: PromptFileSource; name?: string; description?: string; mention?: PromptMention; uri: string; bytes?: number; width?: number; height?: number }\nexport type PromptAttachment = PromptFileAttachment | PromptMediaFileAttachment\nexport type PromptAgentAttachment = { name: string; mention?: PromptMention }\nexport type PromptSkillAttachment = { id: string; name: string; text?: string; mention?: PromptMention }\nexport const isShellNotFoundError = (e: unknown): e is { _tag: "ShellNotFoundError" } =>\n  typeof e === "object" && e !== null && (e as { _tag?: unknown })._tag === "ShellNotFoundError"\n`,
)
writeFileSync(
  join(ROOT, "vendor/client-v2/package.json"),
  JSON.stringify(
    {
      name: "@opencode/client",
      version: "2.0.18-vendor",
      private: true,
      type: "module",
      exports: {
        "./promise": "./promise/index.ts",
      },
    },
    null,
    2,
  ),
)

// --- util (leaf helpers only; self-contained modules) ---
mkdirSync(join(ROOT, "vendor/util-v2/src"), { recursive: true })
for (const f of ["path.ts", "encode.ts", "abort.ts", "session-mention.ts"]) {
  const p = join(SRC, "packages/util/src", f)
  if (existsSync(p)) cpSync(p, join(ROOT, "vendor/util-v2/src", f))
}
writeFileSync(
  join(ROOT, "vendor/util-v2/package.json"),
  JSON.stringify(
    {
      name: "@opencode/util",
      version: "2.0.18-vendor",
      private: true,
      type: "module",
      exports: {
        "./path": "./src/path.ts",
        "./encode": "./src/encode.ts",
        "./abort": "./src/abort.ts",
        "./session-mention": "./src/session-mention.ts",
      },
    },
    null,
    2,
  ),
)

// --- patchmark (upstream's own markdown streaming/patch parser, a
// session-ui dependency in newer betas; absent in older pins) ---
if (existsSync(join(SRC, "packages/patchmark/src"))) {
  mkdirSync(join(ROOT, "vendor/patchmark-v2/src"), { recursive: true })
  // vendor fork: a file-type icon that is not shipped (snapshots inline only
// the icons this share can ask for) renders the generic file icon instead
// of nothing.
{
  const p = join(ROOT, "vendor/ui-v2/src/components/file-icon.tsx")
  if (existsSync(p)) {
    let s = readFileSync(p, "utf8").replace(/\r\n/g, "\n")
    if (!s.includes("openshare fork: generic-icon fallback")) {
      const before = s
      const old = `  sources[name]?.()\n    .then((text) => insertSymbol(name, text))\n    .catch(() => requested.delete(name))`
      const next = `  // openshare fork: generic-icon fallback - a snapshot ships only the\n  // icons its share can ask for; anything else renders the generic file\n  // icon rather than a blank slot\n  const load = sources[name] ?? sources[ICON_MAPS.defaults.file]\n  load?.()\n    .then((text) => insertSymbol(name, text))\n    .catch(() => {\n      requested.delete(name)\n      if (name === ICON_MAPS.defaults.file) return\n      sources[ICON_MAPS.defaults.file]?.()\n        .then((text) => insertSymbol(name, text))\n        .catch(() => {})\n    })`
      s = s.replace(old, next)
      if (s === before) throw new Error("vendor-v2: file-icon loadSymbol anchor missing - upstream drifted")
      writeFileSync(p, s)
    }
  }
}
copyTree(join(SRC, "packages/patchmark/src"), join(ROOT, "vendor/patchmark-v2/src"))
  writeFileSync(
    join(ROOT, "vendor/patchmark-v2/package.json"),
    JSON.stringify({ name: "@opencode/patchmark", version: "0.0.0-vendor", private: true, type: "module", exports: { ".": "./src/index.ts" } }, null, 2),
  )
}

writeFileSync(join(ROOT, "vendor/V2-SOURCE.txt"), [
  `vendored from github.com/${PIN.repo} (downloaded at the PIN in scripts/vendor-v2.mjs)`,
  `git: ${rev} (${describe})`,
  `date: ${new Date().toISOString()}`,
  `regenerate: npm run vendor  (downloads the pin; OPENSHARE_BETA_SRC=<checkout> overrides)`,
  `patches + ritual: VENDOR.md`,
  "",
].join("\n"))

// root-dep parity: vendored packages resolve peers from the ROOT tree (they
// are junctioned into node_modules), so a root pin that lags the vendored
// catalog silently changes kit behavior. A stale root
// @pierre/diffs against a kit that tokenizes via @pierre/highlights makes every
// code card render with zero colored spans and no error anywhere. This check
// makes that class a hard failure naming the exact packages to bump.
{
  const root = JSON.parse(readFileSync(join(REAL_ROOT, "package.json"), "utf8"))
  const rootDeps = { ...(root.dependencies ?? {}), ...(root.devDependencies ?? {}) }
  const mismatches = []
  for (const pkg of readdirSync(join(ROOT, "vendor"))) {
    const vp = join(ROOT, "vendor", pkg, "package.json")
    if (!existsSync(vp)) continue
    const vend = JSON.parse(readFileSync(vp, "utf8"))
    for (const [name, range] of Object.entries({ ...(vend.dependencies ?? {}), ...(vend.peerDependencies ?? {}) })) {
      if (!(name in rootDeps)) continue // root pins only the shared set
      const norm = (r) => String(r).replace(/^[~^]/, "").split(/[-+]/)[0]
      if (norm(range) !== norm(rootDeps[name])) mismatches.push(`${name}: root ${rootDeps[name]} vs vendored ${range}`)
    }
  }
  if (mismatches.length) {
    console.error("vendor-v2: root dependency pins disagree with the vendored catalog:")
    for (const m of mismatches) console.error(`  ${m}`)
    console.error("Bump the root package.json pins to match (they feed the junctioned peer resolution).")
    process.exit(1)
  }
}

// the download cache is scratch: delete it on success, keep it only when the
// port threw (the catch above rethrows before reaching here)
if (fromDownload && cacheDir && !process.env.OPENSHARE_VENDOR_KEEP_CACHE) rmSync(cacheDir, { recursive: true, force: true })
{
  // upstream beta type bugs (narrowed unions) — suppress typechecking for
  // these files rather than forking them
  const suppress = [
    "session-ui-v2/src/tools/shell-output.ts",
    "ui-v2/src/forms/select/select.tsx",
    "session-ui-v2/src/components/file.tsx",
    "session-ui-v2/src/pierre/index.ts",
    "session-ui-v2/src/pierre/worker.ts",
    "ui-v2/src/motion-tuning-fields.ts",
  ]
  const notes = {
    "session-ui-v2/src/tools/shell-output.ts": "string|object union narrowed as object-only",
    "ui-v2/src/forms/select/select.tsx": "onCleanup(void|fn) union",
    "session-ui-v2/src/components/file.tsx": "renderHeaderPrefix/preferredHighlighter unions vs @pierre/diffs 1.6.1 types (-679)",
    "session-ui-v2/src/pierre/index.ts": "createHighlighter arg count vs @pierre/highlights 0.2.0 types",
    "session-ui-v2/src/pierre/worker.ts": "preferredHighlighter \"highlights\" not in @pierre/diffs 1.6.1 HighlighterTypes",
    "ui-v2/src/motion-tuning-fields.ts": "imports storybook-only 'knobs' (upstream leak)",
  }
  for (const rel of suppress) {
    const p = join(ROOT, "vendor", rel)
    if (existsSync(p))     writeFileSync(p, `// @ts-nocheck — upstream beta type bug: ${notes[rel]}\n` + readFileSync(p, "utf8"))
  }
}
if (DRY) {
  // anchors applying is only half of the contract: the committed vendor/
  // must BE this output. A hand edit to a vendored file - the exact thing
  // the patch catalogue exists to prevent - passes an anchor-only check
  // and is silently reverted by the next real regen. Compare every file
  // this run produces against the repo (CRLF-normalized: the dev box may
  // check out CRLF); hand-maintained files such as VENDOR.md are not
  // produced here and are not compared. V2-SOURCE.txt carries the regen
  // date and differs by design.
  const fresh = join(ROOT, "vendor")
  const committed = join(REAL_ROOT, "vendor")
  const norm = (s) => s.replace(/\r\n/g, "\n")
  const drift = []
  let compared = 0
  for (const rel of readdirSync(fresh, { recursive: true })) {
    const from = join(fresh, rel)
    if (!statSync(from).isFile() || rel === "V2-SOURCE.txt") continue
    const to = join(committed, rel)
    compared++
    if (!existsSync(to)) drift.push(`${rel}: missing from the repo`)
    else if (norm(readFileSync(from, "utf8")) !== norm(readFileSync(to, "utf8"))) {
      // name the first differing line: "differs" alone sends the reader hunting
      const a = norm(readFileSync(to, "utf8")).split("\n")
      const b = norm(readFileSync(from, "utf8")).split("\n")
      let i = 0
      while (i < a.length && i < b.length && a[i] === b[i]) i++
      const show = (s) => JSON.stringify(String(s ?? "<end of file>").trim().slice(0, 90))
      drift.push(`${rel}: differs from the committed file (line ${i + 1}: committed ${show(a[i])} vs generated ${show(b[i])}; ${a.length} vs ${b.length} lines)`)
    }
  }
  // the other direction: a committed file this pin no longer produces
  // (removed upstream) passes the comparison above and is deleted by the
  // next real regen. Only the top-level entries this run produces are
  // walked: vendor/ also holds other scripts' output and hand-maintained
  // files
  for (const rel of readdirSync(committed, { recursive: true })) {
    const parts = String(rel).split(/[\\/]/)
    // node_modules inside a vendored package is installed, not vendored
    if (rel === "VENDOR.md" || rel === "V2-SOURCE.txt" || parts.includes("node_modules")) continue
    const head = parts[0]
    if (!existsSync(join(fresh, head))) continue
    const from = join(committed, rel)
    if (statSync(from).isFile() && !existsSync(join(fresh, rel))) drift.push(`${rel}: committed, but this pin does not produce it (a regen deletes it)`)
  }
  rmSync(ROOT, { recursive: true, force: true })
  if (drift.length) {
    console.error(`vendor-v2: --check found ${drift.length} file(s) not matching the patch script (hand edit, or a regen that was not committed?):`)
    for (const d of drift) console.error("  " + d)
    process.exit(1)
  }
  console.log(`check complete - every anchor applies and all ${compared} files match the committed vendor/ tree`)
} else {
  console.log("vendor complete")
}
