// Viewer-side tool renderers. Registered AFTER the vendored kit's module
// has run, so ToolRegistry.render(name) resolves to ours (last write wins).
//
// Why these exist: the v2 kit is built for the app, where a file read is
// served by the host API on demand. A share is a static snapshot, so the
// kit's `read` renders images only and text output never appears; its
// `edit`/`write` wrap the diff in an always-open shell with the file
// annotation inside, which put the header under the diff and made the
// collapsed state a full-width band.
//
// Shape follows the v1 viewer: one compact row (icon + label + path +
// change counts), collapsible, content below it, output in a
// preformatted surface block instead of markdown paragraphs.
import { createEffect, createMemo, createSignal, onCleanup, For, Show, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { BasicTool } from "@opencode/session-ui/basic-tool"
import { useData } from "@opencode/session-ui/context"
import { useFileComponent } from "@opencode/ui/context"
import { FileIcon } from "@opencode/ui/file-icon"
import { resolveFileDiff } from "@opencode/session-ui/session-diff"
import { ToolRegistry, type ToolProps } from "@opencode/session-ui/tools/tool-renderer"
import { mediaKindFromPath } from "@opencode/session-ui/pierre/media"
import { diffModeSignal, setDiffMode, overflowSignal, setOutputOverflow, fileOverflowSignal, setFileOverflow } from "./settings"
import { deepQueryAll, onDeepChange } from "./shadow-dom"
import { syncOutputCards } from "./output-resize"
import { AttachmentImage, mediaHash } from "./media"

/** Per-card overflow toggle: on the EXPANDED card body, never the collapsed
 *  trigger row. Wraps vs hidden-scrollbar scroll for long lines. FILE cards
 *  carry a tool prop and write their own tool's entry (read/write/edit can
 *  differ); other surfaces write the global. */
function OverflowToggle(props: { tool?: "read" | "write" | "edit" }) {
  const wrapping = () => (props.tool ? (fileOverflowSignal()[props.tool] ?? "wrap") === "wrap" : overflowSignal() === "wrap")
  return (
    <button
      type="button"
      data-slot="osh-overflow-toggle"
      title={wrapping() ? "wrap: on (click to scroll instead)" : "wrap: off (click to wrap instead)"}
      onClick={(e) => {
        e.stopPropagation()
        if (props.tool) setFileOverflow(props.tool, wrapping() ? "scroll" : "wrap")
        else setOutputOverflow(wrapping() ? "scroll" : "wrap")
      }}
    >
      {wrapping() ? "⏎" : "→"}
    </button>
  )
}

const str = (value: unknown) => (typeof value === "string" ? value : "")

/** whether a tool's text output is itself a picture's bytes (base64), by
 *  the signature those bytes start with: never a status line that merely
 *  sits on an image path */
function isImageBase64(text: string): boolean {
  if (text.length < 100 || !/^[A-Za-z0-9+/=\s]+$/.test(text)) return false
  let head = ""
  try {
    head = atob(text.slice(0, 24))
  } catch {
    return false
  }
  return head.startsWith("\x89PNG") || head.startsWith("\xff\xd8\xff") || head.startsWith("GIF8") || head.startsWith("RIFF") || /^(<\?xml|<svg|<!--)/.test(head)
}

/** Copy the tool's rendered output. Clipboard API first, then a transient
 *  textarea (the viewer is served over https, but local probes are http). */
function CopyButton(props: { text: string }) {
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => timer && clearTimeout(timer))
  const copy = async (e: MouseEvent) => {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(props.text)
    } catch {
      const area = document.createElement("textarea")
      area.value = props.text
      area.style.position = "fixed"
      area.style.opacity = "0"
      document.body.appendChild(area)
      area.select()
      try {
        document.execCommand("copy")
      } finally {
        area.remove()
      }
    }
    setCopied(true)
    timer && clearTimeout(timer)
    timer = setTimeout(() => setCopied(false), 1200)
  }
  return (
    <button
      type="button"
      data-slot="osh-copy"
      title={copied() ? "copied" : "copy output"}
      onClick={copy}
    >
      {copied() ? "\u2713" : "\u2398"}
    </button>
  )
}
const basename = (path: string) => path.split(/[/\\]/).filter(Boolean).at(-1) ?? path
/** a display path: relativized against the session directory when under it,
 *  else the last two segments, so full absolute paths do not stretch rows even
 *  for same-folder searches. The session directory comes from the
 *  DataProvider (set by app.tsx from the session item). */
function displayPath(path: string): string {
  let directory: string | undefined
  try {
    directory = (useData() as any)?.directory
  } catch {
    directory = undefined
  }
  if (!path) return ""
  if (!directory || directory === "/" || directory === "\\") return path
  const sep = directory.includes("\\") ? "\\" : "/"
  const prefix = directory.endsWith(sep) ? directory : directory + sep
  if (path.startsWith(prefix)) return "." + sep + path.slice(directory.length)
  if (path === directory) return "."
  const segs = path.split(/[/\\]/).filter(Boolean)
  return segs.length > 2 ? "..." + sep + segs.slice(-2).join(sep) : path
}
const dirname = (path: string) => {
  const clean = path.split(/[/\\]/).filter(Boolean)
  return clean.slice(0, -1).join("/")
}
/** the header's directory display: session-relative inside the session
 * dir, last-two-segments outside, separators normalized to "/" */
function displayPathDir(path: string): string {
  let directory: string | undefined
  try {
    directory = (useData() as any)?.directory
  } catch {
    directory = undefined
  }
  const norm = (p: string) => p.replace(/\\/g, "/")
  const dir = dirname(path)
  if (!dir) return ""
  if (!directory || directory === "/" || directory === "\\") return norm(dir)
  // dirname() drops the leading slash; strip it from BOTH sides or the
  // prefix compare never matches an absolute session dir
  const strip = (p: string) => p.replace(/^\/+/, "")
  const base = strip(norm(directory).replace(/\/+$/, ""))
  const nd = strip(norm(dir))
  if (!base) return norm(dir)
  if (nd === base) return "."
  if (nd.startsWith(base + "/")) return nd.slice(base.length + 1)
  // full directory otherwise: the row ellipsizes only when it truly cannot
  // fit (no segment collapsing)
  return norm(dir)
}
const countLines = (text: string) => (text ? text.replace(/\n$/, "").split("\n").length : 0)

/** v1 read rows said which slice of the file they took ("from 284"). */
function readRange(props: ToolProps, lines: number): string {
  const input = props.input as any
  const offset = typeof input.offset === "number" ? input.offset : undefined
  const from = typeof offset === "number" ? offset + 1 : undefined
  return from ? `${lines} lines from ${from}` : `${lines} lines`
}

/** first line number for the read gutter (offset is 0-based) */
function readStart(props: ToolProps): number {
  const offset = (props.input as any).offset
  return typeof offset === "number" && offset >= 0 ? offset + 1 : 1
}

function counts(props: ToolProps) {
  const files = (props.metadata as any)?.files
  if (Array.isArray(files)) {
    const adds = files.reduce((n: number, f: any) => n + (Number(f?.additions) || 0), 0)
    const dels = files.reduce((n: number, f: any) => n + (Number(f?.deletions) || 0), 0)
    if (adds || dels) return { adds, dels }
  }
  return undefined
}

function ChangeCounts(props: { adds: number; dels: number }) {
  return (
    <span class="font-mono text-12-regular whitespace-nowrap">
      <span style={{ color: "var(--syntax-diff-add)" }}>+{props.adds}</span>{" "}
      <span style={{ color: "var(--syntax-diff-delete)" }}>−{props.dels}</span>
    </span>
  )
}



/** File-card sizing: one fixed card width for the whole file family — read,
 * write and unified edit all render at `--osh-card` (30rem); a split diff
 * renders at exactly 2x that, so the first column NEVER changes size when
 * toggling U/S and split only adds the second pane. Widths live in CSS
 * (app.css); JS keeps a single shared measurement of the transcript column
 * for the auto split decision and the "forced split but no room" indicator.
 * Fixed width by construction replaces the old per-card measurement
 * machinery (spring re-checks, per-card ResizeObservers, mono-char canvas
 * math), so the class of hug-poisons-measurement bugs (a 264px collapsed
 * scroller refusing the split forever) cannot exist. */
const CARD_W = 480 // px — mirrors --osh-card: 30rem in app.css
const splitFits = (colWidth: () => number) => colWidth() >= CARD_W * 2 + 24

/** effective diff layout: forced unified stays unified; forced split needs
 * the room (falls back unified with the starved indicator); auto splits
 * exactly when the column fits two cards side by side */
function effectiveDiffMode(colWidth: () => number): () => "split" | "unified" {
  return createMemo<"split" | "unified">(() => {
    const m = diffModeSignal()
    if (m === "unified") return "unified"
    return splitFits(colWidth) ? "split" : "unified"
  })
}

/** One header for every file tool: label, directory, filename, meta.
 * The directory is session-relative (like the v1 viewer): inside the
 * session dir it shows the sub-path only; the full path appears only
 * for files outside it. Live-caught: the raw absolute dirname stretched
 * rows even for same-folder files. */
function FileHeader(props: { label: string; path: string; meta?: JSX.Element }) {
  const dir = createMemo(() => {
    const shown = displayPathDir(props.path)
    return shown
  })
  return (
    <div data-slot="basic-tool-tool-info-structured">
      <div data-slot="basic-tool-tool-info-main">
        <span data-slot="basic-tool-tool-title">{props.label}</span>
        <Show when={dir()}>
          <span data-slot="osh-tool-dir">{dir()}/</span>
        </Show>
        <span data-slot="osh-tool-file">{basename(props.path)}</span>
        {props.meta}
      </div>
    </div>
  )
}

/** File-title layout: PATH FIRST by default (the directory reads before
 * the name, like a file listing; the dir truncates from its START when
 * long so the name always stays whole). Views that keep the name-first
 * arrangement (the conversation view, verbatim from its PR) flip
 * setFileTitlePathFirst(false). */
const [fileTitlePathFirst, setFileTitlePathFirst] = createSignal(true)
export { setFileTitlePathFirst }

/** The expanded body's title bar - icon-badge, file name, muted directory.
 * Duplicates the header row on purpose: when a long transcript scrolls the
 * row away, the card still says what you are reading. */
function FileTitle(props: { path: string }) {
  const name = basename(props.path)
  const dir = createMemo(() => displayPathDir(props.path))
  return (
    <div data-slot="osh-file-title" classList={{ "osh-title-path-first": fileTitlePathFirst() }}>
      <FileIcon node={{ path: props.path, type: "file" }} class="osh-file-icon size-4 shrink-0" />
      <Show when={fileTitlePathFirst() && dir()}>
        <span class="osh-file-dir osh-dir-full" title={dir()}>{dir()}</span>
        <span class="osh-file-sep">/</span>
      </Show>
      <span class="osh-file-name">{name}</span>
      <Show when={!fileTitlePathFirst() && dirname(props.path)}>
        <span class="osh-file-dir">{dirname(props.path).split("/").at(-1)}</span>
      </Show>
    </div>
  )
}

/** Failed tools must say why - several kit rows drop state.error. */
function errorText(props: ToolProps): string {
  const explicit = str((props as any).error)
  if (explicit) return explicit
  return props.status === "error" ? str(props.output) : ""
}

// ---------------------------------------------------------------------------
// FileCard: THE file surface for read/write/edit — one element, one
// highlighting engine (pierre worker pool through the kit File), per owner
// directive. read/write render text mode (read renumbers its gutter from
// the plugin-stamped metadata.lineStart); edit renders the HOST's native
// patch (real line numbers + context lines, exactly like opencode's own
// diff view), falling back to before/after reconstruction for old shares.
// ---------------------------------------------------------------------------

/** Renumber pierre's gutter so a read slice continues from the real file
 * line: pierre numbers from 1; gutter cells are
 * `div[data-column-number] > span[data-line-number-content]` (verified in
 * pierre's createGutterItem). Runs after every render pass (MutationObserver
 * on the wrapper) so virtualized re-renders stay correct. Text mode only -
 * diffs carry real numbers in their hunks already. */
function GutterOffset(props: { start: number; children: JSX.Element }) {
  let root: HTMLDivElement | undefined
  const renumber = () => {
    if (!root) return
    for (const cell of deepQueryAll(root, "[data-column-number]")) {
      const raw = cell.getAttribute("data-column-number")
      const n = raw == null ? NaN : Number(raw)
      if (!Number.isFinite(n)) continue
      // the offset renumbers from the REAL first line; at start 1 it also
      // undoes a stale number from a previous slice of the same file
      const idx = Number(cell.getAttribute("data-line-index") ?? "0")
      const next = (Number.isFinite(idx) ? idx : n - 1) + props.start
      if (next === n) continue
      cell.setAttribute("data-column-number", String(next))
      const text = deepQueryAll(cell, "[data-line-number-content]")[0]
      if (text) text.textContent = String(next)
    }
  }
  const attach = (el: HTMLDivElement) => {
    root = el
    onCleanup(onDeepChange(el, renumber))
  }
  return <div ref={attach}>{props.children}</div>
}

/** One cold-pool guard: pierre renders PLAIN text if the worker pool has not
 * finished booting when the card mounts, and never re-renders when it does.
 * After the first render settles, if the file has gutter cells but zero
 * colored token spans, remount the File ONCE - the pool is warm by then. */
function FileCard(props: {
  path?: string
  contents: string
  /** first REAL file line (reads sliced from an offset); 1 = whole file */
  lineStart?: number
  /** which file tool this card is - drives the PER-TOOL overflow setting */
  tool: "read" | "write"
  /** plugin-stamped language of the RETURNED RANGE (a read from inside an
   *  html file's script block is javascript, not html); overrides the
   *  name-derived language, which cannot know the snippet's context */
  lang?: string
  /** ready-made image payload (a v1 attachment data URL) - wins over the
   *  text contents, which for an image read is just a status line */
  mediaUrl?: string
  onRendered?: () => void
}) {
  const fileComponent = useFileComponent()
  const ov = () => fileOverflowSignal()[props.tool] ?? "wrap"
  // image/svg/audio payloads arrive base64-encoded from the host; the kit's
  // FileMedia turns the record into a data URL and paints the media itself
  // (the text viewer stays as the fallback). Without this, reading a PNG
  // renders a wall of base64.
  const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" }
  const media = () => {
    const kind = mediaKindFromPath(props.path)
    if (!kind || !props.path) return undefined
    // a ready-made image payload (a read result's attachment data URL) renders as-is
    if (props.mediaUrl && /^data:/.test(props.mediaUrl)) return { path: props.path, current: props.mediaUrl }
    // a payload that is already a data URL passes through as the value
    // itself (FileMedia accepts a plain string); raw base64 needs the
    // record form or the URL gets the prefix twice
    if (/^data:/.test(props.contents)) return { path: props.path, current: props.contents }
    // only text that IS a picture's bytes: a status line on an image path
    // ("Image read successfully") must never be painted as a picture
    if (!isImageBase64(props.contents)) return undefined
    const mime = MIME[props.path.split(".").pop()!.toLowerCase()]
    if (!mime) return undefined
    return { path: props.path, current: { content: props.contents, encoding: "base64", mimeType: mime } }
  }
  let inner: HTMLDivElement | undefined
  const [attempt, setAttempt] = createSignal(0)
  let retried = false
  const settle = () => {
    if (retried) return
    retried = true
    setTimeout(() => {
      const root = inner
      if (!root) return
      // pierre paints inside a shadow root: both counts must look deeper
      const cells = deepQueryAll(root, "[data-column-number]").length
      const tokens = deepQueryAll(root, "[data-line] span[style]").length
      if (cells > 0 && tokens === 0) setAttempt(1)
      // the cap is a LINE COUNT: size --osh-cap to the distance from the
      // first gutter row to the 21st, so exactly 20 numbered lines show even
      // when some of them wrap (a px guess lands at 18 because wrapped rows
      // consume gutter-less height)
      if (!document.documentElement.hasAttribute("data-osh-cap-set")) {
        const cells = deepQueryAll(root, "[data-column-number]")
        if (cells.length >= 21) {
          const tops = cells.slice(0, 21).map((el) => el.getBoundingClientRect().top)
          const h = tops[20] - tops[0] + (tops[1] - tops[0])
          if (h > 40) {
            document.documentElement.style.setProperty("--osh-cap", `${Math.round(h)}px`)
            document.documentElement.setAttribute("data-osh-cap-set", "")
          }
        }
      }
    }, 1200)
  }
  return (
    <FileBody title={props.path} tool={props.tool}>
      <div
        ref={(el) => {
          inner = el
          // chevrons/fade depend on the scroll geometry, but pierre lays out
          // inside a shadow root at its own pace and NO light-DOM mutation
          // fires when it finishes - re-check the card a few times after
          // mount so the arrow state settles without a reader scroll
          const timers = [400, 1200, 3000].map((ms) => window.setTimeout(() => syncOutputCards(), ms))
          onCleanup(() => timers.forEach((t) => clearTimeout(t)))
        }}
        style={{ display: "contents" }}
      >
        <GutterOffset start={props.lineStart ?? 1}>
          {/* keyed by attempt: Solid's Dynamic has NO remount API (a `key`
              prop is just passed through), so a distinct <Show keyed> branch
              is what actually re-creates the File when the cold-pool guard
              fires. */}
          <Show when={attempt() === 0} keyed>
            <Dynamic
              component={fileComponent as any}
              mode="text"
              file={{ name: props.path, contents: props.contents, lang: (props.lang || undefined) as any }}
              overflow={ov()}
              media={media() as any}
              onRendered={() => {
                settle()
                // pierre paints in a shadow root: the clipped/arrow pass
                // cannot rely on document mutations, so re-run it here
                syncOutputCards()
                props.onRendered?.()
              }}
            />
          </Show>
           <Show when={attempt() === 1} keyed>
             <Dynamic
               component={fileComponent as any}
               mode="text"
               file={{ name: props.path, contents: props.contents, lang: (props.lang || undefined) as any }}
               overflow={ov()}
               media={media() as any}
               onRendered={() => {
                 syncOutputCards()
                 props.onRendered?.()
               }}
             />
           </Show>
         </GutterOffset>
      </div>
    </FileBody>
  )
}

/** Shared body frame: tools indent under their trigger. The card controls
 *  (diff mode when present, overflow toggle always) stack on the title
 *  row's right edge. */
function FileBody(props: { title?: string; tool?: "read" | "write" | "edit"; controls?: JSX.Element; children: JSX.Element }) {
  return (
    <div data-component="osh-file-body" data-osh-out="file">
      <div class="osh-file-titlebar">
        <Show when={props.title}>
          <FileTitle path={props.title!} />
        </Show>
        <div class="osh-card-controls">
          {props.controls}
          <OverflowToggle tool={props.tool} />
        </div>
      </div>
      {/* capped scroll surface: chevrons mark clipped content instead
          of a scrollbar (a file body is read, not navigated) */}
      <div class="osh-file-scroll" data-osh-scroll>
        {props.children}
      </div>
      <span class="osh-file-arrow" data-osh-arrow="up" aria-hidden="true" />
      <span class="osh-file-arrow" data-osh-arrow="down" aria-hidden="true" />
      {/* same per-card drag the output surfaces have: temporary height,
          dblclick resets; chevrons keep marking anything still clipped */}
      <div class="osh-out-grip" data-osh-out-grip title="drag to resize - double-click resets" />
    </div>
  )
}
/** `read`: the file body in the unified FileCard. The plugin stamps
 * metadata.lineStart = offset+1 (authoritative); input.offset is the
 * old-share fallback. */
const ReadTool = (props: ToolProps) => {
  const path = createMemo(() => str((props.input as any).path) || str((props.input as any).filePath))
  const preview = createMemo(() => {
    const meta = (props.metadata as any) ?? {}
    return str(meta.preview) || str(props.output)
  })
  // a read of an IMAGE carries the file as an attachment: inline (a data
  // URL) or by reference (`media:<hash>`, a message too large for the item
  // cap); the text output is just "Image read successfully"
  const media = createMemo(() => {
    const list = ((props as any).attachments ?? []) as { mime?: string; url?: string; filename?: string; name?: string }[]
    return list.find((a) => typeof a?.url === "string" && (a.url.startsWith("data:image/") || mediaHash(a.url)))
  })
  const mediaUrl = createMemo(() => media()?.url)
  const failure = createMemo(() => errorText(props))
  const lines = createMemo(() => countLines(preview()))
  const lineStart = createMemo(() => {
    const stamped = Number((props.metadata as any)?.lineStart)
    if (Number.isFinite(stamped) && stamped > 1) return stamped
    return readStart(props)
  })
  // the plugin used to drop a read result's attachments: the card then
  // showed the status line as if it were the picture. Say what happened
  const missing = createMemo(() => !media() && mediaKindFromPath(path()) === "image" && !/^data:/.test(preview()) && !isImageBase64(preview()))
  return (
    <div data-component="osh-read-tool">
      <BasicTool
        {...props}
        icon="glasses"
        hasContent={!!preview() || !!failure() || !!mediaUrl()}
        defer
        pour={false}
        trigger={() => (
          <FileHeader
            label="Read"
            path={path()}
            meta={
              <Show when={lines() > 1}>
                <span data-slot="osh-tool-meta">{readRange(props, lines())}</span>
              </Show>
            }
          />
        )}
      >
        <Show
          when={!failure()}
          fallback={<pre class="osh-pre osh-pre-error">{failure()}</pre>}
        >
          <Show
            when={!mediaHash(mediaUrl())}
            fallback={
              <div data-slot="osh-read-media">
                <AttachmentImage file={{ mime: media()?.mime ?? "image/png", url: mediaUrl()!, name: media()?.filename ?? media()?.name ?? path() }} onRendered={() => props.onContentRendered?.()} />
              </div>
            }
          >
            <FileCard tool="read" path={path()} contents={preview()} lineStart={lineStart()} lang={str((props.metadata as any)?.language)} mediaUrl={mediaUrl()} onRendered={() => props.onContentRendered?.()} />
          </Show>
          <Show when={missing()}>
            <div data-slot="osh-media-missing-note">The image is not in this share: it was read before the plugin carried tool attachments.</div>
          </Show>
        </Show>
      </BasicTool>
    </div>
  )
}

/** Read output as a real code view: gutter numbers CONTINUE from the file
 * offset (v1 behaviour), horizontal scroll, no markdown mangling. */
/** `edit` / `patch`: header first (label, path, +added/-removed). Body is
 * the HOST's native unified patch when the share carries one (v1 metadata
 * .filediff.patch, v2 metadata.files[].patch) - pierre parses it and the
 * gutter shows REAL file line numbers plus the host's context lines
 * (createTwoFilesPatch default = 4 above/below each change, exactly like
 * opencode's own diff view). Old shares without a patch fall back to
 * before/after reconstruction (numbers from 1). */
const EditTool = (props: ToolProps) => {
  const fileComponent = useFileComponent()
  const path = createMemo(() => str((props.input as any).path) || str((props.input as any).filePath))
  const oldText = createMemo(() => str((props.input as any).oldString))
  const newText = createMemo(() => str((props.input as any).newString))
  const failure = createMemo(() => errorText(props))
  // the host's patch: v1 stamps metadata.filediff, v2 stamps metadata.files
  const rawPatch = createMemo(() => {
    const meta = (props.metadata as any) ?? {}
    const p1 = meta.filediff?.patch
    if (typeof p1 === "string" && p1) return p1
    const p2 = Array.isArray(meta.files) ? meta.files[0]?.patch : undefined
    return typeof p2 === "string" && p2 ? p2 : undefined
  })
  // v1 hosts emit node-diff's `Index:`-flavoured unified patch; the current
  // kit parser only accepts `diff --git` headers and renders nothing for the
  // Index form (every v1 share's edit cards go blank). Normalize: synthetic
  // git header, drop the Index/=== preamble lines. The header path comes from
  // the patch's own `--- a/` line when present, because the tool's filePath
  // can be absolute and `a//abs/path` is a malformed git header that parses
  // empty.
  const patch = createMemo(() => {
    const raw = rawPatch()
    if (raw == null) return undefined
    if (raw.startsWith("diff --git")) return raw
    const own = raw.match(/^--- "?a\/(.+?)"?(?:\t[\d.]+)?\r?$/m)?.[1]
    const f = (own ?? path() ?? "file").replace(/\\/g, "/").replace(/^\/+/, "")
    const body = raw
      .split("\n")
      .filter((l) => !(l.startsWith("Index:") || l.startsWith("===")))
      .join("\n")
    return `diff --git a/${f} b/${f}\n${body}`
  })
  const fileDiff = createMemo(() => {
    if (patch() == null) return undefined
    // the kit's own adapter: patch string -> parsed FileDiffMetadata (cached)
    const fd = (resolveFileDiff as any)({ file: path() ?? "file", patch: patch() })
    // the plugin stamps the language of the hunk's context (a mid-script
    // html hunk tokenizes as untyped soup under the html grammar); a diff
    // whose metadata carries the refined range language needs it forwarded,
    // the same way the read card forwards FileContents.lang
    const lang = (props.metadata as any)?.language
    if (fd && typeof lang === "string") (fd as any).lang = lang
    return fd
  })
  // fixed card widths: the split/unified decision rides this card's own
  // column measurement (per instance - see useColumnWidth)
  const [colW, setColW] = createSignal(0)
  const bindColumn = (el: HTMLDivElement) => {
    const host =
      el.closest<HTMLElement>("[data-osh-col]") ??
      el.closest<HTMLElement>("[data-transcript-content]") ??
      el.closest<HTMLElement>("main") ??
      el.parentElement ??
      el
    const ro = new ResizeObserver(() => setColW(host.clientWidth))
    ro.observe(host)
    setColW(host.clientWidth)
    onCleanup(() => ro.disconnect())
  }
  const effMode = effectiveDiffMode(colW)
  const starved = () => diffModeSignal() === "split" && !splitFits(colW)
  const stats = createMemo(() => {
    const known = counts(props)
    if (known) return known
    const before = oldText()
    const after = newText()
    const b = new Set(before.split("\n").map((l) => l.trim()))
    const a = new Set(after.split("\n").map((l) => l.trim()))
    let dels = 0
    let adds = 0
    for (const line of b) if (!a.has(line)) dels += 1
    for (const line of a) if (!b.has(line)) adds += 1
    return { adds, dels }
  })
  return (
    <div data-component="osh-edit-tool" data-osh-split={effMode() === "split" ? "on" : "off"} ref={bindColumn}>
      <BasicTool
        {...props}
        icon="code-lines"
        hasContent={!!path() || !!failure()}
        defer
        pour={false}
        trigger={() => (
          <FileHeader
            label={props.tool === "patch" ? "Patch" : "Edit"}
            path={path()}
            meta={
              <Show when={stats().adds || stats().dels}>
                <ChangeCounts adds={stats().adds} dels={stats().dels} />
              </Show>
            }
          />
        )}
      >
        <Show
          when={!failure()}
          fallback={<pre class="osh-pre osh-pre-error">{failure()}</pre>}
        >
          <FileBody
            title={path()}
            tool="edit"
            controls={
              /* per-card diff mode toggle (writes the global setting);
                 right edge of the card, directly above the wrap/scroll
                 selector */
              <div data-slot="osh-diff-mode" role="group" aria-label="diff layout">
                <button
                  type="button"
                  class="osh-dm-btn"
                  classList={{ "osh-dm-on": diffModeSignal() === "unified" }}
                  title="Unified (forced)"
                  onclick={(e) => { e.stopPropagation(); setDiffMode("unified") }}
                >U</button>
                <button
                  type="button"
                  class="osh-dm-btn"
                  classList={{ "osh-dm-on": diffModeSignal() === "auto" }}
                  title="Auto (split when it fits)"
                  onclick={(e) => { e.stopPropagation(); setDiffMode("auto") }}
                >A</button>
                <button
                  type="button"
                  class="osh-dm-btn"
                  classList={{ "osh-dm-on": diffModeSignal() === "split", "osh-dm-starved": starved() }}
                  title={starved() ? "Split — not enough width here; showing unified" : "Split (forced, needs width)"}
                  onclick={(e) => { e.stopPropagation(); setDiffMode("split") }}
                >S</button>
              </div>
            }
          >
            <div data-component="edit-content">
              {/* keyed branch pair: Solid's Dynamic has NO remount API (a
                  `key` prop is just passed through and does nothing: the first card
                  of a batch rendered split and the rest stayed unified
                  forever). Distinct <Show keyed> branches actually re-create
                  the File when the mode flips. */}
              <Show when={effMode() === "split"} keyed>
                <Dynamic
                  component={fileComponent as any}
                  mode="diff"
                  virtualize={false}
                  diffStyle="split"
                  overflow={fileOverflowSignal().edit ?? "wrap"}
                  {...(fileDiff()
                    ? { fileDiff: fileDiff() }
                    : { before: { name: path(), contents: oldText() }, after: { name: path(), contents: newText() } })}
                  onRendered={() => props.onContentRendered?.()}
                />
              </Show>
              <Show when={effMode() === "unified"} keyed>
                <Dynamic
                  component={fileComponent as any}
                  mode="diff"
                  virtualize={false}
                  diffStyle="unified"
                  overflow={fileOverflowSignal().edit ?? "wrap"}
                  {...(fileDiff()
                    ? { fileDiff: fileDiff() }
                    : { before: { name: path(), contents: oldText() }, after: { name: path(), contents: newText() } })}
                  onRendered={() => props.onContentRendered?.()}
                />
              </Show>
            </div>
          </FileBody>
        </Show>
      </BasicTool>
    </div>
  )
}

/** `write`: same card as read/edit, body is the written file. */
const WriteTool = (props: ToolProps) => {
  const path = createMemo(() => str((props.input as any).path) || str((props.input as any).filePath))
  const content = createMemo(() => str((props.input as any).content))
  const failure = createMemo(() => errorText(props))
  const lines = createMemo(() => countLines(content()))
  return (
    <div data-component="osh-write-tool">
      <BasicTool
        {...props}
        icon="code-lines"
        hasContent={!!path() && (!!content() || !!failure())}
        defer
        pour={false}
        trigger={() => (
          <FileHeader
            label="Write"
            path={path()}
            meta={<Show when={lines() > 0}><span data-slot="osh-tool-meta">{lines()} lines</span></Show>}
          />
        )}
      >
        <Show
          when={!failure()}
          fallback={<pre class="osh-pre osh-pre-error">{failure()}</pre>}
        >
          <FileCard tool="write" path={path()} contents={content()} onRendered={() => props.onContentRendered?.()} />
        </Show>
      </BasicTool>
    </div>
  )
}
/** Text-result tools: raw output in a preformatted surface, never markdown
 *  (markdown turns each result line into a paragraph, which is where the
 *  blank-line inflation comes from). Subtitle = the search path RELATIVIZED
 *  against the session directory, so a file in the same folder does not
 *  stretch the row with its full absolute path. */
const TextResultTool =
  (label: string, icon: string) => (props: ToolProps) => {
    const searchPath = createMemo(() => {
      const input = props.input as any
      return typeof input.path === "string" ? input.path : undefined
    })
    const args = createMemo(() => {
      const input = props.input as any
      if (typeof input.pattern === "string") return [input.pattern]
      if (typeof input.query === "string") return [input.query]
      return []
    })
    const count = createMemo(() => {
      const meta = (props.metadata as any) ?? {}
      const n = typeof meta.count === "number" ? meta.count : typeof meta.matches === "number" ? meta.matches : undefined
      return typeof n === "number" && n > 0 ? `${n} ${label === "Grep" ? "matches" : "results"}` : undefined
    })
    const body = createMemo(() =>
      str(props.output)
        .replace(/\r\n/g, "\n")
        // result groups arrived separated by blank lines; the rail already
        // provides the rhythm, so drop the doubling
        .replace(/\n{2,}/g, "\n"),
    )
    return (
      <BasicTool
        {...props}
        icon={icon}
        hasContent={!!body()}
        defer
        trigger={() => (
          <div data-slot="basic-tool-tool-info-structured">
            <div data-slot="basic-tool-tool-info-main">
              <span data-slot="basic-tool-tool-title">{label}</span>
              <Show when={searchPath()}>
                {(p) => <span data-slot="osh-tool-dir">{displayPath(p())}</span>}
              </Show>
              <For each={args()}>
                {(a) => <span data-slot="basic-tool-tool-arg">{a}</span>}
              </For>
            </div>
            <Show when={count()}>
              {(c) => <span data-slot="osh-tool-meta">{c()}</span>}
            </Show>
          </div>
        )}
      >
        <div class="osh-pre-wrap" data-osh-out="text">
          <pre data-component="osh-pre" class="osh-pre" data-osh-scroll>{body()}</pre>
          <div class="osh-out-grip" data-osh-out-grip title="drag to resize - double-click resets" />
          <CopyButton text={body()} />
          <OverflowToggle />
        </div>
      </BasicTool>
    )
  }

/** A tool argument rendered for reading: strings as-is, anything
 *  structured (arrays, objects) as indented JSON. */
const argText = (v: unknown): string => {
  if (typeof v === "string") return v
  if (v === undefined) return ""
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}
/** Inline args stay short: a value longer than this moves to the body. */
const INLINE_ARG_MAX = 48
const INLINE_ARGS_MAX = 3

/** Unknown tools (ctx_* helpers, MCP servers, anything the kit never
 *  registered): the kit's GenericTool prints the raw input and output with no
 *  card, no copy and no wrap control. Give them the same output surface as
 *  grep/glob/list so every result reads the same way. The trigger keeps
 *  only SHORT arguments inline; anything long or structured reads in the
 *  body as `key: value` lines above the output (the Shell treatment). */
const GenericOutputTool = (props: ToolProps) => {
  const input = createMemo<Record<string, unknown>>(() => (props.input as any) ?? {})
  const args = createMemo(() => Object.entries(input()).filter(([, v]) => !(typeof v === "string" && v === "") && v !== undefined).map(([k, v]) => ({ k, text: argText(v), inline: (typeof v === "string" || typeof v === "number" || typeof v === "boolean") && String(v).length <= INLINE_ARG_MAX })))
  const argsSummary = createMemo(() => {
    const inline = args().filter((a) => a.inline).slice(0, INLINE_ARGS_MAX)
    const rest = args().length - inline.length
    return [...inline.map((a) => `${a.k}=${a.text}`), ...(rest > 0 ? [`+${rest}`] : [])].join("  ")
  })
  const body = createMemo(() => {
    // the trigger shows the whole input only when every argument is short
    // and there are at most three; otherwise the body is the FULL input -
    // a short fourth argument must not vanish between the `+N` and a body
    // that listed only the long ones
    const list = args()
    const allInline = list.length <= INLINE_ARGS_MAX && list.every((a) => a.inline)
    const out = str(props.output).replace(/\r\n/g, "\n")
    const head = list.length && !allInline ? `${list.map((a) => `${a.k}: ${a.text}`).join("\n\n")}\n\n` : ""
    return head + out
  })
  const label = createMemo(() => String(props.tool ?? "tool").replace(/^osh_/, ""))
  return (
    <BasicTool
      {...props}
      icon="code-lines"
      hasContent={body().trim().length > 0}
      defer
      trigger={() => (
        <div data-slot="basic-tool-tool-info-structured">
          <div data-slot="basic-tool-tool-info-main">
            <span data-slot="basic-tool-tool-title">{label()}</span>
            <Show when={argsSummary()}>
              {(a) => <span data-slot="basic-tool-tool-arg">{a()}</span>}
            </Show>
          </div>
        </div>
      )}
    >
      <div class="osh-pre-wrap" data-osh-out="text">
        <pre data-component="osh-pre" class="osh-pre" data-osh-scroll>{body()}</pre>
        <div class="osh-out-grip" data-osh-out-grip title="drag to resize - double-click resets" />
        <CopyButton text={body()} />
        <OverflowToggle />
      </div>
    </BasicTool>
  )
}

/** `todowrite`: the kit drops it entirely; v1 rendered a checklist. */
const TodoTool = (props: ToolProps) => {
  const todos = createMemo(() => {
    const raw = (props.input as any).todos
    return Array.isArray(raw) ? raw : []
  })
  return (
    <BasicTool
      {...props}
      icon="bullet-list"
      hasContent={todos().length > 0}
      defer
      trigger={() => (
          <div data-slot="basic-tool-tool-info-structured">
            <div data-slot="basic-tool-tool-info-main">
              <span data-slot="basic-tool-tool-title">Todos</span>
              <span data-slot="osh-tool-meta">
                {todos().filter((t: any) => t?.status === "completed").length}/{todos().length} done
              </span>
            </div>
          </div>
        )}
    >
      <div class="flex flex-col gap-1 py-1">
        {todos().map((todo: any) => (
          <div class="flex items-start gap-2 text-13-regular">
            <span class="w-4 shrink-0 text-center font-mono" style={{ color: "var(--text-weaker)" }}>
              {todo?.status === "completed" ? "x" : todo?.status === "in_progress" ? ">" : "-"}
            </span>
            <span class={todo?.status === "completed" ? "line-through opacity-60" : ""}>{str(todo?.content)}</span>
          </div>
        ))}
      </div>
    </BasicTool>
  )
}

ToolRegistry.register({ name: "read", render: ReadTool })
ToolRegistry.register({ name: "edit", render: EditTool })
ToolRegistry.register({ name: "write", render: WriteTool })
ToolRegistry.register({ name: "patch", render: EditTool })
ToolRegistry.register({ name: "grep", render: TextResultTool("Grep", "magnifying-glass") })
ToolRegistry.register({ name: "glob", render: TextResultTool("Glob", "magnifying-glass-menu") })
ToolRegistry.register({ name: "list", render: TextResultTool("List", "bullet-list") })
ToolRegistry.register({ name: "todowrite", render: TodoTool })
ToolRegistry.register({ name: "*", render: GenericOutputTool })
// subagent/task stay on the KIT renderer (card, expand, click-through to the
// child session) - only its LABEL is forked to the real agent name; the map
// it reads lives in subagent-map.ts (globalThis.__oshAgents)
