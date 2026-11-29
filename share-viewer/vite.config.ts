import { defineConfig } from "vite"
import solid from "vite-plugin-solid"
import tailwindcss from "@tailwindcss/vite"
import path from "node:path"
import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"

// Client-only build of the upstream share page. Two data modes at runtime
// (see src/data-source.ts): live worker (polls /api/share/:id/data) and
// embedded (window.__MIRROBOT_SNAPSHOT__ set by the local server).

// build identity from the files the build ships with: the package manifest
// (stamped by the release kit at every release) is the source of truth;
// git only contributes the commit sha and is never required.
function buildVersion() {
  let version = "unknown"
  try {
    version = JSON.parse(readFileSync(path.join(__dirname, "package.json"), "utf8")).version ?? "unknown"
  } catch {}
  const date = new Date().toISOString().slice(0, 10)
  let rev = ""
  try {
    rev = execSync("git rev-parse --short HEAD", { cwd: __dirname, stdio: ["ignore", "pipe", "ignore"] }).toString().trim()
  } catch {}
  const full = [version, date, rev].filter(Boolean).join(" · ") || "unknown"
  return { version, full }
}
const ver = buildVersion()

// @tanstack/virtual-core resolves to the VENDORED copy carrying opencode's
// own virtualizer patch (scripts/vendor-virtual-core.mjs): the stock core
// anchors a prepend only for `anchorTo: "end"`, so every page loaded above
// the reader shifted the row under their eyes. The marker export exists
// only in the patched module; a missing or stale vendor fails here, in
// every build path, instead of silently shipping the stock core.
const VIRTUAL_CORE = path.resolve(__dirname, "vendor/virtual-core/index.js")
const virtualCorePatched = (() => {
  try {
    return readFileSync(VIRTUAL_CORE, "utf8").includes("export const __OSH_VC_PATCHED = true")
  } catch {
    return false
  }
})()
if (!virtualCorePatched) throw new Error("[openshare] vendor/virtual-core is missing or unpatched: run `node scripts/vendor-virtual-core.mjs`")

export default defineConfig(({ command }) => ({
  plugins: [solid(), tailwindcss()],
  define: {
    __OSH_VERSION__: JSON.stringify(ver.version),
    __OSH_FULL__: JSON.stringify(ver.full),
  },
  // solid-js resolves to the VENDORED copy carrying the cleanNode
  // re-entrant-disposal hardening (scripts/vendor-solid.mjs); node_modules
  // stays pristine and the patch is reproducible from `npm run vendor`.
  // dev serves the dev variant (unminified, dev warnings, readable
  // stacks); the build ships the production variant.
  resolve: {
    alias: [
      // exact match only - solid-js/web & friends keep resolving to the
      // real package (a plain string alias would also match subpaths)
      { find: /^solid-js$/, replacement: path.resolve(__dirname, `vendor/solid/${command === "build" ? "solid" : "dev"}.js`) },
      { find: /^@tanstack\/virtual-core$/, replacement: VIRTUAL_CORE },
    ],
  },
  build: {
    target: "es2022",
    outDir: "dist",
    chunkSizeWarningLimit: 4000,
  },
  // pierre's diff worker must be ES (iife breaks under code-splitting;
  // ES workers are fine in every modern browser)
  worker: { format: "es" },
  // the vendored packages import CSS via their exports map; vite handles
  // ?worker&url natively (markdown + pierre diff workers). The copied
  // node_modules instances of our vendored packages must NOT go through
  // the dep optimizer: esbuild cannot parse their `?worker&url` imports.
  // @tanstack/solid-virtual stays out too, or the optimizer inlines the
  // STOCK virtual-core into its prebundled chunk and the alias never applies.
  optimizeDeps: {
    exclude: ["@opencode/session-ui", "@opencode/ui", "@opencode/client", "@opencode/util", "@tanstack/solid-virtual"],
    // deps of the excluded packages that need esbuild's interop (lru_map
    // ships ESM without a default export while @pierre/diffs imports one)
    include: ["@pierre/diffs", "lru_map"],
  },
  server: {
    // tools/snapshot-builder.mjs is the one snapshot builder shared by the
    // worker, the Bun server and this page's download button
    fs: { allow: [path.resolve(__dirname), path.resolve(__dirname, "vendor"), path.resolve(__dirname, "..", "tools"), path.resolve(__dirname, "..", "share-worker")] },
  },
}))
