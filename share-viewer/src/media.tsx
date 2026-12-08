// Pictures and files a share carries by reference.
//
// A message too large for the item cap keeps `media:<sha256>` references in
// place of its payloads; the bytes live on the server (packed rows, fetched
// by hash) or, inside an offline snapshot, in the island's `attachments`
// block. Everything that turns a reference into a picture goes through here:
// the kit's DataProvider.readMedia seam, which its user-message renderer
// calls, and the viewer's own <img>s (tool results, the other views).
import { createEffect, createSignal, For, onCleanup, Show, type JSX } from "solid-js"

export const MEDIA_REF = "media:"
const HASH_RE = /^[0-9a-f]{64}$/
/** the hash a reference names, or undefined when `uri` is no reference */
export const mediaHash = (uri: unknown): string | undefined =>
  typeof uri === "string" && uri.startsWith(MEDIA_REF) && HASH_RE.test(uri.slice(MEDIA_REF.length)) ? uri.slice(MEDIA_REF.length) : undefined

/** every `media:` hash an item's JSON mentions */
export function mediaHashes(item: unknown): string[] {
  const out: string[] = []
  for (const m of JSON.stringify(item).matchAll(/media:([0-9a-f]{64})/g)) if (!out.includes(m[1])) out.push(m[1])
  return out
}

/** where a snapshot embedded its payloads: hash -> { mime, data } */
type Embedded = { attachments?: Record<string, { mime?: string; data?: string }> }
export const embeddedAttachments = (): Embedded["attachments"] => ((window as unknown as { __MIRROBOT_SNAPSHOT__?: Embedded }).__MIRROBOT_SNAPSHOT__)?.attachments

/** the URL a reference loads from: the snapshot's own bytes, or the share's */
export function attachmentUrl(hash: string): string | undefined {
  const local = embeddedAttachments()?.[hash]
  if (local) return `data:${local.mime || "application/octet-stream"};base64,${local.data}`
  const parts = location.pathname.split("/").filter(Boolean)
  const i = parts.indexOf("s")
  const share = i >= 0 ? parts[i + 1] : ""
  return share ? `/api/share/${share}/attachment/${hash}` : undefined
}

/** a picture already loaded, by hash: a remount shows it at once */
const loaded = new Map<string, string>()
const LOADED_MAX = 400

/** keep the loaded set bounded without pulling a picture out from under
 *  the page: an entry an <img> still shows moves to the back of the line */
const evictLoaded = () => {
  for (let round = 0; loaded.size >= LOADED_MAX && round < LOADED_MAX; round++) {
    const first = loaded.keys().next().value as string
    const url = loaded.get(first) as string
    const shown = Array.from(document.querySelectorAll("img[data-slot='osh-attachment-image'], img[data-slot='user-message-attachment-image'], img[data-slot='image-preview']")).some((img) => (img as HTMLImageElement).src === url)
    loaded.delete(first)
    if (shown) {
      loaded.set(first, url)
      continue
    }
    URL.revokeObjectURL(url)
    return
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** one load per hash: two parts showing the same reference share it */
const inflight = new Map<string, Promise<string | undefined>>()

async function fetchMedia(hash: string, url: string): Promise<string | undefined> {
  for (const wait of [0, 1000, 3000]) {
    if (wait) await sleep(wait)
    const res = await fetch(url, { credentials: "same-origin", signal: AbortSignal.timeout(30_000) })
    if (res.status === 404) continue
    if (!res.ok) return undefined
    const object = URL.createObjectURL(await res.blob())
    evictLoaded()
    loaded.set(hash, object)
    return object
  }
  return undefined
}

/**
 * Load one reference into a URL an <img> can show (an object URL, or a
 * data URL inside a snapshot). A payload can be asked for a moment before
 * its frame lands (attachments ride ahead of its message), so a 404
 * retries a bounded number of times; anything else fails at once. Answers
 * undefined for anything that is not a reference or cannot be loaded. The
 * load is shared by every part asking for the same reference at once.
 */
export async function loadMedia(uri: string, _signal?: AbortSignal): Promise<string | undefined> {
  const hash = mediaHash(uri)
  if (!hash) return undefined
  const hit = loaded.get(hash)
  if (hit) return hit
  const url = attachmentUrl(hash)
  if (!url) return undefined
  if (url.startsWith("data:")) {
    loaded.set(hash, url)
    return url
  }
  let work = inflight.get(hash)
  if (!work) inflight.set(hash, (work = fetchMedia(hash, url).finally(() => inflight.delete(hash))))
  return work
}

/** The media helpers a kit DataProvider takes (readMedia / peekMedia). */
export const mediaProps = () => ({
  readMedia: (uri: string, _mime: string, signal?: AbortSignal) => loadMedia(uri, signal),
  peekMedia: (uri: string) => loaded.get(mediaHash(uri) ?? ""),
})

/** An <img> for a prompt file or a tool attachment: inline (`data:`) shows
 *  at once, a reference loads, and one that never arrives says so instead
 *  of the browser's broken-picture icon. */
export function AttachmentImage(props: { file: { mime?: string; url?: string; uri?: string; data?: string; name?: string }; class?: string; onRendered?: () => void }): JSX.Element {
  const src = () => {
    const f = props.file
    const ref = mediaHash(f.uri ?? f.url)
    if (ref) return loaded.get(ref)
    if (typeof f.data === "string" && f.data.length > 32) return `data:${f.mime};base64,${f.data}`
    const url = f.url ?? f.uri
    return typeof url === "string" && url.startsWith("data:") ? url : undefined
  }
  const [url, setUrl] = createSignal<string | undefined>(src())
  const [failed, setFailed] = createSignal(false)
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  if (!url()) {
    void loadMedia(props.file.uri ?? props.file.url ?? "", controller.signal)
      .then((got) => {
        if (controller.signal.aborted) return
        if (got) setUrl(got)
        else setFailed(true)
      })
      .catch(() => {})
  }
  // a card that waits for its content to settle is told either way
  createEffect(() => {
    if (failed()) props.onRendered?.()
  })
  return (
    <Show when={!failed()} fallback={<span data-slot="osh-media-missing" title={props.file.name}>image not available</span>}>
      <Show when={url()} fallback={<span data-slot="osh-media-pending" title={props.file.name} />}>
        {(value) => <img data-slot="osh-attachment-image" class={props.class} src={value()} alt={props.file.name ?? ""} onLoad={() => props.onRendered?.()} />}
      </Show>
    </Show>
  )
}

/** whether an attachment is a picture the viewer can show (by what it
 *  says it is: a reference names no type of its own beyond the file's) */
export const isImageFile = (file: { mime?: string; url?: string; uri?: string }) => (file.mime ?? "").startsWith("image/") || /^data:image\//.test(file.url ?? file.uri ?? "")

/** a file a prompt carried, as the wire spells it */
export type PromptFile = { mime?: string; url?: string; uri?: string; data?: string; name?: string; mention?: boolean; omitted?: string; source?: { type?: string } }

/** the files of a prompt the viewer can show something for: a mention is
 *  text, and a link to a file on the sharer's machine is not content. A
 *  file whose payload did not make it into the share (`omitted`) stays, as
 *  a card by name */
export function attachedFiles(files: unknown): PromptFile[] | undefined {
  if (!Array.isArray(files)) return undefined
  const out = (files as PromptFile[]).filter(
    (f) =>
      f &&
      typeof f === "object" &&
      !f.mention &&
      (!!f.omitted || (typeof f.data === "string" && f.data.length > 32) || /^data:/.test(f.url ?? f.uri ?? "") || mediaHash(f.uri ?? f.url) !== undefined),
  )
  return out.length ? out : undefined
}

/** The pictures and files a prompt carried, under its text: thumbnails for
 *  pictures the viewer can show, a name chip for anything else. */
export function PromptFiles(props: { files?: PromptFile[] }): JSX.Element {
  return (
    <Show when={!!props.files?.length}>
      <div data-slot="osh-prompt-files">
        <For each={props.files}>
          {(file) => (
            <Show when={!file.omitted && isImageFile(file)} fallback={<span data-slot="osh-prompt-file" title={file.omitted ? "not included in this share" : undefined}>{file.name ?? "file"}</span>}>
              <AttachmentImage file={file} />
            </Show>
          )}
        </For>
      </div>
    </Show>
  )
}
