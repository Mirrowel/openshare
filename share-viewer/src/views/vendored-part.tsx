// The classic tool presentation, reusable by every view: renders a synced
// tool content block through the vendored v2 ToolDisplay (BasicTool rows,
// diff accordions, expandable outputs, the per-tool open rule).
import { ToolDisplay } from "@opencode/session-ui/tools/tool-renderer"
// our renderers override read/edit/write/patch/grep/glob/list/todowrite
// AFTER the kit registered its own (last registration wins)
import "../tool-overrides"
import { setSubagentData } from "../subagent-map"
import { DataProvider } from "@opencode/session-ui/context"
import { DialogProvider } from "@opencode/ui/context/dialog"
import { FileComponentProvider } from "@opencode/ui/context/file"
import { File } from "@opencode/session-ui/file"
import { sessionStatus, sessionStatusFor, type ShareData } from "../fold"
import { armToggleAnchor, settleToggleAnchor } from "../toggle-anchor"
import { claimDisclosure, disclosureOwned, dismissSearchKey, engineClicking, releaseDisclosure, searchKeyDismissed, searchOwnsDisclosure } from "../search-state"
import { createStore } from "solid-js/store"
import { createSignal } from "solid-js"
import type { OshSettings } from "../settings"
import type { ToolEntry } from "./session-data"
import { mediaProps } from "../media"

// the page's share data + subagent navigation, set by the view host
// (avoids plumbing it through every ordered-entry component). The nav
// bundle is what makes subagent rows clickable: the vendored renderer
// links through data.sessionHref and clicks through data.navigateToSession.
// The data is a SIGNAL: every fold replaces the document object, and a
// plain variable captured at mount froze each card's status at the first
// one it saw (a finished subagent stayed "running" forever)
export type VendoredNav = {
  sessionHref: (id: string, anchor?: string) => string | undefined
  navigateToSession: (id: string, anchor?: string) => void
}
const [currentData, setCurrentData] = createSignal<ShareData | undefined>()
let currentNav: VendoredNav | undefined
export function setVendoredData(d: ShareData | undefined, nav?: VendoredNav) {
  setCurrentData(d)
  if (nav) currentNav = nav
}

// per-entry open state for composed views. MUST be a reactive STORE, not a
// Map: Solid cannot track plain Map reads inside JSX, so onOpenChange(false)
// never re-rendered and rows could not be collapsed again, on every composed
// view after the controlled-open change.
const [partOpen, setPartOpen] = createStore<Record<string, boolean | undefined>>({})
armToggleAnchor()

export function VendoredPart(props: { entry: ToolEntry; settings: OshSettings; data?: ShareData }) {
  const data = () => props.data ?? currentData()
  const entryId = () => String((props.entry.part as any)?.id ?? props.entry.tool + ":" + ((props.entry.part as any)?.time?.created ?? "x"))
  // a live search PRE-OPENS its hits (open on first paint, never clicked
  // at arrival); a manual collapse during that search wins for that
  // search; then stored/engine-owned state, then auto-expand
  const open = () =>
    (searchKeyDismissed(entryId()) ? undefined : searchOwnsDisclosure(entryId()) ? true : undefined) ??
    partOpen[entryId()] ??
    (disclosureOwned(entryId()) ? true : undefined) ??
    (props.settings.autoExpand.includes(props.entry.tool) || undefined)
  return (
    <DataProvider
      {...mediaProps()}
      data={{
        session: (data()?.session ?? []) as any,
        session_status: Object.fromEntries((data()?.session ?? []).map((s) => [s.id, sessionStatusFor(data()?.status ?? "live", data()!, s.id)])),
        session_diff: (data()?.session_diff ?? {}) as any,
        provider: data()?.provider ?? { all: new Map(), default: {}, connected: [] },
      }}
      directory={(data()?.session.find((s: any) => s.id === props.entry.part?.sessionID) as any)?.directory}
      onSessionHref={currentNav?.sessionHref}
      onNavigateToSession={currentNav?.navigateToSession}
    >
        <FileComponentProvider component={File}>
          <DialogProvider>
            <ToolDisplay
              id={String(props.entry.part?.id ?? props.entry.tool)}
              tool={props.entry.tool}
              input={(props.entry.state?.input ?? {}) as Record<string, unknown>}
              metadata={(props.entry.state?.metadata ?? {}) as Record<string, unknown>}
              output={props.entry.output ?? ""}
              attachments={props.entry.state?.attachments}
              status={props.entry.status}
              // failed calls must read as failures in every view: ToolDisplay
              // swaps in the error card when status="error" AND error is set
              // (classic passes the same via currentToolError, or reader shows
              // failed reads as ordinary ones)
              error={
                props.entry.state?.status === "error"
                  ? typeof props.entry.state?.error === "string"
                    ? props.entry.state.error
                    : ((props.entry.state?.error as any)?.message ?? "Failed")
                  : undefined
              }
              // the per-tool natural-open rule + the toggle on top;
              // CONTROLLED open (module store) so remounts keep it and the
              // toggle anchors (close collapses toward the trigger)
              defaultOpen={props.settings.autoExpand.includes(props.entry.tool) || undefined}
              open={open()}
              onOpenChange={(next: boolean) => {
                const key = entryId()
                if (engineClicking()) {
                  claimDisclosure(key, next)
                  setPartOpen(key, next)
                  return
                }
                if (searchOwnsDisclosure(key)) {
                  dismissSearchKey(key, next)
                  return
                }
                if (!next) releaseDisclosure(key)
                setPartOpen(key, next)
                settleToggleAnchor()
              }}
            />
          </DialogProvider>
        </FileComponentProvider>
    </DataProvider>
  )
}
