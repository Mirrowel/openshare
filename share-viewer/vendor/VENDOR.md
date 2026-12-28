# VENDOR.md — the vendored opencode kit

This document explains what `vendor/` is, why it exists, how the pin works,
and what every patch does. If you are updating the kit or reviewing a vendor
diff, start here.

## What vendoring is (and why we do it)

The share viewer is built on opencode's own v2 UI packages
(`@opencode/session-ui`, `@opencode/ui`, `@opencode/client`, `@opencode/util`,
plus `patchmark` and a patched `solid-js`). They are not npm-installable at
the revisions we need, and we must change their behavior in a number of
places (grouping, timestamps, agent labels, offline snapshots...). You cannot
patch an npm package, so the source is **copied into `share-viewer/vendor/`
and patched here**.

Think of `vendor/` as a **pinned dependency**: like a version number in
package.json, except we hold the files. It is committed, it builds as-is,
and releases never touch upstream. `npm run build` and `npm ci` (Docker)
never run the vendor script.

## The pin

`scripts/vendor-v2.mjs` holds a `PIN` — one exact commit sha of
`anomalyco/opencode`'s `dev` branch. The script **downloads exactly that
commit** from GitHub (codeload tarball) into a scratch cache
(`%LOCALAPPDATA%/openshare/vendor-src/<sha>`), regenerates `vendor/`, and
**deletes the cache again on success** (kept only when the port throws, for
debugging; older pins are always removed). The ambient opencode checkout on
a dev machine is never read implicitly.

- `OPENSHARE_BETA_SRC=<checkout>` overrides the download — for working
  against a local checkout at a specific rev. This is the only way a local
  clone is involved. The checkout's `git HEAD` must match the PIN exactly
  (the script refuses otherwise and prints the sync command), so a checkout
  left on another branch, a stale tip or a detached experiment can never
  become the vendored source. Add `--force-src` to vendor a different tree
  deliberately.
- `OPENSHARE_VENDOR_KEEP_CACHE=1` keeps the download after a successful run.
- `vendor/V2-SOURCE.txt` records the last regeneration.

## Updating (the ritual)

1. `node scripts/vendor-v2.mjs --check` — dry-runs the whole port against
   the PIN into a temp dir. Every patch either re-applies or the script
   **throws at the exact drifted spot**. Run it after bumping the PIN to get
   the work list.
2. Bump the `PIN` ref in the script to the target commit.
3. Fix whatever the check names (adapt anchors, never delete a fork silently).
4. `npm run vendor` (regenerates, links, `bun install`). The script then
   **compares root package.json pins against the vendored catalog and fails
   naming mismatches** — the vendored packages resolve peers from the root
   tree (they are junctioned into node_modules), so a stale root pin silently
   changes kit behavior (this exact class blanked every code card's syntax
   coloring once). Bump what it names.
5. Verify: `npm run typecheck`, `npm run build`, behavior probe on a real
   share (file cards colored, diffs paint, subagent page, conversation view),
   the tool gallery renders all states, snapshot offline boot.
6. **Compare visually**: the deployed viewer can serve a second build under
   `/legacy/...` (see `scripts/build-legacy.mjs` and the worker's `/legacy`
   route). After an update, eyeball the new build against the old one on the
   same share before calling it done.

Regularity is by need, not calendar: bump when something wanted lands
upstream, or every month or two otherwise.

## Why solid-js is vendored too

`scripts/vendor-solid.mjs` writes two patched solid builds (`vendor/solid/`)
whose `cleanNode` snapshots the `owned`/`cleanups` arrays before walking
them. Re-entrant disposal (legal Solid usage, present in our virtualized row
graph) nulls those arrays mid-walk; the unguarded loops then throw
`Cannot read properties of null`, which aborts the whole reactive flush and
half-updates the page. `vite.config.ts` picks dev vs build variant;
`node_modules` stays pristine.

## Constraints that bite (all live-caught)

- **Forks must be encoded in the script.** Editing `vendor/` by hand is
  silently reverted on the next regen.
- **Fork order matters.** A package is copied at one point in the script and
  forks for its files must run AFTER that copy (the highlight-theme fork once
  sat before the `ui` copyTree and edited a stale file that was then
  overwritten).
- **Guard tokens must be unique to the definition.** The agent-colors block
  once guarded on the function NAME, which an earlier fork's usage line had
  already inserted — the definition never landed and the build broke.
- **Import vendored code only by package specifier** (`@opencode/session-ui/...`),
  never by relative path into `vendor/` — vite sees two module ids and every
  context lookup throws. Vendored files must not import from `../src/` for
  the same reason (the agent-color registry lives inside the vendored file).
- **bun copies `file:` deps** — that is why `scripts/link-vendor.mjs`
  junctions the packages into `node_modules/@opencode/*` and the root pins
  shared deps (effect, katex, solid-js, dompurify, `@pierre/*`) at the
  vendored catalog versions.
- **`npm install` deletes the junctions.** Any npm/npx install inside
  `share-viewer` replaces `node_modules/@opencode/*`, and every vendored
  import then fails typecheck and build. Re-run `node scripts/link-vendor.mjs`
  after any install, or use `bun install`.

## Patch catalogue

Every fork below is a block in `scripts/vendor-v2.mjs` that either applies
idempotently or throws "upstream drifted". Files are under
`vendor/session-ui-v2/src/` unless noted.

### Projection & timeline

- **projection.ts — per-assistant-message grouping**: upstream grouped a
  whole turn's tools into one block; ours groups per assistant message with
  a message-id merge guard, adds the `message` spacing category (the break
  between two messages), and projects todos/compaction/agent-switch rows
  that the app otherwise drops. The `message` category sits on the first
  row of every assistant message after the turn's first, whatever the
  previous message ended on and the next one starts with: one gap between
  any two messages (tool-to-tool messages used to hug at the tool spacing).
- **session-timeline-row.tsx — spacing union**: forwards the `message`
  category so the row renderer can break between messages; keeps upstream's
  padding classes (our unlayered CSS keys on `data-timeline-spacing`).
- **session-timeline-row.tsx — per-tool auto-expand wins first**: the
  viewer's `toolDefaultOpen` callback (the settings' auto-expand list) is
  consulted before every category default — inside `contentDefaultOpen`, at
  the context-group call site, and in the standalone shell row's
  `defaultOpen`. Every replace in this fork asserts its own landing: a
  cumulative-only check once shipped a half-applied fork after upstream
  grew a line between anchor parts, and auto-expand went dead while the
  shell row kept working.
- **session-timeline-row.tsx - turn footer under the last row**: a turn can
  end on a tool call AFTER its last text part; the kit parks the footer
  inside that text part, carving a gap between the completion and the tool
  call. `copyContentIDWithRelocation` suppresses the in-text footer when the
  turn's last entry is not the text part carrying it (a tool call or
  reasoning after the text, or no text at all), and the turn's LAST
  assistant row renders `AssistantTurnFooter` under itself instead (above a
  trailing divider or notice). Revealed by the row's hover; the kit's footer
  layout, scoped to the text part, is restated in `src/app.css` under
  `[data-osh-turn-footer]`. The fork also decides "still streaming" itself
  (`turnIsStreaming`): a footer waits for the turn's LAST message to close
  (completed, errored or interrupted), not for the session to idle. On a
  live share the last turn stays the active, "working" one until the next
  prompt, and the kit's `workingTurn` guard would leave a turn that just
  finished or was interrupted with no footer there; `footerTextID` is the
  kit's `copyContentID` without that guard. A turn that is genuinely
  streaming shows no footer, as upstream. Where the share states its working
  set (the plugin's host reports which sessions work; the server carries it
  as `busy` on every envelope) the session's state is exact and
  `turnIsStreaming` follows it alone, through `globalThis.__oshWorkingKnown`
  (`src/working-known.ts`): between two replies of one turn the last reply
  is closed and the turn still runs, and a rule that reads the last message
  flashes the end footer at every tool call.
- **timeline-row / message-content.tsx — stamps**: prompt timestamps are
  absolute 24-hour values from the host clock (`__oshStamp`), not the kit's
  "3 minutes ago" relatives; the header toggle switches the whole session to
  the reader's timezone (src/timefmt.ts).
- **message-content.tsx — markdown fallback is paragraph-shaped** so the
  plain-text-to-rich swap does not reflow; every markdown-bearing part
  (reasoning, assistant text, summaries, compaction summaries) renders the
  instant fallback via `defer={false}` — deferred rows are born blank and
  collapse the row until the worker parses, shoving every row below when
  the parse lands.
- **message-content.tsx — the reasoning body is a panel**: the markdown
  sits in a `data-osh-out="think"` wrapper with the shared bottom grip
  (per-card drag resize) and an inner `data-osh-scroll` body capped by
  `--osh-out-h`; `keepMounted={keepAlive()}` rides the BasicTool so the
  collapse animation can run. Content unmounts ~420ms after closing (an
  `on(open)` effect with defer:false also releases panels that load
  closed and follows programmatic opens) — measured 362 DOM nodes per
  resting closed panel otherwise, 74% of page DOM. A panel that LOADS
  closed starts unmounted (`createSignal(props.open ?? props.defaultOpen
  ?? false)`): with `true` there, every closed panel parsed its whole
  markdown on row mount and dropped it 420ms later, so a 100 KB+ thought
  stalled the scroll that brought it into view. The animated height
  target is cached as `--osh-anim-h` on the reasoning PART element
  (survives the content unmount; a var on the content element dies with
  every remount), measured while the body is live; a freshly remounted
  body parses its markdown async and measures empty, so measuring skips
  empty bodies and retries on rAF until content lands. A reopen after
  unmount pours in via `@starting-style` on the content height (the
  panel itself renders at natural height and is revealed by the
  content's clip). Styles live in share-viewer's app.css. Plain tool cards
  (shell, groups, generic results, todo) use the same height motion through
  BasicTool's opt-in `--osh-pour-h` machinery. Pierre-backed read/write/edit
  cards deliberately pass `pour={false}`: lazy shadow-root bodies return to
  the kit's immediate mount/unmount with no staging, forced reflows, or
  held-open close interval. Reasoning also passes `pour={false}` — its own
  `--osh-anim-h`/keepAlive motion above is the whole animation, so it runs
  no second height timer.
- **message-content.tsx — a streaming thought shows more than its last
  heading**: the live line under "Thinking" follows the viewer setting
  `thinkingLive` (read through `globalThis.__oshLivePref`, share-viewer
  src/live-prefs.ts): the tail of the thought (what the model is writing
  now, the default), the kit's last markdown heading, or the heading above
  the tail (`data-osh-think-live` names the mode on the subtitle; plain
  prose rarely carries a heading, so a collapsed thought used to repeat one
  line for minutes). An OPEN streaming thought grows with its body: a
  ResizeObserver on the markdown root re-measures `--osh-anim-h` (the open
  panel is sized by the height cached when it opened, and a thought still
  streaming used to run past that clip). The same observer keeps the body
  scrolled to its end until the reader scrolls up, and follows again once
  they are back at the bottom.
- **current-message.tsx — a lone thought streams too**: upstream passes
  `streaming={false}` to the ungrouped reasoning part; only the context
  group (session-timeline-row.tsx) computes it, so a thought not grouped
  with tools never showed the live line. `oshThoughtStreaming` applies the
  group's rule (an unfinished reply, the thought its unfinished last
  content) with the session's busy state asked through
  `globalThis.__oshSessionBusy` (share-viewer src/working-known.ts).
- **basic-tool.tsx — scoped mount/motion**: `keepMounted` forwards to
  `forceMount` on the Collapsible ROOT for reasoning; ordinary tool content
  also uses it while its 260ms close is running. `pour={false}` removes a
  file card from all of the tool-height motion. The closing gap transition
  is restricted to the same opted-in roots via `data-osh-pour`.

### Tools (tool-renderer.tsx and friends)

- **File-change tools never merge** (edit/write/patch each render their own
  card; the merged `CurrentFileToolGroup` showed one aggregate row with
  broken expansion).
- **Reads no longer merge inside a context group** and keep their own
  renderer so their output can expand.
- **Grouped glob/grep/list rows expand** (upstream renders them as static
  rows with no collapsible); subtitles move to our renderers for path
  relativization and match counts.
- **Grouped task rows label the agent that actually ran**
  (`metadata.agent`, rank-joined plugin-side; `taskAgentName` honors the
  input's agent).
- **Task cards link to the paired child prompt**: a child session can hold
  several prompts (later calls, auto-continues), and the card's target is
  the one THIS call created. `metadata.promptID` on the task part carries
  it (plugin stamp; the viewer's old-share text-coverage fallback writes
  the same field at fold time). Three edits: the metadata schema keeps
  `promptID` through decoding, `data.tsx`'s href/navigate signatures take
  an optional anchor, and the task card passes it through (middle/ctrl
  click opens the anchored URL too; live links `#<msgID>`, snapshot links
  `#n<idx>:<msgID>`).
- **Per-agent colors**: explore blue, general dark red, then ten distinct
  hues in first-use order, generated past ten so no two types ever share one;
  exposed to CSS as `--osh-agent` on the task card, with `data-running`
  driving the sweep animation.
- **Unregistered tools fall back** to the catch-all output card
  (`state["*"]`), so ctx_*/MCP tools render instead of nothing.
- **Generic fallback title**: bold name plus compact args for unknown tools.
- **Shell card** carries `data-osh-out`/grip attributes so the shared
  output-surface behavior (drag-resize, clipped fade) can find it.

### pierre / rendering engine
- **Markdown parses in-page offline**: snapshot files run from `file://`,
  where `new Worker` cannot start, so the markdown worker module has a
  main-thread copy (`components/markdown.worker-main.ts`, generated) driven
  through a Worker-shaped shim. Prose renders like the live page. pierre is
  NOT shimmed: its worker modules are large and the main-thread path
  allocated gigabytes, so snapshot file bodies render as plain numbered
  text instead (see `src/tool-overrides.tsx`).
- **Calmer word emphasis inside diffs**: rewritten lines painted as
  saturated bands at 0.4 alpha; ours is 0.3 dark / 0.16 light.
- **Default theme names are aliases of our palette** (`pierre/index.ts`):
  a worker bundle can evaluate its module graph twice in dev (vite serves
  the entry and a plain copy under different URLs), leaving a copy that
  renders with the library default `pierre-dark`/`pierre-light` and throws
  "Theme ... has not been resolved" on every task. Registering those names
  as aliases of the OpenCode theme and initializing the pool with them
  means every copy resolves; the palette is unchanged.
- **Token palette (ui-v2 highlight-theme.tsx)**: the new tokenizer maps
  punctuation/property/heading differently than the old TextMate scopes;
  mapped back so code colors match the shiki-era reader (runs AFTER the ui
  copyTree — see ordering constraint above).

### Misc

- **message-content.tsx - the footers of a prompt and of a turn**:
  `TurnInfoButton` (the fork's own component) opens the viewer's dialog
  through the `globalThis.__oshTurnInfo` bridge from three footers and reads
  what the host knows about a turn through `globalThis.__oshTurn` (vendored
  code must not import `src/`): the turn's loaded stamped replies, how many
  requests it made (loaded or not), whether it finished and how long it
  ran. A captured turn gets the button, with the turn's request count from
  two up (`data-osh-requests`, a figure beside the icon); a finished turn
  that was never captured gets a muted one (the dialog then shows the
  message's own facts and says the requests were not captured); a turn
  still running uncaptured shows none. The dialog describes the whole
  turn; the footer that opened it only decides which turn. (1)
  `copyFooter()`, a reply's text footer. (2) The PROMPT's own hover footer
  (`renderActions`): the button sits BEFORE the copy button, and the
  footer's condition admits the turn's first reply, so a prompt of only
  attachments has a home for it. (3) `AssistantTurnFooter`, the same line
  for a turn that ends off its text (placed by `session-timeline-row.tsx`,
  see above). Both duration memos fall back to the host's turn view when
  the kit's own turn duration has nothing: it needs the turn's prompt in
  its projection, which a page can cut. The footer (`src/app.css`,
  "Footers") and a skin's own footer rules rest on hooks this fork adds: a
  meta item carries `data-osh-seg` (agent, model, variant, duration, state;
  the prompt's time segment too), an agent item sets `--osh-agent`
  (tool-renderer's `__oshAgentColor` bridge), a model's provider is a
  `data-osh-dim` lead-in, and the prompt's stamp splits into
  `data-osh-clock` and `data-osh-date` (`__oshStampParts`).
- **ui.tool.todos locale key** is merged in the viewer's own dictionary
  (src/entry.tsx), not forked — recorded here because the report is an
  upstream bug we carry a workaround for.
- A handful of upstream type bugs are `@ts-nocheck`-suppressed at the top of
  the named files (narrowed unions beta-side), listed in the script.

## The legacy comparison build

`scripts/build-legacy.mjs` copies a second, older viewer build into `dist/`
(`legacy.html` + hashed assets) and the worker serves it under `/legacy/...`
paths. It exists for exactly the update ritual above: eyeball the same share
in both builds. It is NOT part of normal deploys; remove it when the
comparison window closes.
