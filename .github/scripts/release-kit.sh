#!/usr/bin/env bash
set -euo pipefail

# The release kit's single command surface. Versioning is CI-automatic:
# pushes release, and the workflow writes the released version back to the
# branch (VERSION + manifests) after publishing. Nothing here needs to run
# locally for routine releases - these are the manual levers:
#
#   release-kit.sh            CI mode: full version computation. Env
#                             contract unchanged (RELEASE_BRANCH, TARGET_VERSION,
#                             VERSION_BUMP, FORCE_RELEASE, REQUIRE_RELEVANT_CHANGES,
#                             DRY_RUN, GITHUB_OUTPUT) - what the Release
#                             workflow invokes.
#   release-kit.sh check      What would the next push release? Prints branch,
#                             channel, relevance, computed version, the pin
#                             state, and the npm publish decision. No side
#                             effects.
#   release-kit.sh next X     Designate the next version: an exact base version
#                             (1.2.3) or a bump word (major|minor|patch)
#                             derived from this branch's current line. Writes
#                             the repo-root VERSION file (pin semantics in
#                             compute-version.sh; equal or lower than the
#                             branch line is inert).
#
# There is no local pre-stamp command any more. It used to commit the
# version onto the tip before a push, and did so by committing whatever was
# staged and then discarding every unstaged tracked file; a failed commit
# even left the stamp staged. Versioning is CI-automatic: push, and the
# workflow writes the released version back.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$DIR/../.." && pwd)"
cmd="${1:-compute}"

# shellcheck source=kit-lib.sh
. "$DIR/kit-lib.sh"

compute_dry() {
  # compute contract: runs from the package dir; returns key=value lines.
  # stderr flows through so an unsupported channel or a broken compute
  # surfaces its reason instead of a bare exit code.
  local branch="$1"
  (
    cd "$REPO"
    RELEASE_BRANCH="$branch" GITHUB_OUTPUT=/dev/null bash "$DIR/compute-version.sh"
  )
}

field() { printf '%s\n' "$1" | sed -n "s/^$2=//p"; }

case "$cmd" in
compute)
  exec bash "$DIR/compute-version.sh"
  ;;

check)
  branch="$(git -C "$REPO" branch --show-current)"
  branch="${branch:-HEAD}"
  out="$(compute_dry "$branch")"
  version="$(field "$out" version)"
  branch_base="$(field "$out" branch_base)"
  intent_base="$(field "$out" intent_base)"
  should="$(field "$out" should_release)"
  relevant="$(field "$out" release_relevant)"
  channel="$(field "$out" channel)"
  npm_out="$(cd "$REPO" && bash "$DIR/npm-changed.sh" 2>/dev/null | sed -n 's/^changed=//p' || true)"
  version_file="$(tr -d '[:space:]' < "$REPO/VERSION" 2>/dev/null || printf 'absent')"
  # same test as compute-version.sh: a pin is live only strictly above the
  # branch line; equal is the line itself, lower is inert
  if [ "$intent_base" != "0.0.0" ] && [ "$intent_base" != "$branch_base" ] \
    && [ "$(printf '%s\n%s\n' "$branch_base" "$intent_base" | semver_sort | tail -n 1)" = "$intent_base" ]; then
    pin_state="pin LIVE (next release on this branch is exactly $intent_base)"
  elif [ "$intent_base" = "0.0.0" ]; then
    pin_state="none"
  elif [ "$intent_base" = "$branch_base" ]; then
    pin_state="record only (equals the branch line)"
  else
    pin_state="inert (below the branch line $branch_base - auto versioning continues)"
  fi
  echo "branch:        $branch"
  echo "channel:       $channel (line $branch_base)"
  echo "VERSION file:  $version_file -> $pin_state"
  if [ "$should" = "true" ]; then
    echo "next release:  $version  (releasable changes: $relevant)"
  else
    echo "next release:  none pending - nothing releasable since the last release tag"
  fi
  echo "npm publish:   ${npm_out:-unknown} for the next release (plugin-relevant changes since the last publish)"
  ;;

next)
  shift
  arg="${1:-}"
  if [ -z "$arg" ]; then
    echo "usage: release-kit.sh next <1.2.3|major|minor|patch>" >&2
    exit 1
  fi
  branch="$(git -C "$REPO" branch --show-current)"
  branch="${branch:-HEAD}"
  line="$(branch_base_version)"
  # branch_base_version classifies by the CURRENT branch, same as compute
  if printf '%s\n' "$arg" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.]+)?$' > /dev/null; then
    if printf '%s\n' "$arg" | grep -E '-' > /dev/null; then
      echo "note: prerelease suffixes are iterations, not bases - recording the base" >&2
    fi
    target="$(base_of "$arg")"
  else
    case "$arg" in
      major|minor|patch) target="$(bump_version "$line" "$arg")" ;;
      *) echo "expected a version or major|minor|patch, got: $arg" >&2; exit 1 ;;
    esac
  fi
  printf '%s\n' "$target" > "$REPO/VERSION"
  if [ "$(printf '%s\n%s\n' "$line" "$target" | semver_sort | tail -n 1)" = "$target" ] && [ "$target" != "$line" ]; then
    echo "VERSION -> $target  (branch line $line: LIVE pin - next release on this branch uses it)"
  else
    echo "VERSION -> $target  (branch line $line: inert until above it - auto versioning continues)"
  fi
  ;;

*)
  echo "usage: release-kit.sh [compute|check|next <version|bump>]" >&2
  exit 1
  ;;
esac
