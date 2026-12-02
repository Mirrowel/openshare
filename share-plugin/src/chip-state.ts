// State behind the TUI's share chip, shared by the v1 renderer (slot
// `sidebar_title`, sidebar.tsx) and the v2 one (slot `sidebar.footer`,
// sidebar-v2.tsx) so the two cannot drift in wording or in behavior.

import type { SessionInfo } from "./core.js"
import { bindingOf, bindingsOf, verifyShare } from "./share-flow.js"

/** Share liveness cache for the chip: a binding can claim "shared" long
 *  after the page died server-side (purge/TTL/delete with no event ever
 *  reaching this host). One credential-free probe per (session, server)
 *  per minute; the chip picks the verdict up on the next render. */
type GoneVerdict = { status: "live" | "gone" | "unknown"; at: number }
const GONE_TTL_MS = 60_000
const goneCache = new Map<string, GoneVerdict>()

export function goneVerdict(sid: string, server: string, shareId: string): GoneVerdict | undefined {
  const key = `${sid}|${server}`
  const cached = goneCache.get(key)
  if (cached && Date.now() - cached.at < GONE_TTL_MS) return cached
  void verifyShare(server, shareId).then((status) => {
    goneCache.set(key, { status, at: Date.now() })
  })
  return cached
}

export type ChipState = {
  /** undefined: the session is not shared (or archived) - no chip line */
  status: "live" | undefined
  /** some live-bound server's page died: the click opens the share manager
   * instead of copying a dead link */
  anyGone: boolean
  /** the chip's text after the dot glyph (each host's chip draws the dot) */
  label: string
  url?: string
}

export function chipState(info: SessionInfo | undefined, sid: string): ChipState {
  const binding = bindingOf(info)
  const live = bindingsOf(info).filter((b) => b.url && b.enabled !== false)
  if (info?.time?.archived || !binding?.url) return { status: undefined, anyGone: false, label: "", url: undefined }
  // gone detection: any live-bound server whose page died server-side
  const anyGone = live.filter((b) => b.id && b.server).some((b) => goneVerdict(sid, b.server, b.id)?.status === "gone")
  const multi = live.length > 1 ? `·${live.length} ` : ""
  const label = anyGone ? "re:share — gone (removed/expired) — click to fix" : `re:share ${multi}— click to copy link`
  return { status: "live", anyGone, label, url: binding.url }
}

/** Copy a share link for the user: the clipboard API first (a no-op
 *  resolve in the TUI runtime is possible), then ALWAYS OSC52 - the
 *  empirically working path. Resolves whether anything was attempted. */
export async function copyShareLink(url: string): Promise<boolean> {
  let copied = false
  try {
    const clip = (navigator as unknown as { clipboard?: { writeText?: (t: string) => Promise<void> } }).clipboard
    if (typeof clip?.writeText === "function") {
      await clip.writeText(url).then(
        () => {},
        () => {},
      )
      copied = true
    }
  } catch {}
  try {
    // OSC52 escape (most modern terminals, incl. Windows Terminal)
    process.stdout.write(`\x1b]52;c;${Buffer.from(url, "utf8").toString("base64")}\x07`)
    copied = true
  } catch {}
  return copied
}
