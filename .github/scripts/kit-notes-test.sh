#!/usr/bin/env bash
# kit-notes-test - the contributor section of the release notes, tested
# against a scripted GitHub. Builds a throwaway repository, drops the kit
# under test into it (.github/ of the repo this runs from), and answers the
# exact GitHub calls generate-release-notes.sh makes from fixture tables, so
# every branch is reachable without a real contributor, issue or pull
# request. Nothing here touches the real repository, GitHub or git-cliff.
#
#   bash .github/scripts/kit-notes-test.sh      (from the repository root)
#
# KIT_NOTES_PRS overrides the size of the many-pull-requests scenario.
# KIT_NOTES_X=<n> adds the last n trace lines of a failed generator run.
set -uo pipefail
repo="${1:-$PWD}"
root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/kit-notes-$$"
fixture="$root/repo"; data="$root/gh"
trap 'rm -rf "$root"' EXIT
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); printf 'PASS  %s\n' "$1"; else fail=$((fail + 1)); printf 'FAIL  %s\n      expected: %s\n      actual:   %s\n' "$1" "$2" "$3"; fi; }

# ---- scripted GitHub. jq builds every object and applies the caller's
# --jq filter the way gh does.
gh() {
  local args=() jqf="" q="" oid="" qa="" a i json=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --jq) jqf="$2"; shift 2 ;;
      *) args+=("$1"); shift ;;
    esac
  done
  case " ${args[*]} " in
    *" graphql "*)
      for ((i = 0; i < ${#args[@]}; i++)); do
        a="${args[$i]}"
        case "$a" in
          query=*) q="${a#query=}" ;;
          oid=*) oid="${a#oid=}" ;;
          q=*) qa="${a#q=}" ;;
        esac
      done
      if [[ "$q" == *associatedPullRequests* ]]; then
        local nodes="[]"
        if grep -q "^$oid	" "$data/prmap"; then
          nodes="[$(awk -F'\t' -v s="$oid" '$1 == s { printf "{\"number\":%s,\"state\":\"MERGED\"},", $2 }' "$data/prmap" | sed 's/,$//')]"
        fi
        json="$(jq -cn --argjson n "$nodes" '{data:{repository:{object:{associatedPullRequests:{nodes:$n}}}}}')"
      elif [[ "$q" == *search* ]]; then
        local who="${qa##*author:}"; who="${who%% *}"
        local first=0
        if grep -q "^$who	" "$data/first"; then first="$(awk -F'\t' -v w="$who" '$1 == w { print $2 }' "$data/first")"; fi
        json="$(jq -cn --argjson f "$first" '{data:{search:{nodes:(if $f == 0 then [] else [{number:$f}] end)}}}')"
      fi
      ;;
    # commits listed in the nologin table have no GitHub account: neither
    # call returns a login for them, which sends the generator down its
    # name-only fallback
    *" repos/owner/repo/compare/"*)
      if [ -s "$data/nologin" ]; then
        json="$(grep -v -F -f "$data/nologin" "$data/logins" | jq -Rn '[inputs | split("\t") | {sha: .[0], author: {login: .[1]}}] | {commits: .}')"
      else
        json="$(jq -Rn '[inputs | split("\t") | {sha: .[0], author: {login: .[1]}}] | {commits: .}' "$data/logins")"
      fi
      ;;
    *" repos/owner/repo/commits/"*)
      local login; login="$(awk -F'\t' -v s="${args[1]##*/}" '$1 == s { print $2 }' "$data/logins")"
      if [ -s "$data/nologin" ] && grep -q -F -x "${args[1]##*/}" "$data/nologin"; then login=""; fi
      json="$(jq -cn --arg l "$login" '{author:{login:$l}}')"
      ;;
    *" repos/owner/repo/pulls/"*)
      json="$(cat "$data/pulls/${args[1]##*/}.json")"
      ;;
    *" repos/owner/repo/issues/"*)
      if [ -f "$data/issues/${args[1]##*/}.json" ]; then json="$(cat "$data/issues/${args[1]##*/}.json")"; else echo "HTTP 404" >&2; return 1; fi
      ;;
    *) echo "scripted gh: unexpected call: ${args[*]}" >&2; return 1 ;;
  esac
  if [ -n "$jqf" ]; then printf '%s\n' "$json" | jq -r "$jqf"; else printf '%s\n' "$json"; fi
}
# ---- scripted git-cliff: one entry per listed commit, in cliff's line format
git-cliff() {
  local out="" sha
  for sha in $(cat "$KIT_NOTES_ENTRIES"); do
    out+="- $(git show -s --format=%s "$sha") ([\`$(git show -s --format=%h "$sha")\`](https://github.com/owner/repo/commit/$sha)) by [[$sha|$(git show -s --format=%ae "$sha")|$(git show -s --format=%an "$sha")]]
"
  done
  { echo "### Fixes"; echo "$out"; } > "$6"
}
export -f gh git-cliff
export data root KIT_NOTES_ENTRIES="$root/entries"

git -c init.defaultBranch=main init -q "$fixture"
cd "$fixture"
git config user.email kit-notes@example.invalid
git config user.name kit-notes-test
git config core.autocrlf false
rm -rf .github; cp -r "$repo/.github" .github
# the scratch repo inherits THIS repository's kit configuration: whether it
# is a single-part repository (KIT_DEFAULT_PART in the conf) decides what
# the notes must show
single_part="$( . ./.github/scripts/release-kit.conf >/dev/null 2>&1; echo "${KIT_DEFAULT_PART:-}" )"
mkdir -p "$data/pulls" "$data/issues"; : > "$data/prmap"; : > "$data/logins"; : > "$data/nologin"; : > "$root/entries"
printf '{"name":"@kit-notes/never-published","version":"1.0.0"}\n' > package.json
echo "{}" > package-lock.json

commit() { # commit <login> <name> <email> <subject> [body]
  if [ -n "${5:-}" ]; then
    git -c user.name="$2" -c user.email="$3" commit -q --allow-empty -m "$4" -m "$5"
  else
    git -c user.name="$2" -c user.email="$3" commit -q --allow-empty -m "$4"
  fi
  local sha; sha="$(git rev-parse HEAD)"
  printf '%s\t%s\n' "$sha" "$1" >> "$data/logins"
  echo "$sha" >> "$root/entries"
}
pr() { printf '{"number":"%s","title":"%s","user":{"login":"%s"},"html_url":"https://github.com/owner/repo/pull/%s"}\n' "$1" "$2" "$3" "$1" > "$data/pulls/$1.json"; }
issue() { # issue <n> <login> [anything marks it a pull request]
  if [ -n "${3:-}" ]; then
    printf '{"number":"%s","user":{"login":"%s"},"pull_request":{}}\n' "$1" "$2" > "$data/issues/$1.json"
  else
    printf '{"number":"%s","user":{"login":"%s"}}\n' "$1" "$2" > "$data/issues/$1.json"
  fi
}
# run_notes <prerelease true|false> [contributors layout]
run_notes() {
  printf 'RELEASE_CONTRIBUTORS="%s"\n' "${2:-people}" >> .github/scripts/release-kit.conf
  rm -f release-notes.md community.md changes.md
  ( GITHUB_REPOSITORY=owner/repo RELEASE_VERSION=1.1.0 RELEASE_TAG=v1.1.0 PREVIOUS_TAG=v1.0.0 RELEASE_CHANNEL=latest NPM_TAG=latest \
    NPM_PUBLISHED=true PRERELEASE="$1" GITHUB_SHA="$(git rev-parse HEAD)" GITHUB_EVENT_NAME=workflow_dispatch REPO_HAS_DISCUSSIONS=false \
    GITHUB_WORKSPACE="$fixture" bash ${KIT_NOTES_X:+-x} .github/scripts/generate-release-notes.sh ) >/dev/null 2>"$root/gen.err"
  local rc=$?
  git checkout -q -- .github/scripts/release-kit.conf
  if [ "$rc" = 0 ]; then return 0; fi
  echo "generator failed ($rc):"
  grep -vE '^\+ ' "$root/gen.err" | tail -n 12
  if [ -n "${KIT_NOTES_X:-}" ]; then grep -E '^\+ ' "$root/gen.err" | tail -n "${KIT_NOTES_X}"; fi
  return 1
}
sec() { sed -n '/^### Community Contributions/,/^## /p' release-notes.md | grep -v '^## '; }

git add -A >/dev/null 2>&1
commit alice Alice alice@example.com "feat: base"
git tag -m prev v1.0.0
: > "$root/entries"

echo "== one release, every contributor path"
commit bob Bob bob@example.com "feat: add profiles layer (#12)" "Co-authored-by: Claude <noreply@anthropic.com>
Co-authored-by: Claude Opus 4.8 <noreply@anthropic.com>
Co-authored-by: Cursor <cursoragent@cursor.com>
Co-authored-by: gemini-code-assist[bot] <176961590+gemini-code-assist[bot]@users.noreply.github.com>
Co-authored-by: Copilot <198982749+Copilot@users.noreply.github.com>
Co-authored-by: Jane Doe <2222+janedoe@users.noreply.github.com>
Co-authored-by: John Smith <john@example.com>"
printf '%s\t12\n' "$(git rev-parse HEAD)" >> "$data/prmap"; pr 12 "feat: add profiles layer" bob
printf 'bob\t12\nerin\t3\n' > "$data/first"
commit owner Owner 1+owner@users.noreply.github.com "fix: owner thing (#13)" "Co-authored-by: The Owner <1+owner@users.noreply.github.com>"
printf '%s\t13\n' "$(git rev-parse HEAD)" >> "$data/prmap"; pr 13 "fix: owner thing" owner
commit carol Carol carol@example.com "fix: leak, fixes #57"
commit bob Bob bob@example.com "fix: more, closes #58"
commit dave Dave dave@example.com "fix: third, resolves #59 and Closes: #60"
commit bot Bot bot@example.com "fix: bots, fixes #61 and fixes #62"
commit erin Erin erin@example.com "Merge pull request #14 from owner/feature"
pr 14 "feat(viewer): file icons and a shared code surface on file cards" erin
commit erin Erin erin@example.com "fix: follow-up without a number in its subject"
printf '%s\t14\n' "$(git rev-parse HEAD)" >> "$data/prmap"
# a pull request whose author has since deleted the account: GitHub answers user: null
commit ghost Ghost ghost@example.com "fix: from a deleted account"
printf '%s\t15\n' "$(git rev-parse HEAD)" >> "$data/prmap"
printf '{"number":"15","title":"fix: from a deleted account","user":null,"html_url":"https://github.com/owner/repo/pull/15"}\n' > "$data/pulls/15.json"
# Dave's commit has no GitHub account on record
awk -F'\t' '$2 == "dave" { print $1 }' "$data/logins" > "$data/nologin"
issue 57 carol; issue 58 bob; issue 59 dave; issue 60 owner; issue 61 someone pr; issue 62 'somebot[bot]'

run_notes false || exit 1
check 'people layout: section header and thanks' '2' "$(sec | grep -cE '^(### Community Contributions|Thank you to our community contributors!)')"
check 'people layout: one line per contributor, owner left out' '2' "$(sec | grep -c '^- ')"
check 'first-time callout on the earliest merged PR' '- **[@bob](https://github.com/bob)** 🎉 first contribution · [#12](https://github.com/owner/repo/pull/12)' "$(sec | grep -F '**[@bob](https://github.com/bob)**')"
check 'contributor without a first PR has no callout' '- **[@erin](https://github.com/erin)** · [#14](https://github.com/owner/repo/pull/14)' "$(sec | grep -F '**[@erin](https://github.com/erin)**')"
check 'co-authors: agents and the owner filtered, a person listed once' 'Co-authored by [@janedoe](https://github.com/janedoe), John Smith.' "$(sec | grep -F 'Co-authored by')"
check 'reporters: issue numbers only, PR authors, owner and bots left out' 'Reported by [@carol](https://github.com/carol): [#57](https://github.com/owner/repo/issues/57) · [@dave](https://github.com/dave): [#59](https://github.com/owner/repo/issues/59).' "$(sec | grep -F 'Reported by')"
check 'invitation closes the section' 'Want to see your name here? [open a pull request](https://github.com/owner/repo/compare).' "$(sec | grep -F 'Want to see your name here?')"
check 'commit entry gains its pull request link when the subject has none' '1' "$(grep -c 'fix: follow-up without a number in its subject .* in \[#14\](https://github.com/owner/repo/pull/14)$' release-notes.md)"
check 'commit entry whose subject already names the PR gets no second link' '1' "$(grep -c 'Merge pull request #14 from owner/feature .* by \[@erin\](https://github.com/erin)$' release-notes.md)"
check 'the trigger is kept as an invisible comment' '1' "$(grep -c '^<!-- release-kit: trigger=workflow_dispatch -->$' release-notes.md)"
check 'no trigger row in the table' '0' "$(grep -c 'Trigger' release-notes.md)"
# "Parts changed" names the parts of a multi-part repository that moved; a
# single-part repository has one answer and shows no row
if [ -n "$single_part" ]; then
  check 'no parts row in a single-part repo' '0' "$(grep -c 'Parts changed' release-notes.md)"
else
  check 'parts row in a multi-part repo' '1' "$(grep -c 'Parts changed' release-notes.md)"
fi
check 'authors resolved to links' '0' "$(grep -c '\[\[[0-9a-f]' release-notes.md)"
check 'author without a GitHub account falls back to the plain name' '1' "$(grep -c 'fix: third, resolves #59 and Closes: #60 .* by Dave$' release-notes.md)"
check 'no scratch files left' '' "$(ls pr-map.tmp pr-detail.tmp community-prs.tmp coauthors.tmp reported.tmp 2>/dev/null | tr '\n' ' ')"

run_notes false inline || exit 1
check 'inline layout: one line per pull request' '2' "$(sec | grep -c '^- ')"
check 'inline layout: title verbatim, then attribution' '- feat(viewer): file icons and a shared code surface on file cards ([#14](https://github.com/owner/repo/pull/14)) · [@erin](https://github.com/erin)' "$(sec | grep -F '[@erin]')"
check 'inline layout: first-time callout follows the author' '- feat: add profiles layer ([#12](https://github.com/owner/repo/pull/12)) · [@bob](https://github.com/bob) 🎉 first contribution' "$(sec | grep -F '[@bob]')"

echo "== nobody to thank"
rm -f "$data"/pulls/*.json "$data"/issues/*.json; : > "$data/prmap"; : > "$data/nologin"; : > "$root/entries"
# the range starts here; the earlier commits stay in the history, out of reach
git tag -f -m prev v1.0.0 HEAD >/dev/null
commit owner Owner 1+owner@users.noreply.github.com "fix: solo"
run_notes true || exit 1
check 'prerelease with no contributors: no section, no invitation' '0' "$(grep -cE 'Community Contributions|Want to see your name' release-notes.md)"
run_notes false || exit 1
check 'stable release with no contributors: invitation only' '1' "$(grep -c '^\*Want to see your name here? \[open a pull request\](https://github.com/owner/repo/compare).\*$' release-notes.md)"

echo "== a release with a hundred pull requests"
rm -f "$data"/pulls/*.json; : > "$data/prmap"; : > "$root/entries"; : > "$data/first"; : > "$data/nologin"
git tag -f -m prev v1.0.0 HEAD >/dev/null
total="${KIT_NOTES_PRS:-100}"
people=(mia noah omar pia quinn ruth sam)
for n in $(seq 1 "$total"); do
  who="${people[$((n % 7))]}"
  commit "$who" "$who" "$who@example.com" "feat: change $n (#$n)"
  printf '%s\t%s\n' "$(git rev-parse HEAD)" "$n" >> "$data/prmap"
  pr "$n" "feat: change $n" "$who"
done
run_notes false || exit 1
check 'many PRs, people layout: seven lines' '7' "$(sec | grep -c '^- ')"
first_row="$(sec | grep '^- ' | head -n 1)"
if [ "$total" = 100 ]; then
  check 'many PRs, people layout: most PRs first, then by name' 'noah' "$(printf '%s' "$first_row" | cut -d'@' -f2 | cut -d']' -f1)"
fi
check 'many PRs: every pull request still linked in the section' "$total" "$(sec | grep -o '\[#[0-9]*\](https://github.com/owner/repo/pull/[0-9]*)' | sort -u | wc -l | tr -d ' ')"
check 'many PRs: no first-time callouts without a search answer' '0' "$(sec | grep -c 'first contribution')"
run_notes false inline || exit 1
check 'many PRs, inline layout: one line per pull request' "$total" "$(sec | grep -c '^- ')"

printf 'kit-notes-test: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
