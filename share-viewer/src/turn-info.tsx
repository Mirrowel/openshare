// Turn info: the request behind a turn - its model and parameters, the
// system prompt it ran with and the tools it carried. Everything comes from
// the plugin's request capture: `system_prompt` / `tools` items per session
// and each assistant message's `metadata.openshare.req` stamp naming them.
// Turn footer (classic, conversation), the prompt's own footer and the
// skins' meta line all open the same host dialog; the host resolves the
// stamp against the fold.
// A settled turn without a stamp still opens it: the message's own facts
// (model, agent, time, tokens, cost) are on the page whatever the plugin
// saw, and an explicit "not captured" beats a button that comes and goes.
import { createEffect, createSignal, on, For, Show, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Tooltip } from "@opencode/ui/tooltip"
import { useFileComponent } from "@opencode/ui/context/file"
import { Markdown } from "@opencode/session-ui/markdown"
import type { RequestInfo, ShareData } from "./fold"
import { visibleMessages } from "./fold"

export type TurnInfoRequest = { sessionID?: string; messageID: string }

const [open, setOpen] = createSignal<TurnInfoRequest | undefined>(undefined)

/** Open the request-info dialog for one assistant message. */
export function openTurnInfo(req: TurnInfoRequest) {
  setOpen({ ...req })
}

// bridge for the vendored turn footer (vendored code must not import src/)
;(globalThis as any).__oshTurnInfo = openTurnInfo

/** The request an assistant message answered, resolved against the fold:
 *  its stamp plus the saved prompt / tools items it names. A message with
 *  no stamp (it ran while nothing was capturing) yields the message alone. */
export function requestInfo(data: ShareData, req: TurnInfoRequest): RequestInfo & { message?: Record<string, any> } {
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
    message,
    stamp,
    prompt: stamp?.prompt ? prompts.find((p) => p.id === stamp.prompt) : undefined,
    tools: stamp?.tools ? tools.find((t) => t.id === stamp.tools) : undefined,
  }
}

const settled = (m: Record<string, any>) =>
  !!m.metadata?.openshare?.req || m.time?.completed !== undefined || !!m.finish || !!m.error

/** The assistant message that answers for a PROMPT's turn: its first
 *  stamped one (the request the turn opened with), else its first. undefined
 *  while nothing answers the prompt, or while its answer runs on uncaptured:
 *  the same rule that hides the button on a message. Read from the sorted
 *  view the timeline groups by (a raw list is only sorted while unloaded
 *  prompts sit in it): a prompt is followed by its answers up to the next
 *  prompt or shell message; an unloaded body is no evidence either way. */
export function turnMessage(data: ShareData | undefined, sessionID: string | undefined, userMessageID: string) {
  if (!data) return undefined
  const sids = sessionID ? [sessionID] : Object.keys(data.message)
  for (const sid of sids) {
    if (sid === "constructor") continue
    const list = visibleMessages(data, sid)
    const at = list.findIndex((m) => m?.id === userMessageID)
    if (at < 0) continue
    const answers: Record<string, any>[] = []
    for (let i = at + 1; i < list.length; i++) {
      const m = list[i] as Record<string, any> | undefined
      if (m?.type === "user" || m?.type === "shell") break
      if (m?._oshUnloaded || m?.type !== "assistant") continue
      answers.push(m)
    }
    const first = answers.find((m) => m.metadata?.openshare?.req) ?? answers[0]
    return first && settled(first) ? first : undefined
  }
  return undefined
}

type Tab = "overview" | "prompt" | "tools"
type PromptView = "formatted" | "source"
const NOT_CAPTURED = "The request behind this turn was not captured. The plugin records it for turns that run while it is loaded."
const DROPPED = "This item was too large to share and was left out."

const fmtDate = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
const fmtSize = (text: string) => {
  const lines = text.split("\n").length
  return `${text.length.toLocaleString()} chars · ${lines.toLocaleString()} lines`
}
const fmtDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60_000) / 1000)}s`)
const fmtCount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : undefined)
const fmtCost = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? (value < 0.01 ? value.toFixed(5) : value.toFixed(3)) : undefined)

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

type DialogInfo = RequestInfo & { message?: Record<string, any> }

/** one host for every view; mounts inside the kit's DialogProvider and
 *  opens the dialog on the kit's dialog stack (the kit's `Dialog` renders
 *  kobalte's content, which only the stack provides a root for) */
export function TurnInfoHost(props: { data: ShareData | undefined }) {
  const dialog = useDialog()
  // bridge for the vendored prompt footer: the message whose request a
  // prompt's button opens. Reads the data prop, so a caller's memo tracks it.
  ;(globalThis as any).__oshTurnMessage = (sessionID: string, userMessageID: string) =>
    turnMessage(props.data, sessionID, userMessageID)
  createEffect(
    on(
      open,
      (req) => {
        const data = props.data
        if (!req || !data) return
        dialog.show(() => <TurnInfoDialog info={requestInfo(data, req)} />, undefined, "osh-turn-info")
      },
      { defer: true },
    ),
  )
  return <></>
}

function TurnInfoDialog(props: { info: DialogInfo }) {
  const fileComponent = useFileComponent()
  const [tab, setTab] = createSignal<Tab>("overview")
  const [view, setView] = createSignal<PromptView>("formatted")
  const [filter, setFilter] = createSignal("")
  const [schema, setSchema] = createSignal<string | undefined>(undefined)
  const [raw, setRaw] = createSignal(false)
  const message = () => props.info.message
  const model = () => message()?.model as { providerID?: string; id?: string; variant?: string } | undefined
  const rows = () => paramRows(props.info.stamp?.params)
  // an item the plugin dropped for size keeps its id and nothing else
  const promptText = () => (typeof props.info.prompt?.text === "string" ? (props.info.prompt!.text as string) : undefined)
  const promptDropped = () => !!props.info.prompt && promptText() === undefined
  const toolList = () => {
    const list = Array.isArray(props.info.tools?.tools) ? props.info.tools!.tools : []
    const q = filter().trim().toLowerCase()
    return q ? list.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : list
  }
  const toolsDropped = () => !!props.info.tools && !Array.isArray(props.info.tools?.tools)
  const rawTools = () => (Array.isArray(props.info.tools?.raw) ? JSON.stringify(props.info.tools!.raw, null, 2) : undefined)
  const toolsSource = () => {
    const item = props.info.tools
    if (!item) return undefined
    if (item.source === "registry") return "the model's tool registry (the outgoing request was not observed)"
    return `as posted${item.format && item.format !== "unknown" ? ` · ${item.format} format` : ""}`
  }
  const time = () => (message()?.time ?? {}) as { created?: number; completed?: number }
  const created = () => time().created
  const duration = () => {
    const c = time().completed
    return c !== undefined && created() !== undefined && c >= created()! ? c - created()! : undefined
  }
  const tokens = () => (message()?.tokens ?? {}) as Record<string, any>
  const cache = () => (tokens().cache ?? {}) as Record<string, unknown>
  const tabClass = (id: Tab, muted = false) =>
    `px-2.5 py-1 rounded-md text-12-regular cursor-pointer border-none ${tab() === id ? "bg-background-stronger text-text-strong" : muted ? "text-text-weaker hover:text-text-base bg-transparent" : "text-text-base bg-transparent hover:bg-background-stronger"}`
  const viewClass = (id: PromptView) =>
    `px-2 py-0.5 rounded text-12-regular cursor-pointer border-none ${view() === id ? "bg-background-stronger text-text-strong" : "text-text-weaker hover:text-text-base bg-transparent"}`
  const modelName = () => {
    const m = model()
    return m?.id ? `${m.providerID ? m.providerID + "/" : ""}${m.id}` : undefined
  }
  const title = () => modelName() ?? "Request info"
  return (
    <div data-component="osh-turn-info" data-tab={tab()} data-captured={props.info.stamp ? "true" : "false"}>
      <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),920px)] max-h-[calc(100vh_-_92px)]">
        <DialogHeader>
          <DialogTitle>
            <span class="flex items-baseline gap-3">
              <span>Request info</span>
              <span class="text-12-mono text-text-weaker font-normal">{title()}</span>
              <Show when={!props.info.stamp}>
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
              <Show when={modelName()}>
                <Row label="Model">{title()}</Row>
              </Show>
              <Show when={model()?.variant}>
                {(variant) => <Row label="Variant">{variant()}</Row>}
              </Show>
              <Show when={message()?.agent}>
                {(agent) => <Row label="Agent">{agent()}</Row>}
              </Show>
              <Show when={created()}>
                {(at) => <Row label="Created">{fmtDate(at())}</Row>}
              </Show>
              <Show when={duration()}>
                {(ms) => <Row label="Duration">{fmtDuration(ms())}</Row>}
              </Show>
              <Show when={fmtCount(tokens().input) || fmtCount(tokens().output) || fmtCount(tokens().reasoning)}>
                <Row label="Tokens">
                  {[
                    ["in", fmtCount(tokens().input)],
                    ["out", fmtCount(tokens().output)],
                    ["reasoning", fmtCount(tokens().reasoning)],
                    ["cache read", fmtCount(cache().read)],
                    ["cache write", fmtCount(cache().write)],
                  ]
                    .filter(([, value]) => value !== undefined)
                    .map(([key, value]) => `${key} ${value}`)
                    .join(" · ")}
                </Row>
              </Show>
              <Show when={fmtCost(message()?.cost)}>
                {(cost) => <Row label="Cost">${cost()}</Row>}
              </Show>
              <Show when={message()?.error}>
                {(error) => <Row label="Error">{error().message ?? error().type}</Row>}
              </Show>
              <Show when={props.info.stamp} fallback={<p class="text-13-regular text-text-weaker mt-3">{NOT_CAPTURED}</p>}>
                <Show when={props.info.prompt?.created && created()}>
                  {(_) => <Row label="Prompt saved">{fmtDate(props.info.prompt!.created!)}</Row>}
                </Show>
                <Show when={toolsSource()}>
                  {(source) => (
                    <Row label="Tools">
                      {toolsDropped() ? "tool set left out" : `${props.info.tools?.tools.length ?? 0} tools`}
                      <span class="text-text-weaker"> · {source()}</span>
                    </Row>
                  )}
                </Show>
                <h3 class="text-12-medium text-text-strong mt-4 mb-1">Parameters</h3>
                <Show when={rows().length} fallback={<p class="text-12-regular text-text-weaker">No parameters recorded.</p>}>
                  <For each={rows()}>{(row) => <Row label={row.key}>{row.value}</Row>}</For>
                </Show>
              </Show>
            </div>
          </Show>

          <Show when={tab() === "prompt"}>
            <Show when={promptText()} fallback={<p class="px-2 py-3 text-13-regular text-text-weaker">{promptDropped() ? DROPPED : NOT_CAPTURED}</p>}>
              {(text) => (
                <div class="px-2 py-3 flex flex-col gap-2">
                  <div class="flex items-center gap-2 text-12-regular text-text-weaker">
                    <Show when={props.info.prompt?.created} fallback={<span />}>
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
            <Show when={props.info.tools && !toolsDropped()} fallback={<p class="px-2 py-3 text-13-regular text-text-weaker">{toolsDropped() ? DROPPED : NOT_CAPTURED}</p>}>
              {(_) => (
                <div class="px-2 py-3 flex flex-col gap-2">
                  <div class="flex items-center gap-3 text-12-regular text-text-weaker">
                    <span data-slot="osh-tools-source">{props.info.tools!.tools.length} tools · {toolsSource()}</span>
                    <Show when={rawTools()}>
                      <button type="button" class="px-2 py-0.5 rounded-md cursor-pointer border border-border-weak-base bg-transparent text-text-base hover:bg-background-stronger" onClick={() => setRaw(!raw())} aria-expanded={raw()}>
                        As posted
                      </button>
                    </Show>
                    <Show when={props.info.tools!.created}>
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
