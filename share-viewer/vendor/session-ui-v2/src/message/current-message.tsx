import type { SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageUser } from "@opencode/client/promise"
import { Match, Switch, type ComponentProps } from "solid-js"
import type { SessionUserActions, SessionUserAttachmentReference, SessionUserComment } from "../actions"
import { AssistantReasoningContent, AssistantTextContent, CurrentUserMessageDisplay } from "./message-content"
import {
  CurrentContextToolGroup,
  CurrentFileToolGroup,
  CurrentReadToolGroup,
  ToolDisplay,
} from "../tools/tool-renderer"
import { currentToolError, currentToolInput, currentToolMetadata, currentToolOutput } from "./current-tool-state"
import type { UserRun } from "../timeline/user-runs"
import type { TurnSources } from "../sources/sources"

export type { SessionUserActions, SessionUserAttachmentReference, SessionUserComment } from "../actions"

export { SessionShellMessage } from "../tools/tool-renderer"

export { currentContentDefaultOpen } from "./current-tool-state"

export function SessionUserMessage(props: {
  sessionID: string
  message: SessionMessageUser
  displayText?: string
  comments?: SessionUserComment[]
  references?: SessionUserAttachmentReference[]
  voice?: boolean
  historicalAgent: string
  historicalModel: SessionMessageAssistant["model"]
  actions?: SessionUserActions
  run?: UserRun
  fold?: boolean
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
}) {
  return (
    <CurrentUserMessageDisplay
      sessionID={props.sessionID}
      message={props.message}
      text={props.displayText ?? props.message.text}
      comments={props.comments}
      references={props.references}
      voice={props.voice}
      agent={props.historicalAgent}
      model={props.historicalModel}
      actions={props.actions}
      run={props.run}
      fold={props.fold}
      expanded={props.expanded}
      onExpandedChange={props.onExpandedChange}
    />
  )
}

// openshare fork: the context group's streaming rule (session-timeline-row.tsx)
// for a thought that is not grouped with tools: the message is an unfinished
// reply, the thought is its last content and unfinished itself, and the
// session works. Upstream passed `streaming={false}` here, so a lone thought
// never showed the live line under "Thinking". The session's state is asked
// through the viewer's bridge (share-viewer src/working-known.ts: the page
// shows one timeline at a time); where no bridge answers, the message alone
// decides
const oshThoughtStreaming = (message: SessionMessageAssistant, content: SessionMessageAssistant["content"][number]) =>
  message.time.completed === undefined &&
  !message.error &&
  !message.retry &&
  message.content.at(-1) === content &&
  content.type === "reasoning" &&
  content.time?.completed === undefined &&
  ((globalThis as { __oshSessionBusy?: () => boolean }).__oshSessionBusy?.() ?? true)
export function SessionAssistantContent(props: {
  message: SessionMessageAssistant
  content: SessionMessageAssistant["content"][number]
  contentID: string
  showAssistantCopyPartID?: string | null
  turnDurationMs?: number | null
  sources?: TurnSources
  onOpenSources?: () => void
  defaultOpen?: boolean
  reasoningDefaultOpen?: boolean
  toolOpen?: boolean
  onToolOpenChange?: (open: boolean) => void
  onContentRendered?: () => void
}) {
  return (
    <Switch>
      <Match when={props.content.type === "text" ? props.content : undefined}>
        {(content) => (
          <AssistantTextContent
            id={props.contentID}
            text={content().text}
            message={props.message}
            showCopy={props.showAssistantCopyPartID === props.contentID}
            turnDurationMs={props.turnDurationMs}
            sources={props.sources}
            onOpenSources={props.onOpenSources}
          />
        )}
      </Match>
      <Match when={props.content.type === "reasoning" ? props.content : undefined}>
        {(content) => (
          <AssistantReasoningContent
            id={props.contentID}
            content={content()}
            streaming={oshThoughtStreaming(props.message, content())}
            defaultOpen={props.reasoningDefaultOpen}
            open={props.toolOpen}
            onOpenChange={props.onToolOpenChange}
            onContentRendered={props.onContentRendered}
          />
        )}
      </Match>
      <Match when={props.content.type === "tool" ? props.content : undefined}>
        {(tool) => (
          <ToolDisplay
            id={props.contentID}
            tool={tool().name}
            input={currentToolInput(tool())}
            metadata={currentToolMetadata(tool())}
            output={currentToolOutput(tool())}
            status={tool().state.status}
            error={currentToolError(tool())}
            attachments={(tool().state as { attachments?: unknown }).attachments}
            defaultOpen={props.defaultOpen}
            open={props.toolOpen}
            onOpenChange={props.onToolOpenChange}
            deferContent
            virtualizeDiff={false}
            onContentRendered={props.onContentRendered}
          />
        )}
      </Match>
    </Switch>
  )
}

export function SessionContextToolGroup(props: ComponentProps<typeof CurrentContextToolGroup>) {
  return <CurrentContextToolGroup {...props} />
}

export function SessionReadToolGroup(props: ComponentProps<typeof CurrentReadToolGroup>) {
  return <CurrentReadToolGroup {...props} />
}

export function SessionFileToolGroup(props: {
  tools: SessionMessageAssistantTool[]
  fileOpen: (path: string) => boolean | undefined
  onFileOpenChange: (path: string, open: boolean) => void
  onSizeChange?: () => void
}) {
  return (
    <CurrentFileToolGroup
      tools={props.tools}
      fileOpen={props.fileOpen}
      onFileOpenChange={props.onFileOpenChange}
      onSizeChange={props.onSizeChange}
    />
  )
}
