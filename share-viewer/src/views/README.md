# Building a share view (the views SDK)

A view is a **skin over the shared base**: the layout identity (column,
rhythm, chrome flavor) is yours; the data, mode logic, search, paging,
virtualization, settings surface and navigation are the SDK's. "Same
features, completely different page." Be bold, be distinct - but you
compose the shared pieces, you don't rebuild them.

Classic, reader and conversation are the built-in surfaces (`reader`
and `conversation` use this SDK's primitives through the standard
chrome; a complete skin is still one file registered here). Twelve
views ship today; this contract is how the nine full-page skins and
any new one are built.

Maturity: classic and conversation are the two cores — the newest
reading features land there first. The other ten views are maintained
and keep working on this SDK, but they render parts of the transcript
their own way and may lag the cores on newer features (the collapsible
thinking panel, for example, is core-only today); they receive
catch-up work as needed. The settings picker groups them behind
"more views" for the same reason.

## The whole contract

One file: `src/views/<your-id>.tsx`. You export a `Skin` and register
it, plus two lines in `registry.tsx` (import + the registration call)
that make the module load:

```tsx
import { type Skin } from "./base-view"
import { useView } from "./view-context"
import { SkinHeader, SkinFooter } from "./chrome"
import { SkinSettingsPopover } from "../settings-panel"
import { registerSkin } from "./registry"

const mySkin: Skin = {
  id: "myid",                       // lowercase, unique, the settings key
  columnClass: "max-w-3xl mx-auto px-6 py-6 flex flex-col gap-8",
  wrappers: {
    // all optional; each receives `settings` + its slice, and every
    // wrapper can read useView() for the full context
    Header: (p) => (
      <SkinHeader
        class="h-10 px-4 flex items-center justify-between bg-background-base border-b border-border-weak-base"
        settingsTrigger={
          <SkinSettingsPopover
            settings={p.settings}
            update={p.updateSettings}
            branding={p.source.branding()}
            search={p.search}
            onSearch={p.onSearch}
          /> /* the shared anchored settings surface - pass it explicitly */
        }
      />
    ),
    Footer: () => <SkinFooter label="myid" />,
    TurnWrap: (p) => <article class="py-6">{p.children}</article>,
    PromptWrap: (p) => <div class="text-14-medium text-text-strong">{p.children}</div>,
    ToolWrap: (p) => <div class="my-1">{p.children}</div>,
    ReasoningWrap: (p) => <div class="opacity-80">{p.children}</div>,
    ResponseWrap: (p) => <div class="text-14-regular">{p.children}</div>,
    Nav: undefined,                 // optional custom prompt list for the rail
  },
}

registerSkin(mySkin, {
  label: "myid",                    // settings selector label
  mark: "?",                        // selector glyph
  // paged: false,                  // continuous-only views hide the paged toggle
  // navMinTurns: 1,                // mount the prompt nav even on single-turn
  //                                 // sessions (default 2)
  // codeSurface: true,             // opt into the shared code surface: markdown
  //                                 // code blocks, the pre tool surface and
  //                                 // file/diff card bodies take the --osh-code-*
  //                                 // tint (off by default; conversation uses it)
  // settings: [                    // view-scoped settings, rendered for you
  //   { kind: "switch", key: "myToggle", label: "My toggle", hint: "..." },
  // ],
})
```

That is a complete, working view: virtualized, searchable, paged-capable,
themeable, settings-equipped, agent-labeled, subagent-navigable.

## What you get for free (do not rebuild)

- **Rendering**: the base lays out prompt / tool entries / reasoning /
  response from the shared section model, two-level virtualized
  (`section-window.tsx`) - a 500-part turn never mounts whole.
- **`useView()`** (`view-context.tsx`): `data`, `sessionID`, `source`,
  `settings`/`updateSettings`, `search`/`onSearch`, `sections`/`visible`/
  `query`, `continuous`/`active`/`setActive`, `info`/`version`/`model`/
  `status`, `back`/`isSub`, `copyMarkdown`, `cachePrefix`. Every wrapper,
  header, footer and nav reads this - no module globals, no prop
  smuggling, no duplicated lookups.
- **Chrome** (`chrome.tsx`): `SkinHeader` (back, title, version, model,
  status, copy-markdown, GitHub, your settings trigger - styled by class
  props, flavored by `afterBack`/`afterTitle`/`statusRender`/`trailing`
  slots, plus a right-side `parentLink` affordance on subagent pages),
  `SkinFooter` (brand row + label + GitHub), `statusTone`,
  `sessionCode`, `pad2`, `promptTitle`. Strongly-themed mastheads may
  stay bespoke (see teletype/atlas/timeline) - that is the escape hatch,
  not the default.
- **Prompt nav**: `PromptNav` (`src/hover-rail.tsx`) is the shared
  prompt navigation - pill or sidebar state, hover previews, focus-mode
  affordance, and the subagent parent row. `BaseSessionView` mounts it
  for every skin; a core view with its own navigation (see
  `conversation`) registers through `src/prompt-nav.ts` so `j`/`k` and
  `[`/`]` dispatch to it.
- **Settings**: the ONE shared popover (every skin's trigger mounts it;
  Ctrl+K toggles it anywhere). View-scoped settings render automatically
  from your `registerSkin` `settings` array - the shared files never
  need editing for a new setting. `sessionTools` (this share's tool
  vocabulary for the auto-expand picker) is self-sourced from the
  context.
- **The prompt rail**: mounted by the base when there is more than one
  prompt; paged pages, continuous fast-skips. Your `Nav` wrapper (if
  any) renders inside its popover.
- **Search**: prompt AND response text, uniform across all views. You
  read `view.visible()`; the empty state is the base's.
- **j/k navigation**: works in every view (falls back from classic's
  message rows to your `data-section-key` sections).
- **Subagents**: task rows are clickable into sub-pages; agent labels
  come from the plugin's authoritative stamp. `view.back()` returns.

## Footers

In the kit's timeline (classic and conversation) every prompt and every
finished turn carries a hover footer: the prompt's names the agent, the
model, the clock and the date; a turn's end names the agent, the model
and the duration. Both carry the turn-info button and a copy button. A
skin does not build them, it restyles them: the shape is one caption bar,
20px inside the band the kit already reserves, so nothing moves when it
appears. Its segments name the turn's facts, split by short hairlines;
the turn-info button joins the bar as its last segment; the copy button
stays outside as the one bare icon.

Set the variables on your view's root; they are defined with no
specificity, so any rule of yours wins:

| variable | what it sets | default |
| --- | --- | --- |
| `--osh-footer-bg` | the bar, and the info segment joined to it | `--v2-background-bg-layer-01` |
| `--osh-footer-ink` | the facts | `--text-base` |
| `--osh-footer-strong` | the agent's name | `--text-strong` |
| `--osh-footer-weak` | a variant, a provider lead-in, the date, a muted info icon | `--text-weak` |
| `--osh-footer-hairline` | the dividers | text color at 16% |
| `--osh-footer-edge` | the bar's own outline | text color at 8% |
| `--osh-footer-radius` | the bar's corners | `6px` |
| `--osh-footer-font`, `--osh-footer-size` | the words | sans, `12px` |
| `--osh-footer-figure`, `--osh-footer-figure-size` | the clock, a duration, a request count | code, `11px` |
| `--osh-footer-pad` | a segment's side padding | `8px` |

Beyond color, the hooks are stable attributes:

- `[data-slot="user-message-copy-wrapper"]` (a prompt's) and
  `[data-slot="text-part-copy-wrapper"]` (a reply's) are the band. Keep
  its height: an animated height feeds the virtualizer intermediate sizes.
- `[data-slot="user-message-meta"]` and `[data-slot="text-part-meta"]`
  are the bar; `...-meta-item` a segment, naming its fact on
  `data-osh-seg` (`agent`, `model`, `variant`, `duration`, `state`, and
  `time` on the prompt's clock segment).
- `[data-osh-dim]` is a lead-in (a model's provider) and
  `[data-osh-date]` the date beside the clock; `--osh-agent` carries the
  agent's color on the agent segment.
- `[data-osh-turn-info]` wraps the info button (`captured` or `muted`),
  with the turn's request count on `data-osh-requests` and its figure in
  `[data-slot="osh-turn-info-count"]`.
- `[data-osh-turn-footer]` is the same bar for a turn that ends off its
  text, under its last row.

The reveal stays the viewer's: the band's children slide out of the
message when the pointer arrives (`--osh-reveal-x`, `-y`, `-from`, `-ms`
and `-ease` retune it), and a footer that comes under a still pointer
while the page scrolls only fades. Never key a footer rule on an
attribute of `<html>` that changes while the reader scrolls: it restyles
the whole document.

A skin that draws its own prompt line (`MetaLine` in `meta-line.tsx`)
owns that line's look; the info button still opens the shared turn-info
dialog (`openTurnInfo` in `src/turn-info.tsx`, with a section's
`assistantMessageID`).

## Rules that stay

- **Theme**: use the design tokens (`bg-background-base`,
  `text-text-base`, `border-border-weak-base`, the `text-12-mono`
  family...). Never raw hex. All themes then work for free.
- **Font identity** uses `titleStyle` on SkinHeader (inline font-family)
  or your own wrapper classes.
- Honor the settings you consume via `useView().settings`; the base
  already wires the ones it owns (followLive, paged, rail, search).
- **Auth/loading**: your view renders only when `source.ready()`; don't
  crash on empty arrays.
- Craft: no em dashes, no side-stripe accents, no gradient text, no
  glassmorphism-by-default; motion only for state, 150-250 ms ease-out.
  Load a design skill (`impeccable` / `frontend-design`) and follow it.
- Self-verify: `npm run typecheck && npm run build` green with your file;
  run the fingerprint rig before and after if you touch shared code -
  your change may not move any OTHER view's fingerprint.

## Verification (the parity bar)

The fingerprint instrument (`%TEMP%\opencode\osh-fingerprint.mjs
snap|diff`) renders every view on a fixture share and hashes text +
structure. A refactor of shared code must keep every view identical
(deliberate unifications are listed in the commit, nothing else moves).
The gate (`osh-gate.mjs`) asserts the invariants: settings schema per
view, Ctrl+K, search parity, rail, agent labels, zero page errors.
