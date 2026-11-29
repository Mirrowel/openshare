/**
 * Vendors `@tanstack/virtual-core` with opencode's own patch applied.
 *
 * opencode's desktop timeline patches the virtualizer so a prepend is
 * anchored inside the library before paint (the stock core only anchors
 * when `anchorTo === "end"`), with up to 100 fallback anchor keys for a
 * leading turn that re-keys when its prompt arrives. This viewer mounts
 * the same rows and pages history the same way, so it runs the same patch.
 *
 * The patch is the one from anomalyco/opencode
 * (`patches/@tanstack%2Fvirtual-core@3.17.8.patch`), stored beside the
 * vendored files. Only the ESM hunks are applied: Vite never loads the
 * CJS build. A version bump or upstream drift fails loudly.
 *
 *   node scripts/vendor-virtual-core.mjs           regenerate vendor/
 *   node scripts/vendor-virtual-core.mjs --check   verify vendor/ matches
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join, resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "..")
const VERSION = "3.17.8"
const PKG = join(root, "node_modules/@tanstack/virtual-core")
const OUT = join(root, "vendor/virtual-core")
// source maps would describe the stock sources under a patched file
const skipMap = (src) => !src.endsWith(".map")
const check = process.argv.includes("--check")

const sha = (buf) => createHash("sha256").update(buf).digest("hex")
const appendToFile = (file, text) => writeFileSync(file, readFileSync(file) + text)

const fail = (msg) => {
  console.error(`[vendor-virtual-core] ${msg}`)
  process.exit(1)
}

if (!existsSync(PKG)) fail(`install dependencies first: ${PKG} is missing`)
const installed = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version
if (installed !== VERSION) fail(`expected @tanstack/virtual-core@${VERSION}, found ${installed}: re-port the patch before vendoring`)

// checkout line endings (autocrlf) must not leak into the context lines
const patchText = readFileSync(join(OUT, "upstream.patch"), "utf8").replace(/\r\n/g, "\n")
if (!patchText.length) fail("vendor/virtual-core/upstream.patch is missing")
// split the unified diff into per-file sections, keep the ESM ones
const sections = new Map()
for (const part of patchText.split(/(?=^diff --git )/m)) {
  const m = part.match(/^diff --git a\/(\S+) b\/(\S+)/)
  if (!m) continue
  sections.set(m[2], part)
}
  const esmPatch = [...sections.keys()]
    .filter((p) => p.startsWith("dist/esm/"))
    .map((p) => sections.get(p))
    .join("")
if (!esmPatch) fail("the patch carries no dist/esm hunks")

const tmp = mkdtempSync(join(tmpdir(), "osh-vc-"))
try {
  // the whole ESM build: index.js imports its sibling modules (utils,
  // lazy-measurements) by relative path
  cpSync(join(PKG, "dist/esm"), join(tmp, "dist/esm"), { recursive: true, filter: skipMap })
  const FILES = readdirSync(join(tmp, "dist/esm")).sort()
  const patchPath = join(tmp, "esm.patch")
  writeFileSync(patchPath, esmPatch)
  // the patch was authored over CRLF checkouts; apply over LF so the
  // vendored bytes do not depend on this machine's autocrlf
  const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "apply", "--whitespace=nowarn", ...args], { cwd: tmp, stdio: "pipe" }).toString()
  try {
    git("--check", patchPath)
    git(patchPath)
  } catch (e) {
    if (e.code === "ENOENT") fail("git is required to vendor: the patched core is built with git apply")
    fail(`the opencode patch no longer applies to @tanstack/virtual-core@${VERSION} dist/esm:\n${String(e.stderr ?? e.message).slice(0, 800)}`)
  }

  // the stock package has no such export: the running bundle can prove
  // it resolved the vendored (patched) module
  appendToFile(join(tmp, "dist/esm/index.js"), "\nexport const __OSH_VC_PATCHED = true\n")
  appendToFile(join(tmp, "dist/esm/index.d.ts"), "\nexport declare const __OSH_VC_PATCHED: true\n")

  const result = FILES.map((f) => ({ file: f, data: readFileSync(join(tmp, "dist/esm", f)) }))
  if (check) {
    let ok = true
    for (const r of result) {
      const current = existsSync(join(OUT, r.file)) ? readFileSync(join(OUT, r.file)) : null
      // a Windows checkout rewrites LF as CRLF (text=auto + autocrlf): the
      // committed CONTENT is what must match, not the checkout's bytes
      const content = (buf) => sha(Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8"))
      if (!current || content(current) !== content(r.data)) {
        ok = false
        console.error(`[vendor-virtual-core] vendor/virtual-core/${r.file} is stale: run node scripts/vendor-virtual-core.mjs`)
      }
    }
    if (ok) console.log(`[vendor-virtual-core] vendor/ matches @tanstack/virtual-core@${VERSION} + opencode patch`)
    process.exit(ok ? 0 : 1)
  }

  mkdirSync(OUT, { recursive: true })
  const lines = []
  for (const r of result) {
    writeFileSync(join(OUT, r.file), r.data)
    lines.push(`${r.file}  sha256 ${sha(r.data)}`)
  }
  writeFileSync(
    join(OUT, "SOURCE.txt"),
    [
      `@tanstack/virtual-core@${VERSION} with opencode's virtualizer patch applied (dist/esm only).`,
      `Generated by scripts/vendor-virtual-core.mjs from the installed package and upstream.patch.`,
      `Upstream patch: anomalyco/opencode, patches/@tanstack%2Fvirtual-core@${VERSION}.patch`,
      `Applied over LF line endings (the patch header's post-image hash is the same bytes as CRLF).`,
      "The trailing __OSH_VC_PATCHED export is added by this script.",
      "",
      ...lines,
      "",
    ].join("\n"),
  )
  console.log(`[vendor-virtual-core] wrote ${FILES.join(", ")} into vendor/virtual-core`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
