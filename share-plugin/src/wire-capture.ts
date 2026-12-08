// Observes the model requests a v1 host posts, without changing them.
//
// The host builds each provider request as a JSON string and posts it
// through the global fetch (provider/provider.ts: `customFetch ?? fetch`).
// A plugin loads into the same process, so one wrapper around that global
// sees every request. A request the engine wants to know about is marked
// with a private header the parameters hooks add; the wrapper reads the
// marker, removes the header so it never reaches the provider, and hands
// the body to the engine. Anything unmarked is passed through untouched.

/** the marker the chat.headers hook puts on a captured request */
export const WIRE_HEADER = "x-openshare-request"

export type WireSink = (marker: string, body: string) => void

const WRAPPED = Symbol.for("openshare.wire-fetch")
/** the engines of this process: plugin modules load once per host process
 *  and a host may run several engines (one per project), so every engine
 *  registers its own receiver and ignores markers that are not its own */
const sinks = new Set<WireSink>()

/** Register a receiver of marked request bodies; the returned function
 *  takes it back off (an engine disposing). `undefined` detaches every
 *  receiver. */
export function onWireRequest(next: WireSink | undefined): () => void {
  if (!next) {
    sinks.clear()
    return () => {}
  }
  sinks.add(next)
  return () => {
    sinks.delete(next)
  }
}

/** the headers with the marker taken out, whichever way they are spelled */
function unmark(headers: unknown): { marker: string; headers: unknown } | undefined {
  if (headers instanceof Headers) {
    const marker = headers.get(WIRE_HEADER)
    if (!marker) return undefined
    const copy = new Headers(headers)
    copy.delete(WIRE_HEADER)
    return { marker, headers: copy }
  }
  if (Array.isArray(headers)) {
    const kept: Array<[string, string]> = []
    let marker: string | undefined
    for (const entry of headers as Array<[string, string]>) {
      if (typeof entry?.[0] === "string" && entry[0].toLowerCase() === WIRE_HEADER) marker = String(entry[1])
      else kept.push(entry)
    }
    return marker ? { marker, headers: kept } : undefined
  }
  if (headers && typeof headers === "object") {
    const copy: Record<string, string> = {}
    let marker: string | undefined
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === WIRE_HEADER) marker = String(value)
      else copy[key] = String(value)
    }
    return marker ? { marker, headers: copy } : undefined
  }
  return undefined
}

/** A marked request: the marker, and the options to send on with the
 *  header removed. `marker` is left out for a request whose body cannot
 *  be read here (a `Request` object carries its own): its header is still
 *  removed. */
type Marked = { marker?: string; init: Record<string, unknown> }

function takeMarker(input: unknown, init: unknown): Marked | undefined {
  const opts = (init ?? {}) as { headers?: unknown }
  const found = unmark(opts.headers)
  if (!found) return undefined
  // a Request's own headers are the host's business: nothing of ours was
  // ever put there, and its body is not ours to read
  if (input instanceof Request) return { init: { ...opts, headers: found.headers } }
  return { marker: found.marker, init: { ...opts, headers: found.headers } }
}

/**
 * Wrap `globalThis.fetch` once per process. Idempotent; safe to call from
 * every engine.
 */
export function installWireCapture(): void {
  const original = globalThis.fetch as unknown as Record<PropertyKey, unknown> | undefined
  if (typeof original !== "function" || (original as Record<symbol, unknown>)[WRAPPED]) return
  const inner = original as typeof fetch
  const wrapped: typeof fetch = async function (input: RequestInfo | URL, init?: RequestInit) {
    let marked: Marked | undefined
    try {
      marked = takeMarker(input, init)
    } catch {
      marked = undefined
    }
    const call = inner(input, (marked?.init ?? init) as RequestInit | undefined)
    const body = typeof init?.body === "string" ? init.body : undefined
    // the read happens off the request's own start: the body can be large
    const marker = marked?.marker
    if (marker && body !== undefined && sinks.size) {
      const text = body as string
      setTimeout(() => {
        for (const sink of sinks) sink(marker, text)
      }, 0)
    }
    return call
  }
  Object.defineProperty(wrapped, WRAPPED, { value: true })
  globalThis.fetch = wrapped
}
