// Turn grouping: consecutive user messages with nothing between them are ONE
// turn (parallel prompts fired in a single run). The leader is the first
// prompt. Display stays per-message (every prompt renders its own bubble);
// only counting surfaces (nav lists, pill, focus mode, search jump lists)
// count groups, so a 3-prompt burst reads as turn 6, not turns 6-8.
// views/session-data.ts carries a parallel merge for paged sections - the
// same consecutive-user rule; keep the two in step.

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