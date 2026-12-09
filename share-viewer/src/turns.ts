// Turn grouping: consecutive user messages with nothing between them are ONE
// turn (parallel prompts fired in a single run). The leader is the first
// prompt. Display stays per-message (every prompt renders its own bubble);
// only counting surfaces (nav lists, pill, focus mode, search jump lists)
// count groups, so a 3-prompt burst reads as turn 6, not turns 6-8.
// views/session-data.ts carries a parallel merge for paged sections - the
// same consecutive-user rule; keep the two in step.
import { sessionStatusFor, visibleMessages, type ShareData, type V2Message } from "./fold"

export type TurnGroup = {
  /** the first prompt of the burst; the group's identity for nav/active */
  leader: any
  /** every consecutive user message in the burst (leader first, >= 1) */
  prompts: any[]
  /** index of the leader inside the message list */
  startIdx: number
  /** exclusive end: the next group's startIdx, or messages.length */
  endIdx: number
}

export function buildTurns(messages: any[]): TurnGroup[] {
  const groups: TurnGroup[] = []
  let i = 0
  while (i < messages.length) {
    if (messages[i]?.type !== "user") {
      i++
      continue
    }
    const prompts = [messages[i]]
    let j = i + 1
    while (j < messages.length && messages[j]?.type === "user") {
      prompts.push(messages[j])
      j++
    }
    groups.push({ leader: messages[i], prompts, startIdx: i, endIdx: messages.length })
    i = j
  }
  for (let k = groups.length - 1; k > 0; k--) groups[k - 1].endIdx = groups[k].startIdx
  return groups
}

/** the leader of whichever group contains this prompt id (non-leader
 *  prompts of a burst resolve to their leader; unknown ids to undefined) */
export function leaderOf(groups: TurnGroup[], id: string | undefined): any | undefined {
  if (!id) return undefined
  for (const g of groups) {
    if (g.leader.id === id) return g.leader
    if (g.prompts.some((p) => p.id === id)) return g.leader
  }
  return undefined
}

/** the group whose leader has this id */
export function groupOfLeader(groups: TurnGroup[], id: string | undefined): TurnGroup | undefined {
  if (!id) return undefined
  return groups.find((g) => g.leader.id === id)
}

/** A prompt's first line as a nav label. An UNLOADED prompt (a paged
 *  share's index placeholder) carries the index's short excerpt on
 *  `_oshPreview` instead of a body: the nav titles it from that, while
 *  the transcript keeps skipping the placeholder. */
export function turnLabel(msg: any): string | undefined {
  if (!msg) return undefined
  const t = typeof msg.text === "string" && msg.text.trim() ? msg.text : typeof msg._oshPreview === "string" ? msg._oshPreview : ""
  return t.trim().split("\n")[0] || undefined
}

/** The last ASSISTANT message of a prompt's turn, read from a session's
 * index tuples (`[id, created, bytes, role, ...]`): the "bottom" landing
 * target. Only an assistant message is guaranteed to own rows of its own (a
 * system or compaction tuple at a turn's end is skipped); a turn with no
 * assistant reply has no end but its prompt: undefined. */
export function turnEndMessageID(index: ReadonlyArray<ReadonlyArray<unknown>>, promptID: string): string | undefined {
  const p = index.findIndex((t) => t[0] === promptID)
  if (p < 0) return undefined
  let end = index.length - 1
  for (let q = p + 1; q < index.length; q++) {
    if (index[q][3] === "user") {
      end = q - 1
      break
    }
  }
  for (let q = end; q > p; q--) if (index[q][3] === "assistant") return String(index[q][0])
  return undefined
}

/** What the footers of a turn need to know about its requests. */
export type TurnView = {
  /** ids of the turn's assistant messages that carry a request stamp, in order */
  requests: string[]
  /** the turn's first reply: what a dialog speaks for when nothing was captured */
  first?: string
  /** false only for the session's last turn while it runs */
  finished: boolean
  /** the turn's requests are unknown: a reply is not loaded yet (a page cut
   *  the turn) and no loaded reply was captured */
  pending: boolean
  /** changes when anything above does, so a memo can compare by it */
  key: string
}

type TurnIndex = { groups: TurnGroup[]; views: Map<string, TurnView | undefined>; place?: Map<string, number> }
// keyed on the fold, not the sorted list: a reverted session's visible list
// is a fresh slice on every read
const turnCache = new WeakMap<ShareData, Map<string, TurnIndex>>()

// one index per session per fold, so every footer of a session shares it until the data refolds
function turnIndex(data: ShareData, sid: string, list: V2Message[]): TurnIndex {
  let bySid = turnCache.get(data)
  if (!bySid) turnCache.set(data, (bySid = new Map()))
  let index = bySid.get(sid)
  if (!index) bySid.set(sid, (index = { groups: buildTurns(list), views: new Map() }))
  return index
}

/** message id -> the group whose turn holds it (a prompt's or a reply's) */
function placeOf(index: TurnIndex, list: V2Message[]): Map<string, number> {
  if (!index.place) {
    const place = new Map<string, number>()
    index.groups.forEach((group, g) => {
      for (let i = group.startIdx; i < group.endIdx; i++) {
        const type = (list[i] as any)?.type
        if (type === "user" || type === "assistant") place.set(list[i]!.id, g)
      }
    })
    index.place = place
  }
  return index.place
}

const closed = (m: any) => m?.time?.completed !== undefined || !!m?.error || !!m?.finish

function viewOf(data: ShareData, sid: string, list: V2Message[], groups: TurnGroup[], g: number): TurnView {
  const group = groups[g]!
  const replies: any[] = []
  let missing = 0
  for (let i = group.startIdx; i < group.endIdx; i++) {
    const m = list[i] as any
    if (m?.type !== "assistant") continue
    // an unloaded placeholder body is no evidence of anything
    if (m._oshUnloaded) missing++
    else replies.push(m)
  }
  // a later prompt ends its turn whatever its messages say; the last one
  // ends when the session is not busy or its last reply closed
  const running =
    g === groups.length - 1 && sessionStatusFor(data.status, data, sid).type !== "idle" && !(replies.length > 0 && closed(replies[replies.length - 1]))
  const requests = replies.filter((m) => !!m.metadata?.openshare?.req).map((m) => m.id as string)
  const first = replies[0]?.id as string | undefined
  // the loaded replies are what is known: a captured one speaks for the
  // turn; only a turn with a reply still missing and nothing captured says
  // nothing (an unloaded reply may have been the captured one)
  const pending = missing > 0 && requests.length === 0
  return { requests, first, finished: !running, pending, key: `${first ?? ""}|${requests.join(",")}|${!running}|${pending}` }
}

/** The turn a message belongs to: a prompt (any prompt of a run of
 *  consecutive ones) or one of the turn's replies. undefined for a message
 *  outside every turn or a session that is not loaded. */
export function turnOfMessage(data: ShareData, sessionID: string | undefined, messageID: string): TurnView | undefined {
  const sids = sessionID ? [sessionID] : Object.keys(data.message)
  for (const sid of sids) {
    if (sid === "constructor") continue
    const list = visibleMessages(data, sid)
    const index = turnIndex(data, sid, list)
    if (!index.views.has(messageID)) {
      const g = placeOf(index, list).get(messageID)
      index.views.set(messageID, g === undefined ? undefined : viewOf(data, sid, list, index.groups, g))
    }
    const view = index.views.get(messageID)
    if (view) return view
  }
  return undefined
}

/** The stamped replies of a message's turn, for the request-info dialog. */
export function turnRequestIDs(data: ShareData, sessionID: string | undefined, messageID: string): string[] {
  return turnOfMessage(data, sessionID, messageID)?.requests ?? []
}