#!/usr/bin/env bash
# kit-selftest - regression tests for the release kit scripts. Builds a
# throwaway repository in a temp dir, drops the kit under test into it
# (.github/ of the repo this runs from), and drives every manual and
# automatic path that decides a version, a publish, a stamp or a cleanup.
# Nothing here touches the real repository, npm or GitHub.
#
#   bash .github/scripts/kit-selftest.sh        (from the repository root)
#
# The fixture mirrors the family's history shape: stable v0.11.0 on main,
# then dev at v0.12.0-dev.17 plus one unreleased fix. Both layouts work:
# the root-package script and openshare's share-plugin/ variant.
set -uo pipefail

repo="$PWD"
fixture="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kit-selftest-$$"
trap 'rm -rf "$fixture"' EXIT
pass=0; fail=0
# The fixture package is not on npm. An unreachable registry with retries
# off makes the registry lookup fail at once instead of timing out, so the
# prerelease number comes from the fixture's git tags.
export npm_config_registry="http://127.0.0.1:9/"
export npm_config_fetch_retries=0

check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then pass=$((pass + 1)); printf 'PASS  %s\n' "$1"
  else fail=$((fail + 1)); printf 'FAIL  %s\n      expected: %s\n      actual:   %s\n' "$1" "$2" "$3"; fi
}

# ---------------------------------------------------------------- fixture
mono=0
grep -q "share-plugin" "$repo/.github/scripts/compute-version.sh" && mono=1
manifest="package.json"; pkgdir="."
[ "$mono" = 1 ] && { manifest="share-plugin/package.json"; pkgdir="share-plugin"; }
lockfile="$(dirname "$manifest")/package-lock.json"

rm -rf "$fixture"; mkdir -p "$fixture"; cd "$fixture"
git init -q -b main .
git config user.email kit-selftest@example.invalid
git config user.name kit-selftest
git config core.autocrlf false
cp -r "$repo/.github" .github
mkdir -p src "$(dirname "$manifest")"
cat > .github/scripts/release-kit.conf <<EOF
MANIFESTS="$manifest"
STABLE_BRANCHES="main"
MAX_BUMP="minor"
RELEASE_GATE="off"
PROTECTED_BRANCHES="main,master,dev"
RELEASE_PATHS="src/** README.md $manifest $lockfile"
NPM_PATHS="src/** README.md $manifest $lockfile"
NPM_GATE="off"
KIT_DEFAULT_PART="package"
EOF
printf '{\n  "name": "@kit-selftest/never-published",\n  "version": "0.11.0"\n}\n' > "$manifest"
printf '{\n  "name": "@kit-selftest/never-published",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {\n    "": {\n      "name": "@kit-selftest/never-published",\n      "version": "0.11.0"\n    }\n  }\n}\n' > "$lockfile"
echo "# readme" > README.md
echo "# architecture" > ARCHITECTURE.md
echo "export const base = 1" > src/index.ts
git add -A; git commit -q -m "feat: base"
git tag -m stable v0.11.0
git checkout -q -b dev
echo "export const line = 2" >> src/index.ts
git add -A; git commit -q -m "feat: line"
git tag -m dev v0.12.0-dev.17
echo "export const fix = 3" >> src/index.ts
echo "0.12.0" > VERSION
git add -A; git commit -q -m "fix: change"

# ---------------------------------------------------------------- helpers
cleanup_env() { unset RELEASE_BRANCH RELEASE_CHANNEL TARGET_VERSION VERSION_BUMP FORCE_RELEASE REQUIRE_RELEVANT_CHANGES GITHUB_OUTPUT NPM_FORCE NPM_GATE RELEASE_VERSION NPM_PKG_DIR; }
compute() { # "<exit>|<selected output fields>"
  local out rc
  out="$(bash .github/scripts/compute-version.sh 2>&1)"; rc=$?
  printf '%s|%s\n' "$rc" "$(printf '%s\n' "$out" | grep -E '^(version|should_release|base_version)=|below|Unsupported|not a valid' | tr '\n' ' ' | sed 's/ *$//')"
}
npmc() { NPM_PKG_DIR="$pkgdir" RELEASE_VERSION="$1" bash .github/scripts/npm-changed.sh 2>/dev/null | sed -n 's/^changed=//p'; }
pin_state() { bash .github/scripts/release-kit.sh check 2>&1 | sed -n 's/^VERSION file:.*-> //p'; }

echo "== compute-version.sh"
export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true
check 'dev baseline releases next iteration' '0|version=0.12.0-dev.18 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.3.3
check 'target below the channel line is refused' '1|target_version 0.3.3 is below the dev channel line (0.12.0); moving a channel backward needs force_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.3.3 FORCE_RELEASE=true
check 'target below the line passes with force_release' '0|version=0.3.3-dev.1 base_version=0.3.3 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.13.0
check 'target above the line opens it' '0|version=0.13.0-dev.1 base_version=0.13.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.12.0
check 'target equal to the line continues it' '0|version=0.12.0-dev.18 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true VERSION_BUMP=major
check 'version_bump=major is honored on dev' '0|version=1.0.0-dev.1 base_version=1.0.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true VERSION_BUMP=patch
check 'version_bump=patch cannot drop below the current line' '0|version=0.12.0-dev.18 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true VERSION_BUMP=none
check 'version_bump=none stays on the line' '0|version=0.12.0-dev.18 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=main REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.3.3
check 'latest: target below the latest stable is refused' '1|target_version 0.3.3 is below the latest channel line (0.11.0); moving a channel backward needs force_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=main REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.12.0
check 'latest: target above the latest stable is accepted' '0|version=0.12.0 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=feat/x REQUIRE_RELEVANT_CHANGES=true
check 'unknown channel refused' '1|Unsupported release channel: feat/x' "$(compute)"
cleanup_env; export RELEASE_BRANCH=alpha REQUIRE_RELEVANT_CHANGES=true
check 'a configured prerelease channel still works' '0|version=0.12.0-alpha.1 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env
git tag -f -m test v0.12.0-dev.99 HEAD
export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true
check 'tag at HEAD: nothing to release' '0|version=0.12.0-dev.99 base_version=0.12.0 should_release=false' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true FORCE_RELEASE=true
check 'tag at HEAD + force releases anyway' '0|version=0.12.0-dev.100 base_version=0.12.0 should_release=true' "$(compute)"
cleanup_env; export RELEASE_BRANCH=dev REQUIRE_RELEVANT_CHANGES=true TARGET_VERSION=0.13.0
check 'tag at HEAD + target releases anyway' '0|version=0.13.0-dev.1 base_version=0.13.0 should_release=true' "$(compute)"
cleanup_env
git tag -d v0.12.0-dev.99 >/dev/null

echo "== npm-changed.sh"
sed -i 's/^NPM_GATE=.*/NPM_GATE="on"/' .github/scripts/release-kit.conf
echo "# notes" >> ARCHITECTURE.md
git commit -q -am "test: gate on, no package change"
# an annotated tag must behave like the lightweight one CI creates
git tag -f -m npm npm-latest HEAD
check 'prerelease, no package change: hollow publish skipped' 'false' "$(npmc 9.0.0-dev.1)"
check 'stable, no package change: dist-tag must move, publish' 'true' "$(npmc 9.0.0)"
echo "export const dep = 4" >> src/index.ts
git commit -q -am "build: dependency"
check 'prerelease, real package change: publish' 'true' "$(npmc 9.0.1-dev.1)"
git reset -q --hard HEAD~1
sed -i 's/"version": "0.11.0"/"version": "8.8.8"/' "$manifest"
git commit -q -am "chore: stamp"; check 'fixture: the stamp-only commit changed the manifest' '0' "$?"
check 'prerelease, stamp-only manifest change: skipped' 'false' "$(npmc 9.0.2-dev.1)"
git reset -q --hard HEAD~1
# a real manifest change on a line that carries the quoted word "version"
# without being the version field
sed -i 's/^  "name": "@kit-selftest\/never-published",$/  "keywords": ["version"],\n  "name": "@kit-selftest\/never-published",/' "$manifest"
git commit -q -am "chore: keywords"; check 'fixture: the keyword commit changed the manifest' '0' "$?"
check 'prerelease, manifest change that mentions the word version: publish' 'true' "$(npmc 9.0.3-dev.1)"
git reset -q --hard HEAD~1
sed -i 's/^NPM_GATE=.*/NPM_GATE="off"/' .github/scripts/release-kit.conf
git checkout -q -- .github/scripts/release-kit.conf

echo "== release-stamp.mjs"
cp "$manifest" manifest.keep; cp VERSION VERSION.keep
node .github/scripts/release-stamp.mjs 9.9.9-dev.1 >/dev/null 2>&1; rc=$?
check 'stamp exits 0' '0' "$rc"
check 'manifest carries the full version' '9.9.9-dev.1' "$(node -p "require('./$manifest').version")"
check 'VERSION carries the base' '9.9.9' "$(tr -d '[:space:]' < VERSION)"
check 'no temp file left behind' '' "$(ls VERSION.release-stamp.tmp "$(dirname "$manifest")"/*.release-stamp.tmp 2>/dev/null | tr '\n' ' ')"
cp manifest.keep "$manifest"; cp VERSION.keep VERSION
echo '{ broken' > "$manifest"
before="$(tr -d '[:space:]' < VERSION)"
out="$(node .github/scripts/release-stamp.mjs 7.7.7 2>&1)"; rc=$?
check 'broken manifest: exit 1' '1' "$rc"
check 'broken manifest: VERSION untouched' "$before" "$(tr -d '[:space:]' < VERSION)"
check 'broken manifest: no temp file written' '' "$(ls VERSION.release-stamp.tmp 2>/dev/null | tr '\n' ' ')"
cp manifest.keep "$manifest"; rm -f manifest.keep VERSION.keep; git checkout -q -- .; git clean -qfd

echo "== release-kit.sh"
check 'check: VERSION equal to the line is record only' 'record only (equals the branch line)' "$(pin_state)"
printf '0.3.0\n' > VERSION
check 'check: VERSION below the line is inert' 'inert (below the branch line 0.12.0 - auto versioning continues)' "$(pin_state)"
printf '9.9.9\n' > VERSION
check 'check: VERSION above the line is a live pin' 'pin LIVE (next release on this branch is exactly 9.9.9)' "$(pin_state)"
git checkout -q -- VERSION
bash .github/scripts/release-kit.sh stage >/dev/null 2>&1; rc=$?
check 'stage is gone (usage error)' '1' "$rc"
check 'usage names the remaining levers' 'usage: release-kit.sh [compute|check|next <version|bump>]' "$(bash .github/scripts/release-kit.sh stage 2>&1 | head -n 1)"

echo "== cleanup-releases.yml config step"
node -e '
const fs=require("fs");
const src=fs.readFileSync(process.argv[1],"utf8").replace(/\r\n/g,"\n");
const m=src.match(/- name: Determine cleanup config[\s\S]*?\n\s+run: \|\n([\s\S]*?)\n\n      - name: Find and delete/);
if(!m){console.error("config step not found");process.exit(1)}
fs.writeFileSync(process.argv[2], m[1].split("\n").map(l=>l.replace(/^ {10}/,"")).join("\n")+"\n");
' "$repo/.github/workflows/cleanup-releases.yml" config-step.sh || echo "EXTRACTION FAILED"
run_cfg() { # <event> <branch> <keep> <dry> -> "<exit>|<outputs>|<message>"
  local out rc
  rm -f gh-out.txt
  out="$(GITHUB_OUTPUT="$fixture/gh-out.txt" EVENT_NAME="$1" DELETED_BRANCH="$2" INPUT_BRANCH="$2" INPUT_KEEP="${3:-0}" INPUT_DRY_RUN="${4:-false}" PROTECTED_BRANCHES="main,master,dev" bash config-step.sh 2>&1)"; rc=$?
  printf '%s|%s|%s' "$rc" "$(tr '\n' ' ' < gh-out.txt 2>/dev/null | sed 's/ *$//')" "$(printf '%s\n' "$out" | grep -E 'protected|not a release channel|keep_latest must' | tr '\n' ' ' | sed 's/ *$//')"
}
check 'cleanup: automated deletion of Dev is not a channel' "0|skipped=true|Branch 'Dev' is not a release channel; it has no prereleases to clean." "$(run_cfg delete Dev)"
check 'cleanup: automated deletion of dev. is not a channel' "0|skipped=true|Branch 'dev.' is not a release channel; it has no prereleases to clean." "$(run_cfg delete 'dev.')"
check 'cleanup: automated deletion of protected dev refuses' "1||Branch 'dev' is protected: its prereleases are kept when the branch is deleted." "$(run_cfg delete dev)"
check 'cleanup: manual run may still purge dev' '0|branch_name=dev channel=dev keep_latest=0 dry_run=true|' "$(run_cfg workflow_dispatch dev 0 true)"
check 'cleanup: manual run on a non-channel is skipped' "0|skipped=true|Branch 'feat/x' is not a release channel; it has no prereleases to clean." "$(run_cfg workflow_dispatch feat/x)"
check 'cleanup: shell metacharacters in the input stay data' "0|skipped=true|Branch 'dev\$(echo INJECTED)' is not a release channel; it has no prereleases to clean." "$(run_cfg workflow_dispatch 'dev$(echo INJECTED)' 0 true)"
check 'cleanup: automated deletion of a feature branch is skipped' "0|skipped=true|Branch 'feat/icons' is not a release channel; it has no prereleases to clean." "$(run_cfg delete feat/icons)"
check 'cleanup: keep_latest must be numeric' '1||keep_latest must be a non-negative integer, got: all' "$(run_cfg workflow_dispatch dev all true)"

echo "== kit-check.mjs"
# The kit is a set of plain copies: a repository checks its own kit and
# nothing else. kitcheck/ is a small clean repository, its subdirectories
# the broken ones. cygpath hands node a Windows path where bash runs under
# MSYS (elsewhere it does not exist).
kc="$fixture/kitcheck"
mkdir -p "$kc/kitless/.github" "$kc/noflow/.github" "$kc/paths" "$kc/monolayout"
cp -r "$repo/.github" "$kc/"
cat > "$kc/.github/scripts/release-kit.conf" <<'EOF'
MANIFESTS="package.json"
STABLE_BRANCHES="main"
MAX_BUMP="minor"
RELEASE_PATHS="src/** package.json"
EOF
cat > "$kc/.github/workflows/release.yml" <<'EOF'
name: Release

on:
  push:
    paths:
      - src/**
      - package.json
EOF
cp -r "$kc/.github/scripts" "$kc/noflow/.github/"
cp -r "$kc/.github" "$kc/paths"
sed -i 's|      - package.json|      - docs/**|' "$kc/paths/.github/workflows/release.yml"
# a root-package repository that was handed the monorepo's version script
cp -r "$kc/.github" "$kc/monolayout"
printf 'KIT_DEFAULT_PART="package"\n' >> "$kc/monolayout/.github/scripts/release-kit.conf"
printf '#!/usr/bin/env bash\ncd share-plugin || exit 1\n' > "$kc/monolayout/.github/scripts/compute-version.sh"
kc_run() { # <cwd> <kit-check args...> -> "<exit>|<report>|<stack lines>"
  local out rc dir="$1"; shift
  out="$(cd "$dir" && node "$kc/.github/scripts/kit-check.mjs" "$@" 2>&1)"; rc=$?
  printf '%s|%s|%s' "$rc" "$(printf '%s\n' "$out" | grep -E '^(DRIFT|kit-check:|usage:)' | tr '\n' ' ' | sed 's/ *$//')" "$(printf '%s\n' "$out" | grep -cE 'ENOENT|^    at ')"
}
KC_NO_KIT='missing - this checkout does not carry the kit (behind, or a wrong path)'
check 'kit-check: a clean repository is clean' '0|kit-check: self clean|0' "$(kc_run "$kc" --self)"
check 'kit-check: a checkout without the kit is reported, not a crash' "1|DRIFT self: .github/scripts/release-kit.conf $KC_NO_KIT kit-check: 1 drift(s)|0" "$(kc_run "$kc/kitless" --self)"
check 'kit-check: a missing workflow is reported' '1|DRIFT self: .github/workflows/release.yml missing kit-check: 1 drift(s)|0' "$(kc_run "$kc/noflow" --self)"
check 'kit-check: a trigger that drifted from RELEASE_PATHS is reported' '1|DRIFT self: workflow paths trigger != conf RELEASE_PATHS kit-check: 1 drift(s)|0' "$(kc_run "$kc/paths" --self)"
check 'kit-check: a root-package repository with the monorepo version script is reported' '1|DRIFT self: compute-version.sh carries the monorepo package dir (share-plugin) DRIFT self: compute-version.sh does not resolve the repo root as its package dir kit-check: 2 drift(s)|0' "$(kc_run "$kc/monolayout" --self)"
check 'kit-check: a mode other than --self is refused' '2|usage: node .github/scripts/kit-check.mjs --self (from the repository root)|0' "$(kc_run "$kc" --canonical "$kc")"

printf 'kit-selftest: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
