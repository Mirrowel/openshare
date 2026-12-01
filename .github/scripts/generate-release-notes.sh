#!/usr/bin/env bash
set -euo pipefail

# Composes the release notes: git-cliff renders the commit list, this script
# resolves authors and pull requests into links, credits community
# contributors, and frames everything with build information and links.
# Runs from any working directory: the commit walk starts at the workspace
# root, package metadata is read from the cwd (repo root, or a package
# subdirectory in a monorepo).

repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
version="${RELEASE_VERSION:?RELEASE_VERSION is required}"
tag="${RELEASE_TAG:?RELEASE_TAG is required}"
previous_tag="${PREVIOUS_TAG:-}"
channel="${RELEASE_CHANNEL:?RELEASE_CHANNEL is required}"
npm_tag="${NPM_TAG:?NPM_TAG is required}"
npm_published="${NPM_PUBLISHED:-false}"
prerelease="${PRERELEASE:-false}"
commit_sha="${GITHUB_SHA:?GITHUB_SHA is required}"
workspace="${GITHUB_WORKSPACE:-$(git rev-parse --show-toplevel)}"
# Manual release notes (dispatch input): when set, they REPLACE the
# generated commit list; the header (build information, install) and the
# footer (artifacts, links) stay.
release_notes="${RELEASE_NOTES:-}"

# kit library, sourced before any of it is needed: the conf carries the
# RELEASE_* knobs (contributors layout, links, assets) and the parts mapping
notes_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=kit-lib.sh
. "$notes_dir/kit-lib.sh"

trigger="${GITHUB_EVENT_NAME:-push}"
release_date="$(date -u '+%Y-%m-%d %H:%M UTC')"

range="HEAD"
if [ -n "$previous_tag" ]; then
  range="$previous_tag..HEAD"
fi

generate_changelog() {
  if [ -z "$previous_tag" ]; then
    cat > changes.md <<'EOF'
### Initial Release

This is the first release for this channel.
EOF
    return
  fi

  # cliff fetches author metadata from the GitHub API, which intermittently
  # answers 403 (secondary rate limit) - a panic, exit 101. That killed
  # releases wholesale; wait and try again before giving up.
  # The walk runs from the repo ROOT: this script executes with a package
  # subdirectory as cwd (npm job working-directory), and cliff scopes its
  # commit walk to the current directory - a range of commits touching
  # only other parts rendered as "No notable changes."
  local changes_out
  changes_out="$PWD/changes.md"
  local attempt
  for attempt in 1 2 3; do
    if (cd "$workspace" && git-cliff --config "$workspace/.github/cliff.toml" --github-repo "$repo" --output "$changes_out" "$range"); then
      return
    fi
    [ "$attempt" = 3 ] && return 1
    echo "generate-release-notes: git-cliff failed (attempt $attempt); retrying in 30s" >&2
    sleep 30
  done
}

normalize_changelog() {
  # Stable releases can include prerelease tags inside the compare range. git-cliff
  # renders one section per tag, which can repeat groups like CI/Maintenance.
  # Merge those repeated groups into one deterministic changelog while preserving
  # git-cliff's rendered commit text and full conventional subjects.
  if [ -z "$previous_tag" ]; then
    return 0
  fi

  local tmp raw current_group
  tmp="$(mktemp -d)"
  raw="$tmp/raw.md"
  current_group="other"
  cp changes.md "$raw"

  # A merge commit is not a change: the commits it brings in are listed
  # themselves. The row of a pull request merge stays ("Merge pull request
  # #N"): it carries the request's link and author.
  local -A merges=()
  local merge
  while read -r merge; do merges["$merge"]=1; done < <(git -C "$workspace" rev-list --merges "$range" 2>/dev/null || true)

  local groups=(
    "breaking|Breaking Changes"
    "features|Features"
    "fixes|Fixes"
    "performance|Performance"
    "refactoring|Refactoring"
    "reverts|Reverts"
    "documentation|Documentation"
    "localization|Localization"
    "styling|Styling"
    "tests|Tests"
    "ci|CI"
    "build|Build"
    "maintenance|Maintenance"
    "other|Other Changes"
  )

  for group in "${groups[@]}"; do
    : > "$tmp/${group%%|*}.md"
  done

  while IFS= read -r line; do
    if [[ "$line" =~ ^##[[:space:]] ]]; then
      continue
    fi
    if [[ "$line" =~ ^###[[:space:]](.+)$ ]]; then
      case "${BASH_REMATCH[1]}" in
        "Breaking Changes") current_group="breaking" ;;
        "Features") current_group="features" ;;
        "Fixes") current_group="fixes" ;;
        "Performance") current_group="performance" ;;
        "Refactoring") current_group="refactoring" ;;
        "Reverts") current_group="reverts" ;;
        "Documentation") current_group="documentation" ;;
        "Localization") current_group="localization" ;;
        "Styling") current_group="styling" ;;
        "Tests") current_group="tests" ;;
        "CI") current_group="ci" ;;
        "Build") current_group="build" ;;
        "Maintenance") current_group="maintenance" ;;
        *) current_group="other" ;;
      esac
      continue
    fi
    if [[ "$line" == "- "* ]]; then
      local sha timestamp
      sha="$(printf '%s\n' "$line" | sed -n 's|.*commit/\([a-f0-9]\{40\}\).*|\1|p')"
      if [ -n "$sha" ] && [ -n "${merges[$sha]+x}" ] && [[ "$line" != "- Merge pull request #"* ]]; then
        continue
      fi
      timestamp=""
      if [ -n "$sha" ]; then
        timestamp="$(git show -s --format=%cI "$sha" 2>/dev/null || true)"
      fi
      printf '%s\t%s\n' "$timestamp" "$line" >> "$tmp/$current_group.md"
    fi
  done < "$raw"

  : > changes.md
  local wrote=false
  for group in "${groups[@]}"; do
    local key="${group%%|*}"
    local title="${group#*|}"
    if [ -s "$tmp/$key.md" ]; then
      wrote=true
      {
        echo "### $title"
        sort -r "$tmp/$key.md" | cut -f2-
        echo
      } >> changes.md
    fi
  done

  if [ "$wrote" != "true" ]; then
    echo "No notable changes." > changes.md
  fi
  rm -rf "$tmp"
}

# Makes a string safe as the replacement text of a `s|...|...|` sed command:
# a backslash, the delimiter and & are otherwise metacharacters.
sed_replacement() {
  printf '%s' "$1" | tr -d '\n' | sed -e 's/[\\&|]/\\&/g'
}

# A failed gh call prints the error body on stdout and applies no --jq to
# it (a missing issue answers {"message":"Not Found",...}, a rate limit
# answers its own body). None of that may pass for data: only a successful
# call's filtered output leaves here, a failed call yields nothing.
gh_value() { # <jq filter> <gh api arguments...>
  local out
  out="$(gh api "${@:2}" --jq "$1" 2>/dev/null)" || return 0
  printf '%s' "$out"
}

resolve_author_placeholders() {
  if ! grep -qE '\[\[[a-f0-9]{40}\|' changes.md 2>/dev/null; then
    return
  fi

  if [ -n "$previous_tag" ]; then
    author_map="$(gh_value '[.commits[] | {sha: .sha, username: .author.login}] | map(select(.username != null))' "repos/$repo/compare/$previous_tag...$commit_sha")"
    author_map="${author_map:-[]}"
    while read -r entry; do
      [ -z "$entry" ] && continue
      sha="$(printf '%s' "$entry" | jq -r '.sha')"
      username="$(printf '%s' "$entry" | jq -r '.username')"
      [ -z "$sha" ] || [ -z "$username" ] || [ "$username" = "null" ] && continue
      sed -i "s|\[\[$sha[^]]*\]\]|[@$username](https://github.com/$username)|g" changes.md
    done < <(printf '%s' "$author_map" | jq -c '.[]' 2>/dev/null || true)
  fi

  remaining="$(grep -oE '\[\[[a-f0-9]{40}\|[^]]*\]\]' changes.md 2>/dev/null || true)"
  while read -r placeholder; do
    [ -z "$placeholder" ] && continue
    sha="$(printf '%s' "$placeholder" | sed 's/\[\[\([^|]*\)|.*/\1/')"
    username="$(gh_value '.author.login // empty' "repos/$repo/commits/$sha" | tr -d '\r\n')"
    # a login is letters, digits and hyphens; the value lands in a link
    [[ "$username" =~ ^[A-Za-z0-9-]+$ ]] || username=""
    if [ -n "$username" ]; then
      sed -i "s|\[\[$sha[^]]*\]\]|[@$username](https://github.com/$username)|g" changes.md
    fi
  done <<< "$remaining"

  remaining="$(grep -oE '\[\[[a-f0-9]{40}\|[^]]*\]\]' changes.md 2>/dev/null || true)"
  while read -r placeholder; do
    [ -z "$placeholder" ] && continue
    sha="$(printf '%s' "$placeholder" | sed 's/\[\[\([^|]*\)|.*/\1/')"
    email="$(printf '%s' "$placeholder" | sed 's/\[\[[^|]*|\([^|]*\)|.*/\1/')"
    name="$(printf '%s' "$placeholder" | sed 's/\[\[[^|]*|[^|]*|\([^]]*\)\]\]/\1/')"
    username=""
    if [[ "$email" =~ ^[0-9]+\+([^@]+)@users\.noreply\.github\.com$ ]]; then
      username="${BASH_REMATCH[1]}"
    elif [[ "$email" =~ ^([^@+\[]+)@users\.noreply\.github\.com$ ]]; then
      username="${BASH_REMATCH[1]}"
    fi
    if [ -n "$username" ]; then
      sed -i "s|\[\[$sha[^]]*\]\]|[@$username](https://github.com/$username)|g" changes.md
    else
      # the author's name; an email without a GitHub account resolves no further
      sed -i "s|\[\[$sha[^]]*\]\]|$(sed_replacement "$name")|g" changes.md
    fi
  done <<< "$remaining"
}

# One walk over the commits of the range collects everything the pull
# request links and the contributor credit need:
#   pr-map.tmp     <commit sha><TAB><pr number>, every MERGED pull request
#                  that contains a commit of the range
#   coauthors.tmp  <name><TAB><email> from Co-authored-by trailers
#   reported.tmp   issue numbers named by a closing keyword (fixes #12)
# GitHub's own association is the source for pull requests: GraphQL
# associatedPullRequests sees merge-commit, rebase and squash merges (the
# REST pulls-for-a-commit lookup misses some of them). A merge commit's
# subject is the fallback for when that lookup fails.
collect_contributors() {
  : > pr-map.tmp
  : > coauthors.tmp
  : > reported.tmp
  local record sha subject body
  # records are \x1e-separated so that bodies (multi-line) stay intact
  while IFS= read -r -d $'\x1e' record || [ -n "$record" ]; do
    record="${record%$'\n'}"
    [ -z "$record" ] && continue
    # parameter expansion, not read: read stops at the first newline and
    # would cut a multi-line body down to its first line
    sha="${record%%$'\x1f'*}"
    rest="${record#*$'\x1f'}"
    subject="${rest%%$'\x1f'*}"
    body="${rest#*$'\x1f'}"
    { printf '%s\n' "$subject" | grep -oE 'Merge pull request #[0-9]+' | grep -oE '[0-9]+' || true; } | awk -v sha="$sha" '{print sha "\t" $0}' >> pr-map.tmp
    # only a well-formed row "<sha><TAB><number>" is kept: the body of a
    # failed call (a rate limit answers one) is not a pull request number
    gh api graphql \
      -f owner="${repo%%/*}" \
      -f name="${repo#*/}" \
      -f oid="$sha" \
      -f query='query($owner:String!, $name:String!, $oid:GitObjectID!) { repository(owner:$owner, name:$name) { object(oid:$oid) { ... on Commit { associatedPullRequests(first: 10) { nodes { number state } } } } } }' \
      --jq ".data.repository.object.associatedPullRequests.nodes[] | select(.state == \"MERGED\") | .number | \"${sha}\\t\\(.)\"" 2>/dev/null | grep -E "^[0-9a-f]{40}"$'\t'"[0-9]+$" >> pr-map.tmp || true
    printf '%s\n' "$body" | sed -nE 's/^[[:space:]]*[Cc][Oo]-[Aa]uthored-[Bb]y:[[:space:]]*([^<]*)<([^>]*)>.*/\1\t\2/p' >> coauthors.tmp
    # GitHub's closing keywords, with or without a colon ("fixes #12",
    # "Closes: #34"); \b keeps "prefix #12" from counting as a fix. Code is
    # not a reference, as on GitHub: a keyword inside a code span or a
    # fenced block documents the syntax (this kit's own commit does) and
    # links nothing. Fenced blocks go first: the span rule would cut a
    # fence line down to one backtick.
    { printf '%s\n' "$subject" "$body" | sed -e '/^```/,/^```/d' -e 's/`[^`]*`//g' | grep -oiE '\b(closes?|closed|fix(es|ed)?|resolve[sd]?)[[:space:]]*:?[[:space:]]*#[0-9]+' | grep -oE '[0-9]+$' || true; } >> reported.tmp
  done < <(git -C "$workspace" log "$range" --format='%x1e%H%x1f%s%x1f%b' 2>/dev/null)
  sort -u -o pr-map.tmp pr-map.tmp
  # tr drops the carriage returns a Windows gh (jq) appends to every value
  pr_map="$(tr -d '\r' < pr-map.tmp)"
}

# <number><TAB><author><TAB><url><TAB><title> for the merged pull requests of
# the range. One lookup per pull request.
collect_pr_details() {
  : > pr-detail.tmp
  local pr pr_json pr_author pr_url pr_title
  while read -r pr; do
    [ -z "$pr" ] && continue
    pr_json="$(gh api "repos/$repo/pulls/$pr" 2>/dev/null)" || pr_json=""
    [ -z "$pr_json" ] && continue
    # tr drops \r too: a Windows jq emits CRLF, which would leave a carriage
    # return on every value
    pr_author="$(printf '%s' "$pr_json" | jq -r '.user.login // empty' | tr -d '\r\n\t')"
    pr_url="$(printf '%s' "$pr_json" | jq -r '.html_url // empty' | tr -d '\r\n\t')"
    pr_title="$(printf '%s' "$pr_json" | jq -r '.title // empty' | tr -d '\r\n\t')"
    # A pull request by a since-deleted account has no login. A row with an
    # empty field cannot be read back: tabs are IFS whitespace, so the empty
    # field would collapse and shift every field after it.
    [ -z "$pr_author" ] && continue
    [ -z "$pr_url" ] && continue
    [ -z "$pr_title" ] && continue
    printf '%s\t%s\t%s\t%s\n' "$pr" "$pr_author" "$pr_url" "$pr_title" >> pr-detail.tmp
  done <<< "$(cut -f2 <<< "$pr_map" | sort -n | uniq)"
}

# Appends "in [#N](...)" to every commit entry whose commit belongs to a
# merged pull request, unless the entry already references that number.
link_pull_requests() {
  local sha prs pr links entry
  [ -z "$pr_map" ] && return 0
  while read -r sha _; do
    prs="$(awk -F'\t' -v sha="$sha" '$1 == sha { print $2 }' <<< "$pr_map" | paste -sd ' ' -)"
    links=""
    for pr in $prs; do
      entry="$(grep -F "commit/$sha" changes.md || true)"
      entry="${entry//"(https://github.com/$repo/commit/$sha)"/}"
      # already referenced in the subject: "(#12)" or a linkified "[#12](...)"
      if printf '%s' "$entry" | grep -Eq "#${pr}([^0-9]|$)"; then
        continue
      fi
      links="${links:+$links, }[#$pr](https://github.com/$repo/pull/$pr)"
    done
    [ -z "$links" ] && continue
    awk -v sha="$sha" -v suffix=" in $links" 'index($0, "commit/" sha) { print $0 suffix; next } { print }' changes.md > changes.md.tmp
    mv changes.md.tmp changes.md
  done <<< "$(cut -f1 <<< "$pr_map" | uniq)"
}

# AI coding agents credit themselves through Co-authored-by trailers.
# Matched by address only: display names drift (Claude, Claude Opus 4.8,
# aider (anthropic/claude-sonnet-5)) and a person can share one. Addresses
# follow the CHAOSS disclosure project's KnownCoAuthorEmails and public
# tallies of real commit trailers; a new tool goes into this list.
is_agent_coauthor() {
  local email="${1,,}" known
  # a GitHub App installation: <app>[bot]@users.noreply.github.com, with or
  # without the numeric id prefix
  [[ "$email" == *"[bot]@users.noreply.github.com" ]] && return 0
  # A mailbox literally called noreply belongs to a tool. The GitHub privacy
  # form (123+login@users.noreply.github.com) carries the login in its local
  # part and is a person.
  case "$email" in
    noreply@*|no-reply@*) return 0 ;;
    *+copilot@users.noreply.github.com|copilot@users.noreply.github.com) return 0 ;;
  esac
  for known in cursoragent@cursor.com codex@openai.com copilot@github.com \
    gemini-code-assist@google.com gemini@google.com jules@google.com \
    aider@aider.chat amp@ampcode.com continue@continue.dev \
    openhands@all-hands.dev devin@cognition.ai cline@cline.ai \
    oz-agent@warp.dev qwen-coder@alibabacloud.com crush@charm.land \
    roomote@roocode.com; do
    [ "$email" = "$known" ] && return 0
  done
  return 1
}

# The GitHub privacy address carries the login. Other addresses cannot be
# resolved to an account (GitHub hides them), so those stay a plain name.
coauthor_handle() {
  local email="${1,,}"
  if [[ "$email" =~ ^([0-9]+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$ ]]; then
    printf '%s' "${BASH_REMATCH[2]}"
  fi
}

# The number of the author's earliest merged pull request in this repository.
# A failed search answers no number.
first_merged_pr() {
  local number
  # tr drops the carriage returns a Windows gh (jq) appends to every value
  number="$(gh_value '.data.search.nodes[0].number // empty' graphql \
    -f query='query($q:String!) { search(query:$q, type: ISSUE, first: 1) { nodes { ... on PullRequest { number } } } }' \
    -F q="repo:$repo is:pr is:merged author:$1 sort:created-asc" | tr -d '\r\n')"
  [[ "$number" =~ ^[0-9]+$ ]] && printf '%s' "$number"
  return 0
}

generate_community_section() {
  # Only outside contributors belong here: the repository owner's own pull
  # requests are the project's regular work, and bots are not people.
  #
  # RELEASE_CONTRIBUTORS picks the layout:
  #   people  (default) one line per contributor, pull requests as linked
  #            numbers: a release with a hundred PRs stays a short list
  #   inline  one line per pull request, title first, author as attribution
  #
  # Deferred by the owner, decent ideas once the contributor base is larger:
  #   - per-person counts (pull requests, commits) next to each name
  #   - an all-time hall of fame on stable releases
  local owner="${repo%%/*}" layout="${RELEASE_CONTRIBUTORS:-people}"
  local pr author url title badge rows="" extra="" invite
  local credited=" " seen=" " checked=0 first_pr
  local name email handle cell issue reporter coauthor_cells="" reported_cells=""
  local -a authors=() inline_rows=() people_rows=() reporters=()
  local -A prs_of=() first_of=() reports_of=()
  : > community.md
  [ -f pr-detail.tmp ] || return 0

  if [ -f "$workspace/CONTRIBUTING.md" ]; then
    invite="[read the contributing guide](https://github.com/$repo/blob/HEAD/CONTRIBUTING.md)"
  else
    invite="[open a pull request](https://github.com/$repo/compare)"
  fi

  # pull requests by outside contributors
  : > community-prs.tmp
  while IFS=$'\t' read -r pr author url title; do
    [ -z "$pr" ] && continue
    # a pull request by a since-deleted account has no login
    [ -z "$author" ] && continue
    [ "${author,,}" = "${owner,,}" ] && continue
    [[ "$author" == *"[bot]" ]] && continue
    printf '%s\t%s\t%s\t%s\n' "$pr" "$author" "$url" "$title" >> community-prs.tmp
    [ -z "${prs_of[$author]+x}" ] && authors+=("$author")
    prs_of[$author]+="[#$pr]($url) "
    credited+="${author,,} "
  done < pr-detail.tmp

  for author in "${authors[@]}"; do
    # one search call per contributor; the search API allows 30 a minute
    checked=$((checked + 1))
    [ "$checked" -gt 25 ] && break
    first_pr="$(first_merged_pr "$author")"
    if [ -n "$first_pr" ] && [[ "${prs_of[$author]}" == *"[#$first_pr]("* ]]; then
      first_of[$author]=1
    fi
  done

  if [ "$layout" = "inline" ]; then
    while IFS=$'\t' read -r pr author url title; do
      badge=""
      [ -n "${first_of[$author]+x}" ] && badge=" 🎉 first contribution"
      inline_rows+=("- ${title} ([#${pr}](${url})) · [@${author}](https://github.com/${author})${badge}")
    done < community-prs.tmp
    rows="$(printf '%s\n' "${inline_rows[@]}")"
  else
    local count list
    for author in "${authors[@]}"; do
      badge=""
      [ -n "${first_of[$author]+x}" ] && badge=" 🎉 first contribution"
      list="${prs_of[$author]% }"
      list="${list// /, }"
      count="$(printf '%s\n' "${prs_of[$author]}" | wc -w | tr -d ' ')"
      people_rows+=("${count}"$'\t'"- **[@${author}](https://github.com/${author})**${badge} · ${list}")
    done
    # most pull requests first, then by name
    rows="$(printf '%s\n' "${people_rows[@]}" | sort -t "$(printf '\t')" -k1,1nr -k2,2 | cut -f2-)"
  fi

  # A person appears once: co-authors and reporters who already have a pull
  # request line above are left out of the lines below.
  while IFS=$'\t' read -r name email; do
    [ -z "$email" ] && continue
    is_agent_coauthor "$email" && continue
    handle="$(coauthor_handle "$email")"
    if [ -n "$handle" ]; then
      [ "${handle,,}" = "${owner,,}" ] && continue
      [[ "$handle" == *"[bot]" ]] && continue
      case "$credited" in *" ${handle,,} "*) continue ;; esac
      cell="[@${handle}](https://github.com/${handle})"
    else
      cell="$(printf '%s' "$name" | sed -e 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      [ -z "$cell" ] && continue
      case "$credited" in *" ${cell,,} "*) continue ;; esac
    fi
    case "$seen" in *" $cell "*) continue ;; esac
    seen+="$cell "
    coauthor_cells="${coauthor_cells:+$coauthor_cells, }$cell"
  done < <(sort -u coauthors.tmp)

  # issues this release closes, by who reported them; at most 15 lookups
  checked=0
  while read -r issue; do
    [ -z "$issue" ] && continue
    checked=$((checked + 1))
    [ "$checked" -gt 15 ] && break
    reporter="$(gh_value 'if .pull_request then empty else (.user.login // empty) end' "repos/$repo/issues/$issue" | tr -d '\r\n')"
    # a login is letters, digits and hyphens: an App identity (x[bot]) and
    # anything but a login fail this
    [[ "$reporter" =~ ^[A-Za-z0-9-]+$ ]] || continue
    [ "${reporter,,}" = "${owner,,}" ] && continue
    case "$credited" in *" ${reporter,,} "*) continue ;; esac
    [ -z "${reports_of[$reporter]+x}" ] && reporters+=("$reporter")
    reports_of[$reporter]+="[#$issue](https://github.com/$repo/issues/$issue) "
  done < <(sort -n -u reported.tmp)
  for reporter in "${reporters[@]}"; do
    cell="[@${reporter}](https://github.com/${reporter}): $(printf '%s' "${reports_of[$reporter]% }" | sed 's/ /, /g')"
    reported_cells="${reported_cells:+$reported_cells · }$cell"
  done

  [ -n "$coauthor_cells" ] && extra="${extra}Co-authored by ${coauthor_cells}.
"
  [ -n "$reported_cells" ] && extra="${extra}Reported by ${reported_cells}.
"

  if [ -z "$rows" ] && [ -z "$extra" ]; then
    # nobody to thank: a stable release still holds the door open
    if [ "$prerelease" != "true" ]; then
      printf '\n*Want to see your name here? %s.*\n' "$invite" > community.md
    fi
    return 0
  fi
  {
    echo "### Community Contributions"
    echo
    echo "Thank you to our community contributors!"
    echo
    if [ -n "$rows" ]; then
      printf '%s\n' "$rows"
      echo
    fi
    if [ -n "$extra" ]; then
      printf '%s\n' "$extra"
    fi
    echo "Want to see your name here? $invite."
    echo
  } > community.md
}

if [ -n "$release_notes" ]; then
  printf '%s\n' "$release_notes" > changes.md
else
  generate_changelog
  normalize_changelog
  resolve_author_placeholders
  collect_contributors
  link_pull_requests
  collect_pr_details
  generate_community_section
fi

package_name="$(node -p "require('./package.json').name")"
install="opencode plugin ${package_name}@latest --global"
if [ "$npm_tag" != "latest" ]; then
  install="opencode plugin ${package_name}@$npm_tag --global"
fi

# Parts changed since the previous tag: the release covers the whole system,
# so the notes name which parts moved instead of implying npm-only changes.
# Resolved from the git toplevel so it works from any cwd (package subdir
# or repo root).
repo_root="$(git rev-parse --show-toplevel)"
parts_changed=""
if [ -n "$previous_tag" ] && git -C "$repo_root" rev-parse -q --verify "refs/tags/$previous_tag" >/dev/null 2>&1; then
  range_files="$(git -C "$repo_root" diff --name-only "$previous_tag..HEAD")"
else
  range_files="$(git -C "$repo_root" ls-tree -r --name-only HEAD)"
fi
while IFS= read -r f; do
  [ -z "$f" ] && continue
  # Count only files that justify releasing that part - the same
  # RELEASE_PATHS that triggers the workflow - and drop manifests (version
  # stamps + devDependency churn; the npm gate ignores them too) and docs,
  # so a CI/docs commit riding along cannot inflate the scope line
  kit_path_matches "$f" "$RELEASE_RE" || continue
  case "$f" in
    */package.json|*/package-lock.json|*/bun.lock|*.md) continue ;;
  esac
  part="$(kit_part_of "$f")"
  [ -z "$part" ] && continue
  case " $parts_changed " in *" $part "*) ;; *) parts_changed="$parts_changed $part" ;; esac
done <<< "$range_files"
parts_changed="${parts_changed# }"
[ -z "$parts_changed" ] && parts_changed="none (docs or tooling only)"

experimental_note=""
if [ "$prerelease" = "true" ]; then
  experimental_note="$(cat <<EOF
> [!WARNING]
> | ⚠️ **PRE-RELEASE BUILD** ⚠️ |
> |:---------------------------:|
> This release is from the \`$channel\` channel and may contain incomplete or unstable changes.
>
> **Do not use in production environments.**
>
> **Found an issue?** Please [report it here](https://github.com/$repo/issues/new/choose) and include the version (\`$version\`) in your report.

EOF
)"
fi

compare_url=""
if [ -n "$previous_tag" ]; then
  compare_url="https://github.com/$repo/compare/$previous_tag...$tag"
fi

npm_row="\`$npm_tag\` — not published (no plugin changes since the last published version)"
if [ "$npm_published" = "true" ]; then
  npm_row="\`$npm_tag\` — published as \`$package_name@$version\`"
fi

: > release-notes.md
if [ -n "$experimental_note" ]; then
  printf '%s\n\n' "$experimental_note" >> release-notes.md
fi

cat >> release-notes.md <<EOF
## 🏗️ Build Information

| Field | Value |
|-------|-------|
| 📦 **Version** | \`$version\` |
| 🏷️ **npm** | $npm_row |
| 🌿 **Channel** | \`$channel\` |
| 🔗 **Commit** | [\`${commit_sha:0:7}\`](https://github.com/$repo/commit/$commit_sha) |
| 📅 **Release date** | \`$release_date\` |
EOF
# "Parts changed" says which parts of a multi-part repository moved. A
# single-part repository has one answer, "package", which says nothing.
if [ -z "${KIT_DEFAULT_PART:-}" ]; then
  printf '| 🧩 **Parts changed** | %s |\n' "$parts_changed" >> release-notes.md
fi
# The trigger is build machinery, not release information: kept in the raw
# notes for whoever greps them, invisible on the rendered page.
printf '<!-- release-kit: trigger=%s -->\n\n' "$trigger" >> release-notes.md

cat >> release-notes.md <<EOF
## 📥 Install

\`\`\`sh
$install
\`\`\`

## 📋 What's Changed

$(cat changes.md)

EOF

# Declared release artifacts (RELEASE_ASSETS, from release-kit.conf or the
# workflow's own declaration): entries separated by ';;', each
# '<file-pattern>|<description>[|<condition>]'; '{version}' resolves to the
# release version; condition 'npm' renders the row only when this release
# published the plugin. Repos without assets leave it unset and the section
# stays out.
release_assets="${RELEASE_ASSETS:-}"
if [ -n "$release_assets" ]; then
  cat >> release-notes.md <<'EOF'
## 📦 Release Artifacts

| Asset | Description |
|-------|-------------|
EOF
  asset_entries="${release_assets//;;/$'\n'}"
  while IFS= read -r entry; do
    # trim: the declaration may arrive as a YAML folded scalar where
    # entries pick up surrounding spaces at the join
    entry="$(printf '%s' "$entry" | sed 's/^ *//;s/ *$//')"
    [ -z "$entry" ] && continue
    case "$entry" in
      *"|"*"|"*)
        asset_when="${entry##*|}"
        entry="${entry%|*}"
        ;;
      *) asset_when="" ;;
    esac
    if [ "$asset_when" = "npm" ] && [ "$npm_published" != "true" ]; then
      continue
    fi
    asset_pattern="${entry%%|*}"
    asset_desc="${entry#*|}"
    asset_name="${asset_pattern//\{version\}/$version}"
    asset_desc="${asset_desc//\{version\}/$version}"
    echo "| [\`$asset_name\`](https://github.com/$repo/releases/download/$tag/$asset_name) | $asset_desc |" >> release-notes.md
  done <<< "$asset_entries"
  echo >> release-notes.md
fi

if [ -z "$release_notes" ] && [ -s community.md ]; then
  cat community.md >> release-notes.md
fi

cat >> release-notes.md <<EOF
## 🔗 Useful Links
EOF

docs_url="${RELEASE_DOCS:-https://github.com/$repo#readme}"
echo "- 📖 [Documentation]($docs_url)" >> release-notes.md
if [ -n "${RELEASE_WEBSITE:-}" ]; then
  echo "- 🌐 [Website]($RELEASE_WEBSITE)" >> release-notes.md
fi
echo "- 🐛 [Report Issues](https://github.com/$repo/issues)" >> release-notes.md
discussions="${RELEASE_DISCUSSIONS:-auto}"
if [ "$discussions" = "on" ] || { [ "$discussions" = "auto" ] && [ "${REPO_HAS_DISCUSSIONS:-false}" = "true" ]; }; then
  echo "- 💬 [Discussions](https://github.com/$repo/discussions)" >> release-notes.md
fi
if [ "$npm_published" = "true" ]; then
  echo "- 📦 [npm package](https://www.npmjs.com/package/${package_name})" >> release-notes.md
fi
if [ "${RELEASE_STAR:-on}" != "off" ]; then
  echo "- 🌟 [Star this repo](https://github.com/$repo) if you find it useful!" >> release-notes.md
else
  echo "- 🔗 [Repository](https://github.com/$repo)" >> release-notes.md
fi
if [ -n "$compare_url" ]; then
  echo "- 📜 [Full changelog]($compare_url)" >> release-notes.md
fi

rm -f pr-map.tmp pr-detail.tmp community-prs.tmp coauthors.tmp reported.tmp
