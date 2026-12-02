// Turn info: the request behind a turn - its model and parameters, the
// system prompt it ran with and the tools it carried. Everything comes from
// the plugin's request capture: `system_prompt` / `tools` items per session
// and each assistant message's `metadata.openshare.req` stamp naming them.
// Turn footer (classic, conversation) and the skins' meta line both open the
// same host dialog; the host resolves the stamp against the fold.
import { createEffect, createSignal, on, For, Show, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Tooltip } from "@opencode/ui/tooltip"
import { useFileComponent } from "@opencode/ui/context/file"
import type { RequestInfo, ShareData } from "./fold"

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
 *  no stamp (it ran before request capture) yields an empty info. */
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

type Tab = "overview" | "prompt" | "tools"
const NOT_CAPTURED = "This turn ran before request capture was available. Turns after the next prompt record their request."

const fmtDate = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
const fmtSize = (text: string) => {
  const lines = text.split("\n").length
  return `${text.length.toLocaleString()} chars · ${lines.toLocaleString()} lines`
}

/** generation parameters as display rows: the common ones by name, every
 *  provider option (the `options` object) by its own key */
function paramRows(params: Record<string, unknown> | undefined): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  const show = (key: string, value: unknown) => {
    if (value === undefined || value === null) return
    out.push({ key, value: typeof value === "object" ? JSON.stringify(value) : String(value) })
  }
  for (const key of ["temperature", "topP", "topK", "maxOutputTokens", "maxTokens"]) show(key, params?.[key])
  const options = params?.options
  if (options && typeof options === "object") {
    for (const [key, value] of Object.entries(options as Record<string, unknown>)) show(key, value)
  }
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
  const [filter, setFilter] = createSignal("")
  const [schema, setSchema] = createSignal<string | undefined>(undefined)
  const message = () => props.info.message
  const model = () => message()?.model as { providerID?: string; id?: string; variant?: string } | undefined
  const rows = () => paramRows(props.info.stamp?.params)
  const tools = () => {
    const q = filter().trim().toLowerCase()
    const list = props.info.tools?.tools ?? []
    return q ? list.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)) : list
  }
  const tabClass = (id: Tab, muted = false) =>
    `px-2.5 py-1 rounded-md text-12-regular cursor-pointer border-none ${tab() === id ? "bg-background-stronger text-text-strong" : muted ? "text-text-weaker hover:text-text-base bg-transparent" : "text-text-base bg-transparent hover:bg-background-stronger"}`
  const title = () => {
    const m = model()
    return m?.id ? `${m.providerID ? m.providerID + "/" : ""}${m.id}` : "Request info"
  }
  return (
    <div data-component="osh-turn-info" data-tab={tab()}>
      <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),920px)] max-h-[calc(100vh_-_92px)]">
        <DialogHeader>
          <DialogTitle>
            <span class="flex items-baseline gap-3">
              <span>Request info</span>
              <span class="text-12-mono text-text-weaker font-normal">{title()}</span>
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogBody class="min-h-0 flex-none overflow-y-auto">
          <div class="flex items-center gap-1 px-2 pt-1 pb-3 border-b border-border-weak-base">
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
              <Show when={props.info.stamp} fallback={<p class="text-13-regular text-text-weaker">{NOT_CAPTURED}</p>}>
                <Row label="Model">{title()}</Row>
                <Show when={model()?.variant}>
                  {(variant) => <Row label="Variant">{variant()}</Row>}
                </Show>
                <Show when={message()?.agent}>
                  {(agent) => <Row label="Agent">{agent()}</Row>}
                </Show>
                <Show when={props.info.prompt?.created}>
                  {(created) => <Row label="Prompt saved">{fmtDate(created())}</Row>}
                </Show>
                <Show when={props.info.tools?.source === "registry"}>
                  <Row label="Tools">
                    <span class="text-text-weaker">the model's tool registry (v1 hosts do not expose the per-request list)</span>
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
            <Show when={props.info.prompt} fallback={<p class="px-2 py-3 text-13-regular text-text-weaker">{NOT_CAPTURED}</p>}>
              {(prompt) => (
                <div class="px-2 py-3 flex flex-col gap-2">
                  <div class="flex items-center gap-2 text-12-regular text-text-weaker">
                    <span>{fmtDate(prompt().created ?? 0)}</span>
                    <span>·</span>
                    <span>{fmtSize(prompt().text)}</span>
                    <CopyButton text={prompt().text} label="Copy system prompt" />
                  </div>
                  <div class="osh-turn-info-text rounded-md border border-border-weak-base">
                    <Dynamic component={fileComponent} mode="text" file={{ name: "system-prompt.txt", contents: prompt().text }} overflow="wrap" />
                  </div>
                </div>
              )}
            </Show>
          </Show>

          <Show when={tab() === "tools"}>
            <Show when={props.info.tools} fallback={<p class="px-2 py-3 text-13-regular text-text-weaker">{NOT_CAPTURED}</p>}>
              {(toolsItem) => (
                <div class="px-2 py-3 flex flex-col gap-2">
                  <div class="flex items-center gap-3 text-12-regular text-text-weaker">
                    <span>{toolsItem().tools.length} tools</span>
                    <Show when={toolsItem().created}>
                      {(created) => <span>saved {fmtDate(created())}</span>}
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
                  <ul class="flex flex-col rounded-md border border-border-weak-base divide-y divide-border-weak-base">
                    <For each={tools()} fallback={<li class="px-3 py-2 text-12-regular text-text-weaker">No tool matches.</li>}>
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
                            <Show when={tool.description}>
                              <div class="text-12-regular text-text-weaker line-clamp-2 pl-5">{tool.description}</div>
                            </Show>
                          </button>
                          <Show when={schema() === tool.name}>
                            <div class="px-3 pb-3 pl-8 osh-turn-info-text">
                              <Dynamic
                                component={fileComponent}
                                mode="text"
                                file={{ name: "schema.json", contents: JSON.stringify(tool.input, null, 2) }}
                                overflow="wrap"
                              />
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
