// The settings panel. Product register: earned familiarity, restrained
// color, one control vocabulary. The CONTENT (SettingsBody) is separate from
// the classic chrome's gear+popover (SettingsPanel) so views can embed it
// inside their own drawers and overlays without inheriting popover
// positioning. Sections are collapsible, collapsed by default except
// single-control ones. The open state lives at module level so it survives a
// header subtree rebuild.
import { createSignal, For, Show } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import type { JSX } from "solid-js"
import { pagedFor, setPagedFor, resetAllSettings, type OshSettings } from "./settings"
import { LineStepper } from "./hover-rail"
import { viewSupportsPaged, viewMark, VIEW_SETTINGS, VIEW_OPTIONS, PRIMARY_VIEWS } from "./views/registry"
import type { ViewSettingDef } from "./views/registry"
import { tryView } from "./views/view-context"
import { sessionToolNamesOf } from "./views/session-data"
import type { Branding } from "./data-source"

const [panelOpen, setPanelOpen] = createSignal(false)
// auto-expand picker sub-view inside the settings panel
const [expandPicker, setExpandPicker] = createSignal(false)
const [groupPickerOpen, setGroupPicker] = createSignal(false)
export const togglePanel = () => setPanelOpen((v) => !v)
export const closePanel = () => setPanelOpen(false)

// section expansion persists across panel remounts (a settings change can
// rebuild the whole subtree, and sections must not reset)
const [expandedMap, setExpandedMap] = createSignal<Record<string, boolean>>({})

// panel scroll position persists across the same rebuilds
let settingsScroll = 0
export const saveSettingsScroll = (el: HTMLDivElement) => {
  settingsScroll = el.scrollTop
}
export const restoreSettingsScroll = (el: HTMLDivElement) => {
  queueMicrotask(() => {
    if (el && settingsScroll) el.scrollTop = settingsScroll
  })
}

const THEMES: { id: OshSettings["theme"]; label: string; bg: string; fg: string }[] = [
  { id: "system", label: "system", bg: "#17181c", fg: "#d8dbe0" },
  { id: "light", label: "light", bg: "#fafafa", fg: "#171717" },
  { id: "dark", label: "dark", bg: "#101010", fg: "#e6e6e6" },
  { id: "darker", label: "darker", bg: "#0a0a0a", fg: "#e6e6e6" },
  { id: "mirrobot", label: "mirrobot", bg: "#16130f", fg: "#f2ead8" },
  { id: "midnight", label: "midnight", bg: "#0b0e14", fg: "#8fa3d0" },
  { id: "sepia", label: "sepia", bg: "#f4ecd8", fg: "#8a6d3b" },
  { id: "nord", label: "nord", bg: "#2e3440", fg: "#88c0d0" },
]

// a visual signature per view comes from the registry (viewMark) - the
// marks table is gone; entries carry their own glyphs

/** the debug reset: a deliberate two-step. The resting row is quiet;
 *  engaging it springs the armed state open (warning icon, Cancel /
 *  Reset pair). Reset wipes the settings cookie and re-applies the
 *  defaults live - the app listens for the reset event, no reload. */
function ResetRow(props: { onDone: () => void }) {
  const [armed, setArmed] = createSignal(false)
  const confirm = () => {
    resetAllSettings()
    setArmed(false)
    props.onDone()
  }
  return (
    <Show
      when={armed()}
      fallback={
        <button
          type="button"
          class="w-full flex items-center gap-2 py-1.5 px-2 rounded-lg border border-border-weak-base bg-transparent text-12-regular text-text-weaker hover:text-text-base hover:border-border-strong-base cursor-pointer transition-colors duration-150 osh-reset-arm"
          onClick={() => setArmed(true)}
          title="wipe every saved setting and restore the defaults"
        >
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true" class="shrink-0">
            <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            <path d="M2.5 1.5v3h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          Reset all settings
        </button>
      }
    >
      <div class="osh-reset-armed flex items-center gap-2 p-2 rounded-lg border border-error-base/60 bg-error-base/10">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true" class="shrink-0 text-error-base">
          <path d="M8 5.5v3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          <circle cx="8" cy="11.8" r="0.9" fill="currentColor" stroke="none" />
          <path d="M8 2 1.8 13h12.4L8 2z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none" />
        </svg>
        <span class="flex-1 text-12-regular text-text-strong leading-tight">
          Reset every setting to its default?
          <span class="block text-11-regular text-text-weaker">this cannot be undone</span>
        </span>
        <button
          type="button"
          class="flex items-center h-6 px-2.5 rounded-md border border-border-weak-base bg-transparent text-12-regular text-text-base hover:bg-surface-base cursor-pointer"
          onClick={() => setArmed(false)}
        >
          Cancel
        </button>
        <button
          type="button"
          class="flex items-center h-6 px-2.5 rounded-md border-none bg-error-base text-12-medium text-white hover:opacity-90 cursor-pointer"
          onClick={confirm}
        >
          Reset
        </button>
      </div>
    </Show>
  )
}

function SectionLabel(props: { children: string }) {
  return <div class="text-12-medium text-text-weaker tracking-[0.14em] uppercase">{props.children}</div>
}

function Section(props: { label: string; children: JSX.Element; alwaysOpen?: boolean }) {
  const expanded = () => expandedMap()[props.label] ?? !!props.alwaysOpen
  const setExpanded = (v: boolean) => setExpandedMap((m) => ({ ...m, [props.label]: v }))
  return (
    <div class="flex flex-col pt-3 border-t border-border-weak-base first:border-none first:pt-0">
      <Show
        when={props.alwaysOpen}
        fallback={
          <button
            class="flex items-center justify-between w-full py-1 bg-transparent border-none cursor-pointer text-left"
            onClick={() => setExpanded(!expanded())}
          >
            <SectionLabel>{props.label}</SectionLabel>
            <span class="text-icon-weaker-base">
              <Icon name={expanded() ? "chevron-down" : "chevron-right"} size="small" />
            </span>
          </button>
        }
      >
        <SectionLabel>{props.label}</SectionLabel>
      </Show>
      <Show when={expanded()}>
        <div class="flex flex-col gap-2 pt-2">{props.children}</div>
      </Show>
    </div>
  )
}

/** multi-position lever: label row, then a horizontal track with a sliding
 *  knob and one mark per position. Clicking the track (or a mark) moves the
 *  knob (animated); the current value renders beside the label and swaps with
 *  a fade-slide when it changes. Replaces Segmented for 2-3 position choices
 *  where the value should name itself. */
export function Lever<T extends string>(props: {
  label: string
  value: T
  options: { id: T; label: string }[]
  onChange: (v: T) => void
}) {
  const idx = () => Math.max(0, props.options.findIndex((o) => o.id === props.value))
  const pos = () => (props.options.length > 1 ? (idx() / (props.options.length - 1)) * 100 : 0)
  return (
    <div class="pb-2.5">
      <div class="flex items-baseline justify-between pb-1.5">
        <span class="text-12-regular text-text-base">{props.label}</span>
        <span class="text-12-medium text-text-weaker osh-lever-value">{props.options[idx()]?.label}</span>
      </div>
      <div
        class="relative h-4 flex items-center cursor-pointer"
        role="radiogroup"
        aria-label={props.label}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          const x = (e.clientX - r.left) / r.width
          const i = Math.round(x * (props.options.length - 1))
          props.onChange(props.options[i]!.id)
        }}
      >
        <div class="absolute left-0 right-0 h-[3px] rounded-full bg-border-weak-base" />
        <div
          class="absolute size-3.5 rounded-full border-2 border-background-base shadow-sm transition-[left] duration-200 ease-out"
          style={{ left: `calc(${pos()}% - 7px)`, background: "var(--openshare-accent, var(--icon-strong-base))" }}
        />
        <For each={props.options}>
          {(o, i) => (
            <span
              class="absolute size-1.5 rounded-full transition-colors duration-200"
              classList={{ "bg-icon-strong-base": i() <= idx(), "bg-border-strong-base": i() > idx() }}
              style={{ left: `calc(${(i() / Math.max(1, props.options.length - 1)) * 100}% - 3px)` }}
            />
          )}
        </For>
      </div>
    </div>
  )
}

/** draggable value bar: a styled range input with the live value beside
 *  the label. Replaces preset Segments for continuous settings (owner
 *  round 2026-10-26 - gradual adjustment over 3 presets). */
export function SliderRow(props: {
  label: string
  value: number
  min: number
  max: number
  unit?: string
  onChange: (n: number) => void
}) {
  return (
    <div class="pb-2.5">
      <div class="flex items-baseline justify-between pb-1.5">
        <span class="text-12-regular text-text-base">{props.label}</span>
        <span class="text-12-medium text-text-weaker tabular-nums osh-lever-value">
          {Math.round(props.value)}
          {props.unit}
        </span>
      </div>
      <input
        type="range"
        class="osh-slider w-full"
        min={props.min}
        max={props.max}
        step={1}
        value={props.value}
        aria-label={props.label}
        style={{ "--osh-slider-fill": `${((props.value - props.min) / Math.max(1, props.max - props.min)) * 100}%` }}
        onInput={(e) => props.onChange(Number((e.target as HTMLInputElement).value))}
      />
    </div>
  )
}

function Segmented<T extends string>(props: {
  value: T
  options: { id: T; label: string }[]
  onChange: (v: T) => void
}) {
  return (
    <div class="flex p-0.5 rounded-lg border border-border-weak-base bg-background-stronger" role="radiogroup">
      <For each={props.options}>
        {(o) => (
          <button
            role="radio"
            aria-checked={props.value === o.id}
            classList={{
              "flex-1 py-1 text-12-regular rounded-md border-none cursor-pointer transition-colors duration-150 outline-none": true,
              "bg-surface-base-interactive-active text-text-strong": props.value === o.id,
              "bg-transparent text-text-weaker hover:text-text-base": props.value !== o.id,
            }}
            onClick={() => props.onChange(o.id)}
          >
            {o.label}
          </button>
        )}
      </For>
    </div>
  )
}

function Toggle(props: { on: boolean; label: string; hint?: string; onChange: () => void }) {
  return (
    <button
      class="flex items-center justify-between gap-3 w-full py-1 bg-transparent border-none cursor-pointer text-left group"
      role="switch"
      aria-checked={props.on}
      onClick={props.onChange}
    >
      <span class="flex flex-col gap-0.5 min-w-0">
        <span class="text-12-regular text-text-base group-hover:text-text-strong transition-colors duration-150">
          {props.label}
        </span>
        <Show when={props.hint}>
          <span class="text-12-regular text-text-weaker">{props.hint}</span>
        </Show>
      </span>
      <span
        classList={{
          "relative shrink-0 w-8 h-4.5 rounded-full transition-colors duration-200": true,
          "bg-icon-strong-base": props.on,
          "bg-border-strong-base": !props.on,
        }}
      >
        <span
          classList={{
            "absolute top-0.5 size-3.5 rounded-full bg-background-base shadow-sm transition-transform duration-200": true,
            "translate-x-0.5": !props.on,
            "translate-x-4": props.on,
          }}
        />
      </span>
    </button>
  )
}

// The panel content, embeddable anywhere. No positioning of its own.

/** renders one view-scoped setting from the registry schema */
function ViewSettingControl(props: { def: ViewSettingDef; settings: OshSettings; update: (patch: Partial<OshSettings>) => void }) {
  const value = () => (props.settings as Record<string, unknown>)[props.def.key]
  if (props.def.kind === "switch") {
    return (
      <Toggle
        label={props.def.label}
        hint={props.def.hint}
        on={value() === true}
        onChange={() => props.update({ [props.def.key]: value() !== true } as Partial<OshSettings>)}
      />
    )
  }
  return (
    <Show when={props.def.showWhen ? (props.settings as Record<string, unknown>)[props.def.showWhen] === true : true}>
      <div class="pb-1.5">
        <div class="text-12-regular text-text-weaker pb-1">{props.def.label}</div>
        <Segmented
          value={value() as string}
          options={props.def.options}
          onChange={(v) => props.update({ [props.def.key]: v } as Partial<OshSettings>)}
        />
        <Show when={props.def.hint}>
          <div class="text-12-regular text-text-weaker pt-1">{props.def.hint}</div>
        </Show>
      </div>
    </Show>
  )
}

/** one view cell in the picker grid - shared by the core row and the
 *  more-views group so styling can never drift between them */
function ViewButton(props: { v: { id: string; label: string }; active: boolean; onUpdate: (patch: Partial<OshSettings>) => void }) {
  return (
    <button
      title={props.v.label}
      class="flex items-center gap-2 px-2 py-1.5 rounded-lg border cursor-pointer transition-colors duration-150"
      classList={{
        "border-icon-strong-base bg-surface-base": props.active,
        "border-border-weak-base hover:border-border-strong-base bg-transparent": !props.active,
      }}
      onClick={() => props.onUpdate({ view: props.v.id })}
    >
      <span class="text-12-mono text-text-weaker w-4 text-center shrink-0">
        {viewMark(props.v.id)}
      </span>
      <span class="text-12-regular text-text-base truncate">{props.v.label}</span>
    </button>
  )
}

export function SettingsBody(props: {
  settings: OshSettings
  update: (patch: Partial<OshSettings>) => void
  branding: Branding
  search: string
  onSearch: (v: string) => void
  /** tool names seen in THIS share (appends to the known list in the
   *  auto-expand picker) */
  sessionTools?: string[]
}) {
  // known tool vocabulary: the canonical host tools we render + any tool
  // this session used (mcp, ctx_*, custom) - deduped, sorted
  const autoExpandChoices = () => {
    const known = ["bash", "shell", "read", "write", "edit", "patch", "grep", "glob", "list", "task", "todowrite", "webfetch", "websearch"]
    return [...new Set([...known, ...(props.sessionTools ?? [])])].sort()
  }
  // the more-views group seeds open when the active view lives inside it,
  // so the current view is never hidden behind its own group; the reader
  // can still collapse it freely for this panel mount
  const [moreViewsOpen, setMoreViewsOpen] = createSignal(!PRIMARY_VIEWS.includes(props.settings.view))
  return (
    <div class="flex flex-col gap-1">
      <Section label="view">
        <div class="grid grid-cols-2 gap-1.5">
          <For each={VIEW_OPTIONS.filter((v) => PRIMARY_VIEWS.includes(v.id))}>
            {(v) => <ViewButton v={v} active={props.settings.view === v.id} onUpdate={props.update} />}
          </For>
        </div>
        <button
          type="button"
          class="mt-1.5 flex w-full items-center justify-between px-2 py-1 text-12-regular text-text-weaker cursor-pointer hover:text-text-base transition-colors duration-150"
          onClick={() => setMoreViewsOpen(!moreViewsOpen())}
        >
          <span>more views</span>
          <span>{moreViewsOpen() ? "▾" : "▸"}</span>
        </button>
        <Show when={moreViewsOpen()}>
          <div class="grid grid-cols-2 gap-1.5">
            <For each={VIEW_OPTIONS.filter((v) => !PRIMARY_VIEWS.includes(v.id))}>
              {(v) => <ViewButton v={v} active={props.settings.view === v.id} onUpdate={props.update} />}
            </For>
          </div>
        </Show>
      </Section>

      <Section label="theme">
        <div class="grid grid-cols-2 gap-1.5">
          <For each={THEMES}>
            {(t) => (
              <button
                class="flex items-center gap-2 px-2 py-1.5 rounded-lg border cursor-pointer transition-colors duration-150"
                classList={{
                  "border-icon-strong-base bg-surface-base": props.settings.theme === t.id,
                  "border-border-weak-base hover:border-border-strong-base bg-transparent": props.settings.theme !== t.id,
                }}
                onClick={() => props.update({ theme: t.id })}
              >
                <span class="relative size-4 rounded-full border border-border-weak-base shrink-0" style={{ background: t.bg }}>
                  <span class="absolute bottom-0.5 right-0.5 size-1.5 rounded-full" style={{ background: t.fg }} />
                </span>
                <span class="text-12-regular text-text-base">{t.label}</span>
              </button>
            )}
          </For>
        </div>
      </Section>

      <Section label="reading">
        <SliderRow
          label="interface scale"
          value={props.settings.textScale ?? 100}
          min={75}
          max={150}
          unit="%"
          onChange={(textScale) => props.update({ textScale })}
        />
        <SliderRow
          label="reading text"
          value={props.settings.readTextPx ?? 14}
          min={12}
          max={24}
          unit="px"
          onChange={(readTextPx) => props.update({ readTextPx })}
        />
        <SliderRow
          label="file card width"
          value={props.settings.cardWidth ?? 40}
          min={20}
          max={80}
          unit="rem"
          onChange={(cardWidth) => props.update({ cardWidth })}
        />
        <Lever
          label="prompts"
          value={props.settings.promptStyle}
          options={[
            { id: "bubble" as const, label: "bubble" },
            { id: "flat" as const, label: "flat" },
          ]}
          onChange={(promptStyle) => props.update({ promptStyle })}
        />
        <Lever
          label="smooth scrolling"
          value={props.settings.smoothScroll}
          options={[
            { id: "instant" as const, label: "instant" },
            { id: "near" as const, label: "near" },
            { id: "always" as const, label: "always" },
          ]}
          onChange={(smoothScroll) => props.update({ smoothScroll })}
        />
        <Lever
          label="subagent opens at"
          value={props.settings.subagentOpen}
          options={[
            { id: "bottom" as const, label: "bottom" },
            { id: "top" as const, label: "top" },
          ]}
          onChange={(subagentOpen) => props.update({ subagentOpen })}
        />
      </Section>

      <Section label="transcript">
        <div class="flex flex-col">
          <Show when={viewSupportsPaged(props.settings.view)}>
            <Toggle
              label="Paged mode"
              hint="one prompt at a time, the rail switcher pages (per view; off = one continuous scroll)"
              on={pagedFor(props.settings, props.settings.view)}
              onChange={() =>
                props.update(
                  setPagedFor(props.settings, props.settings.view, !pagedFor(props.settings, props.settings.view)),
                )
              }
            />
          </Show>
          {/* prompt nav state lives in the control itself (sidebar gear +
              collapse / popover sidebar button) - no panel duplicate */}
          <Toggle
            label="Center content"
            on={props.settings.centerContent}
            onChange={() => props.update({ centerContent: !props.settings.centerContent })}
          />
          <Toggle
            label="Follow live"
            hint="keep the newest content visible while you are at the bottom"
            on={props.settings.followLive}
            onChange={() => props.update({ followLive: !props.settings.followLive })}
          />
          <Toggle
            label="Expanded reasoning"
            on={props.settings.reasoningOpen}
            onChange={() => props.update({ reasoningOpen: !props.settings.reasoningOpen })}
          />
          <Lever
            label="Thinking line"
            value={props.settings.thinkingLive}
            options={[
              { id: "tail" as const, label: "latest thought" },
              { id: "heading" as const, label: "heading" },
              { id: "both" as const, label: "heading + latest" },
            ]}
            onChange={(thinkingLive) => props.update({ thinkingLive })}
          />
          <Toggle
            label="Tool call info"
            hint="invocation titles and queries"
            on={props.settings.toolInfo}
            onChange={() => props.update({ toolInfo: !props.settings.toolInfo })}
          />
           {/* grouping: off = every call its own row; custom = only the
               checked tools collapse; all = everything. The checklist
               appears (animated) only on custom */}
           <Lever
             label="group tool calls"
             value={props.settings.toolGrouping}
             options={[
               { id: "off" as const, label: "off" },
               { id: "custom" as const, label: "custom" },
               { id: "all" as const, label: "all" },
             ]}
             onChange={(toolGrouping) => {
               props.update({ toolGrouping })
               if (toolGrouping === "custom" && !groupPickerOpen()) setGroupPicker(true)
             }}
           />
           <Show when={props.settings.toolGrouping === "custom"}>
             <div class="osh-reveal pb-1.5">
               <button
                 type="button"
                 class="w-full flex items-center justify-between text-left text-12-regular text-text-base py-1 hover:text-text-strong"
                 onClick={() => setGroupPicker(!groupPickerOpen())}
               >
                 <span>Collapse these</span>
                 <span class="text-text-weaker">{props.settings.groupTools.length ? `${props.settings.groupTools.length} on` : "none"} {groupPickerOpen() ? "▾" : "▸"}</span>
               </button>
               <Show when={groupPickerOpen()}>
                 <div class="flex flex-col gap-0.5 pt-1 max-h-56 overflow-y-auto" data-osh-panel-scroll>
                   <For each={autoExpandChoices()}>
                     {(name) => {
                       const on = () => props.settings.groupTools.includes(name)
                       return (
                         <label class="flex items-center gap-2 text-12-regular text-text-base cursor-pointer py-0.5">
                           <input
                             type="checkbox"
                             checked={on()}
                             onChange={() => {
                               const next = on()
                                 ? props.settings.groupTools.filter((t) => t !== name)
                                 : [...props.settings.groupTools, name]
                               props.update({ groupTools: next })
                             }}
                           />
                           <span classList={{ "text-text-weaker": !on() }}>{name}</span>
                         </label>
                       )
                     }}
                   </For>
                 </div>
               </Show>
             </div>
           </Show>
           {/* auto-expand: WHICH tool bodies open on render. Checkbox list
               (known tools + anything this session used), cookie-persisted
               so every share picks it up. Default: none */}
          <div class="pb-1.5">
            <button
              type="button"
              class="w-full flex items-center justify-between text-left text-12-regular text-text-base py-1 hover:text-text-strong"
              onClick={() => setExpandPicker(!expandPicker())}
            >
              <span>Auto-expand tools</span>
              <span class="text-text-weaker">{props.settings.autoExpand.length ? `${props.settings.autoExpand.length} on` : "none"} {expandPicker() ? "▾" : "▸"}</span>
            </button>
            <Show when={expandPicker()}>
              <div class="flex flex-col gap-0.5 pt-1 max-h-56 overflow-y-auto" data-osh-panel-scroll>
                <For each={autoExpandChoices()}>
                  {(name) => {
                    const on = () => props.settings.autoExpand.includes(name)
                    return (
                      <label class="flex items-center gap-2 text-12-regular text-text-base cursor-pointer py-0.5">
                        <input
                          type="checkbox"
                          checked={on()}
                          onChange={() => {
                            const next = on()
                              ? props.settings.autoExpand.filter((t) => t !== name)
                              : [...props.settings.autoExpand, name]
                            props.update({ autoExpand: next })
                          }}
                        />
                        <span classList={{ "text-text-weaker": !on() }}>{name}</span>
                      </label>
                    )
                  }}
                </For>
              </div>
            </Show>
          </div>
           {/* long-line overflow, diff layout, and the per-tool file
               overflow are NOT panel settings: their toggles live on the
               tool cards themselves (per-card U/A/S and wrap/scroll
               selectors; the cookie-persisted settings stay) */}
           {/* prompts, file card width and smooth scrolling live in the
              reading & layout section above */}
           <div class="pt-1" />
           {/* view-scoped settings render from the registry schema
              (VIEW_SETTINGS / ViewEntry.settings) - a view that adds a
              setting edits ONLY its own entry, never this file */}
           <For each={VIEW_SETTINGS[props.settings.view] ?? []}>
             {(def) => <ViewSettingControl def={def} settings={props.settings} update={props.update} />}
            </For>
          <Show when={props.branding.backgroundUrl}>
            <Toggle
              label="Background image"
              on={props.settings.backgroundOn}
              onChange={() => props.update({ backgroundOn: !props.settings.backgroundOn })}
            />
          </Show>
        </div>
      </Section>

      {/* the view-filter search input is GONE: the header search palette
          (/) is the search surface; the nav lists keep the togglable
          prompts-only filter in their own config */}

      <Section label="debug">
        <ResetRow onDone={() => props.update({})} />
      </Section>
    </div>
  )
}

// Classic chrome: gear + popover wrapping the shared body.
export function SettingsPanel(props: {
  settings: OshSettings
  update: (patch: Partial<OshSettings>) => void
  branding: Branding
  search: string
  onSearch: (v: string) => void
  sessionTools?: string[]
}) {
  return (
    <SkinSettingsPopover
      settings={props.settings}
      update={props.update}
      branding={props.branding}
      search={props.search}
      onSearch={props.onSearch}
      sessionTools={props.sessionTools}
      gearClass="osh-gear-settings p-1 rounded text-icon-weaker-base hover:text-icon-strong-base bg-transparent border-none cursor-pointer"
      gearTitle="settings"
      gearSize="small"
    />
  )
}

/** The ONE skin settings surface: a gear button plus an ANCHORED popover
 *  under it (top-8 right-0, opaque, scroll-preserving). Bespoke centered
 *  fixed modals put settings in the middle of the page, so every skin uses
 *  this instead.
 *  Inside a view it self-sources sessionTools from the ViewContext, so the
 *  auto-expand picker lists this share's mcp/custom tools everywhere. */
export function SkinSettingsPopover(props: {
  settings: OshSettings
  update: (patch: Partial<OshSettings>) => void
  branding: Branding
  search: string
  onSearch: (v: string) => void
  sessionTools?: string[]
  gearClass?: string
  gearTitle?: string
  gearSize?: "small" | "normal"
  gearLabel?: string
}) {
  const view = tryView()
  const sessionTools = () => props.sessionTools ?? (view ? sessionToolNamesOf(view.data, view.sessionID) : undefined)
  return (
    <div class="relative flex items-center">
      <button
        class={props.gearClass ?? "flex items-center gap-1.5 bg-transparent border-none cursor-pointer text-12-regular text-text-weaker hover:text-text-base transition-colors duration-150"}
        title={props.gearTitle ?? "settings"}
        onClick={togglePanel}
      >
        <Show when={props.gearLabel}>
          <span class="hidden sm:inline">{props.gearLabel}</span>
        </Show>
        <Icon name="settings-gear" size={props.gearSize ?? "small"} />
      </button>
      <Show when={panelOpen()}>
        <div data-osh-panel-scroll class="absolute top-8 right-0 z-[70] w-72 max-h-[calc(100vh-6rem)] overflow-y-auto p-4 rounded-xl border border-border-weak-base bg-background-base shadow-xl"
          onScroll={saveSettingsScroll as any}
          ref={restoreSettingsScroll}
          onClick={(e) => e.stopPropagation()}
        >
          <div class="flex items-center justify-between pb-1">
            <div class="text-14-medium text-text-strong">Settings</div>
            <button
              class="text-icon-weaker-base hover:text-icon-strong-base bg-transparent border-none cursor-pointer p-1 rounded hover:bg-surface-base"
              onClick={closePanel}
            >
              <Icon name="close-small" size="small" />
            </button>
          </div>
          <SettingsBody
            settings={props.settings}
            update={props.update}
            branding={props.branding}
            search={props.search}
            onSearch={props.onSearch}
            sessionTools={sessionTools()}
          />
        </div>
      </Show>
    </div>
  )
}
