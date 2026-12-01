#!/usr/bin/env node
// kit-check - this repository's release kit, checked on its own.
// Three invariants:
//   1. the workflow's push paths equal the conf's RELEASE_PATHS
//   2. repo-adapted files keep their layout: a root-package repo's
//      compute-version.sh must never carry the monorepo paths (a verbatim
//      kit copy once shipped share-plugin/ into every plugin repo and
//      broke all of their Release runs)
//   3. retired files stay gone
//
// The kit is a set of plain copies: a changed kit file is copied by hand
// to every repository that carries it, and nothing knows another
// repository. Each repository's CI checks its own copy.
//
//   node .github/scripts/kit-check.mjs --self    (from the repository root)
import { readFileSync } from "node:fs"
import { join } from "node:path"

const args = process.argv.slice(2)
const usage = "usage: node .github/scripts/kit-check.mjs --self (from the repository root)"
if (args.length > 1 || (args.length === 1 && args[0] !== "--self")) {
  console.log(usage)
  process.exit(2)
}
const self = process.cwd()

// files the kit no longer ships (local stamping is retired; the CI
// write-back and the release-kit.sh levers replace them)
const MUST_NOT_EXIST = [
  ".github/scripts/hook-pre-push.mjs",
  ".github/scripts/install-hooks.mjs",
  ".github/scripts/next-version.mjs",
  ".github/scripts/kit-paths.sh",
  ".githooks/pre-push",
]

// parse `KEY="a b c"` from a release-kit.conf
function confList(conf, key) {
  const m = conf.match(new RegExp(`^${key}="([^"]*)"`, "m"))
  return m ? m[1].split(/\s+/).filter(Boolean) : null
}

// parse the workflow's push `paths:` entries (indented dashes after paths:)
function workflowPaths(wf) {
  const m = wf.match(/^\s{4}paths:\r?\n((?:\s+- .+\r?\n?)+)/m)
  if (!m) return null
  return m[1].split("\n").filter((l) => /^\s+- /.test(l)).map((l) => l.replace(/^\s+- /, "").trim())
}

// A checkout can be behind or half synced: a missing file is a line in
// the report, never a crash that hides every other result.
function readOpt(repo, rel) {
  try {
    return readFileSync(join(repo, rel), "utf8")
  } catch {
    return null
  }
}

function readOrDrift(label, repo, rel) {
  const text = readOpt(repo, rel)
  if (text === null) console.log(`DRIFT ${label}: ${rel} missing`)
  return text
}

function checkPathSync(label, repo, conf) {
  const wf = readOrDrift(label, repo, ".github/workflows/release.yml")
  if (!wf) return 1
  const declared = confList(conf, "RELEASE_PATHS")
  const trigger = workflowPaths(wf)
  if (!declared || !trigger) {
    console.log(`DRIFT ${label}: RELEASE_PATHS or workflow paths: block unreadable`)
    return 1
  }
  const a = [...declared].sort().join("\n")
  const b = [...trigger].sort().join("\n")
  if (a !== b) {
    console.log(`DRIFT ${label}: workflow paths trigger != conf RELEASE_PATHS`)
    for (const p of declared.filter((p) => !trigger.includes(p))) console.log(`  conf-only: ${p}`)
    for (const p of trigger.filter((p) => !declared.includes(p))) console.log(`  workflow-only: ${p}`)
    return 1
  }
  return 0
}

// A root-package repo (KIT_DEFAULT_PART in its conf) must keep the
// root-layout compute-version.sh. The monorepo variant cd's into
// share-plugin/ and reads ../VERSION; neither exists here.
function checkLayout(label, repo, conf) {
  if (!/^KIT_DEFAULT_PART=/m.test(conf)) return 0
  const script = readOrDrift(label, repo, ".github/scripts/compute-version.sh")
  if (!script) return 1
  const problems = []
  if (script.includes("share-plugin")) problems.push("compute-version.sh carries the monorepo package dir (share-plugin)")
  if (!script.includes('PKG_DIR="$(cd "$(dirname "$0")/../.." && pwd)"')) problems.push("compute-version.sh does not resolve the repo root as its package dir")
  for (const problem of problems) console.log(`DRIFT ${label}: ${problem}`)
  return problems.length
}

// retired files must not reappear
function checkRetired(label, repo) {
  let failures = 0
  for (const rel of MUST_NOT_EXIST) {
    try {
      readFileSync(join(repo, rel))
      console.log(`DRIFT ${label}: ${rel} exists but the kit retired it`)
      failures++
    } catch {}
  }
  return failures
}

function checkRepo(label, repo) {
  // Without the conf nothing can be located or compared: one line says so,
  // instead of a "missing" line for every file of the kit.
  const conf = readOpt(repo, ".github/scripts/release-kit.conf")
  if (conf === null) {
    console.log(`DRIFT ${label}: .github/scripts/release-kit.conf missing - this checkout does not carry the kit (behind, or a wrong path)`)
    return 1
  }
  return checkPathSync(label, repo, conf) + checkRetired(label, repo) + checkLayout(label, repo, conf)
}

const failures = checkRepo("self", self)
console.log(failures === 0 ? "kit-check: self clean" : `kit-check: ${failures} drift(s)`)
process.exit(failures === 0 ? 0 : 1)
