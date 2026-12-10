// Turn info: what a turn ran with - its models and parameters, the system
// prompt and the tool set its requests carried, and what those requests
// used, summed. Everything comes from the plugin's request capture:
// `system_prompt` / `tools` items per session and each assistant message's
// `metadata.openshare.req` stamp naming them. Every footer of a turn opens
// the same dialog: it describes the turn, never one request of it.
// The loaded requests are what can be read (models, parameters, the saved
// versions); how many requests the turn made, how long it ran and what
// they used come from the server's index, so they hold for a turn a page
// has not delivered whole. A finished turn without a stamp still opens it:
// the message's own facts (model, agent, time) are on the page whatever the
// plugin saw, and an explicit "not captured" beats a button that comes and goes.
import { createEffect, createMemo, createSignal, on, For, Show, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Tooltip } from "@opencode/ui/tooltip"
import { useFileComponent } from "@opencode/ui/context/file"
import { Markdown } from "@opencode/session-ui/markdown"
import type { RequestInfo, ShareData } from "./fold"
import { turnOfMessage, turnRequestIDs, type TurnView } from "./turns"

export type TurnInfoRequest = { sessionID?: string; messageID: string }

const [open, setOpen] = createSignal<TurnInfoRequest | undefined>(undefined)

/** Open the turn-info dialog for one assistant message's turn. */
export function openTurnInfo(req: TurnInfoRequest) {
  setOpen({ ...req })
}

// bridge for the vendored turn footer (vendored code must not import src/)
;(globalThis as any).__oshTurnInfo = openTurnInfo

/** The request an assistant message answered, resolved against the fold:
 *  its stamp plus the saved prompt / tools items it names. A stamp may
 *  name a version the plugin has pruned since: that field stays undefined
 *  and the dialog says so. A message with no stamp yields itself alone. */
export function requestInfo(data: ShareData, req: TurnInfoRequest): DialogInfo {
  let message: Record<string, any> | undefined
  let sid = req.sessionID
  if (sid) message = data.message[sid]?.find((m) => m?.id === req.messageID)
  else {
    for (const [listSid, list] of Object.entries(data.message)) {
      const hit = list.find((m) => m?.id === req.messageID)
      if (hit) {
        message = hit
        sid = listSid
        break
      }
    }
  }
  if (!message || !sid) return {}
  const stamp = (message.metadata?.openshare as { req?: RequestInfo["stamp"] } | undefined)?.req
  const prompts = data.system_prompt[sid] ?? []
  const tools = data.tools[sid] ?? []
  return {
    sid,
    message,
    stamp,
    prompt: stamp?.prompt ? prompts.find((p) => p.id === stamp.prompt) : undefined,
    tools: stamp?.tools ? tools.find((t) => t.id === stamp.tools) : undefined,
  }
}

type DialogInfo = RequestInfo & { sid?: string; message?: Record<string, any> }

type Tab = "overview" | "prompt" | "tools"
type PromptView = "formatted" | "source"
const NOT_CAPTURED = "The requests behind this turn were not captured. The plugin records them for turns that run while it is loaded."
const DROPPED = "This item was too large to share and was left out."
const PRUNED_PROMPT = "Captured when this turn ran. That system prompt is no longer kept on the share: a long session prunes its oldest saved versions."
const PRUNED_TOOLS = "Captured when this turn ran. That tool set is no longer kept on the share: a long session prunes its oldest saved versions."

const fmtDate = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
const fmtSize = (text: string) => {
  const lines = text.split("\n").length
  return `${text.length.toLocaleString()} chars · ${lines.toLocaleString()} lines`
}
const fmtDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60_000) / 1000)}s`)
const fmtCount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : undefined)
const fmtCost = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? (value === 0 ? "0" : value < 0.01 ? value.toFixed(5) : value.toFixed(3)) : undefined)

/** generation parameters as display rows. The hooks report the common
 *  ones by name plus every provider option under `options`; a request read
 *  off the wire carries its parameters as posted, so every one of them is
 *  a row */
function paramRows(params: Record<string, unknown> | undefined): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  const show = (key: string, value: unknown) => {
    if (value === undefined || value === null) return
    out.push({ key, value: typeof value === "object" ? JSON.stringify(value) : String(value) })
  }
  const options = params?.options
  if (options && typeof options === "object") {
    for (const key of ["temperature", "topP", "topK", "maxOutputTokens", "maxTokens"]) show(key, params?.[key])
    for (const [key, value] of Object.entries(options as Record<string, unknown>)) show(key, value)
    return out
  }
  for (const [key, value] of Object.entries(params ?? {})) show(key === "model" ? "model (as posted)" : key, value)
  return out
}

function CopyButton(props: { text: string; label: string }) {
  const [copied, setCopied] = createSignal(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }
  return (
    <Tooltip value={copied() ? "Copied" : props.label} placement="top">
      <IconButton
        icon={<Icon name={copied() ? "check" : "outline-copy"} size="small" />}
        size="normal"
        variant="ghost-muted"
        aria-label={props.label}
        onClick={copy}
      />
    </Tooltip>
  )
}

function Row(props: { label: string; children: JSX.Element }) {
  return (
    <div class="grid grid-cols-[140px_1fr] gap-x-3 py-1">
      <div class="text-12-regular text-text-weaker">{props.label}</div>
      <div class="text-12-mono text-text-base break-all">{props.children}</div>
    </div>
  )
}

  /** the distinct values of a list, in order of first appearance */
  const uniq = <T,>(xs: Array<T | undefined>): T[] => [...new Set(xs.filter((x): x is T => x !== undefined))]
  const modelName = (m: { providerID?: string; id?: string } | undefined) => (m?.id ? `${m.providerID ? m.providerID + "/" : ""}${m.id}` : undefined)

  /** The parameters of a turn's requests as one table: a key that every
   *  request set alike shows that value, one that differed shows each. */
  function mergedParams(infos: DialogInfo[]): Array<{ key: string; value: string }> {
    const keys = new Map<string, string[]>()
    for (const info of infos) {
      for (const row of paramRows(info.stamp?.params)) {
        const values = keys.get(row.key)
        if (!values) keys.set(row.key, [row.value])
        else if (!values.includes(row.value)) values.push(row.value)
      }
    }
    return [...keys].map(([key, values]) => ({ key, value: values.join(" · ") }))
  }

  /** one host for every view; mounts inside the kit's DialogProvider and
   *  opens the dialog on the kit's dialog stack (the kit's `Dialog` renders
   *  kobalte's content, which only the stack provides a root for) */
  export function TurnInfoHost(props: { data: ShareData | undefined }) {
    const dialog = useDialog()
    // bridge for the vendored footers: the turn a message belongs to. Reads
    // the data prop, so a caller's memo tracks it.
    ;(globalThis as any).__oshTurn = (sessionID: string | undefined, messageID: string) =>
      props.data ? turnOfMessage(props.data, sessionID, messageID) : undefined
    createEffect(
      on(
        open,
        (req) => {
          const data = props.data
          if (!req || !data) return
          const base = requestInfo(data, req)
          const sid = base.sid
          if (!base.message || !sid) return
          // the dialog speaks for the turn: its loaded captured requests are
          // what can be read (models, parameters, the saved versions), a
          // reply that ran uncaptured opens among them, and the turn itself
          // says how many requests it made and what they used
          const ids = turnRequestIDs(data, sid, req.messageID)
          const list = ids.includes(req.messageID) ? ids : [...ids, req.messageID]
          dialog.show(
            () => <TurnInfoDialog list={list.map((messageID) => requestInfo(data, { sessionID: sid, messageID }))} turn={turnOfMessage(data, sid, req.messageID)} />,
            undefined,
            "osh-turn-info",
          )
        },
        { defer: true },
      ),
    )
    return <></>
  }

  const pickClass = (active: boolean) => `px-2 py-0.5 rounded text-12-regular cursor-pointer border-none ${active ? "bg-background-stronger text-text-strong" : "text-text-weaker hover:text-text-base bg-transparent"}`

  /** The versions of one saved thing a turn used, when it used more than one */
  function VersionPicker<T>(props: { list: T[]; pick: number; setPick: (n: number) => void; label: string }) {
    return (
      <Show when={props.list.length > 1}>
        <div class="flex items-center gap-1 text-12-regular text-text-weaker" role="group" aria-label={`${props.label} versions`}>
          <span>{props.list.length} versions used in this turn</span>
          <For each={props.list}>
            {(item, at) => (
              <button class={pickClass(props.pick === at())} aria-pressed={props.pick === at()} onClick={() => props.setPick(at())}>
                Version {at() + 1}
              </button>
            )}
          </For>
        </div>
      </Show>
    )
  }

  /** One turn's info. `list` holds the turn's loaded requests (what can be
   *  read: models, parameters, the saved versions); `turn` is the host's
   *  turn model, which counts every request, loaded or not, and sums what
   *  they used. A turn that used more than one system prompt or tool set
   *  picks between those versions; it never picks between requests. */
  function TurnInfoDialog(props: { list: DialogInfo[]; turn?: TurnView }) {
    const fileComponent = useFileComponent()
    const [tab, setTab] = createSignal<Tab>("overview")
    const [view, setView] = createSignal<PromptView>("formatted")
    const [filter, setFilter] = createSignal("")
    const [schema, setSchema] = createSignal<string | undefined>(undefined)
    const [raw, setRaw] = createSignal(false)
    const [promptPick, setPromptPick] = createSignal(0)
    const [toolsPick, setToolsPick] = createSignal(0)
    const captured = createMemo(() => props.list.filter((item) => item.stamp))
    const models = createMemo(() => uniq(props.list.map((item) => modelName(item.message?.model))))
    const variants = createMemo(() => uniq(props.list.map((item) => item.message?.model?.variant)))
    const agents = createMemo(() => uniq(props.list.map((item) => item.message?.agent as string | undefined)))
    const errors = createMemo(() => uniq(props.list.map((item) => (item.message?.error ? String(item.message.error.message ?? item.message.error.type) : undefined))))
    const requests = () => props.turn?.count ?? captured().length
    // requests a page has not delivered yet: counted above, not readable here
    const unloaded = () => Math.max(0, requests() - captured().length)
    const use = createMemo(() => props.turn?.use)
    // only a figure some request recorded is shown
    const figures = createMemo(() => {
      const u = use()
      if (!u?.any) return []
      const all = [
        ["in", u.input],
        ["out", u.output],
        ["reasoning", u.reasoning],
        ["cache read", u.cacheRead],
        ["cache write", u.cacheWrite],
      ]
      return all.filter((_, i) => u.have[i]).map(([key, value]) => `${key} ${fmtCount(value)}`)
    })
    const costKnown = () => use()?.have[5] === true
    const rows = createMemo(() => mergedParams(captured()))
    // the versions the turn used: one each, unless its requests say otherwise
    const promptVersions = createMemo(() => uniq(captured().map((item) => item.prompt)))
    const toolsVersions = createMemo(() => uniq(captured().map((item) => item.tools)))
    const prompt = () => promptVersions()[Math.min(promptPick(), promptVersions().length - 1)]
    const tools = () => toolsVersions()[Math.min(toolsPick(), toolsVersions().length - 1)]
    // an item the plugin dropped for size keeps its id and nothing else
    const promptText = () => (typeof prompt()?.text === "string" ? (prompt()!.text as string) : undefined)
    const promptDropped = () => !!prompt() && promptText() === undefined
    // a stamp names a saved version the plugin has pruned since: captured, no longer kept
    const promptPruned = () => !promptVersions().length && captured().some((item) => !!item.stamp?.prompt)
    const toolList = () => {
      const list = Array.isArray(tools()?.tools) ? tools()!.tools : []
      const q = filter().trim().toLowerCase()
      return q ? list.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : list
    }
    const toolsDropped = () => !!tools() && !Array.isArray(tools()?.tools)
    const toolsPruned = () => !toolsVersions().length && captured().some((item) => !!item.stamp?.tools)
    const rawTools = () => (Array.isArray(tools()?.raw) ? JSON.stringify(tools()!.raw, null, 2) : undefined)
    const sourceOf = (item: { source?: string; format?: string } | undefined) => {
      if (!item) return undefined
      if (item.source === "registry") return "the model's tool registry (the outgoing request was not observed)"
      return `as posted${item.format && item.format !== "unknown" ? ` · ${item.format} format` : ""}`
    }
    const toolsSource = () => sourceOf(tools())
    const tabClass = (id: Tab, muted = false) =>
      `px-2.5 py-1 rounded-md text-12-regular cursor-pointer border-none ${tab() === id ? "bg-background-stronger text-text-strong" : muted ? "text-text-weaker hover:text-text-base bg-transparent" : "text-text-base bg-transparent hover:bg-background-stronger"}`
    const viewClass = (id: PromptView) =>
      `px-2 py-0.5 rounded text-12-regular cursor-pointer border-none ${view() === id ? "bg-background-stronger text-text-strong" : "text-text-weaker hover:text-text-base bg-transparent"}`
    const title = () => {
      const m = models()
      return m.length ? (m.length > 2 ? `${m[0]} +${m.length - 1} more` : m.join(" · ")) : "Turn info"
    }
    return (
      <div data-component="osh-turn-info" data-tab={tab()} data-captured={captured().length ? "true" : "false"}>
        <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),920px)] max-h-[calc(100vh_-_92px)]">
          <DialogHeader>
            <DialogTitle>
              <span class="flex items-baseline gap-3">
                <span>Turn info</span>
                <span class="text-12-mono text-text-weaker font-normal">{title()}</span>
                <Show when={!captured().length}>
                  <span class="text-12-regular text-text-weaker font-normal">· not captured</span>
                </Show>
              </span>
            </DialogTitle>
          </DialogHeader>
          <DialogBody class="min-h-0 flex-none overflow-y-auto">
            <div class="sticky top-0 z-10 flex items-center gap-1 px-2 pt-1 pb-2 border-b border-border-weak-base" style="background: var(--v2-background-bg-layer-01)">
              <button class={tabClass("overview")} onClick={() => setTab("overview")}>
                Overview
              </button>
              <span class="w-px h-4 bg-border-weak-base mx-1" />
              <button class={tabClass("prompt", true)} onClick={() => setTab("prompt")}>
                System prompt
              </button>
              <button class={tabClass("tools", true)} onClick={() => setTab("tools")}>
                Tools
              </button>
            </div>

            <Show when={tab() === "overview"}>
              <div class="px-2 py-3">
                <Show when={requests() > 0}>
                  <Row label="Requests">
                    {`${requests()} request${requests() === 1 ? "" : "s"}`}
                    <Show when={unloaded() > 0}>
                      <span class="text-text-weaker"> · {unloaded()} not loaded yet</span>
                    </Show>
                  </Row>
                </Show>
                <Show when={models().length}>
                  <Row label="Model">{models().join(" · ")}</Row>
                </Show>
                <Show when={variants().length}>
                  <Row label="Variant">{variants().join(" · ")}</Row>
                </Show>
                <Show when={agents().length}>
                  <Row label="Agent">{agents().join(" · ")}</Row>
                </Show>
                <Show when={props.turn?.from}>
                  {(at) => <Row label="Started">{fmtDate(at())}</Row>}
                </Show>
                <Show when={props.turn?.duration !== undefined}>
                  <Row label="Duration">{fmtDuration(props.turn!.duration!)}</Row>
                </Show>
                <Show when={use()?.any}>
                  <Show when={figures().length > 0}>
                    <Row label="Tokens">{figures().join(" · ")}</Row>
                  </Show>
                  <Show when={costKnown() && fmtCost(use()!.cost)}>
                    {(cost) => <Row label="Cost">${cost()}</Row>}
                  </Show>
                </Show>
                <For each={errors()}>{(error) => <Row label="Error">{error}</Row>}</For>
                <Show when={captured().length} fallback={<p class="text-13-regular text-text-weaker mt-3">{NOT_CAPTURED}</p>}>
                  <Show when={promptVersions().length || promptPruned()}>
                    <Row label="Prompt saved">{promptVersions().map((item) => (item.created ? fmtDate(item.created) : "unknown date")).join(" · ") || "no longer kept"}</Row>
                  </Show>
                  <Show when={toolsVersions().length || toolsPruned()}>
                    <Row label="Tools">
                      {uniq(
                        toolsVersions().map((item) => (!Array.isArray(item.tools) ? "tool set left out" : `${item.tools.length} tools`)),
                      ).join(" · ") || "tool set no longer kept"}
                      <Show when={uniq(toolsVersions().map(sourceOf)).length === 1 && toolsSource()}>
                        <span class="text-text-weaker"> · {toolsSource()}</span>
                      </Show>
                    </Row>
                  </Show>
                  <h3 class="text-12-medium text-text-strong mt-4 mb-1">Parameters</h3>
                  <Show when={rows().length} fallback={<p class="text-12-regular text-text-weaker">No parameters recorded.</p>}>
                    <For each={rows()}>{(row) => <Row label={row.key}>{row.value}</Row>}</For>
                  </Show>
                </Show>
              </div>
            </Show>

            <Show when={tab() === "prompt"}>
              <Show when={promptText()} fallback={<p class="px-2 py-3 text-13-regular text-text-weaker">{promptDropped() ? DROPPED : promptPruned() ? PRUNED_PROMPT : NOT_CAPTURED}</p>}>
                {(text) => (
                  <div class="px-2 py-3 flex flex-col gap-2">
                    <div class="flex items-center gap-2 text-12-regular text-text-weaker">
                      <VersionPicker list={promptVersions()} pick={promptPick()} setPick={setPromptPick} label="System prompt" />
                      <Show when={promptVersions().length > 1}>
                        <span>·</span>
                      </Show>
                      <Show when={prompt()?.created} fallback={<span />}>
                        {(at) => <span>saved {fmtDate(at())}</span>}
                      </Show>
                      <span>·</span>
                      <span>{fmtSize(text())}</span>
                      <CopyButton text={text()} label="Copy system prompt" />
                      <span class="ml-auto flex items-center gap-0.5" role="group" aria-label="Prompt view">
                        <button class={viewClass("formatted")} onClick={() => setView("formatted")}>
                          Formatted
                        </button>
                        <button class={viewClass("source")} onClick={() => setView("source")}>
                          Source
                        </button>
                      </span>
                    </div>
                    <Show
                      when={view() === "formatted"}
                      fallback={
                        <div class="osh-turn-info-text rounded-md border border-border-weak-base">
                          <Dynamic component={fileComponent} mode="text" file={{ name: "system-prompt.md", contents: text() }} overflow="wrap" />
                        </div>
                      }
                    >
                      <div class="osh-turn-info-formatted rounded-md border border-border-weak-base px-5 py-3 text-14-regular text-text-base" data-view="formatted">
                        <Markdown text={text()} />
                      </div>
                    </Show>
                  </div>
                )}
              </Show>
            </Show>

            <Show when={tab() === "tools"}>
              <Show when={tools() && !toolsDropped()} fallback={<p class="px-2 py-3 text-13-regular text-text-weaker">{toolsDropped() ? DROPPED : toolsPruned() ? PRUNED_TOOLS : NOT_CAPTURED}</p>}>
                {(_) => (
                  <div class="px-2 py-3 flex flex-col gap-2">
                    <div class="flex items-center gap-3 text-12-regular text-text-weaker">
                      <VersionPicker list={toolsVersions()} pick={toolsPick()} setPick={setToolsPick} label="Tool set" />
                      <Show when={toolsVersions().length > 1}>
                        <span>·</span>
                      </Show>
                      <span data-slot="osh-tools-source">{tools()!.tools.length} tools · {toolsSource()}</span>
                      <Show when={rawTools()}>
                        <button type="button" class="px-2 py-0.5 rounded-md cursor-pointer border border-border-weak-base bg-transparent text-text-base hover:bg-background-stronger" onClick={() => setRaw(!raw())} aria-expanded={raw()}>
                          As posted
                        </button>
                      </Show>
                      <Show when={tools()!.created}>
                        {(at) => <span>saved {fmtDate(at())}</span>}
                      </Show>
                      <input
                        type="search"
                        placeholder="Filter tools"
                        value={filter()}
                        onInput={(e) => setFilter(e.currentTarget.value)}
                        aria-label="Filter tools"
                        class="ml-auto w-48 px-2 py-1 rounded-md bg-background-stronger text-12-regular text-text-base border border-border-weak-base outline-none"
                      />
                    </div>
                    <Show when={raw() && rawTools()}>
                      {(json) => (
                        <div class="osh-turn-info-text rounded-md border border-border-weak-base">
                          <Dynamic component={fileComponent} mode="text" file={{ name: "tools-as-posted.json", contents: json() }} overflow="wrap" />
                        </div>
                      )}
                    </Show>
                    <ul class="flex flex-col rounded-md border border-border-weak-base divide-y divide-border-weak-base">
                      <For each={toolList()} fallback={<li class="px-3 py-2 text-12-regular text-text-weaker">No tool matches.</li>}>
                        {(tool) => (
                          <li>
                            <button
                              type="button"
                              class="w-full text-left px-3 py-2 bg-transparent border-none cursor-pointer hover:bg-background-stronger"
                              aria-expanded={schema() === tool.name}
                              onClick={() => setSchema(schema() === tool.name ? undefined : tool.name)}
                            >
                              <div class="flex items-center gap-2">
                                <Icon name={schema() === tool.name ? "chevron-down" : "chevron-right"} size="small" />
                                <span class="text-12-mono text-text-strong">{tool.name}</span>
                              </div>
                            </button>
                            <Show when={schema() === tool.name}>
                              <div class="px-3 pb-3 pl-8 flex flex-col gap-2">
                                <Show when={tool.description}>
                                  <p data-slot="osh-tool-description">{tool.description}</p>
                                </Show>
                                <div class="osh-turn-info-text">
                                  <Dynamic
                                    component={fileComponent}
                                    mode="text"
                                    file={{ name: "schema.json", contents: JSON.stringify(tool.input ?? {}, null, 2) }}
                                    overflow="wrap"
                                  />
                                </div>
                              </div>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                )}
              </Show>
            </Show>
          </DialogBody>
        </Dialog>
      </div>
    )
  }
