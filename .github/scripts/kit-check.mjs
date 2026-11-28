#!/usr/bin/env node
// kit-check - keep the release-kit files in sync across the family
// (openshare is canonical). Three invariants:
//   1. universal files byte-identical everywhere (listed in IDENTICAL)
//   2. each repo's workflow paths: trigger equals its conf RELEASE_PATHS
//   3. repo-adapted files keep their layout: a root-package repo's
//      compute-version.sh must never carry the monorepo paths (a verbatim
//      kit sync once shipped share-plugin/ into every plugin repo and
//      broke all of their Release runs)
//
//   node .github/scripts/kit-check.mjs                  family mode: every
//                                                       repo in KIT_REPOS
//                                                       against KIT_CANONICAL
//   node .github/scripts/kit-check.mjs --self           this repo only,
//                                                       invariants 2 and 3
//                                                       (what CI runs)
//   node .github/scripts/kit-check.mjs --canonical DIR  this repo against
//                                                       DIR: 1, 2 and 3
//
// KIT_CANONICAL and KIT_REPOS (path-list, path.delimiter separated)
// default to the local checkouts; a CI job that needs invariant 1 checks
// out the canonical repository and passes --canonical.
import { existsSync, readFileSync } from "node:fs"
import { delimiter, join } from "node:path"

const args = process.argv.slice(2)
const selfOnly = args.includes("--self")
const canonicalArg = args.indexOf("--canonical")
const self = process.cwd()
const repoName = (dir) => dir.replaceAll("\\", "/").split("/").pop()

let canonical = process.env.KIT_CANONICAL ?? "C:\\Projects\\OC Plugins\\openshare"
if (canonicalArg !== -1) {
  canonical = args[canonicalArg + 1]
  if (!canonical || canonical.startsWith("--")) {
    console.log("kit-check: --canonical needs the directory of the canonical checkout")
    process.exit(1)
  }
}
const family = selfOnly || canonicalArg !== -1
  ? []
  : process.env.KIT_REPOS
    ? process.env.KIT_REPOS.split(delimiter).filter(Boolean)
    : ["C:\\Projects\\OC Plugins\\agent-variants", "C:\\Projects\\OC Plugins\\subagent-explorer", "C:\\Projects\\OC Plugins\\opencode-config-studio", "C:\\Projects\\OC Plugins\\plugin-repo"]

// files that must match byte-for-byte everywhere. cliff.toml is here
// because it once drifted per repo with over-escaped regexes that silently
// disabled its [skip ci] rule and issue links.
const IDENTICAL = [
  ".github/cliff.toml",
  ".github/scripts/generate-release-notes.sh",
  ".github/scripts/release-stamp.mjs",
  ".github/scripts/release-kit.sh",
  ".github/scripts/kit-lib.sh",
  ".github/scripts/npm-changed.sh",
  ".github/scripts/kit-check.mjs",
  ".github/scripts/kit-selftest.sh",
  ".github/scripts/kit-notes-test.sh",
  ".github/workflows/cleanup-releases.yml",
]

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

// A family checkout can be behind or half synced: a missing file is a
// line in the report, never a crash that hides every other repo's result.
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

// retired files must not reappear anywhere, openshare included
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

function checkRepo(label, repo, against) {
  // Without the conf nothing can be located or compared: one line says so,
  // instead of a "missing" line for every file of the kit.
  const conf = readOpt(repo, ".github/scripts/release-kit.conf")
  if (conf === null) {
    console.log(`DRIFT ${label}: .github/scripts/release-kit.conf missing - this checkout does not carry the kit (behind, or a wrong path)`)
    return 1
  }
  let failures = checkPathSync(label, repo, conf) + checkRetired(label, repo) + checkLayout(label, repo, conf)
  if (!against) return failures
  for (const rel of IDENTICAL) {
    const a = readOpt(against, rel)
    if (a === null) {
      console.log(`DRIFT ${label}: ${rel} missing from the canonical checkout`)
      failures++
      continue
    }
    let b
    try {
      b = readFileSync(join(repo, rel), "utf8")
    } catch {
      console.log(`DRIFT ${label}: ${rel} missing`)
      failures++
      continue
    }
    if (a.replaceAll("\r\n", "\n") !== b.replaceAll("\r\n", "\n")) {
      console.log(`DRIFT ${label}: ${rel} differs from openshare`)
      failures++
    }
  }
  return failures
}

let failures = 0
if (selfOnly) {
  failures += checkRepo("self", self, null)
  console.log(failures === 0 ? "kit-check: self clean" : `kit-check: ${failures} drift(s)`)
} else {
  if (!existsSync(canonical)) {
    console.log(`kit-check: canonical checkout not found at ${canonical} (set KIT_CANONICAL or pass --canonical <dir>)`)
    process.exit(1)
  }
  failures += checkRepo("openshare", canonical, null)
  // --canonical: the repository this runs in is the one under test
  if (canonicalArg !== -1) {
    failures += checkRepo(repoName(self), self, canonical)
  }
  for (const repo of family) {
    if (!existsSync(repo)) {
      console.log(`DRIFT ${repoName(repo)}: checkout not found at ${repo}`)
      failures++
      continue
    }
    failures += checkRepo(repoName(repo), repo, canonical)
  }
  console.log(failures === 0 ? `kit-check: ${family.length + 1 + (canonicalArg !== -1 ? 1 : 0)} repo(s) clean` : `kit-check: ${failures} drift(s)`)
}
process.exit(failures === 0 ? 0 : 1)
