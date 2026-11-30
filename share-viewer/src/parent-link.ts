// Parent-turn resolution for subagent pages: which turn of the PARENT
// session spawned this child. The plugin stamps `metadata.sessionID` on
// task tool parts (authoritative), so the child page can find the parent's
// task call and return to EXACTLY that card - not the turn's prompt and
// not the session top. Client-side by construction (pushState +
// popstate), no page reload.
import { visibleMessages, type ShareData } from "./fold"

export type ParentTurn = {
  /** the parent's user message that started the turn */
  userID: string
  /** that prompt's first line (the link label) */
  label: string
  /** the parent session id */
  sessionID: string
  /** the assistant message carrying the task call (the jump target) */
  messageID?: string
  /** the task part's own id, as the timeline projection knows it */
  partID?: string
}

export function findParentTurn(data: ShareData, childSessionID: string, parentSessionID: string | undefined): ParentTurn | undefined {
  if (!parentSessionID) return undefined
  // 1. the child's own back-link stamps are authoritative AND available
  // cold: a child page has loaded its bodies but not the parent's, so
  // the parent scan below can only see whatever parent page happened to
  // be loaded (on a cold child deep-link, usually nothing). The stamped
  // parent message must still EXIST - loaded, or present in the parent's
  // index as a placeholder: a reverted-away call would otherwise yield a
  // hash no row can ever satisfy, with the fallback below never tried
  const childMsgs = visibleMessages(data, childSessionID)
  const parentKnown = new Set<string>((data.message[parentSessionID] ?? []).map((m: any) => m?.id).filter((id: any) => typeof id === "string"))
  for (const m of childMsgs as any[]) {
    if (m?.type !== "user") continue
    const meta = m.metadata
    if (
      typeof meta?.toolCallID === "string" &&
      typeof meta?.toolMessageID === "string" &&
      (meta.toolSessionID == null || meta.toolSessionID === parentSessionID) &&
      parentKnown.has(meta.toolMessageID)
    ) {
      return {
        // placeholder: parentHash prefers the part anchor, so the user
        // message id is never used when the stamp is present. The label
        // is generic on purpose: the stamp branch sees only the CHILD's
        // messages (the parent's bodies are not loaded cold), and the
        // child's own prompt text would mislabel the parent turn
        userID: typeof m.id === "string" ? m.id : "",
        label: "parent turn",
        sessionID: parentSessionID,
        messageID: meta.toolMessageID,
        partID: meta.toolCallID,
      }
    }
  }
  // 2. old shares (no stamps): scan the parent's loaded bodies for the
  // part whose child-session stamp names this child
  const msgs = visibleMessages(data, parentSessionID)
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i] as any
    if (m?.type !== "assistant") continue
    for (const c of m.content ?? []) {
      if (c?.type !== "tool") continue
      const meta = c.state?.metadata ?? (c as any).metadata
      if (meta?.sessionID === childSessionID || meta?.sessionId === childSessionID) {
        // walk back to the user message that opened this turn (the
        // fallback anchor and the link label)
        for (let j = i; j >= 0; j--) {
          const u = msgs[j] as any
          if (u?.type === "user") {
            return {
              userID: u.id,
              label: typeof u.text === "string" ? u.text.trim().split("\n")[0].slice(0, 60) : "parent turn",
              sessionID: parentSessionID,
              messageID: typeof m.id === "string" ? m.id : undefined,
              partID: typeof (c as any).id === "string" ? (c as any).id : typeof c.callID === "string" ? c.callID : undefined,
            }
          }
        }
      }
    }
  }
  // 3. the parent's INDEX names the spawning call: the tuple of a message
  // whose tool parts spawn children lists them as `[partID, childID]`. It
  // is the only link a child deleted on the client still has (its own
  // prompts are gone from the host, so the plugin cannot stamp them), and
  // it needs no loaded parent body - the index is there from the boot
  // frame. Placeholders only: a loaded parent body above gave its label
  for (const m of (data.message[parentSessionID] ?? []) as any[]) {
    if (!m?._oshUnloaded || !Array.isArray(m._oshTasks)) continue
    const hit = (m._oshTasks as Array<unknown>).find((t) => Array.isArray(t) && t[1] === childSessionID)
    if (hit) {
      return {
        userID: "",
        label: "parent turn",
        sessionID: parentSessionID,
        messageID: m.id,
        partID: String((hit as Array<unknown>)[0]),
      }
    }
  }
  return undefined
}

/** The back-navigation hash for a parent turn: the task call's row when
 * known (landing on the exact card that spawned the child), else the
 * turn's prompt (old shares without part identity). */
export const parentHash = (t: ParentTurn) =>
  t.messageID && t.partID ? `#p:${t.messageID}:${t.partID}` : `#${t.userID}`
