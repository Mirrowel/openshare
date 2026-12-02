// Per-prompt presentation line, classic-style: "Build · glm-5.3 · 10:17 PM"
import { Show } from "solid-js"
import { Icon } from "@opencode/ui/icon"
import type { ShareData } from "../fold"
import { openTurnInfo } from "../turn-info"
import { sessionModelLabel, type SessionSection } from "./session-data"

export function MetaLine(props: { section: SessionSection; data: ShareData; class?: string }) {
  const modelShort = () => {
    const m = props.section.model
    if (m?.id) return m.id
    const full = sessionModelLabel(props.data, (props.section as any).id)
    return full.includes("/") ? full.split("/").slice(1).join("/") : full
  }
  const time = () =>
    props.section.at
      ? new Date(props.section.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
      : undefined
  return (
    <Show when={props.section.mode || modelShort() || time() || props.section.request}>
      <div class={props.class ?? "text-12-mono text-text-weaker"}>
        {props.section.mode}
        {props.section.mode && (modelShort() || time()) ? " · " : ""}
        {modelShort()}
        {modelShort() && time() ? " · " : ""}
        {time()}
        <Show when={props.section.request && props.section.assistantMessageID}>
          <button
            type="button"
            class="osh-meta-info ml-1 align-middle p-0 border-none bg-transparent text-text-weaker hover:text-text-base cursor-pointer"
            aria-label="Request info"
            title="Request info"
            onClick={() => openTurnInfo({ messageID: props.section.assistantMessageID! })}
          >
            <Icon name="info" size="small" />
          </button>
        </Show>
      </div>
    </Show>
  )
}
