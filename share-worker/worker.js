// openshare-worker — Open(code)Share: self-hosted session sharing for
// opencode ("re:share"). Event-driven over hibernating WebSockets.
//
// Protocol:
//   HTTP (fallback + curl/testing):
//     POST   /api/share            {sessionID, ttlHours? (legacy ttlDays), authLogin?, authPassword?}
//                                  Bearer CREATE_TOKEN -> {id, secret}
//     POST   /api/share/:id/sync   {secret, data, status?} -> {ok, rev, status}
//     GET    /api/share/:id/data   -> {data, status, rev}   (401 authRequired if gated)
//     POST   /api/share/:id/auth   {login, password} -> cookie token (rate-limited)
//     DELETE /api/share/:id        {secret}
//     GET    /branding             -> BRAND_* vars as JSON (viewer skin)
//   WebSocket (primary):
//     viewer:  GET /api/share/:id/ws — hibernating; auth cookie checked;
//              pushes {op:"frame", status, rev, items} after every sync
//     plugin:  GET /api/share/:id/ws?role=plugin[&token=<CREATE_TOKEN>] (or
//              {op:"auth", token} as the first frame) - one socket per
//              share, on the share's own object; the plugin mints the id
//              (32 hex) before connecting:
//              init create {sessionID, ttlHours? (legacy ttlDays), authLogin?, authPassword?}
//              init attach {id, secret, authLogin?, authPassword?}
//                 (attach with empty auth values REMOVES the read gate)
//              sync {items, status?} -> ack {rev}; delete
//
// Read auth (casual-eyes resistance): per-share PBKDF2-SHA256 hashes
// (10k iterations, per-share salt — free-tier CPU friendly; the hash
// never leaves the DO), session cookie tokens (7d, up to 5 devices),
// exponential lockout per IP (5 fails -> 1min doubling to 24h) and
// per-share total (20 fails -> 24h).
//
// Write auth (identity):
//   * user tokens "osk_…" — SHA-256-hashed in the AuthDO; every share
//     records its owner. Control ops accept the owner's valid token OR
//     the per-share secret while the owner is in good standing.
//   * enrollment: POST /api/enroll — public servers (AUTH_MODE=public)
//     issue tokens to anyone; private servers require an access code
//     ("osc_…") with an activation budget (1 for a personal invite,
//     -1 unlimited). Codes are minted by the admin.
//   * token lifecycle: POST /api/token/rotate, DELETE /api/token (self),
//     GET/PUT /api/me + /api/me/settings + /api/me/shares.
//   * per-token limits (enforced server-side at create): maxLiveShares,
//     maxTtlDays, dailyCreates (0 = unlimited).
//   * frozen user -> all their shares reject EVERY edit (even valid
//     secrets); viewing is unaffected until TTL. Admin unfreeze/reassign
//     is the rescue path. The root CREATE_TOKEN stays the forever-valid
//     admin bootstrap (admin = root only in this model).
//
// Viewer privacy: session items never leave with their `metadata` field
// (the plugin stores its share binding there — belt and suspenders).
//
// Resumability: every accepted sync bumps a monotonic rev; plugins ack
// and replay. TTL is per-share (capped at MAX_TTL_DAYS); the sweeper
// respects each share's own TTL.

const encoder = new TextEncoder()

// Neutral code defaults for every deployment. THIS deployment's skin lives
// in openshare.config.json (bundled at build); BRAND_* env vars override
// both — same ENV > file > defaults chain as the plugin config.
import defaultBrandingFile from "./openshare.config.json"
// written by `npm run deploy` (tools/write-version.mjs) from the release
// tags; the committed placeholder reads "dev" for local wrangler runs
import versionInfo from "./version.json"
const DEFAULT_BRANDING = {
  name: "",
  logoUrl: "",
  wordmarkUrl: "",
  linkUrl: "",
  accent: "",
  faviconUrl: "",
  backgroundUrl: "",
  description: "",
  ogTitle: "",
  ogImage: "",
  ...defaultBrandingFile,
}

// resolve the deployment branding with the same env > file priority as
// the /branding endpoint (used by the crawler og-injection)
function brandingField(env, field) {
  const envKey = "BRAND_" + field.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()
  return env[envKey] || DEFAULT_BRANDING[field] || ""
}

function htmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
}

function resolveBrandingObj(env) {
  const b = (field) => {
    const envKey = "BRAND_" + field.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()
    return env[envKey] || DEFAULT_BRANDING[field] || ""
  }
  return {
    name: b("name"),
    logoUrl: b("logoUrl"),
    wordmarkUrl: b("wordmarkUrl"),
    linkUrl: b("linkUrl"),
    accent: b("accent"),
    faviconUrl: b("faviconUrl"),
    backgroundUrl: b("backgroundUrl"),
    description: b("description"),
    ogTitle: b("ogTitle"),
    ogImage: b("ogImage"),
  }
}

/** Server-built snapshots are opt-in (SNAPSHOT_ENDPOINT=1): one subrequest
 *  per asset, far beyond the free plan's 50-per-invocation cap. */
function envSnapshots(env) {
  return String(env?.SNAPSHOT_ENDPOINT ?? "") === "1"
}
// GET /api/share/:id/snapshot - ONE self-contained HTML file: the viewer
// bundle and every chunk it can reach inlined (see tools/snapshot-builder.mjs), the
// share frozen as a JSON island. Opens offline in any browser; a
// point-in-time record that outlives the deployment. Read gate applies
// exactly as /data: a gated share demands a satisfied viewer session.
async function serveSnapshot(req, env, url, snap) {
  const r = await env.ASSETS.fetch(new Request(url.origin + "/index.html", { method: "GET" }))
  if (!r.ok) return new Response("viewer assets unavailable", { status: 502 })
  const readAsset = async (name) => {
    const a = await env.ASSETS.fetch(new Request(url.origin + "/assets/" + name))
    return a.ok ? await a.text() : null
  }
  const html = await buildSnapshotHtml({ html: await r.text(), island: snap.island, readAsset })
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  if (url.searchParams.has("download")) headers["content-disposition"] = `attachment; filename="openshare-${snap.id}.html"`
  return new Response(html, { status: 200, headers })
}

// index.html with og:/twitter: tags for link previews. /s/<id> pages get
// PER-SHARE tags (session title + stat line + the rendered card) for
// UNGATED shares; gated shares and the landing page stay generic — a
// preview must never leak what a gated share contains.
async function serveOgIndex(req, env, url) {
  const r = await env.ASSETS.fetch(new Request(url.origin + "/index.html", { method: "GET" }))
  if (!r.ok) return r
  const name = brandingField(env, "name") || "openshare"
  const desc = brandingField(env, "description") || "shared agent sessions, self-hosted"
  const accent = brandingField(env, "accent") || ""
  const image = brandingField(env, "ogImage") || brandingField(env, "logoUrl") || ""
  const title = brandingField(env, "ogTitle") || `${name} · Open(code)Share`
  const absImage = image && image.startsWith("/") ? url.origin + image : image

  let ogTitle = title
  let ogDesc = desc
  let ogImage = absImage
  let card = absImage ? "summary_large_image" : "summary"
  const sm = url.pathname.match(/^\/s\/([0-9a-f]{32})/)
  if (sm) {
    // per-share card: any failure keeps the deployment-generic tags
    try {
      const ogRes = await shareStub(env, sm[1]).fetch("https://do/og")
      if (ogRes.ok) {
        const meta = await ogRes.json()
        ogImage = `${url.origin}/api/share/${sm[1]}/og.png?v=${meta.rev ?? 0}`
        card = "summary_large_image"
        if (!meta.gated) {
          ogTitle = String(meta.title ?? "shared session").slice(0, 96)
          const s = meta.stats ?? {}
          const bits = []
          if (s.turns) bits.push(`${s.turns} turn${s.turns === 1 ? "" : "s"}`)
          if (s.tools) bits.push(`${s.tools} tool${s.tools === 1 ? "" : "s"}`)
          if (s.durationMs >= 60000) {
            const min = Math.round(s.durationMs / 60000)
            bits.push(min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${min % 60}m`)
          }
          if (s.model) bits.push(s.model)
          ogDesc = bits.join(" · ") || desc
        } else {
          ogDesc = "Private share — log in to view"
        }
      }
    } catch {}
  }
  const tags = [
    `<meta property="og:title" content="${htmlEscape(ogTitle)}">`,
    `<meta property="og:description" content="${htmlEscape(ogDesc)}">`,
    `<meta property="og:site_name" content="${htmlEscape(name)}">`,
    `<meta name="twitter:card" content="${card}">`,
    `<meta name="twitter:title" content="${htmlEscape(ogTitle)}">`,
    `<meta name="twitter:description" content="${htmlEscape(ogDesc)}">`,
  ]
  if (accent) tags.push(`<meta name="theme-color" content="${htmlEscape(accent)}">`)
  if (ogImage) {
    tags.splice(3, 0, `<meta property="og:image" content="${htmlEscape(ogImage)}">`)
    tags.push(`<meta name="twitter:image" content="${htmlEscape(ogImage)}">`)
  }
  const html = (await r.text()).replace(/<head>/i, "<head>\n    " + tags.join("\n    "))
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })
}

import { renderOgPng } from "./og/og-card.js"
import { buildSnapshotHtml } from "../tools/snapshot-builder.mjs"
import { LAYOUT, ROW_FORMAT, newLive, forkLive, applyMessages, sealIfNeeded, drainDeferred, convertRows, pruneSessions, takeBackSessions, sessionIndex, newIndexCache, bodiesFor, deltaSince, fullMessages, migrateLegacy, hashJson, countingIo, messageBytes as liveMessageBytes, BLOCK_BUDGET, newBudget, storeAttachments, gcAttachments, readAttachment, readAttix, referencedHashes, BadAttachment, storedBytes, ATT_SNAPSHOT_MAX_CHARS, ATT_HASH_RE, ATT_MAX_B64 } from "./store.mjs"
import { PAGE_ITEMS, PAGE_BYTES, INDEX_TUPLE_CAP, INDEX_SCHEMA, PRUNE_VERSION, indexKey, messageKey, indexApply, indexFromRows, indexFinish, pageBefore, pageAfter, pageKeys, indexOfMessage, pageBudget } from "../tools/share-index.mjs"
import { ROW_BUDGET_PER_DAY, REQ_BUDGET_PER_DAY, PACE_WINDOW_MS, PACE_RECENT_MS, ACTIVITY_TTL_MS, FAIR_RETRY_MS, governPace, paceAdvice, windowRate, restoreGovern, overFair, hintMsFor } from "../tools/pace.mjs"
import { fitItem } from "../tools/fit-item.mjs"
import { attachmentResponse, encodeBase64 } from "../tools/attachment-type.mjs"

/** The governor's tick: how often the sweeper re-counts the day's active
 * shares (one alarm row each) and how long a share trusts the count. */
const PACE_TICK_MS = 5 * 60_000
const PACE_ADVICE_TTL_MS = 2 * 60_000
const DAY_MS = 86_400_000

// OG card render cache: PNG bytes per share at its rev (bounded LRU-ish;
// the ?v=<rev> URL makes crawler caches self-busting anyway)
const ogPngCache = new Map()
const ogPngHeaders = (rev) => ({ "content-type": "image/png", "cache-control": `public, max-age=300`, "x-og-rev": rev })

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const path = url.pathname
    const json = (code, body, headers = {}) => new Response(JSON.stringify(body), {
      status: code,
      headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
    })

    try {
      // ---- link previews (branding v2) ----
      // /s/* and / reach the worker via run_worker_first; normal browsers
      // pass straight through to the static assets. Crawler user-agents
      // (Discord/Telegram/Slack/etc - they never run the SPA) get
      // index.html with og:/twitter: tags injected from the deployment
      // branding. og:title carries the DEPLOYMENT name, never the session
      // title - a link preview must not leak what a share contains.
      // version-comparison build (wiring, currently dormant): when a
      // second viewer build is deployed as dist/legacy.html (via
      // scripts/build-legacy.mjs in share-viewer), it is served verbatim
      // under /legacy and /compare (the page's own router finds the "s"
      // segment anywhere in the path, so /compare/s/<id> etc. work
      // untouched; in-app navigation drops the prefix). Without that
      // file the prefixes are gone: 404, no SPA fallback.
      const isComparePath = (p) => p === "/legacy" || p.startsWith("/legacy/") || p === "/compare" || p.startsWith("/compare/")
      if (req.method === "GET" && isComparePath(path)) {
        const legacyRes = await env.ASSETS.fetch(new Request(url.origin + "/legacy.html", { method: "GET" }))
        // assets' SPA fallback answers a missing HTML path with index.html
        // (200) and workerd surfaces no etag, so compare the BODIES: equal
        // text means no comparison build is deployed
        if (legacyRes.ok) {
          const legacyBody = await legacyRes.clone().text()
          const idxRes = await env.ASSETS.fetch(new Request(url.origin + "/index.html", { method: "GET" }))
          const idxBody = idxRes.ok ? await idxRes.text() : ""
          if (legacyBody !== idxBody) {
            return new Response(legacyBody, {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
            })
          }
        }
        return json(404, { error: "no comparison build deployed" })
      }

      // /s/<id>/snapshot - the human spelling of the download: same file,
      // attachment disposition (the menu links /api/...; this handles a
      // hand-typed URL)
      // OFF BY DEFAULT: building it here costs one subrequest per asset
      // (~1500), far past the free plan's 50-per-invocation cap, and needs
      // the assembly CPU. Deployments that want the server-side build set
      // SNAPSHOT_ENDPOINT=1; everyone else uses the viewer's download button
      // or tools/osh-snapshot.mjs, which fetch static assets (free).
      const pageSnapshot = envSnapshots(env) ? path.match(/^\/s\/([0-9a-f]+)\/snapshot\/?$/) : null
      // a disabled endpoint must SAY so: falling through reaches the SPA
      // fallback and answers 200 with the viewer instead of a 404
      if (req.method === "GET" && !envSnapshots(env) && /^\/s\/[0-9a-f]+\/snapshot\/?$/.test(path)) {
        return json(404, { error: "snapshots are disabled on this deployment (set SNAPSHOT_ENDPOINT=1)" })
      }
      if (req.method === "GET" && pageSnapshot) {
        const id = pageSnapshot[1]
        const token = bearer(req) || cookieToken(req, id)
        const doUrl = new URL("https://do/snapshot")
        doUrl.searchParams.set("token", token)
        const r = await shareStub(env, id).fetch(doUrl)
        if (!r.ok) return json(r.status, await r.json().catch(() => ({})))
        const downloadUrl = new URL(url.toString())
        downloadUrl.searchParams.set("download", "1")
        return await serveSnapshot(req, env, downloadUrl, { ...(await r.json()), id })
      }
      if (req.method === "GET" && (path === "/" || path === "/index.html" || path.startsWith("/s/"))) {
        const ua = (req.headers.get("user-agent") || "").toLowerCase()
        if (/(discordbot|discordapp|telegrambot|slackbot|slack-imgproxy|facebookexternalhit|facebookcatalog|whatsapp|twitterbot|x-bot|linkedinbot|pinterestbot|skypeuripreview|snapchat|bluefish|mattermost|gitter|flowdock)/.test(ua)) {
          return await serveOgIndex(req, env, url)
        }
        // HTML must never be cached: it names hashed chunks that the next
        // deploy deletes, and a stale index 404s every lazy import (the
        // assets binding answers missing paths with index.html, so the
        // failure looked like "chunk is html")
        const page = await env.ASSETS.fetch(req)
        const headers = new Headers(page.headers)
        headers.set("cache-control", "no-store")
        return new Response(page.body, { status: page.status, headers })
      }

      if (path === "/health")
        return json(200, { ok: true, service: "openshare", version: versionInfo.full, policy: resolvePolicy(env), auth: { mode: authMode(env) }, frameAuth: true, maxTtlHours: clampTtlHours(undefined, env), caps: CAPS })

      // ---- identity -------------------------------------------------------
      // Enrollment + self-service. The heavy lifting lives in the AuthDO
      // (single writer for users/tokens/codes); the router only checks
      // the root bootstrap and forwards.
      if (path === "/api/enroll" && req.method === "POST") {
        const body = await req.json().catch(() => ({}))
        const r = await authCall(env, "/enroll", {
          code: typeof body.code === "string" ? body.code : "",
          label: typeof body.label === "string" ? body.label.slice(0, 64) : "",
          ip: req.headers.get("cf-connecting-ip") ?? "unknown",
        })
        return json(r.status, r.body)
      }

      if (path === "/api/me" && req.method === "GET") {
        const r = await authCall(env, "/me", { token: bearer(req) })
        return json(r.status, r.body)
      }
      if (path === "/api/me/settings" && (req.method === "GET" || req.method === "PUT")) {
        const body = req.method === "PUT" ? await req.json().catch(() => ({})) : {}
        const r = await authCall(env, "/settings", { token: bearer(req), patch: body, maxTtlHours: clampTtlHours(undefined, env) })
        return json(r.status, r.body)
      }
      if (path === "/api/me/shares" && req.method === "GET") {
        const r = await authCall(env, "/me-shares", { token: bearer(req) })
        return json(r.status, r.body)
      }
      if (path === "/api/token/rotate" && req.method === "POST") {
        const body = await req.json().catch(() => ({}))
        const r = await authCall(env, "/rotate", { ...body, token: bearer(req) })
        return json(r.status, r.body)
      }
      if (path === "/api/token/update" && req.method === "POST") {
        const body = await req.json().catch(() => ({}))
        const r = await authCall(env, "/token-update-self", { token: bearer(req), ...body })
        return json(r.status, r.body)
      }
      if (path === "/api/token" && req.method === "DELETE") {
        const r = await authCall(env, "/token-delete", { token: bearer(req) })
        return json(r.status, r.body)
      }
      if (path === "/api/token" && req.method === "POST") {
        const body = await req.json().catch(() => ({}))
        const r = await authCall(env, "/token-self-mint", { token: bearer(req), ...body })
        return json(r.status, r.body)
      }
      if (path === "/api/token/sets" && req.method === "GET") {
        const r = await authCall(env, "/token-sets-get", { token: bearer(req) })
        return json(r.status, r.body)
      }
      if (path === "/api/token/sets" && req.method === "PUT") {
        const body = await req.json().catch(() => ({}))
        const r = await authCall(env, "/token-sets-put", { token: bearer(req), sets: body.sets })
        return json(r.status, r.body)
      }

      // ---- admin (root CREATE_TOKEN only in this model) --------------------
      if (path.startsWith("/api/admin/") && path !== "/api/admin/purge") {
        const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
        if (!env.CREATE_TOKEN || token !== env.CREATE_TOKEN) return json(403, { error: "forbidden" })
        const body = await req.json().catch(() => ({}))
        const call = async (route) => {
          const r = await authCall(env, route, body)
          return [r.status, r.body]
        }
        if (path === "/api/admin/users" && req.method === "POST") return json(...(await call("/user-create")))
        if (path === "/api/admin/users" && req.method === "GET") return json(...(await call("/users-get")))
        let m = path.match(/^\/api\/admin\/users\/([^/]+)\/(freeze|unfreeze)$/)
        if (m && req.method === "POST") {
          body.userId = m[1]
          return json(...(await call(`/user-freeze:${m[2] === "unfreeze" ? "0" : "1"}`)))
        }
        m = path.match(/^\/api\/admin\/users\/([^/]+)$/)
        if (m && req.method === "DELETE") return json(...(await call("/user-delete:" + m[1])))
        if (path === "/api/admin/tokens" && req.method === "POST") return json(...(await call("/token-mint")))
        if (path === "/api/admin/tokens" && req.method === "GET") return json(...(await call("/tokens-get")))
        m = path.match(/^\/api\/admin\/tokens\/([^/]+)$/)
        if (m && req.method === "DELETE") return json(...(await call("/token-revoke:" + m[1])))
        if (m && req.method === "PATCH") return json(...(await call("/token-update:" + m[1])))
        m = path.match(/^\/api\/admin\/tokens\/([^/]+)\/sets$/)
        if (m && req.method === "PUT") return json(...(await call("/token-sets-admin:" + m[1])))
        m = path.match(/^\/api\/admin\/tokens\/([^/]+)\/freeze-shares$/)
        if (m && req.method === "POST") return json(...(await call("/freeze-by-token:" + m[1])))
        if (path === "/api/admin/codes" && req.method === "POST") return json(...(await call("/code-create")))
        if (path === "/api/admin/codes" && req.method === "GET") return json(...(await call("/codes-get")))
        m = path.match(/^\/api\/admin\/codes\/([^/]+)$/)
        if (m && req.method === "DELETE") return json(...(await call("/code-disable:" + m[1])))
        m = path.match(/^\/api\/admin\/codes\/([^/]+)\/revoke-lineage$/)
        if (m && req.method === "POST") return json(...(await call("/code-lineage-revoke:" + m[1])))
        if (path === "/api/admin/shares" && req.method === "GET") {
          // global list straight from the KV index — the record rides in
          // key metadata (list() returns it inline; no per-key get = no
          // KV N+1). Legacy keys with a JSON value fall back to a get.
          const shares = []
          let cursor
          do {
            const page = await env.SHARE_INDEX.list({ cursor })
            for (const k of page.keys) {
              if (!k.name.startsWith("share:")) continue
              const id = k.name.slice(6)
              if (k.metadata) {
                shares.push({ id, ...k.metadata })
                continue
              }
              const raw = await env.SHARE_INDEX.get(k.name)
              if (!raw) continue
              // one corrupt value must not 500 the whole admin list
              try { shares.push({ id, ...JSON.parse(raw) }) } catch {}
            }
            cursor = page.list_complete ? undefined : page.cursor
          } while (cursor)
          return json(200, { ok: true, shares })
        }
        m = path.match(/^\/api\/admin\/shares\/([0-9a-f]+)\/reassign$/)
        if (m && req.method === "POST") return json(...(await call("/reassign:" + m[1])))
        m = path.match(/^\/api\/admin\/shares\/([0-9a-f]+)\/(freeze|unfreeze)$/)
        if (m && req.method === "POST") {
          const r = await shareStub(env, m[1]).fetch("https://do/set-frozen", { method: "POST", body: JSON.stringify({ frozen: m[2] === "freeze" }) })
          return json(r.status, await r.json().catch(() => ({})))
        }
        return json(404, { error: "not found" })
      }

      // ---- admin purge: Bearer CREATE_TOKEN, wipes EVERY share ----
      // Maintenance endpoint (owner-only): chunked through the SweeperDO
      // alarm loop (bounded subrequests per invocation; the inline first
      // batch makes the response immediate). Viewers get a final "gone"
      // frame via each DO's /remove-all broadcast.
      if (path === "/api/admin/purge" && req.method === "POST") {
        const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
        if (!env.CREATE_TOKEN || token !== env.CREATE_TOKEN) return json(403, { error: "forbidden" })
        const r = await env.SWEEPER.get(env.SWEEPER.idFromName("singleton")).fetch("https://do/purge", { method: "POST" })
        const body = await r.json().catch(() => ({}))
        return json(200, { ok: true, removed: body.swept ?? 0, continuing: body.done === false })
      }

      if (path === "/branding") {
        return new Response(JSON.stringify(resolveBrandingObj(env)), {
          headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
        })
      }

      // ---- sockets: forward the upgrade into the ShareDO ----
      const wm = path.match(/^\/api\/share\/([0-9a-f]{32})\/ws$/)
      if (wm && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        // preserve the query (?since= handshake): the URL argument of
        // new Request REPLACES the original URL, so a bare https://do/ws
        // silently dropped since and forced a full first frame
        let search = url.search
        if (url.searchParams.get("role") === "plugin" && !url.searchParams.has("token")) {
          // undici's WS cannot set headers, so the bearer rides the query
          const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
          if (token) search += (search ? "&" : "?") + "token=" + encodeURIComponent(token)
        }
        return shareStub(env, wm[1]).fetch(new Request(`https://do/ws${search}`, req))
      }

      const am = path.match(/^\/api\/share\/([0-9a-f]{32})\/auth$/)
      if (am && req.method === "POST") {
        const body = await req.json().catch(() => ({}))
        const r = await shareStub(env, am[1]).fetch("https://do/auth", {
          method: "POST",
          headers: { "x-ip": req.headers.get("cf-connecting-ip") ?? "unknown" },
          body: JSON.stringify({ login: body.login ?? "", password: body.password ?? "" }),
        })
        const out = await r.json()
        const headers = {}
        if (out.setCookie) headers["set-cookie"] = out.setCookie
        return json(r.status, out.body ?? out, headers)
      }

      // share-referencing ops need a REAL share id (32 hex — anything else
      // 404s here instead of waking a Durable Object per guess); the bare
      // POST create keeps its flexible hex suffix (routing convention —
      // the share id is minted server-side)
      const sm = path.match(/^\/api\/share\/([0-9a-f]+)(\/sync|\/data|\/snapshot|\/og\.png|\/meta|\/attachment\/[0-9a-f]{64}|)$/)
      if (!sm) return json(404, { error: "not found" })
      const id = sm[1]
      const op = sm[2]
      if (id.length !== 32 && !(req.method === "POST" && op === "")) return json(404, { error: "not found" })
      if (op.startsWith("/attachment/") && req.method !== "GET") return json(405, { error: "method not allowed" })

      if (req.method === "POST" && op === "") {
        const auth = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
        if (auth && env.CREATE_TOKEN && auth === env.CREATE_TOKEN) {
          // root bootstrap: ownerless create (legacy path keeps working)
          return await httpCreate(env, json, await req.json().catch(() => ({})), null, 0)
        }
        const rawBody = await req.json().catch(() => ({}))
        const chk = await authCall(env, "/create-check", { token: auth ?? "", ...(rawBody.set ? { set: rawBody.set } : {}) })
        if (!chk.body?.ok) return json(chk.body?.httpStatus ?? 401, { error: chk.body?.error ?? "bad create token" })
        return await httpCreate(env, json, rawBody, chk.body.userId ?? null, chk.body.ttlMaxHours ?? 0, chk.body.defaultTtlHours ?? 0, chk.body.tokenId, chk.body.tokenKind, chk.body.setA ?? null)
      }

      if (req.method === "POST" && op === "/sync") {
        // request-size cap: the engine's HTTP fallback chunks at a 4MB
        // byte budget, so 8MB covers every legit body (plus envelope) —
        // anything bigger is a hostile/buggy client. Refuse before parsing.
        const text = await req.text()
        if (text.length > 8_000_000) return json(413, { error: "payload too large", reason: "too_large", fatal: true })
        const body = (() => { try { return JSON.parse(text) } catch { return {} } })()
        const ident = await resolveIdentity(env, req, body)
        const r = await shareStub(env, id).fetch("https://do/sync", {
          method: "POST",
          body: JSON.stringify({ secret: body.secret ?? "", ownerId: ident.ownerId, root: ident.root, tokenId: ident.tokenId, tokenKind: ident.tokenKind, data: body.data ?? [], status: body.status, seal: body.seal === true, busy: body.busy, why: body.why }),
        })
        return json(r.status, await r.json())
      }

      if (req.method === "GET" && op === "/meta") {
        // PRIVATE meta (summaries, owner, liveness): root or the share's
        // owner only. Viewers never see this surface - the page itself is
        // their whole world; anything else only leaks.
        const ident = await resolveIdentity(env, req, {})
        if (!ident.root && !ident.ownerId) return json(403, { ok: false, error: "meta is admin/owner only" })
        const doUrl = new URL("https://do/meta")
        if (ident.root) doUrl.searchParams.set("root", "1")
        else {
          doUrl.searchParams.set("ownerId", ident.ownerId)
          if (ident.tokenId) doUrl.searchParams.set("tokenId", ident.tokenId)
          if (ident.tokenKind) doUrl.searchParams.set("tokenKind", ident.tokenKind)
        }
        const r = await shareStub(env, id).fetch(doUrl)
        return json(r.status, await r.json())
      }

      if (req.method === "GET" && op === "/data") {
        const token = bearer(req) || cookieToken(req, id)
        // forward the FULL query (since handshakes the poll delta; a
        // hardcoded token-only URL silently dropped it - the delta path
        // was dead on Cloudflare while Bun served it). Stream the body
        // through instead of materializing a 25MB string in the router.
        const doUrl = new URL("https://do/data")
        doUrl.searchParams.set("token", token)
        for (const [k, v] of url.searchParams) if (k !== "token") doUrl.searchParams.set(k, v)
        const r = await shareStub(env, id).fetch(doUrl)
        const headers = { "content-type": "application/json", "cache-control": "no-store" }
        // the object's phases of a paged answer ride through (Server-Timing)
        const timing = r.headers.get("server-timing")
        if (timing) headers["server-timing"] = timing
        return new Response(r.body, { status: r.status, headers })
      }

      if (req.method === "GET" && op.startsWith("/attachment/")) {
        // one stored payload for a viewer: the same read gate as /data,
        // the object sets the type and the caching
        const doUrl = new URL("https://do" + op)
        doUrl.searchParams.set("token", bearer(req) || cookieToken(req, id))
        const r = await shareStub(env, id).fetch(doUrl, { headers: { "if-none-match": req.headers.get("if-none-match") ?? "" } })
        return new Response(r.body, { status: r.status, headers: r.headers })
      }

      if (req.method === "GET" && op === "/snapshot" && envSnapshots(env)) {
        // frozen self-contained HTML of the share as it stands RIGHT NOW;
        // the read gate applies exactly as /data (cookie or bearer viewer
        // token for gated shares — no bypass through the snapshot)
        const token = bearer(req) || cookieToken(req, id)
        const doUrl = new URL("https://do/snapshot")
        doUrl.searchParams.set("token", token)
        const r = await shareStub(env, id).fetch(doUrl)
        if (!r.ok) return json(r.status, await r.json().catch(() => ({})))
        return await serveSnapshot(req, env, url, { ...(await r.json()), id })
      }

      if (req.method === "GET" && op === "/og.png") {
        // per-share OG card, rendered once per rev (bounded isolate cache;
        // ?v=<rev> busts Discord's per-URL preview cache)
        const r = await shareStub(env, id).fetch("https://do/og")
        if (!r.ok) return new Response("gone", { status: 404 })
        const ogMeta = await r.json()
        const cached = ogPngCache.get(id)
        // keyed on rev AND status: pause changes the card's status without
        // a rev bump (the cache lives in this isolate, the ShareDO cannot
        // invalidate it)
        if (cached && cached.rev === ogMeta.rev && cached.status === ogMeta.status) return new Response(cached.bytes, { status: 200, headers: ogPngHeaders(String(ogMeta.rev)) })
        try {
          const bytes = await renderOgPng({ title: ogMeta.gated ? undefined : ogMeta.title, status: ogMeta.status, stats: ogMeta.stats ?? {}, branding: resolveBrandingObj(env), style: env.OG_STYLE })
          ogPngCache.set(id, { rev: ogMeta.rev, status: ogMeta.status, bytes })
          if (ogPngCache.size > 8) ogPngCache.delete(ogPngCache.keys().next().value)
          return new Response(bytes, { status: 200, headers: ogPngHeaders(String(ogMeta.rev)) })
        } catch (e) {
          return json(500, { error: `og render failed: ${e?.message ?? e}` })
        }
      }

      if (req.method === "DELETE" && op === "") {
        const body = await req.json().catch(() => ({}))
        const ident = await resolveIdentity(env, req, body)
        const r = await shareStub(env, id).fetch("https://do/remove", {
          method: "POST",
          body: JSON.stringify({ secret: body.secret ?? "", ownerId: ident.ownerId, root: ident.root, tokenId: ident.tokenId, tokenKind: ident.tokenKind }),
        })
        return json(r.status, await r.json())
      }

      // #13: edit ANY share setting after creation (login/pass, ttl,
      // meta labels) over REST - the attach-sync path covers live
      // sockets; this is the general surface. Identity-gated exactly
      // like sync; scoped tokens reach only their own shares.
      if (req.method === "PATCH" && op === "") {
        if (id.length !== 32) return json(404, { error: "not found" })
        const body = await req.json().catch(() => ({}))
        const ident = await resolveIdentity(env, req, body)
        const patch = {}
        if (body.authLogin !== undefined && body.authPassword !== undefined) {
          // both-or-none, same as the plugin contract: a half pair is
          // silently ungated server-side, refuse it at the door
          if ((body.authLogin === "") !== (body.authPassword === "")) return json(400, { error: "authLogin and authPassword must be set together" })
          patch.authLogin = String(body.authLogin)
          patch.authPassword = String(body.authPassword)
        }
        if (body.ttlHours !== undefined || body.ttlDays !== undefined) {
          const h = ttlHoursFrom(body)
          if (h === undefined) return json(400, { error: "ttlHours must be a positive number of hours" })
          patch.ttlHours = clampTtlHours(h, env, ident.ttlMaxHours ?? 0)
        }
        if (body.meta !== undefined) {
          if (!body.meta || typeof body.meta !== "object" || Array.isArray(body.meta)) return json(400, { error: "meta must be an object" })
          const clean = {}
          let c = 0
          for (const [k, v] of Object.entries(body.meta)) {
            if (c >= 20) break
            if (typeof k === "string" && typeof v === "string" && k.length <= 64 && v.length <= 500) { clean[k] = v; c++ }
          }
          patch.custom = clean
        }
        // sticky custom title: "" clears (the live session title applies
        // again); a set title survives session renames
        if (body.title !== undefined) {
          if (typeof body.title !== "string") return json(400, { error: "title must be a string" })
          if (body.title.length > 300) return json(400, { error: "title too long (300 chars max)" })
          patch.title = body.title
        }
        // write-pause usable by the share user (freeze-parity, self-served):
        // data writes block, the page keeps its last status, the finalize
        // backstop stands down; PATCH itself stays open so unpause works
        if (body.paused !== undefined) {
          if (typeof body.paused !== "boolean") return json(400, { error: "paused must be a boolean" })
          patch.paused = body.paused
        }
        if (!Object.keys(patch).length) return json(400, { error: "nothing to update (authLogin/authPassword, ttlHours, meta, title, paused)" })
        const r = await shareStub(env, id).fetch("https://do/set-opts", {
          method: "POST",
          body: JSON.stringify({ secret: body.secret ?? "", ownerId: ident.ownerId, root: ident.root, tokenId: ident.tokenId, tokenKind: ident.tokenKind, ...patch }),
        })
        const out = await r.json().catch(() => ({ ok: false, error: "bad response" }))
        return json(r.status, out.ok ? { ...out, id } : out)
      }

      return json(404, { error: "not found" })
    } catch (e) {
      console.log("[http] error", e?.message || e)
      return json(500, { error: "internal" })
    }
  },
}

function bearer(req) {
  return req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""
}

class FairRefusal extends Error {}

/** An id that must never become a key of a plain-object map or be looked
 * up in one: absent ids are fine, anything but a non-empty string that is
 * not an Object.prototype member is not. opencode mints ids with a prefix;
 * this is the trust boundary for everything else. */
const unsafeId = (s) => s !== undefined && (typeof s !== "string" || !s || s in Object.prototype)

/** Presentation status at every read boundary: a paused share reports
 * "paused" as its own state (freeze-parity, self-served) instead of a
 * live share with a hidden flag. The STORED status stays untouched, so
 * unpause returns to it, and the finalize backstop keeps exempting
 * paused shares. */
function displayStatus(meta) {
  return meta.paused && meta.status === "live" ? "paused" : meta.status
}

/** The content row's fields every read needs beside the control row's own
 * (see ShareDO.load): the hot scalars and the share's working set. */
const HOT_FIELDS = ["rev", "status", "lastActive", "pluginSeen", "govDay", "govRows", "govReqs", "govHintMs", "govF", "govNorm", "govAt", "govRegAt", "govK", "govT", "busy"]
const hotOf = (meta) => Object.fromEntries(HOT_FIELDS.map((k) => [k, meta[k]]))

/** The usage view (the operator's chip line): what the day's rows went to
 * (`govK`, by key class) and what asked for them (`govT`, by the flush the
 * plugin named or the worker's own upkeep). Small objects of counts on
 * the content row, so they cost no row of their own. */
const ROW_TRIGGERS = ["sync", "turn", "child", "settle", "join", "connect", "hint", "final", "upkeep"]
const triggerOf = (why) => (ROW_TRIGGERS.includes(why) ? why : "other")
function addCounts(into, add) {
  const out = { ...(into ?? {}) }
  for (const k in add) out[k] = (out[k] ?? 0) + add[k]
  return out
}

/** Whether two working sets name the same sessions, whatever their order. */
function sameBusy(a, b) {
  const keys = (s) => Object.keys(s ?? {}).sort().join(",")
  return keys(a) === keys(b)
}

/** The share's working set from a frame: `{sessionID: 1}` for every
 *  session the plugin's host reports working (the root first). A plugin
 *  that sends the field always names the whole set, so anything but an
 *  array of ids reads as "none working". */
function busySet(raw) {
  const out = {}
  if (!Array.isArray(raw)) return out
  for (const id of raw.slice(0, 64)) if (!unsafeId(id) && id.length <= 256) out[id] = 1
  return out
}

function cookieToken(req, shareId) {
  const raw = req.headers.get("cookie") ?? ""
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === `osh_${shareId}`) return v.join("=")
  }
  return ""
}

function randomId() {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")
}

/** TTL is HOURS-native (Wave 3). Every surface accepts the legacy
 * days-shaped input converted x24: old plugins, old tokens (limits
 * stored maxTtlDays), old env vars (MAX_TTL_DAYS / DEFAULT_MAX_TTL_DAYS).
 * New shapes: ttlHours fields, maxTtlHours limits, MAX_TTL_HOURS /
 * DEFAULT_MAX_TTL_HOURS vars. Floor is one hour (was one day).
 * tokenMax is HOURS when tokenMaxUnit!=="days". */
function clampTtlHours(hours, env, tokenMax = 0, tokenMaxUnit = "hours") {
  let max = Number(env.MAX_TTL_HOURS || 0) || Math.floor(Number(env.MAX_TTL_DAYS || 90) * 24)
  if (!Number.isFinite(max) || max < 1) max = 90 * 24
  if (tokenMax > 0) max = Math.min(max, tokenMaxUnit === "days" ? Math.floor(tokenMax * 24) : tokenMax)
  if (hours == null || !Number.isFinite(Number(hours))) return max
  return Math.max(1, Math.min(Math.floor(Number(hours)), max))
}

/** Accept a create/attach/PATCH body field pair: ttlHours wins, legacy
 * ttlDays converts. Returns hours | undefined. */
function ttlHoursFrom(body) {
  if (body && Number.isFinite(Number(body.ttlHours)) && Number(body.ttlHours) > 0) return Math.floor(Number(body.ttlHours))
  if (body && Number.isFinite(Number(body.ttlDays)) && Number(body.ttlDays) > 0) return Math.floor(Number(body.ttlDays) * 24)
  return undefined
}

// KV key METADATA is capped at 1024 bytes total: an over-budget `custom`
// object would make the index put throw forever (the share stays visible
// but the retry loop never ends). Trim to a safe byte budget: values
// first (60 chars), then drop overflow keys oldest-first.
function kvCustom(custom, budget = 700) {
  if (!custom || typeof custom !== "object") return {}
  const out = {}
  let used = 0
  for (const [k, v] of Object.entries(custom)) {
    if (typeof v !== "string") continue
    const val = v.length > 60 ? v.slice(0, 57) + "..." : v
    const cost = k.length + val.length + 8
    if (used + cost > budget) break
    out[k] = val
    used += cost
  }
  return out
}

function authMode(env) {
  return String(env.AUTH_MODE ?? "private").toLowerCase() === "public" ? "public" : "private"
}

/** Public servers may accept onboarding without an access code only when
 * this is explicitly enabled (default OFF - anonymous creating stays open
 * either way; this gate is about minting ACCOUNTS). */
function codelessOnboarding(env) {
  return /^(1|true|yes|on)$/i.test(String(env.CODELESS_ONBOARDING ?? "").trim())
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", encoder.encode(s))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("")
}

// All identity logic lives in the singleton AuthDO; HTTP routes and the
// plugin socket talk to it through this tiny RPC. Never throws — a failed
// call degrades to a 500 body the caller can surface.
async function authCall(env, route, body) {
  try {
    const r = await env.AUTH_DO.get(env.AUTH_DO.idFromName("singleton")).fetch("https://auth" + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })
    return { status: r.status, body: await r.json() }
  } catch (e) {
    return { status: 500, body: { ok: false, error: "auth do unavailable: " + (e?.message || e) } }
  }
}

async function httpCreate(env, json, body, ownerId, ttlMax, ownerDefault = 0, tokenId = null, tokenKind = null, setA = null) {
  if (!body.sessionID || typeof body.sessionID !== "string") return json(400, { error: "sessionID required" })
  // B4 Class A: the token's provisioned set overrides client values
  if (setA) {
    if (setA.authLogin !== undefined) { body.authLogin = setA.authLogin; body.authPassword = setA.authPassword ?? "" }
    if (setA.ttlHours !== undefined) body.ttlHours = setA.ttlHours
    else if (setA.ttlDays !== undefined) body.ttlDays = setA.ttlDays
  }
  const newId = randomId()
  const ttlHours = clampTtlHours(ttlHoursFrom(body) ?? (ownerDefault || undefined), env, ttlMax)
  const r = await shareStub(env, newId).fetch("https://do/init", {
    method: "POST",
    body: JSON.stringify({
      id: newId,
      sessionID: body.sessionID,
      ttlHours,
      authLogin: body.authLogin ?? "",
      authPassword: body.authPassword ?? "",
      ...(body.title ? { title: String(body.title).slice(0, 300) } : {}),
      // a share born while its plugin is paused is not live (the DO reads
      // `paused` at init; the socket create path passes it already)
      ...(body.paused === true ? { paused: true } : {}),
      ownerId,
      ...(tokenId ? { creatorTokenId: tokenId } : {}),
    }),
  })
  const out = await r.json()
  if (out.ok && ownerId) await authCall(env, "/register", { userId: ownerId, shareId: newId, sessionID: body.sessionID, ...(tokenId ? { tokenId } : {}) })
  if (out.ok) return json(r.status, { ...out, ttlHours })
  return json(r.status, out)
}

// ---------------------------------------------------------------------------
// Server policy — the worker owns the socket rules and the allowed sync
// cadence window; plugins clamp themselves into it (init ack + /health).
//_vars:
//   SOCKET_POLICY          auto | persistent | turn   (auto: Cloudflare
//                          runtime detected -> persistent — hibernation
//                          makes idle sockets free; anything else -> turn)
//   TURN_GRACE_MS          turn mode: socket stays warm this long after a
//                          turn settles (default 120000)
//   IDLE_DROP_MS           turn mode: no-signal fallback drop (default 600000)
//   FINALIZE_AFTER_MS      plugin gone without goodbye this long -> the
//                          share settles to "interrupted" (default 300000)
//   DEBOUNCE_MIN_MS / DEBOUNCE_MAX_MS    allowed client sync interval
//                          (default 1000 / 3600000; the window covers the
//                          unwatched cadence as well as the live one)
//   COMPLETED_DELAY_MAX_MS allowed client completed-delay (default 60000)
// ---------------------------------------------------------------------------
function resolvePolicy(env) {
  let mode = String(env.SOCKET_POLICY ?? "auto").toLowerCase()
  if (mode !== "persistent" && mode !== "turn") mode = "auto"
  if (mode === "auto") {
    const ua = globalThis.navigator?.userAgent ?? ""
    mode = ua.includes("Cloudflare-Workers") ? "persistent" : "turn"
  }
  const num = (v, d) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  const min = num(env.DEBOUNCE_MIN_MS, 1000)
  return {
    mode,
    turnGraceMs: num(env.TURN_GRACE_MS, 120000),
    idleDropMs: num(env.IDLE_DROP_MS, 600000),
    finalizeAfterMs: num(env.FINALIZE_AFTER_MS, 300000),
    debounceMinMs: min,
    // the window covers the unwatched cadence too (a share nobody reads
    // persists every few minutes; the governor may stretch that to an
    // hour), so the ceiling is an hour, not a minute
    debounceMaxMs: Math.max(num(env.DEBOUNCE_MAX_MS, 3600000), min),
    completedDelayMaxMs: num(env.COMPLETED_DELAY_MAX_MS, 60000),
  }
}

// Bearer user tokens can drive sync/delete for their OWN shares (the
// "control all my shares with my token" promise). Resolve the request
// identity once: root flag or the token's userId.
async function resolveIdentity(env, req, body) {
  if (body.secret) return { ownerId: null, root: false } // secret path is checked in the DO
  const token = bearer(req)
  if (!token) return { ownerId: null, root: false }
  if (env.CREATE_TOKEN && token === env.CREATE_TOKEN) return { ownerId: null, root: true }
  const chk = await authCall(env, "/check", { token })
  if (chk.body?.kind === "user") return { ownerId: chk.body.userId, root: false, tokenId: chk.body.tokenId, tokenKind: chk.body.tokenKind === "scoped" ? "scoped" : "full", ttlMaxHours: chk.body.ttlMaxHours ?? 0 }
  return { ownerId: null, root: false }
}

function shareStub(env, id) {
  return env.SHARE_DO.get(env.SHARE_DO.idFromName(id))
}

// PBKDF2-SHA256 (10k iterations: ~5ms CPU, inside the free-tier per-request
// budget; the hash stays in the DO so offline cracking isn't the threat —
// the online lockout is).
async function pbkdf2(value, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(value), "PBKDF2", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations: 10000 },
    key,
    256,
  )
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("")
}

// ---------------------------------------------------------------------------
// ShareDO — one per share: items, rev, status, auth, viewer sockets and
// the plugin's data socket.
//
// Skeleton items keep a storage key each ("i:<itemKey>", e.g.
// "i:session/ses_x"); messages live on the content row and in its frozen
// rows (store.mjs). The original single-blob layout ("items" key)
// hard-capped a share at 2 MB total (SQLite-backed DO value limit) and
// rewrote the whole map on every 200-item frame — big sessions could
// never persist and failed into reconnect loops. Shares written by the
// old layout migrate lazily on first touch. Each item is additionally
// fitted to ~1.5 MB (largest text fields clipped with a visible marker)
// so no single item can wedge the shard write.
//
// Readers never hold a whole share: a per-session message index
// ("idx:<sessionID>", see tools/share-index.mjs) orders the message ids,
// and `/data` and the WS first frame answer paged (`paged=1`) — the
// skeleton rows, the index, and the newest body page — so isolate memory
// is bounded by one page whatever the session size. Unpaged callers get
// the whole share in one response up to MAX_CACHE_JSON and a 413 beyond
// it: a whole-share render of a large session exceeded the isolate's
// memory limit (23 MB of items peaked at 170 MB).
// ---------------------------------------------------------------------------
/** Whole-share renders (unpaged /data, WS first frame, snapshot) stop
 * here; larger shares answer 413 and are read paged. A whole-share
 * render peaks near 7x the serialized size in isolate memory (a 23 MB
 * share peaked at 170 MB against the 128 MB limit), so the safe body is
 * well under a quarter of the limit. */
const MAX_CACHE_JSON = 8_000_000

// ---- attachments ----------------------------------------------------------
// A message too large for the item cap sends its payloads (screenshots,
// files) as items of its own and keeps `media:<sha256>` references. The
// payloads live as bytes in packed rows `a:<n>` (never under `i:`, so no
// page, skeleton or delta ever lists them), located by the `attix` row.
// The packing and the sweep are store.mjs's (storeAttachments,
// gcAttachments): one packed write per attachment frame however many
// payloads it carries, and a payload no message references any more
// deleted only after a complete scan of every reference.
/** hashes listed to a plugin's handshake at most */
const ATT_LIST_MAX = 2000
/** what this server resolves, told to every plugin handshake */
const CAPS = { atts: true }
/** a setting in milliseconds, when the server config names one */
const envMs = (env, name, fallback) => (Number(env?.[name]) > 0 ? Number(env[name]) : fallback)
/** a payload younger than this is never swept: its message may still be
 *  travelling (attachments ride ahead of it) */
const attGcGrace = (env) => envMs(env, "ATTACHMENT_GC_GRACE_MS", 60 * 60_000)
/** scans of the message bodies cost a share's rows: at most this often */
const attGcEvery = (env) => envMs(env, "ATTACHMENT_GC_EVERY_MS", 5 * 60_000)
/** An attached plugin socket whose last write is older than this is
 * treated as a zombie (see stalePresence). A day covers the longest
 * silent CI turn; a live plugin reconnects and re-attaches at once. */
const PRESENCE_STALE_MS = 24 * 3600 * 1000
/** The share's index marker: which index shape (`INDEX_SCHEMA`) its
 * indexes were built under. At the current shape a session with no index
 * of its own has no messages, so an unknown `session=` (any anonymous
 * reader can send one) never re-scans the share; an older shape means a
 * slot is missing and the share is rebuilt once. New rows maintain their
 * index at sync, so the marker never expires. */
const INDEX_BUILT = "idxbuilt"

export class ShareDO {
  constructor(state, env) {
    this.state = state
    this.env = env
    // plugin-socket frames run one at a time, in arrival order (see enqueue)
    this.chain = Promise.resolve()
    // write-gate state for the hint relay (see gateOpen)
    this.gate = undefined
    this.viewerJoins = 0
    // write governor (tools/pace.mjs): the pace factor and the day's
    // demand samples live in memory between events and ride the meta row
    // across an eviction (restoreGovern)
    this.factor = 1
    this.samples = []
    this.norm = 0
    this.advice = undefined
    // billed requests since the last write that carried the count out
    // (tools/pace.mjs REQ_BUDGET_PER_DAY): an incoming WebSocket message
    // is a twentieth, anything else that reaches this object or that it
    // calls is one
    this.reqCount = 0
    // readers' parsed session indexes (store.mjs newIndexCache): a boot
    // frame builds one per session, and a copy lives until a sync
    // touches its session
    this.idxCache = newIndexCache()
    // the transaction a read runs in (see readTransaction)
    this.readTx = null
  }

  countReq(weight) {
    this.reqCount += weight
  }

  /** Run a socket frame after the previous one settled. webSocketMessage
   * invocations interleave at every await; serialized, the handshake's
   * AuthDO round-trips finish before the first sync is gated, and a meta
   * read-modify-write never overlaps another frame. In-memory by design:
   * an evicted instance has no frames in flight. */
  enqueue(fn) {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  /** Run a handler on the frame chain unless the call already comes from
   * inside it (the socket handlers' own internal fetches carry the
   * marker: the chain is not re-entrant). */
  serialized(req, fn) {
    return req.headers.get("x-osh-chain") === "1" ? fn() : this.enqueue(fn)
  }

  /** The share's two rows for one request: `meta` is the control row
   * (auth, pause, title, TTL, private facts, summaries) with its many
   * writers; `live` is the content row (rev, status, presence, the
   * governor, the message window and the row lists) that only the frame
   * chain writes, so a sync costs one row and no control writer can
   * touch content. `meta` comes back projected: the content row's scalar
   * fields on top, so every reader keeps one shape. A share never
   * written since the content row existed has none and still carries
   * those fields itself. */
  async load() {
    const got = await this.state.storage.get(["meta", "live"])
    const control = got.get("meta")
    if (!control) return { meta: null, control: null, live: undefined }
    const live = got.get("live")
    if (!live || live.layout !== LAYOUT) return { meta: control, control, live: undefined }
    const meta = { ...control }
    for (const k of HOT_FIELDS) meta[k] = live[k]
    return { meta, control, live }
  }

  /** One stored payload by hash, for the viewer: null when the share
   *  holds none (never fetched, swept, or the message named nothing). */
  async readAttachment(hash) {
    return readAttachment(this.state.storage, hash)
  }

  /** The attachment hashes the share holds, for a plugin's handshake: it
   *  sends none of them twice. Capped: past the cap a replay resends. */
  async attachmentList() {
    const at = (await readAttix(this.state.storage)).at
    return Object.keys(at).length ? Object.keys(at).slice(0, ATT_LIST_MAX).map((hash) => [hash, 1]) : []
  }


  // ---- plugin socket ------------------------------------------------------
  // The plugin talks to the share's own object: a sync is one inbound
  // message (billed 1/20 of a request) instead of a forwarded request,
  // and an attached socket is the plugin's presence - finalize arms on
  // its close, so no cadence needs keepalive writes. Per-socket state
  // rides the hibernation attachment: {token, a: attached, ident,
  // checkedAt}; an evicted instance still knows who is talking.

  /** A socket's hibernation attachment (getTags() is not exposed by
   * every runtime; the attachment is). A plugin's is `{token, a, ident,
   * checkedAt}`; a viewer's is `{v: 1, w}`, `w` saying whether its tab
   * is on screen (see viewerWatch). */
  sockState(ws) {
    try {
      const buf = ws.deserializeAttachment()
      return buf ? JSON.parse(new TextDecoder().decode(buf)) : null
    } catch {
      return null
    }
  }

  saveState(ws, st) {
    try { ws.serializeAttachment(new TextEncoder().encode(JSON.stringify(st))) } catch {}
  }

  /** Write-gate state for the hint relay, from memory: every write path
   * that can change it refreshes the copy, and an instance reads storage
   * for it once (a read per hint would outspend the rows the hints save).
   * The private facts ride along so a hint relays through the same path
   * masking the persisted frame gets, at no read. */
  setGate(meta) {
    this.gate = { paused: !!meta?.paused, frozen: !!meta?.frozen, facts: meta?.private }
  }

  async gateOpen() {
    if (!this.gate) this.setGate(await this.state.storage.get("meta"))
    return !this.gate.paused && !this.gate.frozen
  }

  /** The governor's read side, before an apply writes anything: the day,
   * the share's row count for it, and the fair share the day's active
   * shares leave. The day's active shares decide each one's fair share:
   * the registry hears from a share when its last note is older than the
   * activity TTL (the note time rides the meta write), the advice is
   * re-read at most every two minutes (a KV read per flush would outspend
   * the rows the pacing saves), and yesterday's count seeds the first
   * minutes after midnight. An object woken from hibernation restores the
   * governor's state the meta row carries (tools/pace.mjs). */
  async governCtx(meta) {
    const now = Date.now()
    const day = Math.floor(now / DAY_MS)
    const state = restoreGovern(meta, day, now)
    this.factor = state.factor
    this.norm = state.norm
    this.samples = state.samples
    if (meta.govDay !== day) {
      meta.govDay = day
      meta.govRows = 0
      meta.govReqs = 0
      meta.govHintMs = 0
      meta.govK = {}
      meta.govT = {}
    }
    if (!(now - (meta.govRegAt ?? 0) < ACTIVITY_TTL_MS)) {
      meta.govRegAt = now
      this.countReq(1)
      try {
        await this.env.SWEEPER.get(this.env.SWEEPER.idFromName("singleton")).fetch("https://sweeper/note-active", { method: "POST", body: this.state.id.name })
        this.advice = undefined
      } catch {}
    }
    if (!this.advice || now - this.advice.at > PACE_ADVICE_TTL_MS) {
      let n = 1
      try {
        const a = await this.env.SHARE_INDEX.get("pace-advice", { type: "json", cacheTtl: 120 })
        // yesterday's count is a better seed than 1 until today's lands
        if (a && (a.day === day || a.day === day - 1) && Number(a.n) >= 1) n = Number(a.n)
      } catch {}
      this.advice = { n, at: now }
    }
    const budget = Math.max(1, Number(this.env.DAILY_ROW_BUDGET) || ROW_BUDGET_PER_DAY)
    const reqBudget = Math.max(1, Number(this.env.DAILY_REQ_BUDGET) || REQ_BUDGET_PER_DAY)
    return { day, now, rows: meta.govRows ?? 0, fair: budget / this.advice.n, reqFair: reqBudget / this.advice.n }
  }

  /** The governor's write side, after the apply's rows are known: the
   * sample joins the day's demand windows and the factor moves (brake at
   * once, ease a quarter per sample). The state rides out on the meta
   * write the apply pays for anyway. Returns the advice for the ack. */
  governUpdate(ctx, wrote, meta) {
    // base-normalized rows: the demand behind this apply (its rows times
    // the factor its ack was told), so the rate the windows measure does
    // not depend on the pacing itself
    this.norm += wrote * this.factor
    this.samples.push([ctx.now, this.norm])
    this.factor = governPace({
      rows: meta.govRows,
      rate30: windowRate(this.samples, this.norm, ctx.now, PACE_WINDOW_MS),
      rate6: windowRate(this.samples, this.norm, ctx.now, PACE_RECENT_MS),
      fair: ctx.fair,
      prev: this.factor,
      now: ctx.now,
      dayEnd: (ctx.day + 1) * DAY_MS,
    })
    // samples older than the long window are never read again
    while (this.samples.length > 2 && this.samples[1][0] <= ctx.now - PACE_WINDOW_MS) this.samples.shift()
    meta.govF = this.factor
    meta.govNorm = this.norm
    meta.govAt = ctx.now
    return paceAdvice(this.factor, meta.govHintMs ?? 0)
  }

  /** The governor's numbers for the TUI's server line, sent only to an
   * admin-authenticated plugin socket (the root token): the day's active
   * share count and the account's budget are operator data, so a plain
   * user token never receives them. Rides the ack the apply answers
   * anyway - no request of its own. */
  /** The governor's view for a handshake: its persisted state (an evicted
   * object wakes with the constructor's defaults) and the cached advice.
   * Read-only - a handshake never restores memory, registers the share or
   * writes anything; the next apply does. */
  async handshakeGov() {
    const now = Date.now()
    const { meta, live } = await this.load()
    const state = restoreGovern(meta ?? {}, Math.floor(now / DAY_MS), now)
    if (!this.advice || now - this.advice.at > PACE_ADVICE_TTL_MS) {
      let n = 1
      try {
        const a = await this.env.SHARE_INDEX.get("pace-advice", { type: "json", cacheTtl: 120 })
        if (a && Number(a.n) >= 1) n = Number(a.n)
      } catch {}
      this.advice = { n, at: now }
    }
    const budget = Math.max(1, Number(this.env.DAILY_ROW_BUDGET) || ROW_BUDGET_PER_DAY)
    const reqBudget = Math.max(1, Number(this.env.DAILY_REQ_BUDGET) || REQ_BUDGET_PER_DAY)
    const gov = { rows: Math.round(meta.govRows ?? 0), fair: Math.round(budget / this.advice.n), n: this.advice.n, budget, reqs: Math.round(meta.govReqs ?? 0), bytes: live ? storedBytes(live) : 0, kinds: meta.govK ?? {}, triggers: meta.govT ?? {} }
    return { factor: state.factor, gov, hintMs: hintMsFor(meta.govReqs ?? 0, reqBudget / this.advice.n, meta.govHintMs ?? 0) }
  }


  /** A plugin socket that completed its handshake. `except` skips the
   * socket a close event is about (a reconnect racing its predecessor). */
  pluginAttached(except) {
    try {
      for (const ws of this.state.getWebSockets("plugin")) {
        // a CLOSING socket may still be listed; only an open one is presence
        if (ws !== except && ws.readyState === 1 && this.sockState(ws)?.a === 1) return true
      }
    } catch {}
    return false
  }

  /** Presence older than this is not trusted (a half-open socket whose
   * close never surfaced): close those sockets so the handshake either
   * revives (the plugin reconnects and re-attaches) or ends (the close
   * event arms the finalize clock). */
  stalePresence(meta) {
    if (Date.now() - (meta.pluginSeen ?? 0) < PRESENCE_STALE_MS) return
    for (const ws of this.state.getWebSockets("plugin")) {
      try { ws.close(4000, "presence stale") } catch {}
    }
  }

  /** AuthDO RPC from inside the socket lifecycle. */
  async authCall(route, body) {
    this.countReq(1)
    const r = await this.env.AUTH_DO.get(this.env.AUTH_DO.idFromName("singleton")).fetch("https://auth" + route, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })
    return r.json()
  }

  /** Resolve a bearer token to the write identity it grants. */
  async socketIdentity(token) {
    if (token && this.env.CREATE_TOKEN && token === this.env.CREATE_TOKEN) return { root: true }
    if (!token) return {}
    const chk = await this.authCall("/check", { token })
    return chk.kind === "user"
      ? { ownerId: chk.userId, tokenId: chk.tokenId, tokenKind: chk.tokenKind === "scoped" ? "scoped" : "full", ttlMaxHours: chk.ttlMaxHours ?? 0 }
      : {}
  }

  async webSocketMessage(ws, message) {
    this.countReq(0.05)
    const st = this.sockState(ws)
    if (!st) return
    if (st.v === 1) return this.viewerWatch(ws, st, message)
    return this.enqueue(() =>
      this.pluginFrame(ws, message).catch((e) => {
        // a thrown handler must still answer: the plugin would otherwise
        // wait out its handshake deadline on a silent socket. The frame's
        // seq rides along, so the plugin counts the failure on that frame
        console.error("[plugin-frame]", this.state.id.name, e?.stack || e)
        try {
          let seq
          try { seq = JSON.parse(message)?.seq } catch {}
          ws.send(JSON.stringify({ op: "error", error: e?.message || String(e), reason: "internal", ...(typeof seq === "number" ? { seq } : {}) }))
        } catch {}
      }),
    )
  }

  /** A viewer's own message: whether its tab is on screen. A hidden tab
   *  is no viewer (the plugin syncs a watched share at the live cadence,
   *  an unwatched one sparsely) and keeps its socket: it stays current
   *  and is back at once. Only a change is announced. */
  viewerWatch(ws, st, message) {
    // a viewer's one message is a few bytes; nothing longer is read
    if (String(message).length > 4096) return
    let frame
    try { frame = JSON.parse(message) } catch { return }
    if (frame?.op !== "watch" || typeof frame.on !== "boolean") return
    const w = frame.on ? 1 : 0
    if (st.w === w) return
    st.w = w
    this.saveState(ws, st)
    this.notifyViewers()
  }

  async webSocketClose(ws, code, reason) {
    // complete the close handshake here rather than rely on the runtime's
    // auto-reply to a client Close, which does not reach hibernatable
    // sockets (workerd #8426): without it the socket lingers CLOSING and
    // the peer sees 1006 instead of the code the server chose
    try { ws.close(code, reason) } catch {}
    const st = this.sockState(ws)
    if (!st || st.v === 1) return this.notifyViewers()
    return this.pluginLeft(ws)
  }

  /** Viewers with the share on screen right now: open sockets whose tab
   * is visible (a hidden tab said so, see viewerWatch). A viewer without
   * a socket is not a viewer either (it catches up once per reconnect or
   * refocus and reads the share unwatched): a poller's presence here once
   * needed a timer, and a pending timer keeps the object from
   * hibernating, billing wall-clock duration for an open tab. */
  viewerCount() {
    try {
      return this.state.getWebSockets("viewer").filter((ws) => ws.readyState === 1 && this.sockState(ws)?.w !== 0).length
    } catch {
      return 0
    }
  }

  /** Tell the plugin how many viewers are open: it sets the cadence
   * (live while watched, sparse otherwise) and brings an unwatched share
   * current the moment the first viewer arrives. `joins` counts viewer
   * attaches on this object: a viewer that re-wires (closes and reopens)
   * leaves the count unchanged and still needs its hint snapshot. */
  notifyViewers() {
    const n = this.viewerCount()
    let frame
    try {
      for (const ws of this.state.getWebSockets("plugin")) {
        if (this.sockState(ws)?.a !== 1 || ws.readyState !== 1) continue
        frame ??= JSON.stringify({ op: "viewers", n, joins: this.viewerJoins ?? 0 })
        ws.send(frame)
      }
    } catch {}
  }

  async webSocketError(ws) {
    if (this.sockState(ws)?.v === 1) return
    return this.pluginLeft(ws)
  }

  /** The plugin's socket died without a goodbye (crash, kill, network):
   * arm the finalize clock. A second attached plugin socket (a reconnect
   * that raced its predecessor's close) keeps the share live. Queued
   * behind any handshake still in flight, so a socket that closes
   * mid-init is judged by the state that init left behind. */
  pluginLeft(ws) {
    if (!this.sockState(ws)) return
    return this.enqueue(async () => {
      if (this.sockState(ws)?.a !== 1) return
      if (this.pluginAttached(ws)) return
      await this.fetch(new Request("https://do/plugin-gone", { method: "POST" }))
    })
  }

  async pluginFrame(ws, message) {
    const send = (obj) => {
      try { ws.send(JSON.stringify(obj)) } catch {}
    }
    let frame
    // size before parse: a frame the relay would drop anyway must not burn
    // the invocation's CPU on its parse. Twice a sync chunk's budget
    // (share-plugin SYNC_FRAME_BYTES, 2 MB): every chunk and an oversize
    // single item pass, a hostile frame does not
    if (String(message).length > 8_000_000) return send({ op: "error", error: "payload too large", reason: "too_large", fatal: true })
    try { frame = JSON.parse(message) } catch { return send({ op: "error", error: "bad json", reason: "bad_json", fatal: true }) }
    const st = this.sockState(ws)
    // frame auth: the token rides the socket instead of the query string
    if (frame.op === "auth") {
      st.token = typeof frame.token === "string" ? frame.token : ""
      this.saveState(ws, st)
      return send({ op: "authed", ok: true })
    }
    if (st.a === 1 && st.token && Date.now() - (st.checkedAt ?? 0) > 300000) {
      // revocation latency: a revoked/rotated/frozen token would keep its
      // authority for the life of an open socket. Re-validate the bearer
      // every 5 minutes on ESTABLISHED sockets, whatever the frame (a
      // steady socket only ever syncs); the first exchange authenticates
      // and answers itself.
      st.checkedAt = Date.now()
      this.saveState(ws, st)
      if (st.token !== this.env.CREATE_TOKEN && (await this.authCall("/check", { token: st.token })).kind !== "user") {
        send({ op: "error", error: "token no longer valid" })
        try { ws.close(4003, "token invalid") } catch {}
        return
      }
    }
    if (frame.op === "init") return this.pluginInit(ws, st, frame, send)
    if (st.a !== 1) {
      // no handshake on this socket: an init refusal must reach the plugin
      // as init ok:false, everything else as a nack it can classify
      return send(frame.op === "sync" ? { op: "nack", ok: false, error: "not attached", seq: frame.seq } : { op: "error", error: "not attached" })
    }
    if (frame.op === "hint") {
      // ephemeral live frame: relayed to the viewers, never stored. The
      // write gate is read from memory - a storage read per hint would
      // cost more rows than the hints save
      if (!(await this.gateOpen()) || String(message).length > 300000) return
      // whole items and parts pass the same masking the persisted frame
      // gets (tool paths, patch headers, session facts), from the cached
      // facts; a text suffix rides as-is: assistant text is never
      // rewritten at serve time, and a rewritten prefix would break its offset
      const facts = this.gate.facts
      const e = []
      for (const en of Array.isArray(frame.e) ? frame.e : []) {
        if (en?.i && typeof en.i === "object") {
          e.push({ i: redactItems([en.i], facts)[0] })
        } else if (en?.p && typeof en.p.p === "object" && typeof en.p.m === "string") {
          const wrapped = redactItems([{ type: "message", sessionID: en.p.s, data: { id: en.p.m, content: [en.p.p] } }], facts)[0]
          e.push({ p: { ...en.p, p: wrapped.data.content[0] } })
        } else {
          e.push(en)
        }
      }
      const s = JSON.stringify({ v: 2, op: "hint", rev: frame.rev, hseq: frame.hseq, e, ...(frame.snapshot === true ? { snapshot: true } : {}), ...(Array.isArray(frame.busy) ? { busy: frame.busy.filter((id) => !unsafeId(id)).slice(0, 64) } : {}) })
      for (const ws of this.state.getWebSockets("viewer")) {
        if (ws.readyState !== 1) continue
        try { ws.send(s) } catch {}
      }
      return
    }
    if (frame.op === "sync") {
      const [code, out] = await this.apply({ ...st.ident, viaSocket: true, data: frame.items ?? [], status: frame.status, seal: frame.seal === true, busy: frame.busy, why: frame.why })
      // echo the client frame seq: the plugin tracks pending per-chunk
      // and clears exactly what was acked. A refusal the frame itself
      // causes (its shape can never land) says so: the plugin sets the
      // frame aside instead of replaying it forever. The other refusals
      // are standing states with their own handling (gone, paused, gate,
      // quota, fair share).
      return send({ op: out.ok ? "ack" : "nack", ...out, seq: frame.seq, ...(code === 400 || code === 413 ? { reason: code === 413 ? "too_large" : "bad_frame", fatal: true } : {}) })
    }
    if (frame.op === "delete") {
      // this socket handler already runs inside the frame chain: the
      // marker lets the removal run there directly
      await this.fetch(new Request("https://do/remove", { method: "POST", headers: { "x-osh-chain": "1" }, body: JSON.stringify({ ...st.ident, viaSocket: true }) }))
      st.a = 0
      this.saveState(ws, st)
      return send({ op: "deleted" })
    }
    send({ op: "error", error: "unknown op" })
  }

  async pluginInit(ws, st, frame, send) {
    if (frame.create) {
      if (typeof frame.create.sessionID !== "string" || !frame.create.sessionID) return send({ op: "init", ok: false, error: "sessionID required" })
      // the id is the plugin's choice, so a taken id is a collision (or a
      // takeover attempt): refuse, never re-initialize over stored items
      if (await this.state.storage.get("meta")) {
        send({ op: "init", ok: false, error: "share exists" })
        try { ws.close(4009, "exists") } catch {}
        return
      }
      // identity: root bootstrap (ownerless), user token (owned, limits
      // enforced server-side), or anonymous on public servers
      let ident = { ownerId: null }
      let ttlMax = 0
      let ownerDefault = 0
      const root = !!st.token && !!this.env.CREATE_TOKEN && st.token === this.env.CREATE_TOKEN
      if (!root) {
        const chk = await this.authCall("/create-check", { token: st.token ?? "", ...(frame.create.set ? { set: frame.create.set } : {}) })
        if (!chk.ok) return send({ op: "init", ok: false, error: chk.error })
        ident = { ownerId: chk.userId ?? null, tokenId: chk.tokenId ?? null, tokenKind: chk.tokenKind ?? null }
        ttlMax = chk.ttlMaxHours ?? 0
        ownerDefault = chk.defaultTtlHours ?? 0
        // B4 Class A: the token's provisioned set overrides the client's
        // values (hoster policy - the client can still change them later
        // through the normal owner paths)
        if (chk.setA) {
          if (chk.setA.authLogin !== undefined) { frame.create.authLogin = chk.setA.authLogin; frame.create.authPassword = chk.setA.authPassword ?? "" }
          if (chk.setA.ttlHours !== undefined) frame.create.ttlHours = chk.setA.ttlHours
          else if (chk.setA.ttlDays !== undefined) frame.create.ttlDays = chk.setA.ttlDays
        }
      }
      // explicit ttlHours wins (legacy ttlDays converts); otherwise the
      // owner's stored default, re-clamped against token+server
      const ttlHours = clampTtlHours(ttlHoursFrom(frame.create) ?? (ownerDefault || undefined), this.env, ttlMax)
      // free-form labels from the plugin config (B5): string-to-string,
      // capped, stored under meta.custom and shown in admin listings
      const custom = {}
      if (frame.create.meta && typeof frame.create.meta === "object") {
        let n = 0
        for (const [mk, mv] of Object.entries(frame.create.meta)) {
          if (n >= 20) break
          if (typeof mk === "string" && typeof mv === "string" && mk.length <= 64 && mv.length <= 500) {
            custom[mk] = mv
            n++
          }
        }
      }
      const created = await this.createShare({
        sessionID: frame.create.sessionID,
        ttlHours,
        authLogin: frame.create.authLogin ?? "",
        authPassword: frame.create.authPassword ?? "",
        ...(frame.create.title ? { title: String(frame.create.title).slice(0, 300) } : {}),
        // born paused when the plugin's local tier says so: a live share
        // would read as an out-of-band unpause at its first probe
        ...(frame.create.paused === true ? { paused: true } : {}),
        ownerId: ident.ownerId,
        ...(ident.tokenId ? { creatorTokenId: ident.tokenId } : {}),
        ...(Object.keys(custom).length ? { custom } : {}),
      })
      if (!created.ok) return send({ op: "init", ok: false, error: created.error })
      if (ident.ownerId) {
        // best-effort: a registry hiccup must not cost the plugin its
        // handshake (the share exists either way; admin listings catch up)
        try { await this.authCall("/register", { userId: ident.ownerId, shareId: created.id, sessionID: frame.create.sessionID, ...(ident.tokenId ? { tokenId: ident.tokenId } : {}) }) } catch {}
      }
      Object.assign(st, { a: 1, ident: { ...ident, root }, checkedAt: Date.now() })
      this.saveState(ws, st)
      // auth mirrors what we just stored (the DO builds a gate only from
      // a full non-empty pair)
      return send({ op: "init", ok: true, id: created.id, secret: created.secret, rev: 0, status: frame.create.paused === true ? "paused" : "live", paused: frame.create.paused === true, ttlHours, policy: resolvePolicy(this.env), auth: !!(frame.create.authLogin && frame.create.authPassword), viewers: this.viewerCount(), joins: this.viewerJoins ?? 0, pace: paceAdvice(this.factor), caps: CAPS, atts: [], ...(root ? { gov: (await this.handshakeGov()).gov } : {}) })
    }
    if (frame.attach) {
      const ident = await this.socketIdentity(st.token)
      // explicit per-session TTL override changing mid-life: clamp it
      // exactly like create (server cap + the token's max). ident already
      // resolved the token's limits - no create-check (it burns a
      // daily-create slot)
      let attachTtl
      const rawHours = ttlHoursFrom(frame.attach)
      if (rawHours !== undefined) attachTtl = clampTtlHours(rawHours, this.env, ident.ttlMaxHours ?? 0)
      const ident2 = { ownerId: ident.ownerId ?? null, root: !!ident.root, tokenId: ident.tokenId ?? null, tokenKind: ident.tokenKind ?? null }
      // presence BEFORE the hashing awaits: /finalize must not read the
      // share as plugin-less mid-attach. attachShare re-runs the gate; a
      // refusal takes the mark back.
      Object.assign(st, { a: 1, ident: ident2, checkedAt: Date.now() })
      this.saveState(ws, st)
      const r = await this.attachShare({
        secret: frame.attach.secret ?? "",
        ...(ident.ownerId ? { ownerId: ident.ownerId } : {}),
        root: !!ident.root,
        tokenId: ident.tokenId ?? null,
        tokenKind: ident.tokenKind ?? null,
        authLogin: frame.attach.authLogin,
        authPassword: frame.attach.authPassword,
        ...(attachTtl ? { ttlHours: attachTtl } : {}),
      })
      if (!r.ok) {
        st.a = 0
        this.saveState(ws, st)
        return send({ op: "init", ok: false, error: r.error })
      }
      // read after the attach succeeded: a share that is gone must answer
      // that, and the governor's read has no row to read without one
      const hs = await this.handshakeGov()
      send({
        op: "init",
        ok: true,
        id: this.state.id.name,
        secret: frame.attach.secret,
        rev: r.rev,
        status: r.status,
        // no `data` payload: the plugin backfills from the host and
        // never reads attach data
        policy: resolvePolicy(this.env),
        auth: r.auth === true,
        paused: r.paused === true,
        viewers: this.viewerCount(),
        joins: this.viewerJoins ?? 0,
        pace: paceAdvice(hs.factor, hs.hintMs),
        // what this server resolves, and the payloads it already holds
        caps: CAPS,
        atts: await this.attachmentList(),
        ...(ident.root ? { gov: hs.gov } : {}),
      })
      // rows the share still holds from before the block format convert
      // now that the plugin is back, in bounded steps: a share that is
      // only read would keep them until its next write
      await this.convertShare()
      return
    }
    send({ op: "init", ok: false, error: "init needs create|attach" })
  }

  /** Create this share's record. Refuses when one exists (the caller
   * may have minted the id): re-initializing over stored items would hand
   * a new secret read access to the old content. */
  async createShare(body) {
    const id = this.state.id.name
    if (await this.state.storage.get("meta")) return { ok: false, error: "share exists" }
    const secret = randomId() + randomId()
    const now = Date.now()
    const auth = body.authLogin && body.authPassword ? await this.makeAuth(body.authLogin, body.authPassword) : null
    // the hashing awaited: a create for the same id may have landed since
    // the first check (a retried handshake, or the REST create route)
    if (await this.state.storage.get("meta")) return { ok: false, error: "share exists" }
    if (typeof body.sessionID !== "string" || !body.sessionID || body.sessionID.length > 256 || body.sessionID in Object.prototype) return { ok: false, error: "invalid session id" }
    const live = newLive({ rev: 0, status: "live", lastActive: now, pluginSeen: now })
    await this.state.storage.transaction(async (tx) => {
    await tx.put("meta", {
      secret,
      sessionID: body.sessionID,
      // sticky custom title: survives session renames once set ("" unset)
      title: typeof body.title === "string" && body.title ? body.title.slice(0, 300) : undefined,
      ttlHours: Number(body.ttlHours) > 0 ? Math.floor(Number(body.ttlHours)) : 90 * 24,
      createdAt: now,
      ownerId: body.ownerId ?? null,
      frozen: false,
      paused: body.paused === true ? true : undefined,
      auth,
      // which credential created this share (scoped-authority gate,
      // per-token listings, bulk freeze-by-token)
      creatorTokenId: body.creatorTokenId ?? null,
      // free-form labels from the plugin (B5), shown in admin listings
      custom: body.custom && typeof body.custom === "object" ? body.custom : {},
      tokens: [],
      attempts: { ips: {}, total: 0, lockUntil: 0 },
    })
    // rev, status and presence live on the content row from the start
    await tx.put("live", live)
    })
    try {
      // record rides in KV key METADATA - list() returns it inline, so
      // the admin shares view needs no per-key get (KV N+1)
      await this.env.SHARE_INDEX.put(`share:${id}`, "", {
        metadata: { createdAt: now, sessionID: body.sessionID, ownerId: body.ownerId ?? null, custom: kvCustom(body.custom) },
      })
      await this.env.SWEEPER.get(this.env.SWEEPER.idFromName("singleton")).fetch("https://sweeper/arm", { method: "POST" })
    } catch (e) {
      // KV write failed: without the index key the share is invisible to
      // purge AND the TTL sweeper (permanent orphan). Arm our own alarm
      // to retry the put until it lands (alarm() checks indexRetry).
      console.log("[init] index error (will retry)", e?.message || e)
      await this.state.storage.put("indexRetry", { id, sessionID: body.sessionID, ownerId: body.ownerId ?? null, createdAt: now, custom: kvCustom(body.custom) })
      try {
        await this.state.storage.setAlarm(Date.now() + 5 * 60000)
      } catch {}
    }
    return { ok: true, id, secret }
  }

  /** The plugin (re)joining an existing share: authorize, cancel a
   * pending finalize, apply the read gate and TTL override the attach
   * carries, and stamp the contact (one meta write: the stamp feeds the
   * TTL sweep and the presence-staleness check). */
  async attachShare(body) {
    const meta = await this.state.storage.get("meta")
    if (!meta) return { ok: false, error: "share not found" }
    const gate = this.writeGate(meta, body)
    if (gate) return { ok: false, error: gate }
    await this.cancelFinalize()
    // resume retroactively applies/updates/clears the read gate. The
    // hashing awaits, so the meta read happens AFTER it: a /set-opts
    // landing in between must not be overwritten by a stale copy.
    let nextAuth = null
    let authChanged = false
    if (body.authLogin !== undefined && body.authPassword !== undefined) {
      const wantAuth = body.authLogin && body.authPassword
      const sameAuth = wantAuth && meta.auth
        && meta.auth.loginHash === await pbkdf2(body.authLogin, meta.auth.salt)
        && meta.auth.passHash === await pbkdf2(body.authPassword, meta.auth.salt)
      if (wantAuth && !sameAuth) {
        nextAuth = await this.makeAuth(body.authLogin, body.authPassword)
        authChanged = true
      } else if (!wantAuth && meta.auth) {
        authChanged = true
      }
    }
    const fresh = await this.state.storage.get("meta")
    // removed while we hashed: never write the stale copy back (a share
    // with no index key is invisible to the sweeper - a permanent leak)
    if (!fresh) return { ok: false, error: "share not found" }
    if (authChanged) {
      if (nextAuth) {
        fresh.auth = nextAuth
        fresh.tokens = [] // credentials changed: viewers re-login
        fresh.attempts = { ips: {}, total: 0, lockUntil: 0 } // fresh lockout slate
        console.log("[attach] auth updated, tokens rotated")
      } else {
        fresh.auth = null
        console.log("[attach] auth removed (owner action)")
      }
    }
    // explicit per-session TTL override (clamped by the caller against
    // server + token caps): rebase the sweeper deadline. Shortening can
    // legitimately end an old page at once - that is the owner's ask.
    let ttlChanged = false
    if (Number.isFinite(Number(body.ttlHours)) && Number(body.ttlHours) > 0 && Math.floor(Number(body.ttlHours)) !== fresh.ttlHours) {
      fresh.ttlHours = Math.floor(Number(body.ttlHours))
      ttlChanged = true
      console.log("[attach] ttl updated to", fresh.ttlHours, "hours")
    }
    const now = Date.now()
    // presence and the TTL clock live on the content row (written only on
    // the frame chain, which this attach runs on); the control row is
    // rewritten only when the attach actually changed it
    const live = await this.state.storage.get("live")
    const controlChanged = authChanged || ttlChanged
    if (live && live.layout === LAYOUT) {
      const work = forkLive(live)
      work.pluginSeen = now
      work.lastActive = now
      await this.state.storage.put("live", work)
    } else {
      fresh.pluginSeen = now
      fresh.lastActive = now
    }
    if (controlChanged || !(live && live.layout === LAYOUT)) await this.state.storage.put("meta", fresh)
    const view = live && live.layout === LAYOUT ? { ...fresh, ...live, pluginSeen: now, lastActive: now } : fresh
    this.setGate(fresh)
    // `auth` reports the RESOLVED gate state so the plugin can tell a
    // half-pair no-op from a live gate (B2: ack-level gate assurance).
    return {
      ok: true,
      rev: view.rev ?? 0,
      status: displayStatus(view),
      sessionID: fresh.sessionID,
      auth: !!fresh.auth,
      // the server is the source of truth for the pause gate: the plugin
      // reconciles its local gate against this at every init-ok (a pause
      // cleared out-of-band - the osh console, a PATCH - otherwise left
      // the plugin parked forever, flushing every frame into pending)
      paused: !!fresh.paused,
    }
  }

  async listPrefix(prefix) {
    const out = []
    let cursor
    do {
      const page = await this.state.storage.list({ prefix, cursor })
      for (const [, v] of page) out.push(v)
      // pagination metadata is listComplete in the workers types; some
      // builds expose snake_case — accept both so big lists never
      // silently truncate at the 128-key page boundary
      const complete = page.listComplete ?? page.list_complete
      cursor = complete ? undefined : page.cursor
    } while (cursor)
    return out
  }

  // All items in storage, migrating a legacy single-blob share on first
  // touch. DO requests are serialized by input gates, so the read-shard-
  // write-delete migration can't interleave with a concurrent apply.
  // `live` (the content row) selects the layout: with it, message bodies
  // come from the window and the frozen rows and `i:` holds skeleton and
  // part rows only.
  async loadItems(live) {
    // the oldest layout becomes keyed rows before anything is listed
    if (!live) await this.migrateBlobOnRead()
    let out
    for (let attempt = 0; attempt < 2; attempt++) {
      const got = live ? await fullMessages(this.state.storage, live) : { items: [], missing: 0 }
      // unwrap the {r, i} / {d, i} storage envelope: full renders see live
      // items only — delete markers are invisible here and re-emitted as
      // tombstones by the delta reader. Bare values are pre-envelope items
      // (legacy migration) and pass through. On the content row's layout
      // the message bodies come from the store, and an `i:message/` row
      // (one a racing read-path migration left behind) is not an item.
      out = [...got.items]
      let cursor
      do {
        const page = await this.state.storage.list({ prefix: "i:", cursor })
        for (const [k, v] of page) {
          if (live && k.startsWith("i:message/")) continue
          if (v && typeof v === "object" && v.d === 1) continue
          if (v && typeof v === "object" && v.i !== undefined && v.r !== undefined) out.push(v.i)
          else out.push(v)
        }
        const complete = page.listComplete ?? page.list_complete
        cursor = complete ? undefined : page.cursor
      } while (cursor)
      if (!live || !got.missing) break
      // a seal rewrote a row between the hot-row read and the row reads:
      // once more, against the content row as it is now
      const fresh = await this.state.storage.get("live")
      if (!fresh || fresh.rev === live.rev) break
      live = fresh
    }
    return out
  }

  /** The oldest layout (one `items` blob) still becomes keyed rows on a
   * whole-share read, as it always did, but on the frame chain and in
   * one transaction: a share whose first sync is migrating it to the
   * content row at the same time must not be written twice. */
  async migrateBlobOnRead() {
    // a read that runs inside a transaction (a viewer's first frame, a
    // page) hands nothing: the move joins that transaction through
    // readTx, because a transaction() started from within another is
    // not allowed
    if (this.readTx) return this.migrateBlobIn(this.readTx)
    await this.enqueue(() => this.state.storage.transaction((t) => this.migrateBlobIn(t)))
  }

  /** Run a read inside one transaction. No sync lands while it builds its
   * answer, and no step of a sync's leftover frozen-row work rewrites a
   * row under it: a step moves rows without moving the rev, so a read
   * that loaded the content row before the step would miss every message
   * of a rewritten row and never retry. `readTx` is the transaction a
   * read runs in, for the one helper that may write (the oldest layout's
   * move). */
  async readTransaction(fn) {
    return this.state.storage.transaction(async (tx) => {
      this.readTx = tx
      try {
        return await fn()
      } finally {
        this.readTx = null
      }
    })
  }

  async migrateBlobIn(tx) {
    {
      const legacy = await tx.get("items")
      if (legacy === undefined) return
      const live = await tx.get("live")
      if (live && live.layout === LAYOUT) {
        await tx.delete("items") // the sync's migration left nothing to move
        return
      }
      for (const [k, v] of Object.entries(legacy)) await tx.put("i:" + k, v)
      await tx.delete("items")
      // a paged read that ran before this saw no message rows and may
      // have marked an empty index as built: it rebuilds from the rows
      const stale = []
      let cursor
      do {
        const page = await tx.list({ prefix: "idx:", cursor })
        for (const k of page.keys()) stale.push(k)
        const complete = page.listComplete ?? page.list_complete
        cursor = complete ? undefined : page.cursor
      } while (cursor)
      await tx.delete(["idxbuilt", ...stale])
    }
  }

  /** Build every session's index from the message rows, in bounded
   * storage pages, and write them. `onRows` hears how many rows the
   * build wrote, for the governor's count. `onlySid` writes just that
   * session's row: a sync's first touch of a session must not rewrite
   * every other session's too (a multi-session first share paid rows
   * per session per new session otherwise). */
  async buildIndexChunked(sid, onRows, onlySid = false) {
    const indexes = {}
    let cursor
    do {
      const page = await this.state.storage.list({ prefix: "i:message/", cursor })
      indexFromRows(indexes, [...page.values()])
      const complete = page.listComplete ?? page.list_complete
      cursor = complete ? undefined : page.cursor
    } while (cursor)
    indexFinish(indexes)
    let written = 0
    for (const [s, list] of Object.entries(indexes)) {
      if (onlySid && s !== sid) continue
      await this.state.storage.put(indexKey(s), list)
      written++
    }
    if (onRows) onRows(written)
    return indexes[sid] ?? []
  }

  /** The message index for a session. With the content row (`live`) it
   * is the merged view of the index buckets and the window, always
   * current. On the old layout it is built on first touch from the item
   * rows (bounded storage pages, no bodies held at once); the share's
   * marker holds the index shape it was built under: at the current shape
   * nothing is ever re-scanned, so a session with no index of its own
   * simply has no messages (or is not a session of this share at all) and
   * an anonymous `session=` for an unknown id costs one storage read. A
   * share marked under an older shape (a slot that did not exist yet) is
   * rebuilt exactly once. */
  async indexFor(sid, live, stats) {
    if (live) return (await sessionIndex(this.state.storage, live, sid, this.idxCache)).tuples
    const list = await this.state.storage.get(indexKey(sid))
    const built = await this.state.storage.get(INDEX_BUILT)
    if (built === INDEX_SCHEMA) return list ?? []
    if (stats) stats.rebuilt++
    const fresh = await this.buildIndexChunked(sid)
    await this.state.storage.put(INDEX_BUILT, INDEX_SCHEMA)
    return fresh
  }

  /** Every message of EVERY session, by the content row or by the old
   * indexes alone. The old-layout share's indexes are built first: a
   * share that was never read through the index has none, and a sum of
   * nothing let the whole-share render the ceiling exists to prevent (a
   * small root with a large child passed a root-only sum the same way). */
  async wholeShareBytes(live, rootSid) {
    if (live) return liveMessageBytes(live)
    await this.indexFor(rootSid)
    let total = 0
    let cursor
    do {
      const page = await this.state.storage.list({ prefix: "idx:", cursor })
      for (const list of page.values()) for (const t of list) total += t[2] || 0
      const complete = page.listComplete ?? page.list_complete
      cursor = complete ? undefined : page.cursor
    } while (cursor)
    return total
  }

  /** One page of message bodies for a session. `cursor` is the index
   * position the previous page started at (pages walk newest to oldest);
   * with `forward` it is the position the previous page ended at and the
   * page runs toward newer messages (the gap a seek jumped over).
   * Bodies are fetched per page in bounded key batches. A body its
   * locator names but a concurrent seal has already moved is re-read
   * once against the new content row, never dropped silently. `stats`
   * (optional) counts what the page read, for the answer's Server-Timing. */
  async messagePage(meta, live, sid, cursor, forward = false, budget = pageBudget(), stats) {
    let list
    if (live) {
      // the page is cut from ONE hot-row snapshot; a seal that moves a
      // row while the bodies are read is answered by cutting the page
      // once more against the content row that moved it (tuples, cursor
      // and total together, so the next page neither skips nor repeats a
      // row)
      let last = { items: [], cursor: null, total: 0 }
      let before
      for (let attempt = 0; attempt < 3; attempt++) {
        // a retry repeats the reads of the attempt before it: the answer
        // counts its last attempt only
        if (stats && before) Object.assign(stats, before)
        const idx = await sessionIndex(this.state.storage, live, sid, this.idxCache)
        list = idx.tuples
        const page = forward ? pageAfter(list, cursor, budget) : pageBefore(list, cursor, budget)
        if (!page) return { items: [], cursor: null, total: list.length }
        if (stats) before = { rows: stats.rows, old: stats.old, bytes: stats.bytes, window: stats.window }
        const got = await bodiesFor(this.state.storage, live, sid, page.tuples, idx, stats)
        last = { items: redactItems(got.items, meta.private), cursor: page.cursor, total: list.length }
        if (!got.missing) return last
        const fresh = await this.state.storage.get("live")
        if (!fresh || fresh.rev === live.rev) return last
        live = fresh
      }
      // still losing rows to seals: what the page has, with its cursor, is
      // better than an end-of-list the viewer would believe
      return last
    }
    // an older layout: the bodies are the per-message rows the index names
    // (an index still to be built is a whole-share scan: counted)
    list = await this.indexFor(sid, undefined, stats)
    const page = forward ? pageAfter(list, cursor, budget) : pageBefore(list, cursor, budget)
    if (!page) return { items: [], cursor: null, total: list.length }
    const items = []
    const keys = pageKeys(page.tuples)
    for (let i = 0; i < keys.length; i += 128) {
      const batch = keys.slice(i, i + 128)
      if (stats) stats.keys += batch.length
      const rows = await this.state.storage.get(batch)
      for (const k of batch) {
        const v = rows.get(k)
        if (!v || v.d === 1) continue
        items.push(v.i ?? v)
      }
    }
    return { items: redactItems(items, meta.private), cursor: page.cursor, total: list.length }
  }

  /** The first frame's handshake. Cases (delta frames only for clients
   * that ANNOUNCED capability - an old cached bundle treats any non-empty
   * first frame as the full set and would prune everything not in a
   * delta):
   *   since === rev  -> empty frame (nothing changed)
   *   since < rev, delta=1 -> DELTA frame (only items touched since,
   *                   tombstone markers re-emitted) - a reconnect no
   *                   longer re-transfers the whole share and re-folds
   *                   every item viewer-side
   *   else (no delta, or since > rev) -> FULL frame - since > rev means
   *                   the server rewound/recreated and the viewer MUST
   *                   prune what no longer exists */
  async firstFrame(url, meta, live) {
    const sinceRaw = url.searchParams.get("since")
    const since = sinceRaw === null ? NaN : Number(sinceRaw)
    const wantsDelta = url.searchParams.get("delta") === "1"
    const rev = meta.rev ?? 0
    const withPrivate = (prefix, itemsJson) => (meta.auth ? `${prefix},"private":${JSON.stringify(meta.private ?? {})},"items":${itemsJson}}` : `${prefix},"items":${itemsJson}}`)
    const prefix = `{"op":"frame",${meta.title ? `"title":${JSON.stringify(meta.title)},` : ""}"status":${JSON.stringify(displayStatus(meta))},"rev":${rev}${meta.busy ? `,"busy":${JSON.stringify(meta.busy)}` : ""}`
    if (Number.isFinite(since) && since === rev) {
      return `${prefix},"items":[]}`
    }
    // the viewer missed more than one response can carry: its catch-up
    // falls back to the paged boot below (and its fetch to a reload), so
    // a share past the single-response ceiling stays reachable
    const overBudget = wantsDelta && Number.isFinite(since) && since >= 0 && since < rev && (await this.deltaWithin(since, live)) === null
    if (wantsDelta && Number.isFinite(since) && since >= 0 && since < rev && !overBudget) {
      return `${prefix},"items":${JSON.stringify(redactItems(await this.itemsSince(since, live), meta.private))},"kind":"delta"}`
    }
    if (url.searchParams.get("paged") === "1") {
      // paged first frame: the skeleton, the message index and the
      // newest body page; the viewer fetches older pages over HTTP.
      // A gated share reaching here is authenticated, so the private
      // block rides along.
      const sid = meta.sessionID ?? ""
      // the oldest layout becomes keyed rows before the index is built
      if (!live) await this.migrateBlobOnRead()
      const body = await this.messagePage(meta, live, sid, null, false, pageBudget("first"))
      const skeleton = await this.skeletonItems(meta)
      // every session's index rides the first frame: subagent pages
      // page their own session without a second handshake (capped:
      // an absent index reads as "never fetched" viewer-side)
      const indexes = {}
      {
        const rootIdx = unsafeId(sid) ? [] : (await this.indexFor(sid, live)) ?? []
        indexes[sid] = rootIdx
        let tuples = rootIdx.length
        for (const it of skeleton) {
          const s = it.type === "session" ? (it.data?.id ?? "") : ""
          if (!s || Object.hasOwn(indexes, s)) continue
          const list = unsafeId(s) ? [] : (await this.indexFor(s, live)) ?? []
          indexes[s] = list
          tuples += list.length
          if (tuples > INDEX_TUPLE_CAP) break
        }
      }
      return `${prefix},"kind":"paged"${overBudget ? ',"reboot":true' : ""},"items":${JSON.stringify(body.items)},"index":${JSON.stringify({ skeleton, messages: indexes })},"cursor":${JSON.stringify(body.cursor)},"total":${body.total}${meta.auth ? `,"private":${JSON.stringify(meta.private ?? {})}` : ""}}`
    }
    // unpaged first frame: the whole share, as before. Past the
    // single-response ceiling it cannot be built in memory; the frame
    // says so and the viewer reloads paged.
    const whole = await this.wholeShareBytes(live, meta.sessionID)
    if (whole > MAX_CACHE_JSON) return `${prefix},"items":[],"paged":true,"error":"share exceeds the single-response limit"}`
    return withPrivate(prefix, JSON.stringify(redactItems(await this.loadItems(live), meta.private)))
  }

  /** The content-row delta under the single-response ceiling, or null
   * when it would exceed it (the bodies are not read for the answer). */
  async deltaWithin(since, live) {
    if (!live) {
      return (await this.wholeShareBytes(undefined, "")) > MAX_CACHE_JSON ? null : []
    }
    return deltaSince(this.state.storage, live, since, MAX_CACHE_JSON)
  }

  /** Every non-message item (session, model, prefs, diff, system_prompt,
   * tools): a handful of rows that every reader needs whole, read by their
   * own prefixes so no message body is touched. */
  async skeletonItems(meta) {
    const out = []
    for (const prefix of ["i:session/", "i:model/", "i:session_diff/", "i:prefs", "i:system_prompt/", "i:tools/"]) {
      let cursor
      do {
        const page = await this.state.storage.list({ prefix, cursor })
        for (const v of page.values()) {
          if (v && typeof v === "object" && v.d === 1) continue
          out.push(v && typeof v === "object" && v.i !== undefined && v.r !== undefined ? v.i : v)
        }
        const complete = page.listComplete ?? page.list_complete
        cursor = complete ? undefined : page.cursor
      } while (cursor)
    }
    return redactItems(out, meta.private)
  }

  /** Items changed since a rev (a catch-up delta): with the content row,
   * the window, the frozen rows a change touched, the delete markers, and
   * the skeleton and part rows; on the old layout, every `i:` row with a
   * newer rev. Tombstones included — a hard delete would be invisible to
   * the filter and undone content would resurrect until a full reload. */
  async itemsSince(since, live, maxBytes = Infinity) {
    let out = live ? await deltaSince(this.state.storage, live, since, maxBytes) : []
    if (out === null) return null
    let cursor
    do {
      const page = await this.state.storage.list({ prefix: "i:", cursor })
      for (const [k, v] of page) {
        if (live && k.startsWith("i:message/")) continue
        if (v && typeof v === "object" && v.i !== undefined && v.r !== undefined) {
          if ((v.r ?? 0) > since) out.push(v.i)
        } else if (since < 1) {
          out.push(v) // legacy unwrapped row: only visible to rev-0 readers
        }
      }
      // pagination metadata: accept both spellings - a runtime exposing
      // only one silently truncates at the first page (the H5 sweeper
      // class; listPrefix guards the same way)
      const complete = page.listComplete ?? page.list_complete
      cursor = complete ? undefined : page.cursor
    } while (cursor)
    return out
  }

  async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname
    // the object's own internal calls (https://do/...) are not requests
    if (url.hostname !== "do") this.countReq(1)
    const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } })

    if (path === "/ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (url.searchParams.get("role") === "plugin") {
        // the plugin's socket: no meta needed yet (a create lands on an
        // empty object); the bearer may ride the query or the auth frame
        const pair = new WebSocketPair()
        this.saveState(pair[1], { token: url.searchParams.get("token") ?? "", a: 0 })
        this.state.acceptWebSocket(pair[1], ["plugin"])
        return new Response(null, { status: 101, webSocket: pair[0] })
      }
      // browsers authenticate the WS with the session cookie
      const cookie = (req.headers.get("cookie") ?? "").split(";")
        .map((c) => c.trim().split("="))
        .filter(([k]) => k === `osh_${this.state.id.name}`)
        .map(([, ...v]) => v.join("="))[0] ?? ""
      // the first frame is built and the socket accepted inside ONE
      // transaction: the object takes no other event while it runs, so no
      // sync can land between the frame's state and the socket joining the
      // audience (a frame older than the viewer's `since` would be a
      // silent gap: nothing polls any more). That one read of the content
      // row serves the gate, the frame and the rev the frame carries.
      const pair = new WebSocketPair()
      let gate = null
      let frame = null
      let refused = 0
      let accepted = false
      try {
        await this.readTransaction(async () => {
          gate = await this.load()
          if (!gate.meta) {
            refused = 404
            return
          }
          if (gate.meta.auth && !(await this.validToken(cookie))) {
            refused = 401
            return
          }
          frame = await this.firstFrame(url, gate.meta, gate.live)
          this.saveState(pair[1], { v: 1, w: 1 })
          this.state.acceptWebSocket(pair[1], ["viewer"])
          accepted = true
          try {
            if (frame) pair[1].send(frame)
          } catch {
            // a viewer whose first frame did not land must not sit on a
            // silent socket: closed, it reconnects and asks again
            pair[1].close(1011, "first frame failed")
          }
        })
      } catch {
        // the transaction rolled back (a throw inside it undoes every
        // write): a socket it had accepted must not stay open beside a
        // failed handshake
        if (accepted) {
          try {
            pair[1].close(1011, "first frame failed")
          } catch {}
        }
        return new Response("first frame failed", { status: 500 })
      }
      if (refused === 404) return new Response("gone", { status: 404 })
      if (refused === 401) return new Response("auth required", { status: 401 })
      if (refused) return new Response("first frame failed", { status: 500 })
      // the socket is accepted and holds its frame: nothing that follows
      // may turn the handshake into a 500 beside an open viewer
      try {
        this.viewerJoins = (this.viewerJoins ?? 0) + 1
        this.notifyViewers()
        // viewer liveness for the private meta surface; write-throttled to
        // once a minute so reconnect storms cannot churn storage. Only that
        // one field lands, on the control row as it is NOW and on the frame
        // chain: a whole-row write from the copy read at the top of this
        // handler would revert a pause or a gate change made meanwhile.
        const nowMs = Date.now()
        if ((gate.control.lastViewerAt ?? 0) < nowMs - 60000) {
          await this.enqueue(() =>
            this.state.storage.transaction(async (tx) => {
              const fresh = await tx.get("meta")
              if (!fresh) return
              fresh.lastViewerAt = nowMs
              await tx.put("meta", fresh)
            }),
          )
        }
      } catch (e) {
        console.error("[share] viewer join bookkeeping failed:", e?.message || e)
      }
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    if (path === "/init" && req.method === "POST") {
      const body = await req.json()
      if (!body?.id || !body?.sessionID) return json(400, { ok: false, error: "id and sessionID required" })
      if (body.id !== this.state.id.name) return json(400, { ok: false, error: "id mismatch" })
      const created = await this.createShare(body)
      return json(created.ok ? 200 : 409, created.ok ? { ok: true, id: created.id, secret: created.secret } : created)
    }

    // REST opts editor (#13): PATCH /api/share/:id forwards here after
    // identity resolution. Mirrors the attach-sync mutations (auth
    // rotate/removal, TTL rebase) plus custom-label updates (the KV
    // index record carries them for admin listings).
    if (path === "/set-opts" && req.method === "POST") {
      const body = await req.json()
      const meta = await this.state.storage.get("meta")
      if (!meta) return json(404, { ok: false, error: "share not found" })
      const gate = this.writeGate(meta, body)
      if (gate) return json(403, { ok: false, error: gate })
      // credential updates hash first and land on a FRESH meta: the
      // hashing awaits, and a socket sync landing in between must not be
      // reverted by a stale whole-object write
      let nextAuth = null
      let authChanged = false
      if (body.authLogin !== undefined && body.authPassword !== undefined) {
        const wantAuth = body.authLogin && body.authPassword
        const sameAuth = wantAuth && meta.auth
          && meta.auth.loginHash === await pbkdf2(body.authLogin, meta.auth.salt)
          && meta.auth.passHash === await pbkdf2(body.authPassword, meta.auth.salt)
        if (wantAuth && !sameAuth) {
          nextAuth = await this.makeAuth(body.authLogin, body.authPassword)
          authChanged = true
        } else if (!wantAuth && meta.auth) {
          authChanged = true
        }
      }
      const live = await this.state.storage.get("meta")
      if (!live) return json(404, { ok: false, error: "share not found" })
      if (authChanged) {
        if (nextAuth) {
          live.auth = nextAuth
          live.tokens = []
          live.attempts = { ips: {}, total: 0, lockUntil: 0 }
          console.log("[set-opts] auth updated, tokens rotated")
        } else {
          live.auth = null
          console.log("[set-opts] auth removed (owner action)")
        }
      }
      if (Number.isFinite(Number(body.ttlHours)) && Number(body.ttlHours) > 0) {
        live.ttlHours = Math.floor(Number(body.ttlHours))
        console.log("[set-opts] ttl updated to", live.ttlHours, "hours")
      }
      if (body.custom !== undefined) live.custom = body.custom ?? {}
      // sticky custom title: "" clears (live session title applies again).
      // Root summary + render cache follow so /meta and fresh loads agree.
      if (body.title !== undefined) {
        live.title = body.title === "" ? undefined : String(body.title).slice(0, 300)
        if (live.summaries && live.summaries[live.sessionID]) {
          live.summaries[live.sessionID].title = live.title ?? live.summaries[live.sessionID].title
        }
        console.log("[set-opts] title", live.title ? "set" : "cleared")
      }
      // write-pause (freeze-parity, self-served): data writes reject while
      // paused; PATCH stays open so the same flag unpauses. No rev bump -
      // viewers get a status-only frame so the page says "paused" (and
      // back to the stored status) without touching content
      if (body.paused !== undefined) {
        const wasPaused = !!live.paused
        live.paused = body.paused === true ? true : undefined
        console.log("[set-opts] paused", !!live.paused)
        if (wasPaused !== !!live.paused) {
          // the status and rev the viewers must hear live on the content
          // row (`live` here is the control row)
          const { meta: shown } = await this.load()
          // the control row in hand carries the pause being written (the
          // stored one still has the old flag)
          await this.broadcast({ op: "frame", status: displayStatus({ paused: !!live.paused, status: shown.status }), rev: shown.rev ?? 0, items: [] })
          if (wasPaused && !live.paused && shown.status === "live") {
            // unpause with the plugin gone: re-arm the finalize clock
            // (the backstop stood down for the whole pause; without this
            // an unpaused dead share stays "live" forever)
            const after = resolvePolicy(this.env).finalizeAfterMs
            if (after > 0 && !this.pluginAttached()) {
              const at = Date.now() + after
              await this.state.storage.put("finalizeAt", at)
              const cur = await this.state.storage.getAlarm()
              if (cur === null || cur > at) await this.state.storage.setAlarm(at)
            }
          }
        }
      }
      this.setGate(live)
      await this.state.storage.put("meta", live)
      // keep the KV index record honest when labels changed
      if (body.custom !== undefined) {
        try {
          await this.env.SHARE_INDEX.put(`share:${this.state.id.name}`, "", {
            metadata: { createdAt: live.createdAt, sessionID: live.sessionID, ownerId: live.ownerId, creatorTokenId: live.creatorTokenId ?? null, custom: kvCustom(live.custom) },
          })
        } catch {}
      }
      return json(200, { ok: true, ttlHours: live.ttlHours ?? Math.floor((live.ttlDays ?? 90) * 24), auth: !!live.auth, custom: live.custom ?? {}, title: live.title ?? "", paused: !!live.paused })
    }

    if (path === "/auth" && req.method === "POST") {
      const body = await req.json()
      const ip = req.headers.get("x-ip") ?? "unknown"
      const meta = await this.state.storage.get("meta")
      if (!meta) return json(404, { ok: false, error: "share not found" })
      if (!meta.auth) return json(200, { ok: true, note: "no auth required" })

      const now = Date.now()
      const attempts = meta.attempts ?? { ips: {}, total: 0, lockUntil: 0 }
      const ipState = attempts.ips[ip] ?? { fails: 0, lockUntil: 0, streak: 0 }
      attempts.ips[ip] = ipState

      const lockedFor = Math.max(ipState.lockUntil - now, attempts.lockUntil - now)
      if (lockedFor > 0) {
        return json(429, { ok: false, error: "locked", retryAfterMs: lockedFor })
      }

      const [loginHash, passHash] = await Promise.all([
        pbkdf2(body.login ?? "", meta.auth.salt),
        pbkdf2(body.password ?? "", meta.auth.salt),
      ])
      // the hashing awaited: stamp the attempt counters on a FRESH meta,
      // never on the copy read before it (a sync landing in between would
      // be reverted by the stale write)
      const live = await this.state.storage.get("meta")
      if (!live) return json(404, { ok: false, error: "share not found" })
      if (!live.auth) return json(200, { ok: true, note: "no auth required" })
      if (loginHash !== live.auth.loginHash || passHash !== live.auth.passHash) {
        ipState.fails += 1
        ipState.streak += 1
        ipState.at = now
        attempts.total += 1
        if (ipState.fails >= 5) {
          ipState.lockUntil = now + Math.min(60000 * 2 ** (ipState.streak - 5), 86400000)
          ipState.fails = 0
        }
        if (attempts.total >= 20) attempts.lockUntil = now + 86400000
        // bound the tracker: a distributed probe must not grow meta (the
        // 2 MB storage cap would eventually wedge the whole share) — keep
        // the 100 most recent source IPs
        const ips = Object.entries(attempts.ips)
        if (ips.length > 100) {
          ips.sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
          attempts.ips = Object.fromEntries(ips.slice(0, 100))
        }
        live.attempts = attempts
        await this.state.storage.put("meta", live)
        const retryAfterMs = Math.max(ipState.lockUntil - now, attempts.lockUntil - now, 0)
        return json(401, { ok: false, error: "wrong credentials", retryAfterMs })
      }

      // success: reset this IP, mint a session token (max 5, LRU)
      delete attempts.ips[ip]
      attempts.total = Math.max(0, attempts.total - 1)
      // a global lock that has fully elapsed no longer counts: without
      // this, one failure per day kept the share read-locked forever
      if (attempts.lockUntil && attempts.lockUntil <= now) {
        attempts.lockUntil = 0
        attempts.total = 0
      }
      const token = randomId() + randomId()
      live.tokens = [{ token, expires: now + 7 * 86400000 }, ...(live.tokens ?? [])].slice(0, 5)
      live.attempts = attempts
      live.lastViewerAt = now
      await this.state.storage.put("meta", live)
      const cookie = `osh_${this.state.id.name}=${token}; Path=/; Max-Age=${7 * 86400}; HttpOnly; Secure; SameSite=Lax`
      // the router translates this into a real Set-Cookie header
      return json(200, { setCookie: cookie, body: { ok: true } })
    }

    if (path === "/sync" && req.method === "POST") {
      const body = await req.json()
      // through the frame chain like a socket sync: concurrent applies
      // otherwise read the same meta and overwrite each other's rev
      const [code, out] = await this.enqueue(() => this.apply(body))
      // a refusal the request's own shape causes is final for it (same
      // contract as the socket's nack)
      return json(code, code === 400 || code === 413 ? { ...out, reason: code === 413 ? "too_large" : "bad_frame", fatal: true } : out)
    }

    if (path.startsWith("/attachment/")) {
      // one stored payload for the viewer (the attachments block at the
      // top of this file). The read gate is /data's.
      const hash = (path.match(/^\/attachment\/([0-9a-f]{64})$/) ?? [])[1]
      if (!hash || req.method !== "GET") return json(404, { error: "not found" })
      const { meta } = await this.load()
      if (!meta) return json(404, { error: "not found" })
      if (meta.auth && !(await this.validToken(url.searchParams.get("token") ?? ""))) return json(401, { authRequired: true })
      // one read transaction: a sweep may be moving payloads inside their
      // row, and an index read before it with a row read after it would
      // slice the wrong bytes
      const found = await this.readTransaction(async () => {
        const got = await this.readAttachment(hash)
        if (got) return got
        // a share still on the first payload format converts now: its
        // plugin may be offline for a while yet
        return (await this.state.storage.get("live"))?.attAt ? "legacy" : null
      })
      let entry = found
      if (found === "legacy") {
        await this.convertShare()
        entry = await this.readTransaction(() => this.readAttachment(hash))
      }
      if (!entry || entry === "legacy") return json(404, { error: "no such attachment" })
      return attachmentResponse(hash, entry, req.headers.get("if-none-match") ?? "", !!meta.auth)
    }

    if (path === "/data") {
      const token = url.searchParams.get("token") ?? ""
      // `since` handshake for a one-shot catch-up (same shape as the WS):
      // only when the caller PASSED it (Number(null) is 0, which would
      // collide with a fresh share's rev 0). A catch-up is not presence:
      // the viewer is not counted and nothing is armed.
      const sinceRaw = url.searchParams.get("since")
      if (sinceRaw !== null && Number.isFinite(Number(sinceRaw))) {
        const since = Number(sinceRaw)
        // one transaction: the content row, the delta and the rev the
        // answer carries come from ONE state of the share (no seal can
        // move a row under the read, no sync can land inside it), and a
        // sync landing after it is simply the next delta: the viewer asks
        // again from the rev this answer carries
        const [code, body] = await this.readTransaction(async () => {
          const cur = await this.load()
          if (!cur.meta) return [404, { data: [], status: "gone", rev: 0 }]
          if (cur.meta.auth && !(await this.validToken(token))) return [401, { authRequired: true }]
          const rev = cur.meta.rev ?? 0
          const head = { v: 2, status: displayStatus(cur.meta), rev, ...(cur.meta.title ? { title: cur.meta.title } : {}), ...(cur.meta.busy ? { busy: cur.meta.busy } : {}) }
          if (since === rev) return [200, { ...head, data: [] }]
          const delta = await this.itemsSince(since, cur.live, MAX_CACHE_JSON)
          if (delta === null) return [413, { error: "share exceeds the single-response limit", paged: true }]
          return [200, { ...head, data: redactItems(delta, cur.meta.private) }]
        })
        return json(code, body)
      }
      // one transaction for the whole read (see readTransaction): the
      // answer is serialized outside it, so the lock covers the reads only
      const [code, out, reads] = await this.readTransaction(async () => {
        const { meta, live } = await this.load()
        if (!meta) return [404, { data: [], status: "gone", rev: 0 }]
        if (meta.auth && !(await this.validToken(token))) {
          return [401, { authRequired: true }]
        }
      // Paged read (`paged=1`): the skeleton plus the message index come
      // whole (a few KB); message bodies arrive one page at a time, newest
      // first, so the isolate never holds a whole share. `cursor` continues
      // an earlier page; a gated share reaching here is authenticated, so
      // its private block rides the first page.
      const paged = url.searchParams.get("paged") === "1"
      if (paged) {
        const cursorRaw = url.searchParams.get("cursor")
        const cursor = cursorRaw === null ? null : Number(cursorRaw)
        // `at` seeks: the page ENDING at this index position (the target
        // message plus what precedes it within the page budget), so a
        // jump to a far turn is one request instead of a page per step
        const atRaw = url.searchParams.get("at")
        const at = atRaw === null ? null : Number(atRaw)
        // the root session unless a subagent page asks for its own. The
        // name becomes a key of plain-object maps: one that collides with
        // Object.prototype is refused, never looked up.
        const asked = url.searchParams.get("session")
        if (asked !== null && (unsafeId(asked) || asked.length > 256)) return [400, { error: "invalid session" }]
        const sid = asked || meta.sessionID || ""
        // the oldest layout becomes keyed rows before the index is built
        if (!live) await this.migrateBlobOnRead()
        const forward = url.searchParams.get("dir") === "after"
        // `budget=first|chunk` picks a smaller page (see pageBudget): the
        // viewer asks for `first` on a session's first page and `chunk`
        // while scrolling; bulk readers (search, copy, export) send nothing
        const budget = pageBudget(url.searchParams.get("budget"))
        // what the answer had to load, on the wire as Server-Timing: the
        // object's clock does not advance while it executes, so a slow
        // page can only be explained by its reads. A row from before the
        // block format deserializes every item in it to answer for a few
        const stats = { rows: 0, old: 0, bytes: 0, window: 0, layout: live ? "content" : "legacy", keys: 0, rebuilt: 0 }
        const boot = { skeleton: 0, sessions: 0, tuples: 0 }
        const body = at !== null && Number.isFinite(at)
          ? await this.messagePage(meta, live, sid, Math.max(1, Math.min(at, (await this.indexFor(sid, live, stats))?.length ?? 1)), false, budget, stats)
          : await this.messagePage(meta, live, sid, Number.isFinite(cursor) ? cursor : null, forward, budget, stats)
        const payload = {
          v: 2,
          data: body.items,
          status: displayStatus(meta),
          rev: meta.rev ?? 0,
          cursor: body.cursor,
          total: body.total,
          ...(meta.title ? { title: meta.title } : {}),
          ...(meta.busy ? { busy: meta.busy } : {}),
        }
        if (cursorRaw === null && at === null) {
          // a first page carries indexes: the asked session's own always,
          // and - only on the BOOT frame (no session named) - every other
          // session's, capped so pathological shares fall back to
          // per-session on demand (a session the cap leaves out reads as
          // "never fetched" viewer-side and fetches its own index with its
          // first page)
          const skeleton = await this.skeletonItems(meta)
          boot.skeleton = skeleton.length
          const indexes = {}
          let tuples = 0
          if (sid && !unsafeId(sid)) {
            indexes[sid] = (await this.indexFor(sid, live, stats)) ?? []
            tuples += indexes[sid].length
          }
          // the BOOT frame (no session named) carries every session's
          // index; a named session's first fetch (a subagent page) carries
          // only its own - the boot frame already delivered the rest, and
          // re-shipping the root's index on every child open was the bulk
          // of the answer
          if (!url.searchParams.get("session")) {
            for (const it of skeleton) {
              const s = it.type === "session" ? (it.data?.id ?? "") : ""
              if (!s || Object.hasOwn(indexes, s)) continue
              const list = unsafeId(s) ? [] : (await this.indexFor(s, live, stats)) ?? []
              indexes[s] = list
              tuples += list.length
              if (tuples > INDEX_TUPLE_CAP) break
            }
          }
          boot.sessions = Object.keys(indexes).length
          boot.tuples = tuples
          payload.index = { skeleton, messages: indexes }
          if (meta.auth) payload.private = meta.private ?? {}
        }
        const described = [`page;desc="layout=${stats.layout} frozenRows=${stats.rows} oldRows=${stats.old} readKB=${Math.round(stats.bytes / 1024)} windowBodies=${stats.window} keyRows=${stats.keys} indexRebuilt=${stats.rebuilt}"`]
        if (payload.index) described.push(`boot;desc="skeleton=${boot.skeleton} sessions=${boot.sessions} tuples=${boot.tuples}"`)
        return [200, { page: payload }, described.join(", ")]
      }
      // Unpaged callers get the whole share in one response, as before. A
      // share past the single-response ceiling cannot be rendered that way
      // within the isolate's memory: refuse with the reason instead of
      // dying on the render.
      const whole = await this.wholeShareBytes(live, meta.sessionID)
      if (whole > MAX_CACHE_JSON) {
        return [413, { error: "share exceeds the single-response limit", bytes: whole, paged: true }]
      }
        const items = redactItems(await this.loadItems(live), meta.private)
        return [200, { whole: { items, meta } }]
      })
      // the keys are checked only on a 200: a refusal's own body has
      // fields of its own (the 413 says `paged: true`)
      if (code === 200 && out?.page) {
        const headers = { "content-type": "application/json", "cache-control": "no-store" }
        if (reads) headers["server-timing"] = reads
        return new Response(JSON.stringify(out.page), { status: 200, headers })
      }
      if (code === 200 && out?.whole) {
        const { items, meta } = out.whole
        const title = meta.title ? `"title":${JSON.stringify(meta.title)},` : ""
        const dataStr = `{"v":2,${title}"data":${JSON.stringify(items)},"status":${JSON.stringify(displayStatus(meta))},"rev":${meta.rev ?? 0}${meta.busy ? `,"busy":${JSON.stringify(meta.busy)}` : ""}`
        const privJson = meta.auth && meta.private && Object.keys(meta.private).length ? `,"private":{${JSON.stringify(meta.private).slice(1, -1)}}` : ""
        return new Response(dataStr + privJson + "}", { status: 200, headers: { "content-type": "application/json" } })
      }
      return json(code, out)
    }

    if (path === "/snapshot") {
      const [code, out] = await this.readTransaction(async () => {
        const { meta, live } = await this.load()
        if (!meta) return [404, { error: "gone" }]
        if (meta.auth && !(await this.validToken(url.searchParams.get("token") ?? ""))) {
          return [401, { authRequired: true }]
        }
        const whole = await this.wholeShareBytes(live, meta.sessionID)
        if (whole > MAX_CACHE_JSON) {
          return [413, { ok: false, error: "share exceeds the single-response limit", bytes: whole }]
        }
        const items = redactItems(await this.loadItems(live), meta.private)
        // the payloads the messages reference, embedded: an offline page
        // has no server to fetch them from (bounded: past the cap a
        // reference shows as not available offline)
        const attachments = {}
        let attChars = 0
        const attix = await readAttix(this.readTx)
        for (const hash of referencedHashes(items)) {
          if (attChars >= ATT_SNAPSHOT_MAX_CHARS) break
          const entry = await readAttachment(this.readTx, hash, attix)
          if (!entry) continue
          const data = encodeBase64(entry.bytes)
          attachments[hash] = { mime: entry.m ?? "application/octet-stream", data }
          attChars += data.length
        }
        return [200, { island: { items, meta, attachments } }]
      })
      if (code !== 200 || !out?.island) return json(code, out)
      {
        const { items, meta, attachments } = out.island
        // root session = the session item without a parent (children of
        // subagent calls carry parentID); fallback to the first session
        let sessionID = ""
        for (const it of items) {
          if (it.type === "session" && it.data && !it.data.parentID) { sessionID = it.data.id ?? ""; break }
        }
        if (!sessionID) {
          const s = items.find((i) => i.type === "session")
          sessionID = s?.data?.id ?? ""
        }
        // `<` is escaped so no string in the share data can terminate the
        // host <script> element early. Only a GATED share's snapshot (read by
        // an authenticated viewer) carries the private block.
        const islandBody = JSON.stringify(items).replace(/</g, "\\u003c")
        const privJson = meta.auth && meta.private && Object.keys(meta.private).length ? `,"private":{${JSON.stringify(meta.private).slice(1, -1)}}` : ""
        const attsJson = Object.keys(attachments).length ? `,"attachments":${JSON.stringify(attachments).replace(/</g, "\\u003c")}` : ""
        const island = `{"items":${islandBody}${attsJson},"status":${JSON.stringify(displayStatus(meta))},"rev":${meta.rev ?? 0},"sessionID":${JSON.stringify(sessionID)}${meta.title ? `,"title":${JSON.stringify(meta.title)}` : ""}${privJson},"branding":${JSON.stringify(resolveBrandingObj(this.env))}}`
        return json(200, { ok: true, island, status: displayStatus(meta), rev: meta.rev ?? 0, sessionID })
      }
    }

    if (path === "/og") {
      // per-share embed meta for crawlers: title/stat line only for
      // UNGATED shares (a link preview must not leak what a gated share
      // contains — those answer gated:true and the card stays generic)
      const { meta, live } = await this.load()
      if (!meta) return json(404, { ok: false })
      const gated = !!meta.auth
      if (gated) {
        return json(200, { ok: true, gated: true, title: "", status: displayStatus(meta), rev: meta.rev ?? 0, stats: {} })
      }
      // counts come from the message index and the skeleton rows: no
      // message body is loaded for a stat line
      const root = meta.sessionID ?? ""
      const skeleton = await this.skeletonItems(meta)
      let title = ""
      let model = ""
      for (const it of skeleton) {
        if (it.type === "session" && it.data && (it.data.id === root || !it.data.parentID)) title = title || it.data.title || ""
        if (it.type === "model" && it.sessionID === root && !model) model = it.data?.name ?? ""
      }
      const list = (await this.indexFor(root, live)) ?? []
      let turns = 0
      let tools = 0
      let first = 0
      let last = 0
      for (const t of list) {
        const c = t[1] || 0
        if (c) {
          if (!first || c < first) first = c
          if (c > last) last = c
        }
        if (t[3] === "user") turns++
        tools += t[4] || 0
      }
      // sticky custom title wins over the live session title
      if (meta.title) title = meta.title
      return json(200, { ok: true, gated, title: title || "shared session", status: displayStatus(meta), rev: meta.rev ?? 0, stats: { turns, tools, durationMs: first && last ? last - first : 0, model } })
    }


    if (path === "/meta" && req.method === "GET") {
      const { meta, control } = await this.load()
      if (!meta) return json(404, { error: "not found" })
      // authority resolved by the router (root or owner); the DO compares
      // against its own records - a scoped token must be the creator.
      // Paramless calls are DO-internal (status hydration): the router is
      // the only path in and it always stamps identity, so allow those.
      if (url.searchParams.has("ownerId") || url.searchParams.has("root")) {
        if (!url.searchParams.get("root")) {
          const ownerId = url.searchParams.get("ownerId")
          const tokenId = url.searchParams.get("tokenId")
          const scoped = url.searchParams.get("tokenKind") === "scoped"
          if (scoped ? tokenId !== meta.creatorTokenId : ownerId !== meta.ownerId) {
            return json(403, { ok: false, error: scoped ? "scoped tokens read meta of shares they created" : "not your share" })
          }
        }
      }
      const summaries = meta.summaries ?? (await this.backfillSummaries(control))
      const ttlH = meta.ttlHours ?? Math.floor((meta.ttlDays ?? 90) * 24)
      // explicit whitelist, not a blocklist spread: meta carries viewer
      // lockout state (attempts.ips) and the private facts block, which
      // have no business leaving the DO
      return json(200, {
        ok: true,
        sessionID: meta.sessionID,
        title: meta.title ?? null,
        status: displayStatus(meta),
        rev: meta.rev ?? 0,
        createdAt: meta.createdAt,
        lastActive: meta.lastActive,
        pluginSeen: meta.pluginSeen,
        // a plugin socket attached to the object right now (presence;
        // pluginSeen is the last write)
        pluginAttached: this.pluginAttached(),
        lastViewerAt: meta.lastViewerAt,
        ownerId: meta.ownerId ?? null,
        creatorTokenId: meta.creatorTokenId ?? null,
        frozen: !!meta.frozen,
        paused: !!meta.paused,
        custom: meta.custom ?? {},
        summaries,
        auth: meta.auth ? { set: true } : null,
        viewerSessions: meta.tokens?.length ?? 0,
        // the TTL runs from the last WRITE (the sweep prunes on
        // lastActive + ttl): a share that keeps syncing stays alive, and
        // the reported expiry moves with every sync
        expiresAt: ttlH > 0 ? (meta.lastActive ?? meta.createdAt ?? 0) + ttlH * 3600000 : 0,
        ttlHours: ttlH,
      })
    }

    if (path === "/plugin-gone" && req.method === "POST") {
      // the plugin's last socket closed without a goodbye.
      // Arm a DO alarm (survives eviction, unlike timers); the plugin
      // reconnecting cancels it in attachShare. No-op for already-settled
      // shares — graceful exits flush completed/error BEFORE closing.
      const { meta } = await this.load()
      if (!meta) return json(404, { ok: true })
      if (meta.status !== "live") return json(200, { ok: true, note: "settled" })
      const after = resolvePolicy(this.env).finalizeAfterMs
      if (after <= 0) return json(200, { ok: true, note: "finalize disabled" })
      const at = Date.now() + after
      await this.state.storage.put("finalizeAt", at)
      const cur = await this.state.storage.getAlarm()
      if (cur === null || cur > at) await this.state.storage.setAlarm(at)
      return json(200, { ok: true, finalizeAt: at })
    }

    if (path === "/finalize" && req.method === "POST") {
      // settle-as-interrupted if the plugin is still gone and still live;
      // called by the alarm and by the sweeper's backstop pass. On the
      // frame chain: the status flip is a content-row write, and a sync
      // landing beside it must never overwrite it (or be overwritten)
      return this.serialized(req, async () => {
        const { meta, live } = await this.load()
        if (!meta) return json(404, { ok: true })
        // presence outranks the stored clock: a plugin socket attached to
        // this object is alive whatever pluginSeen says (turn mode and long
        // unwatched intervals write nothing for hours)
        if (this.pluginAttached()) {
          await this.cancelFinalize()
          this.stalePresence(meta)
          return json(200, { ok: true, note: "plugin attached" })
        }
        await this.state.storage.delete("finalizeAt")
        if (meta.status !== "live") return json(200, { ok: true, note: "settled" })
        // a paused share keeps its last status by design - the backstop
        // must not flip it to interrupted while the owner holds the pause
        if (meta.paused) return json(200, { ok: true, note: "paused" })
        const after = resolvePolicy(this.env).finalizeAfterMs
        if ((meta.pluginSeen ?? meta.createdAt ?? 0) + after > Date.now()) {
          return json(200, { ok: true, note: "plugin alive recently" })
        }
        const rev = (meta.rev ?? 0) + 1
        if (live) {
          const work = forkLive(live)
          work.status = "interrupted"
          // nobody works in an interrupted share: the set the plugin left
          // behind must not outlive it on every envelope
          work.busy = {}
          work.rev = rev
          await this.state.storage.put("live", work)
        } else {
          // a share never written since the content row existed still
          // carries its status on the control row
          const control = await this.state.storage.get("meta")
          control.status = "interrupted"
          control.rev = rev
          await this.state.storage.put("meta", control)
        }
        await this.broadcast({ op: "frame", status: "interrupted", rev, items: [], busy: {} })
        console.log("[finalize] share interrupted:", this.state.id.name)
        return json(200, { ok: true, status: "interrupted" })
      })
    }

    if (path === "/remove" && req.method === "POST") {
      // on the frame chain: a sync must not resurrect a share whose
      // rows were just deleted (the socket's own delete call carries the
      // chain marker, since it already runs inside the chain)
      return this.serialized(req, async () => {
        const body = await req.json()
        const { meta } = await this.load()
        if (!meta) return json(404, { ok: true })
        const control = await this.state.storage.get("meta")
        const gate = this.writeGate(control, body)
        if (gate) return json(403, { ok: false, error: gate })
        await this.unregister(control)
        try { await this.env.SHARE_INDEX.delete(`share:${this.state.id.name}`) } catch {}
        await this.broadcast({ op: "frame", status: "gone", rev: (meta.rev ?? 0) + 1, items: [] })
        await this.state.storage.deleteAll()
        return json(200, { ok: true })
      })
    }

    if (path === "/remove-all" && req.method === "POST") {
      // Internal-only (sweeper/admin): the public router never routes here.
      return this.serialized(req, async () => {
        const control = await this.state.storage.get("meta")
        if (control) await this.unregister(control)
        await this.broadcast({ op: "frame", status: "gone", rev: 1, items: [] })
        await this.state.storage.deleteAll()
        try { await this.env.SHARE_INDEX.delete(`share:${this.state.id.name}`) } catch {}
        return json(200, { ok: true })
      })
    }

    // Internal (AuthDO fan-out): freeze/unfreeze a share's edits. Viewing
    // is unaffected - a frozen share is read-only until unfrozen or TTL.
    if (path === "/set-frozen" && req.method === "POST") {
      const body = await req.json()
      const meta = await this.state.storage.get("meta")
      if (!meta) return json(404, { ok: true })
      meta.frozen = !!body.frozen
      this.setGate(meta)
      await this.state.storage.put("meta", meta)
      console.log("[set-frozen]", this.state.id.name, body.frozen ? "frozen" : "unfrozen")
      return json(200, { ok: true })
    }

    // Internal (AuthDO rotate): re-point a scoped token's share at its
    // successor so rotation never orphans the pages it created
    if (path === "/set-creator-token" && req.method === "POST") {
      const body = await req.json()
      const meta = await this.state.storage.get("meta")
      if (!meta) return json(404, { ok: true })
      meta.creatorTokenId = body.tokenId ?? null
      await this.state.storage.put("meta", meta)
      return json(200, { ok: true })
    }

    // Internal (AuthDO reassign): move ownership to another user; the
    // rescue path for lost identities also clears any freeze. Accepts
    // ownerId|userId (the AuthDO RPC sends {userId}).
    if (path === "/set-owner" && req.method === "POST") {
      const body = await req.json()
      const meta = await this.state.storage.get("meta")
      if (!meta) return json(404, { ok: false })
      meta.ownerId = body.ownerId ?? body.userId ?? null
      meta.frozen = false
      this.setGate(meta)
      await this.state.storage.put("meta", meta)
      try {
        await this.env.SHARE_INDEX.put(`share:${this.state.id.name}`, "", { metadata: { createdAt: meta.createdAt, sessionID: meta.sessionID, ownerId: meta.ownerId, custom: kvCustom(meta.custom) } })
      } catch {}
      return json(200, { ok: true })
    }

    return json(404, { error: "not found" })
  }

  /** Cancel a pending finalize: drop the marker and, unless an index
   * write retry still needs the alarm, clear it. */
  async cancelFinalize() {
    if (!(await this.state.storage.get("finalizeAt"))) return
    await this.state.storage.delete("finalizeAt")
    if (await this.state.storage.get("indexRetry")) return
    try {
      await this.state.storage.setAlarm(null)
    } catch {
      // this build rejects null: the alarm still fires, and /finalize
      // sees a plugin attached and stands down
    }
  }

  /** Write gate: per-share secret, owner token (ownerId resolved by the
   * caller from a validated user token — never client-asserted), the
   * root bootstrap, or an attached plugin socket (its handshake already
   * passed this gate). A frozen owner rejects EVERY path, valid secret
   * included; viewing is never gated here. Returns "" or an error word. */
  writeGate(meta, body) {
    if (body?.root === true) return ""
    if (body?.viaSocket) return meta.frozen ? "frozen" : ""
    if (body?.secret && body.secret === meta.secret) return meta.frozen ? "frozen" : ""
    if (body?.ownerId && meta.ownerId && body.ownerId === meta.ownerId) {
      if (meta.frozen) return "frozen"
      // SCOPED tokens reach only the shares they created; FULL tokens
      // (absent kind = pre-2a caller) reach every owner share
      if (body.tokenKind === "scoped") return body.tokenId && body.tokenId === meta.creatorTokenId ? "" : "forbidden"
      return ""
    }
    return "forbidden"
  }

  /** Drop this share from its owner's registry (best-effort). */
  async unregister(meta) {
    if (!meta?.ownerId) return
    try {
      await this.env.AUTH_DO.get(this.env.AUTH_DO.idFromName("singleton")).fetch("https://auth/unregister", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shareId: this.state.id.name, userId: meta.ownerId }),
      })
    } catch {}
  }

  async makeAuth(login, password) {
    const salt = randomId() + randomId()
    const [loginHash, passHash] = await Promise.all([pbkdf2(login, salt), pbkdf2(password, salt)])
    return { salt, loginHash, passHash }
  }

  async validToken(token) {
    if (!token) return false
    const meta = await this.state.storage.get("meta")
    const now = Date.now()
    const tokens = (meta?.tokens ?? []).filter((t) => t.expires > now)
    const hit = tokens.find((t) => t.token === token)
    if (!hit) return false
    if (tokens.length !== (meta?.tokens ?? []).length) {
      meta.tokens = tokens
      await this.state.storage.put("meta", meta)
    }
    return true
  }

  /** The daily row quota, once exhausted, fails every write until it
   * resets at 00:00 UTC: answer a nack the plugin parks on, instead of a
   * storage error that reads as a dead socket and reconnect-loops all
   * night. A partial write is safe: nothing was acknowledged, and the
   * replay upserts by key. */
  async apply(body) {
    try {
      return await this.applyInner(body)
    } catch (e) {
      // a payload that does not hash to its name can never land as it is:
      // final for the frame, like a frame the server will never take
      if (e instanceof BadAttachment) return [400, { ok: false, error: e.message }]
      if (/exceeded|quota|daily limit/i.test(String(e?.message || e))) return [429, { ok: false, error: "quota exceeded", quota: true }]
      throw e
    }
  }

  /** One plugin frame, one transaction, then as many bounded steps as
   * its frozen-row work needs (store.mjs BLOCK_BUDGET). The share's
   * content lives on the content row: the frame's messages fold into its
   * window, the window seals when full or when the frame ends a session
   * backfill (`seal`), and the row is written once per transaction
   * whatever the frame changed. Skeleton items keep a key each, behind a
   * guard that skips a row the share already holds byte for byte (every
   * plugin activation backfills the whole session; a lost ack replays its
   * chunk). A frame that lands nothing answers `noop`: no row, no rev, no
   * broadcast. Death before a commit leaves the previous state (or, for
   * a later step, the state the step before committed) and the plugin's
   * replay recomputes the same result. */
  async applyInner(body) {
    const control = await this.state.storage.get("meta")
    if (!control) return [404, { ok: false, error: "share not found" }]
    const gate = this.writeGate(control, body)
    if (gate) return [403, { ok: false, error: gate }]
    // user pause: same effect as a freeze, self-served - data writes stop,
    // the page keeps its last status. PATCH /set-opts stays open to unpause.
    if (control.paused && ((body.data ?? []).length || body.status)) {
      return [423, { ok: false, error: "share paused" }]
    }
    const stored = await this.state.storage.get("live")
    const current = stored && stored.layout === LAYOUT ? stored : control
    const shown = () => displayStatus({ paused: control.paused, status: current.status })
    // a session the share dropped (another tool's, see pruneSessions)
    // lands nothing again, whatever item of it a plugin re-sends
    const dropped = stored?.dropped
    const droppedSome = !!dropped && Object.keys(dropped).length > 0
    // a frame whose items all belong to dropped sessions is no probe: it
    // is answered as a frame that landed nothing, and its chunk is retired
    // ...unless this frame may take the session back (below, inside the
    // transaction): a task call of a session that stays may name it, or
    // a prompt of its own may carry the plugin's back-link stamp. Its
    // record can arrive one frame before its call (a plugin flushing
    // between the two), so the items must get through to be judged
    const maybe = new Set()
    if (droppedSome) {
      const final = new Map()
      for (const raw of body.data ?? []) {
        if (raw?.type !== "message" || typeof raw?.data?.id !== "string") continue
        if (raw.del) final.delete(raw.data.id)
        else final.set(raw.data.id, raw)
      }
      // the record of a remembered session may bring it back (a stored
      // call of its parent): whatever the frame carries of it gets through
      for (const raw of body.data ?? []) {
        if (raw?.type === "session" && typeof raw?.data?.id === "string" && Object.hasOwn(dropped, raw.data.id)) maybe.add(raw.data.id)
      }
      for (const raw of final.values()) {
        const sid = itemSession(raw) || control.sessionID
        const stamped = (raw?.data?.type === "user" || raw?.data?.role === "user") && typeof raw?.data?.metadata?.toolCallID === "string"
        // a dropped session's messages say nothing, but a prompt of its own
        // with the back-link stamp proves it a subagent
        if (Object.hasOwn(dropped, sid)) {
          if (stamped) maybe.add(sid)
          continue
        }
        if (stamped) maybe.add(sid)
        for (const p of raw?.data?.content ?? []) {
          if (p?.type !== "tool") continue
          const child = p.state?.metadata?.sessionID ?? p.state?.metadata?.sessionId ?? p.metadata?.sessionID ?? p.metadata?.sessionId
          if (typeof child === "string" && child) maybe.add(child)
        }
      }
    }
    // a session's record always gets through: tiny, and it is what the
    // decision inside the transaction is made from
    const allDropped = droppedSome && (body.data ?? []).length > 0 && (body.data ?? []).every((raw) => raw?.type !== "session" && Object.hasOwn(dropped, itemSession(raw)) && !maybe.has(itemSession(raw)))
    const data = droppedSome ? (body.data ?? []).filter((raw) => raw?.type === "session" || !Object.hasOwn(dropped, itemSession(raw)) || maybe.has(itemSession(raw))) : body.data
    // a PROBE sync (no items, no status, no working set) is the parked
    // plugin asking "still paused?": answer as a read. It must not bump
    // rev, write a row, count as plugin contact (that would keep a
    // parked+dead share alive forever) or rebroadcast - the probe repeats
    // every 30s. A frame that names the working set is not a probe
    // (the probe never carries one)
    if (!(data ?? []).length && !body.status && body.busy === undefined && !allDropped) {
      return [200, { ok: true, rev: current.rev ?? 0, status: shown(), paused: !!control.paused, probe: true, viewers: this.viewerCount(), joins: this.viewerJoins ?? 0 }]
    }
    // Wave 3 data-inventory split: pmeta items (machine-local facts:
    // directory/worktree) never become public item shards - they merge
    // into the control row's private block and reach only AUTHENTICATED
    // viewers via the envelope's private block. A pmeta tombstone drops
    // that session's entry. Storage stays capped (few hundred bytes per
    // session). They change the control row only when their content did.
    const priv = control.private && typeof control.private === "object" ? { ...control.private } : {}
    const rest = []
    const summaries = control.summaries && typeof control.summaries === "object" ? { ...control.summaries } : {}
    let summariesDirty = false
    for (const raw of data ?? []) {
      // an attachment is one payload up to the plugin's own cap, sent only
      // to a server that resolves references: it is never clipped
      const it = raw?.type === "attachment" ? raw : fitItem(raw)
      if (it?.type === "pmeta") {
        const sid = it.sessionID ?? it.data?.id ?? ""
        if (unsafeId(sid)) return [400, { ok: false, error: "invalid id" }]
        if (it.del) delete priv[sid]
        else if (sid && it.data && typeof it.data === "object") {
          const clean = {}
          for (const [k, v] of Object.entries(it.data)) {
            if (typeof v === "string" && v.length <= 512 && k.length <= 32) clean[k] = v
          }
          priv[sid] = clean
        }
        continue
      }
      rest.push(it)
      // session summaries for the private meta surface: title/agent/
      // parent/model per session, stamped at write so /meta never scans
      if (it.type === "session" && it.data && typeof it.data === "object") {
        const sid = it.sessionID ?? it.data.id ?? ""
        if (it.del && sid) {
          if (summaries[sid]) {
            delete summaries[sid]
            summariesDirty = true
          }
        } else if (sid) {
          const next = {
            // a sticky custom title overrides the root session's title in
            // listings (admin/CLI) the same way it does on the page
            title: sid === control.sessionID && control.title ? control.title.slice(0, 200) : typeof it.data.title === "string" ? it.data.title.slice(0, 200) : "",
            agent: typeof it.data.agent === "string" ? it.data.agent : "",
            parentID: typeof it.data.parentID === "string" ? it.data.parentID : null,
            model: it.data.model && typeof it.data.model === "object" ? String(it.data.model.id ?? "") : "",
            version: typeof it.data.version === "string" ? it.data.version : "",
            updated: Date.now(),
          }
          // a re-sent session item with the same facts is not a change
          if (!sameSummary(summaries[sid], next)) {
            summaries[sid] = next
            summariesDirty = true
          }
        }
      }
    }
    let privChanged = JSON.stringify(priv) !== JSON.stringify(control.private && typeof control.private === "object" ? control.private : {})
    // one op per key: last-arrival action, so the broadcast order can
    // never contradict the storage result (a frame holding [tombstone K,
    // upsert K] must leave K live on the viewer too). Messages fold into
    // the content row; every other item type keeps a key of its own.
    // message and session ids become keys of plain objects on the content
    // row: a name that collides with Object.prototype would be read as
    // something it is not. opencode mints ids with a prefix; this is the
    // trust boundary for anything else.
    // (an item may carry no session id at all: prefs and diff items do not)
    for (const it of rest) {
      if (unsafeId(it.data?.id) || unsafeId(it.sessionID) || unsafeId(it.data?.sessionID)) return [400, { ok: false, error: "invalid id" }]
    }
    const skeleton = new Map()
    const msgs = new Map()
    const atts = new Map() // attachment hash -> item, last arrival wins
    for (const it of rest) {
      if (it.type === "message" && it.data?.id) {
        const named = it.sessionID ?? it.data?.sessionID
        let sid = named || control.sessionID || ""
        if (!named) {
          // a delete that names no session can only be placed for a
          // message the window knows; a sealed one would be recorded
          // under the wrong session and stay listed where it lives
          const known = stored?.winMeta?.[it.data.id]?.[0]
          if (it.del && !known) return [400, { ok: false, error: "a delete names its session" }]
          if (known) sid = known
        }
        if (unsafeId(sid)) return [400, { ok: false, error: "invalid id" }]
        msgs.set(it.data.id, { sid, id: it.data.id, item: it, del: !!it.del })
        continue
      }
      if (it.type === "attachment") {
        // a payload moved out of a message too large for the item cap: it
        // is never a page item and never broadcast, the viewer fetches it
        // by hash (GET .../attachment/<hash>)
        const data = it.data
        if (!data || typeof data.hash !== "string" || !ATT_HASH_RE.test(data.hash) || typeof data.data !== "string") return [400, { ok: false, error: "bad attachment" }]
        if (data.data.length > ATT_MAX_B64) return [413, { ok: false, error: "attachment too large", reason: "too_large", fatal: true }]
        atts.set(data.hash, it)
        continue
      }
      const key = itemKey(it)
      if (!key) continue
      const shard = "i:" + key
      const prev = skeleton.get(shard)
      if (prev) {
        prev.it = it
        prev.del = !!it.del
      } else {
        skeleton.set(shard, { shard, it, del: !!it.del })
      }
    }
    const statusChanged = !!body.status && STATUSES.has(body.status) && body.status !== (current.status ?? "live")
    // the governor reads its context before anything is written: past its
    // fair share with slack, a frame carrying items is refused until a
    // retry (a status-only frame is one row and always lands). The
    // context works on a copy of the hot scalars: a refusal writes nothing.
    const hot0 = hotOf(current)
    const gov = await this.governCtx(hot0)
    // the last chunk of a session backfill empties the window, so the
    // content row a share rests on is small; a replay that lands nothing
    // seals nothing
    const forceSeal = body.seal === true
    // this transaction's frozen-row budget (store.mjs): what exceeds it
    // is left on the content row and finished by the steps below
    const budget = newBudget()
    let out
    try {
      out = await this.state.storage.transaction(async (tx) => {
      const io = countingIo(tx)
      // a share still on an older layout moves to the content row inside
      // this write: afterwards it is new, never half. The migration itself
      // lands the share (its rows are writes), whatever the frame changed.
      const migrating = !(stored && stored.layout === LAYOUT)
      const work = migrating ? forkLive((await migrateLegacy(tx, control, hot0, io)).live) : forkLive(stored)
      Object.assign(work, hot0)
      // the working set rides whatever this frame lands. A frame that only
      // moved it lands on that alone: one row, no rev (nothing a viewer
      // holds changed; its frame carries the set the way it carries the
      // status). A frame that lands nothing leaves the stored one
      let busyChanged = false
      if (body.busy !== undefined) {
        const next = busySet(body.busy)
        busyChanged = !sameBusy(work.busy, next)
        work.busy = next
      }
      // rows from before the block format convert inside this write, on
      // the frame's own row budget: nothing a viewer sees changes, so
      // the rev stands; what the budget leaves, the steps below finish
      const converted = work.fmt === ROW_FORMAT ? 0 : await convertRows(tx, work, io, budget)
      // sessions another tool started under the shared one go: what the
      // share stored while a plugin older than the task-named rule synced
      // them, once; and the frame's own record of one, every time. Dropped
      // on the frame's own budget; what the frame carries of them lands
      // nothing, and their summaries and private facts go with them
      const pending = []
      for (const op of skeleton.values()) if (!op.del && op.it?.type === "session" && op.it.data && typeof op.it.data === "object") pending.push(op.it.data)
      // what the frame's own messages say (they are stored only below):
      // the children its task calls name, by the session that made the
      // call (one of them is no candidate whatever its record says), and
      // the sessions whose prompt carries the plugin's back-link stamp
      const frameNamed = new Map()
      const frameLinked = new Set()
      for (const op of msgs.values()) {
        if (op.del) continue
        // a prompt with the back-link stamp proves its session a subagent
        // even when that session is remembered as dropped
        if ((op.item?.data?.type === "user" || op.item?.data?.role === "user") && typeof op.item?.data?.metadata?.toolCallID === "string") frameLinked.add(op.sid)
        // a dropped session's calls say nothing
        if (Object.hasOwn(work.dropped ?? {}, op.sid)) continue
        for (const p of op.item?.data?.content ?? []) {
          if (p?.type !== "tool") continue
          const child = p.state?.metadata?.sessionID ?? p.state?.metadata?.sessionId ?? p.metadata?.sessionID ?? p.metadata?.sessionId
          if (typeof child !== "string" || !child) continue
          if (!frameNamed.has(op.sid)) frameNamed.set(op.sid, new Set())
          frameNamed.get(op.sid).add(child)
        }
      }
      // a payload of a session goes with it unless a kept message of the
      // frame still shows it (one payload, one hash)
      const dropAttsOf = (sid) => {
        for (const [hash, it] of atts) {
          if (itemSession(it) !== sid) continue
          const ref = `media:${hash}`
          if (![...msgs.values()].some((op) => !op.del && JSON.stringify(op.item).includes(ref))) atts.delete(hash)
        }
      }
      // sessions this frame takes back (a call of their parent, a stamped
      // prompt of their own) land again. Every other candidate the
      // up-front filter let through is cleared of the frame here
      const takenBack = (await takeBackSessions(tx, work, frameNamed, frameLinked, pending)).length > 0
      for (const [id, op] of msgs) if (Object.hasOwn(work.dropped ?? {}, op.sid)) msgs.delete(id)
      for (const [shard, op] of skeleton) if (Object.hasOwn(work.dropped ?? {}, itemSession(op.it))) skeleton.delete(shard)
      for (const sid of Object.keys(work.dropped ?? {})) {
        dropAttsOf(sid)
        // what the frame said of a session that stays dropped is no
        // change: its summary and private facts go with it again
        delete priv[sid]
        delete summaries[sid]
      }
      const pruned = await pruneSessions(tx, work, io, budget, { pending, root: control.sessionID, named: frameNamed, linked: frameLinked })
      for (const sid of pruned.dropped) {
        if (Object.hasOwn(summaries, sid)) {
          delete summaries[sid]
          summariesDirty = true
        }
        if (Object.hasOwn(priv, sid)) {
          delete priv[sid]
          privChanged = true
        }
        for (const [id, op] of msgs) if (op.sid === sid) msgs.delete(id)
        for (const [shard, op] of skeleton) if (itemSession(op.it) === sid) skeleton.delete(shard)
        dropAttsOf(sid)
      }
      // both against the control row: a frame that only spoke of dropped
      // sessions changed neither, and moves no rev (Bun parity)
      summariesDirty = JSON.stringify(summaries) !== JSON.stringify(control.summaries && typeof control.summaries === "object" ? control.summaries : {})
      privChanged = JSON.stringify(priv) !== JSON.stringify(control.private && typeof control.private === "object" ? control.private : {})
      // deletes an earlier step left behind (its object died between two
      // steps) finish first, out of the same block budget
      const drained = await drainDeferred(tx, work, io, budget)
      const rev = (work.rev ?? 0) + 1
      const changed = []
      // skeleton items: a stored row that is byte-identical is not a write
      // (a session item's time.updated alone is not a change either)
      const skKeys = [...skeleton.keys()]
      const storedSk = new Map()
      for (let i = 0; i < skKeys.length; i += 128) {
        for (const [k, v] of await tx.get(skKeys.slice(i, i + 128))) storedSk.set(k, v)
      }
      for (const op of skeleton.values()) {
        const s = storedSk.get(op.shard)
        if (s && typeof s === "object") {
          if (s.d === 1) {
            if (op.del) continue // the same tombstone again
          } else if (!op.del && sameItem(s.i, op.it)) {
            continue
          }
        }
        await io.put(op.shard, op.del ? { d: 1, r: rev, i: op.it } : { r: rev, i: op.it })
        changed.push(op.it)
      }
      // legacy v1 part shards die with their message: opencode's cleanup
      // removes the message without per-part events. Gated on a real
      // delete: an unconditional cascade runs one list per message.
      const hardDels = []
      for (const op of msgs.values()) {
        if (!op.del) continue
        let cursor
        do {
          const page = await tx.list({ prefix: "i:part/" + op.id + "/", cursor })
          for (const k of page.keys()) hardDels.push(k)
          const complete = page.listComplete ?? page.list_complete
          cursor = complete ? undefined : page.cursor
        } while (cursor)
      }
      if (hardDels.length) await io.delete(hardDels)
      const ops = []
      for (const op of msgs.values()) {
        const json = JSON.stringify(op.item)
        ops.push({ sid: op.sid, id: op.id, item: op.item, del: op.del, json, h: op.del ? "" : await hashJson(json) })
      }
      // (the attachment sweep below reads what this frame changed)
      const r = await applyMessages(tx, work, ops, rev, io, budget)
      // a seal an earlier transaction could not finish (its object died
      // between the steps) is owed by the content row itself: the replay
      // that follows lands nothing new, so the frame alone cannot say
      const owedSeal = work.sealOwed === true
      const sealNow = owedSeal || (forceSeal && (changed.length > 0 || r.changed.length > 0 || migrating))
      const sealed = await sealIfNeeded(tx, work, io, sealNow, budget)
      // a forced seal that ran out of budget is owed to the steps: the
      // window left behind may be too small for an unforced seal. The
      // debt rides the content row until a transaction finishes it
      if (sealNow) {
        budget.owed = true
        work.sealOwed = budget.deferred
      }
      if (work.gc.length) {
        await io.delete(work.gc)
        work.gc = []
      }
      // the frame's payloads, then (once the window and the rows are final)
      // the payloads nothing shows any more. A frame that changed no
      // message body cannot have orphaned one, and scans only for the
      // daily sweep
      const attGone = []
      const attStored = await storeAttachments(tx, work, atts, io)
      const attSwept = await gcAttachments(tx, work, io, { sweepOnly: r.changed.length === 0, grace: attGcGrace(this.env), every: attGcEvery(this.env), gone: attGone })
      // what the frame changed besides the share's layout; a pure
      // migration writes rows but moves no rev (nothing a viewer holds
      // changed) and broadcasts nothing
      const content = changed.length > 0 || r.changed.length > 0 || sealed > 0 || statusChanged || summariesDirty || privChanged
      // a finished debt is a write even when nothing else changed: the
      // cleared flag must reach the content row. A payload stored or swept
      // is a write too, and moves no rev: no page ever listed it
      const landed = migrating || converted > 0 || pruned.rows > 0 || pruned.marked || pruned.dropped.length > 0 || takenBack || content || busyChanged || drained > 0 || attStored > 0 || attSwept > 0 || (owedSeal && work.sealOwed === false)
      // past its fair share with slack, a frame that would write is refused
      // here, on what it would REALLY write (a frame whose items are all
      // stored already costs nothing and must not park the plugin); the
      // throw rolls the transaction back, so nothing of it lands
      if (landed && (skeleton.size || msgs.size || atts.size > 0) && overFair(gov.rows, gov.fair, true)) throw new FairRefusal()
      const base = { paused: !!control.paused, viewers: this.viewerCount(), joins: this.viewerJoins ?? 0 }
      if (!landed) {
        // nothing to land: no row, no rev, no broadcast. The ack still
        // carries what the plugin reads from every ack.
        const hintMs = hintMsFor((work.govReqs ?? 0) + this.reqCount, gov.reqFair, work.govHintMs ?? 0)
        return [200, { ok: true, rev: work.rev ?? 0, noop: true, status: displayStatus({ paused: control.paused, status: work.status }), ...base, pace: paceAdvice(this.factor, hintMs), ...(body.root ? { gov: this.govInfo(gov, work) } : {}) }]
      }
      const rev2 = content ? rev : (work.rev ?? 0)
      work.rev = rev2
      work.lastActive = Date.now()
      work.pluginSeen = Date.now()
      if (statusChanged) work.status = body.status
      // the governor's counters ride the hot row; their state (factor,
      // demand sample, the request count and the hint stage it ratcheted)
      // leaves on it for whichever instance wakes next
      const metaPut = summariesDirty || privChanged ? 1 : 0
      const wrote = io.rows + 1 + metaPut
      work.govRows = gov.rows + wrote
      work.govK = addCounts(work.govK, { ...io.kinds, content: 1, control: metaPut })
      work.govT = addCounts(work.govT, { [triggerOf(body.why)]: wrote })
      work.govReqs = (work.govReqs ?? 0) + this.reqCount
      work.govHintMs = hintMsFor(work.govReqs, gov.reqFair, work.govHintMs ?? 0)
      const pace = this.governUpdate(gov, wrote, work)
      if (metaPut) {
        // the control row has writers off this chain (pause, freeze, auth):
        // only the two fields this frame changed land, on the row as it is
        // NOW, so a change that landed while this frame was prepared is
        // never reverted
        const fresh = await tx.get("meta")
        if (fresh) {
          if (summariesDirty) fresh.summaries = summaries
          if (privChanged) fresh.private = priv
          control.summaries = fresh.summaries
          control.private = fresh.private
          await io.put("meta", fresh)
        }
      }
      await io.put("live", work)
      return [200, { ok: true, rev: rev2, noop: !content && !busyChanged, ...(migrating ? { migrated: true } : {}), status: displayStatus({ paused: control.paused, status: work.status }), busy: work.busy, ...base, pace, ...(attGone.length ? { attsGone: attGone } : {}), ...(body.root ? { gov: this.govInfo(gov, work) } : {}), _changed: content ? [...changed, ...r.changed] : [] }]
      })
    } catch (e) {
      if (e instanceof FairRefusal) return [429, { ok: false, error: "share over its daily row share", fair: true, retryMs: FAIR_RETRY_MS }]
      throw e
    }
    // frozen-row work the frame's transaction could not finish runs on,
    // one bounded transaction at a time until nothing is left: the object
    // serves other requests between steps, and the ack waits for the last
    if (budget.deferred) {
      let more = true
      let stepRows = 0
      for (let step = 0; more && step < 64; step++) {
        const s = await this.state.storage.transaction((tx) => this.finishStep(tx, budget.owed))
        more = s.more
        stepRows += s.rows
      }
      // the ack's numbers were built before the steps ran
      if (out[1]?.gov) out[1].gov.rows += stepRows
    }
    if (out[1] && !out[1].noop) {
      this.reqCount = 0
      this.setGate(control)
      const { _changed, ...ack } = out[1]
      await this.broadcast({ op: "frame", status: ack.status, rev: ack.rev, items: redactItems(_changed, control.private), ...(out[1].busy ? { busy: out[1].busy } : {}) })
      return [out[0], ack]
    }
    return out
  }

  /** One bounded step of a frame's leftover frozen-row work: the rows
   * still to convert (a share from before the block format), then the
   * deletes still waiting for their rows, then the seal the frame
   * started (a forced one runs to the end, an unforced one only while
   * the window is over its threshold), BLOCK_BUDGET rows in all across
   * the three, then the content row. Each step is its own transaction, so
   * the object serves other requests in between and a death between
   * steps loses nothing (the next write drains first). A step that finds
   * nothing to do writes nothing. */
  async finishStep(tx, owed = false) {
    const io = countingIo(tx)
    const work = forkLive((await tx.get("live")) ?? {})
    const budget = newBudget()
    // the session prune comes first: it loads no row, only deletes
    const prune = work.pruned === PRUNE_VERSION ? { complete: false } : await pruneSessions(tx, work, io, budget, { mark: false, root: (await tx.get("meta"))?.sessionID })
    if (work.fmt !== ROW_FORMAT) await convertRows(tx, work, io, budget)
    if (!budget.deferred) await drainDeferred(tx, work, io, budget)
    if (!budget.deferred) await sealIfNeeded(tx, work, io, owed, budget)
    if (owed) work.sealOwed = budget.deferred
    if (work.gc.length) {
      await io.delete(work.gc)
      work.gc = []
    }
    // a step that writes the content row anyway marks the share as passed
    // for free
    if (prune.complete && (io.rows || owed || budget.deferred)) work.pruned = PRUNE_VERSION
    if (!io.rows && !owed && !budget.deferred) return { more: false, rows: 0 }
    const wrote = io.rows + 1
    work.govRows = (work.govRows ?? 0) + wrote
    work.govK = addCounts(work.govK, { ...io.kinds, content: 1 })
    work.govT = addCounts(work.govT, { upkeep: wrote })
    await io.put("live", work)
    return { more: budget.deferred, rows: wrote }
  }

  /** Bring a share up to date when the plugin attaches: rows from before
   *  the block format convert, and sessions another tool started under
   *  the shared one are dropped (the first write marks the share as
   *  passed). Bounded steps until nothing is left. No rev moves and
   *  nothing is broadcast: readers saw the same messages before. The
   *  rows count toward the day's budget like any write; a share left
   *  with more than these steps take goes on inside its next write. */
  async convertShare() {
    for (let step = 0; step < 64; step++) {
      const cur = await this.state.storage.get("live")
      // a share without a content row (an older layout) becomes this one
      // inside its first write, blocks included
      if (!cur || cur.layout !== LAYOUT) return
      if (cur.fmt === ROW_FORMAT && cur.pruned === PRUNE_VERSION) return
      const s = await this.state.storage.transaction((tx) => this.finishStep(tx, false))
      if (!s.more) return
    }
  }

  /** The governor's numbers for a root-token ack. */
  govInfo(gov, hot) {
    return { rows: Math.round(hot.govRows ?? gov.rows), fair: Math.round(gov.fair), n: this.advice.n, budget: Math.max(1, Number(this.env.DAILY_ROW_BUDGET) || ROW_BUDGET_PER_DAY), reqs: Math.round((hot.govReqs ?? 0) + this.reqCount), bytes: storedBytes(hot), kinds: hot.govK ?? {}, triggers: hot.govT ?? {} }
  }

  /** One-time session summaries for shares created before summaries were
   *  stamped at write: session shards are few (one per session), so a
   *  prefix scan is bounded by session count, never message volume. The
   *  result caches into meta so the scan runs once per share. */
  async backfillSummaries(meta) {
    const summaries = {}
    try {
      let cursor
      do {
        const page = await this.state.storage.list({ prefix: "i:session/", cursor })
        for (const row of page.values()) {
          const it = row?.i
          if (row?.d || it?.type !== "session" || !it.data) continue
          const sid = it.sessionID ?? it.data.id ?? ""
          if (!sid) continue
          summaries[sid] = {
            title: typeof it.data.title === "string" ? it.data.title.slice(0, 200) : "",
            agent: typeof it.data.agent === "string" ? it.data.agent : "",
            parentID: typeof it.data.parentID === "string" ? it.data.parentID : null,
            model: it.data.model && typeof it.data.model === "object" ? String(it.data.model.id ?? "") : "",
            version: typeof it.data.version === "string" ? it.data.version : "",
            updated: 0,
          }
        }
        cursor = page.list_complete ? undefined : page.cursor
      } while (cursor)
    } catch {}
    meta.summaries = summaries
    await this.state.storage.put("meta", meta)
    return summaries
  }

  async broadcast(frame) {
    // serialize ONCE per frame, send the same string to every socket —
    // per-socket stringify burned V× the CPU on every sync chunk (Bun
    // parity: its broadcast already stringifies once)
    const s = JSON.stringify({ v: 2, ...frame })
    for (const ws of this.state.getWebSockets("viewer")) {
      try { ws.send(s) } catch {}
    }
  }

  // finalize alarm: plugin gone without goodbye past the window
  async alarm() {
    this.countReq(1)
    // index-write retry (a failed KV index put at /init would otherwise
    // orphan the share from purge + TTL sweeps) — then finalize backstop;
    // both may be pending, so NO early return after the retry
    const retry = await this.state.storage.get("indexRetry")
    if (retry) {
      try {
        await this.env.SHARE_INDEX.put(`share:${retry.id}`, "", { metadata: { createdAt: retry.createdAt, sessionID: retry.sessionID, ownerId: retry.ownerId, custom: kvCustom(retry.custom) } })
        await this.env.SWEEPER.get(this.env.SWEEPER.idFromName("singleton")).fetch("https://sweeper/arm", { method: "POST" })
        await this.state.storage.delete("indexRetry")
      } catch {
        try { await this.state.storage.setAlarm(Date.now() + 30 * 60000) } catch {}
        return // retry still pending: finalize can wait for the next fire
      }
    }
    await this.fetch(new Request("https://do/finalize", { method: "POST" }))
  }
}

const STATUSES = new Set(["live", "completed", "error", "interrupted"])

// Server-side key derivation — the client never decides its own key.
function itemKey(item) {
  if (!item || typeof item !== "object") return
  const t = item.type
  const d = item.data
  if (t === "session") return "session/" + (d?.id ?? "")
  if (t === "session_diff") return "session_diff/" + (item.sessionID ?? d?.sessionID ?? "")
  if (t === "message") return "message/" + (d?.id ?? "")
  if (t === "part") return "part/" + (d?.messageID ?? "") + "/" + (d?.id ?? "")
  if (t === "model") return "model/" + (item.sessionID ?? d?.sessionID ?? "")
  if (t === "prefs") return "prefs"
  // request capture items, versioned per session by content hash
  if (t === "system_prompt" || t === "tools") return t + "/" + (item.sessionID ?? d?.sessionID ?? "") + "/" + (d?.id ?? "")
  return
}

/** The session an item belongs to, by the fields its key is built from.
 *  "" for an item that names none (prefs, a delete the window places). */
function itemSession(item) {
  if (!item || typeof item !== "object") return ""
  if (item.type === "session" || item.type === "pmeta") return item.sessionID ?? item.data?.id ?? ""
  return item.sessionID ?? item.data?.sessionID ?? ""
}

/** Whether a stored item and an incoming one are the same write. A
 * session item's time.updated moves on every host metadata write (the
 * plugin's own dedupe ignores it too), so it is not part of the test. */
function sameItem(a, b) {
  const strip = (it) => (it?.type === "session" && it.data?.time ? { ...it, data: { ...it.data, time: { ...it.data.time, updated: undefined } } } : it)
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b))
}

/** Whether a session summary carries the same facts (its timestamp is
 * bookkeeping, not content). */
function sameSummary(a, b) {
  return !!a && !!b && a.title === b.title && a.agent === b.agent && a.parentID === b.parentID && a.model === b.model && a.version === b.version
}

// Machine paths never leave absolute. Every tool path and patch header is
// rewritten against the session's working folder: inside it -> relative,
// inside the sharer's home -> "~/...", anything else stays absolute. The
// folder itself is a private fact (pmeta, or the legacy inline directory)
// and is stripped from the session item afterwards.
const PATH_TOOLS = new Set(["read", "write", "edit", "patch", "glob", "grep", "list"])
const normPath = (s) => String(s).replace(/\\/g, "/").replace(/\/+$/, "")
function wirePath(value, dir, home) {
  if (typeof value !== "string" || !value) return value
  const v = normPath(value)
  if (dir) {
    if (v === dir) return "."
    if (v.startsWith(dir + "/")) return v.slice(dir.length + 1)
  }
  if (home) {
    if (v === home) return "~"
    if (v.startsWith(home + "/")) return "~/" + v.slice(home.length + 1)
  }
  return value
}
function wirePatch(patch, dir, home) {
  if (typeof patch !== "string" || !patch) return patch
  return patch
    .split("\n")
    .map((line) => {
      if (!(line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("diff --git "))) return line
      let out = line
      if (dir) out = out.split(dir + "/").join("").split(dir.replace(/\//g, "\\") + "\\").join("")
      if (home) out = out.split(home + "/").join("~/").split(home.replace(/\//g, "\\") + "\\").join("~\\")
      // a stripped prefix leaves `a//x` / `b//x` - collapse the seam
      return out.replace(/([ab]\/)\/+/, "$1")
    })
    .join("\n")
}
// Free text (the system prompt, tool descriptions): every occurrence of
// the working folder or the home directory is rewritten in place, in
// either slash form - "…/folder/file" -> "file", a bare folder -> ".".
function wireText(text, dir, home) {
  let out = text
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // a path matches only at a name boundary (/a/b/project must leave
  // /a/b/projects alone); a following separator goes with the folder
  const rewrite = (path, bare, withSep) => {
    const pattern = esc(path.replace(/[/\\]+$/, ""))
    out = out.replace(new RegExp(pattern + "[/\\\\]", "g"), withSep)
    out = out.replace(new RegExp(pattern + "(?![\\p{L}\\p{N}._~-])", "gu"), bare)
  }
  if (dir) {
    rewrite(dir, ".", "")
    rewrite(dir.replace(/\//g, "\\"), ".", "")
  }
  if (home) {
    rewrite(home, "~", "~/")
    rewrite(home.replace(/\//g, "\\"), "~", "~\\")
  }
  return out
}
function wireItems(items, facts) {
  const dirs = new Map()
  for (const it of items) {
    if (it?.type === "session" && it.data?.id && typeof it.data.directory === "string") dirs.set(it.data.id, normPath(it.data.directory))
  }
  // private facts arrive per session (meta.private = { sid: {directory, home} });
  // a flat object (older callers) still works, and a session without its
  // own entry (a child) shares the first one's folder
  const entries = facts && typeof facts === "object" ? Object.values(facts).filter((f) => f && typeof f === "object") : []
  const flat = facts?.directory || facts?.home ? facts : undefined
  const factsFor = (sid) => {
    const own = sid ? facts?.[sid] : undefined
    return own && typeof own === "object" ? own : flat ?? entries[0]
  }
  // home: the plugin's private stamp when present; otherwise DERIVE it from
  // the working folder, so a share made before the stamp still masks the
  // sharer's user directory instead of printing it
  const homeOf = (dir, fact) => {
    if (fact?.home) return normPath(fact.home)
    const probe = dir ?? [...dirs.values()][0]
    if (!probe) return undefined
    const m = /^([A-Za-z]:\/Users\/[^/]+|\/home\/[^/]+|\/Users\/[^/]+)/.exec(probe)
    return m ? m[1] : undefined
  }
  return items.map((it) => {
    const sid = it?.sessionID ?? it?.data?.sessionID
    const fact = factsFor(sid)
    const dir = dirs.get(sid) ?? (typeof fact?.directory === "string" ? normPath(fact.directory) : undefined)
    const home = homeOf(dir, fact)
    if (it?.type === "system_prompt" && it.data && typeof it.data.text === "string") {
      const text = wireText(it.data.text, dir, home)
      return text === it.data.text ? it : { ...it, data: { ...it.data, text } }
    }
    if (it?.type === "tools" && Array.isArray(it.data?.tools)) {
      const tools = it.data.tools.map((t) => (typeof t?.description === "string" ? { ...t, description: wireText(t.description, dir, home) } : t))
      return tools.every((t, i) => t === it.data.tools[i]) ? it : { ...it, data: { ...it.data, tools } }
    }
    if (it?.type !== "message" || !it.data) return it
    const content = it.data.content
    if (!Array.isArray(content)) return it
    let changed = false
    const next = content.map((part) => {
      if (!part || part.type !== "tool" || !PATH_TOOLS.has(part.name)) return part
      const state = part.state
      if (!state) return part
      let input = state.input
      let meta = state.metadata
      if (input && (typeof input.path === "string" || typeof input.filePath === "string")) {
        const path = wirePath(input.path, dir, home)
        const filePath = wirePath(input.filePath, dir, home)
        if (path !== input.path || filePath !== input.filePath) {
          input = { ...input, ...(path !== input.path ? { path } : {}), ...(filePath !== input.filePath ? { filePath } : {}) }
          changed = true
        }
      }
      if (meta) {
        const patches = []
        if (meta.filediff && typeof meta.filediff === "object") patches.push(meta.filediff)
        if (Array.isArray(meta.files)) for (const f of meta.files) if (f && typeof f === "object") patches.push(f)
        let nextMeta
        for (const target of patches) {
          if (typeof target.patch !== "string" || !target.patch) continue
          const rewritten = wirePatch(target.patch, dir, home)
          if (rewritten === target.patch) continue
          nextMeta ??= { ...meta }
          if (target === meta.filediff) nextMeta.filediff = { ...target, patch: rewritten }
          else nextMeta.files = meta.files.map((f) => (f === target ? { ...f, patch: rewritten } : f))
          changed = true
        }
        if (nextMeta) meta = nextMeta
      }
      if (!changed) return part
      return {
        ...part,
        state: { ...state, ...(input !== state.input ? { input } : {}), ...(meta !== state.metadata ? { metadata: meta } : {}) },
      }
    })
    if (!changed) return it
    return { ...it, data: { ...it.data, content: next } }
  })
}

// Session items never leave with their metadata (the plugin stores its
// share binding - incl. the write secret - in session metadata).
function redactItems(items, facts) {
  return wireItems(items, facts).map((it) => {
    if (it?.type !== "session" || !it.data) return it
    const d = it.data
    if (!d.metadata && d.directory === undefined && d.worktree === undefined) return it
    // session metadata carries the share binding (incl. the write secret);
    // directory/worktree are private machine facts (older shares stored them
    // inline - newer ones only send pmeta, to gated readers). Scrub at read
    // so no existing share keeps leaking the sharer's filesystem layout.
    const { metadata, directory, worktree, ...rest } = d
    return { ...it, data: rest }
  })
}

// ---------------------------------------------------------------------------
// AuthDO — singleton: users, tokens, enrollment codes, share registry.
//
// Model (see header): opaque user tokens "osk_…" stored SHA-256-hashed;
// enrollment via nothing (public) or an activation-budgeted code "osc_…"
// (private); every share records its owner; a frozen user's shares reject
// ALL edits (denormalized onto each ShareDO by fan-out). Admin = the root
// env CREATE_TOKEN only. All state lives in DO storage:
//   u:<userId>            {id,label,createdAt,frozen,settings}
//   uShares:<userId>      [{id,sessionID,createdAt}]  (share registry)
//   shareOwner:<shareId>  userId                     (reverse index)
//   t:<sha256(token)>     {id,hash,userId,label,limits,…}
//   c:<sha256(code)>      {id,hash,label,activationsLeft,…}
//   rl:<ip> / dc:<tokenId>:<day>   rate limit + daily create counters
// ---------------------------------------------------------------------------
export class AuthDO {
  constructor(state, env) {
    this.state = state
    this.env = env
    // single-writer serialization for read-modify-write flows (code
    // budgets, daily counters, rate limits): DO requests interleave at
    // every await, so two concurrent enrolls on a 1-activation code
    // could both pass the check before either decremented
    this.mu = Promise.resolve()
  }

  async withMu(fn) {
    const run = this.mu.then(() => fn())
    this.mu = run.catch(() => {})
    return run
  }

  /** Chunked fan-out continuation + daily hygiene. The fanoutQueue (a
   * LIST — several freezes/deletes may pend) processes 35 shares per run;
   * the hygiene pass deletes expired rate-limit keys (rl:), stale
   * daily-create counters (dc:), and long-revoked token rows so the
   * singleton's storage stays bounded. */
  async alarm() {
    const queue = await this.state.storage.get("fanoutQueue")
    if (Array.isArray(queue) && queue.length) {
      const job = queue[0]
      const batch = job.shareIds.slice(0, 35)
      job.shareIds = job.shareIds.slice(35)
      if (!job.shareIds.length) queue.shift()
      await this.state.storage.put("fanoutQueue", queue)
      for (const id of batch) {
        try {
          if (job.action === "set-frozen") {
            await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/set-frozen", {
              method: "POST", body: JSON.stringify({ frozen: !!job.frozen }),
            })
          } else if (job.action === "set-creator-token") {
            await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/set-creator-token", {
              method: "POST", body: JSON.stringify({ tokenId: job.tokenId }),
            })
          } else {
            await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/remove-all", { method: "POST" })
          }
        } catch {}
      }
      if (queue.length) {
        return void (await this.state.storage.setAlarm(Date.now() + 60 * 1000))
      }
    }
    // hygiene: bound the singleton's storage growth
    try {
      const now = Date.now()
      let cursor
      do {
        const page = await this.state.storage.list({ prefix: "rl:", cursor })
        for (const [k, v] of page) {
          if (!v?.resetAt || v.resetAt + 2 * 3600000 < now) await this.state.storage.delete(k)
        }
        cursor = page.list_complete ? undefined : page.cursor
      } while (cursor)
      cursor = undefined
      do {
        const page = await this.state.storage.list({ prefix: "dc:", cursor })
        for (const [k] of page) {
          // dc:<tokenId>:<YYYY-MM-DD> — the date is the second-to-last segment
          const day = k.split(":")[2] ?? ""
          if (day && now - Date.parse(day + "T00:00:00Z") > 2 * 86400000) await this.state.storage.delete(k)
        }
        cursor = page.list_complete ? undefined : page.cursor
      } while (cursor)
      cursor = undefined
      do {
        const page = await this.state.storage.list({ prefix: "t:", cursor })
        for (const [k, t] of page) {
          if (t?.revokedAt && t.revokedAt + 30 * 86400000 < now) await this.state.storage.delete(k)
        }
        cursor = page.list_complete ? undefined : page.cursor
      } while (cursor)
      // revocation-by-expiry (eventual, daily): a user whose tokens ALL
      // expired loses control of their shares exactly like an explicit
      // revoke. One freeze per invocation - userFreeze's fan-out already
      // spends the subrequest budget, remaining users ride the next alarm.
      const expiredDead = []
      let uc
      do {
        const page = await this.state.storage.list({ prefix: "u:", cursor: uc })
        for (const [, u] of page) if (u && !u.frozen) expiredDead.push(u.id)
        uc = page.list_complete ? undefined : page.cursor
      } while (uc)
      if (expiredDead.length) {
        const tokens = await this.listPrefix("t:")
        const aliveUsers = new Set(tokens.filter((t) => t.kind !== "scoped" && !t.revokedAt && !(t.expiresAt && t.expiresAt < now)).map((t) => t.userId))
        for (const uid of expiredDead) {
          if (aliveUsers.has(uid)) continue
          const reg = (await this.state.storage.get(`uShares:${uid}`)) ?? []
          if (!reg.length) continue
          await this.userFreeze(true, { userId: uid })
          await this.state.storage.setAlarm(Date.now() + 60 * 1000)
          break
        }
      }
    } catch (e) {
      console.log("[authdo] hygiene error", e?.message || e)
    }
    await this.state.storage.setAlarm(Date.now() + 24 * 3600 * 1000)
  }

  async fetch(req) {
    const url = new URL(req.url)
    const [route, param] = url.pathname.split(":")
    const body = await req.json().catch(() => ({}))
    // hygiene/fan-out alarm cadence: arm lazily on any traffic (getAlarm
    // is a cheap no-op when one is already pending)
    try {
      if (!(await this.state.storage.getAlarm())) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
    } catch {}
    const json = (code, b) => new Response(JSON.stringify(b), { status: code, headers: { "content-type": "application/json" } })
    try {
      switch (route) {
        case "/check": return json(200, await this.check(body))
        case "/create-check": return json(200, await this.createCheck(body))
        case "/enroll": return json(...(await this.enroll(body)))
        case "/rotate": return json(...(await this.rotate(body)))
        case "/token-delete": return json(...(await this.tokenDelete(body)))
        case "/me": return json(...(await this.me(body)))
        case "/settings": return json(...(await this.settings(body)))
        case "/me-shares": return json(...(await this.meShares(body)))
        case "/register": return json(200, await this.register(body))
        case "/unregister": return json(200, await this.unregister(body))
        case "/user-create": return json(...(await this.userCreate(body)))
        case "/users-get": return json(...(await this.usersGet()))
        case "/user-freeze": return json(...(await this.userFreeze(param === "1", body)))
        case "/user-delete": return json(...(await this.userDelete(param, body)))
        case "/token-mint": return json(...(await this.tokenMint(body)))
        case "/token-self-mint": return json(...(await this.tokenSelfMint(body)))
        case "/token-update": return json(...(await this.tokenUpdate(param, body)))
        case "/token-update-self": return json(...(await this.tokenUpdateSelf(body)))
        case "/token-sets-get": return json(...(await this.tokenSetsGet(body)))
        case "/token-sets-put": return json(...(await this.tokenSetsPut(body)))
        case "/token-sets-admin": return json(...(await this.tokenSetsAdmin(param, body)))
        case "/tokens-get": return json(...(await this.tokensGet()))
        case "/token-revoke": return json(...(await this.tokenRevoke(param)))
        case "/code-create": return json(...(await this.codeCreate(body)))
        case "/codes-get": return json(...(await this.codesGet()))
        case "/code-disable": return json(...(await this.codeDisable(param)))
        case "/code-lineage-revoke": return json(...(await this.codeLineageRevoke(param)))
        case "/freeze-by-token": return json(...(await this.freezeByToken(param, body)))
        case "/reassign": return json(...(await this.reassign(param, body)))
        default: return json(404, { ok: false, error: "not found" })
      }
    } catch (e) {
      console.log("[authdo] error", route, e?.message || e)
      return json(500, { ok: false, error: "auth internal" })
    }
  }

  // ---- token resolution ---------------------------------------------------

  async checkToken(token) {
    if (!token) return { kind: "none" }
    if (this.env.CREATE_TOKEN && token === this.env.CREATE_TOKEN) return { kind: "root" }
    const t = await this.state.storage.get("t:" + (await sha256hex(token)))
    if (!t || t.revokedAt || (t.expiresAt && t.expiresAt < Date.now())) return { kind: "none" }
    const u = await this.state.storage.get("u:" + t.userId)
    if (!u || u.frozen) return { kind: "none" } // frozen user: tokens dead too
    if (Date.now() - (t.lastUsedAt ?? 0) > 60000) {
      t.lastUsedAt = Date.now()
      await this.state.storage.put("t:" + t.hash, t)
    }
    // tokenKind rides every identity: the write gate needs it to tell a
    // FULL token (any of the owner's shares) from a SCOPED one (only the
    // shares it created). Absent kind = full (pre-2a records).
    return { kind: "user", userId: t.userId, user: u, token: t, tokenId: t.id, tokenKind: t.kind === "scoped" ? "scoped" : "full" }
  }

  async check(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind === "user") return { kind: "user", userId: chk.userId, label: chk.user.label, tokenId: chk.tokenId, tokenKind: chk.tokenKind, ttlMaxHours: (chk.token.limits.maxTtlHours || 0) || Math.floor((chk.token.limits.maxTtlDays || 0) * 24) }
    return { kind: chk.kind }
  }

  /** Pre-create authorization: resolves identity and enforces per-token
   * limits atomically (single-writer DO). Burns one daily-create slot on
   * success — a subsequent failed ShareDO init wastes at most one slot. */
  async createCheck(body) {
    return this.withMu(() => this.createCheckInner(body))
  }

  async createCheckInner(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind === "root") return { ok: true }
    if (chk.kind === "none") {
      if (authMode(this.env) === "public") {
        // anonymous ownerless create: allowed, but under a GLOBAL cap —
        // per-IP limits are dodgeable and every create costs a DO + KV key
        if (!(await this.anonCreateLimit())) return { ok: false, error: "too many anonymous creates, try later", httpStatus: 429 }
        return { ok: true }
      }
      return { ok: false, error: "token required", httpStatus: 401 }
    }
    const t = chk.token
    const now = Date.now()
    if (t.limits.maxLiveShares > 0) {
      // SCOPED tokens count only their own shares; FULL counts the
      // user's whole registry
      if (t.kind === "scoped") {
        const reg = (await this.state.storage.get(`uShares:${t.userId}`)) ?? []
        if (reg.filter((s) => s.creatorTokenId === t.id).length >= t.limits.maxLiveShares) return { ok: false, error: "max shares reached", httpStatus: 403 }
      } else {
        const shares = (await this.state.storage.get(`uShares:${t.userId}`)) ?? []
        if (shares.length >= t.limits.maxLiveShares) return { ok: false, error: "max shares reached", httpStatus: 403 }
      }
    }
    if (t.limits.dailyCreates > 0) {
      const key = `dc:${t.id}:${new Date(now).toISOString().slice(0, 10)}`
      const n = (await this.state.storage.get(key)) ?? 0
      if (n >= t.limits.dailyCreates) return { ok: false, error: "daily create limit reached", httpStatus: 429 }
      await this.state.storage.put(key, n + 1)
    }
    // B4: resolve the requested (or default) config set's Class A fields -
    // applied server-side at create, never transported to the client
    const set = this.resolveSet(t.sets, body.set)
    return { ok: true, userId: t.userId, tokenId: t.id, tokenKind: t.kind === "scoped" ? "scoped" : "full", ttlMaxHours: (t.limits.maxTtlHours || 0) || Math.floor((t.limits.maxTtlDays || 0) * 24), defaultTtlHours: (Number(chk.user?.settings?.defaultTtlHours) || 0) || Math.floor((Number(chk.user?.settings?.defaultTtlDays) || 0) * 24), ...(Object.keys(set.classA).length ? { setA: set.classA } : {}) }
  }

  // ---- enrollment + lifecycle ----------------------------------------------

  defaultLimits() {
    const num = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0 }
    return {
      maxLiveShares: num(this.env.DEFAULT_MAX_LIVE_SHARES),
      maxTtlHours: num(this.env.DEFAULT_MAX_TTL_HOURS) || Math.floor(num(this.env.DEFAULT_MAX_TTL_DAYS) * 24),
      dailyCreates: num(this.env.DEFAULT_DAILY_CREATES),
    }
  }

  normLimits(input) {
    const d = this.defaultLimits()
    if (!input || typeof input !== "object") return d
    const one = (v, def) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 ? n : def }
    return {
      maxLiveShares: one(input.maxLiveShares, d.maxLiveShares),
      maxTtlHours: one(input.maxTtlHours, one(input.maxTtlDays, 0) ? Math.floor(one(input.maxTtlDays, 0) * 24) : d.maxTtlHours),
      dailyCreates: one(input.dailyCreates, d.dailyCreates),
    }
  }

  /** Token expiry from body: expiresInMinutes | expiresInHours |
   *  expiresInDays (days x24h, hours x60m). Floor is one minute - a
   *  short-lived CI credential must be mintable for minutes. Returns
   *  undefined when no field was sent, 0 for an explicit clear, and an
   *  absolute timestamp otherwise. */
  normExpiry(body) {
    if (!(body?.expiresInMinutes || body?.expiresInHours || body?.expiresInDays)) {
      if (body?.expiresInMinutes === 0 || body?.expiresInHours === 0 || body?.expiresInDays === 0) return 0
      return undefined
    }
    const m = Math.floor(Number(body?.expiresInMinutes))
    const h = Math.floor(Number(body?.expiresInHours))
    const d = Math.floor(Number(body?.expiresInDays))
    const minutes = Number.isFinite(m) && m > 0 ? m : Number.isFinite(h) && h > 0 ? h * 60 : Number.isFinite(d) && d > 0 ? d * 1440 : 0
    return Date.now() + Math.max(1, minutes) * 60000
  }

  async mint(userId, label, limits, kind = "full", opts = {}) {
    const value = "osk_" + randomId() + randomId()
    const hash = await sha256hex(value)
    const rec = { id: "t_" + randomId().slice(0, 10), hash, userId, label: String(label ?? "").slice(0, 64), limits, kind: kind === "scoped" ? "scoped" : "full", sets: {}, createdBy: String(opts.createdBy ?? "admin").slice(0, 24), createdAt: Date.now(), lastUsedAt: 0, revokedAt: 0, expiresAt: Number.isFinite(opts.expiresAt) && opts.expiresAt > Date.now() ? Math.floor(opts.expiresAt) : 0 }
    await this.state.storage.put("t:" + hash, rec)
    return { value, rec }
  }

  /** Named config sets on a token (B4 keying): one key (token) carries
   * several named configs; agents pick by name, unspecified = the first
   * (default) set. Class A fields (authLogin/authPassword/ttlHours) apply
   * server-side at create and NEVER travel to a client; Class B fields
   * (modelLabel/shareMode) are fetchable suggestions. Caps mirror the
   * create-frame validation. */
  normSets(input) {
    const out = {}
    if (!input || typeof input !== "object" || Array.isArray(input)) return out
    let n = 0
    for (const [name, raw] of Object.entries(input)) {
      if (n >= 10) break
      if (typeof name !== "string" || name.length > 32 || !/^[a-zA-Z0-9_-]+$/.test(name)) continue
      if (!raw || typeof raw !== "object") continue
      const set = {}
      for (const k of ["authLogin", "authPassword"]) {
        if (typeof raw[k] === "string" && raw[k].length <= 128) set[k] = raw[k]
      }
      const ttlH = Math.floor(Number(raw.ttlHours))
      if (Number.isFinite(ttlH) && ttlH > 0 && ttlH <= 87600) set.ttlHours = ttlH
      else {
        const ttl = Math.floor(Number(raw.ttlDays))
        if (Number.isFinite(ttl) && ttl > 0 && ttl <= 3650) set.ttlHours = ttl * 24
      }
      if (typeof raw.modelLabel === "string" && raw.modelLabel.length <= 64) set.modelLabel = raw.modelLabel
      if (raw.shareMode === "all" || raw.shareMode === "manual") set.shareMode = raw.shareMode
      if (Object.keys(set).length) { out[name] = set; n++ }
    }
    return out
  }

  /** Resolve the set a create should use and split it by class. Returns
   * { classA: {...}, classB: {...} } - classA never crosses to a client. */
  resolveSet(sets, wanted) {
    const names = Object.keys(sets ?? {})
    if (!names.length) return { classA: {}, classB: {} }
    const name = wanted && typeof wanted === "string" && sets[wanted] ? wanted : names[0]
    const set = sets[name] ?? {}
    const classA = {}
    if (set.authLogin !== undefined) classA.authLogin = set.authLogin
    if (set.authPassword !== undefined) classA.authPassword = set.authPassword
    if (set.ttlHours !== undefined) classA.ttlHours = set.ttlHours
    const classB = {}
    if (set.modelLabel !== undefined) classB.modelLabel = set.modelLabel
    if (set.shareMode !== undefined) classB.shareMode = set.shareMode
    return { classA, classB }
  }

  /** Client-safe view: Class B fields ONLY (never authLogin/authPassword). */
  setsPublicView(sets) {
    const out = {}
    for (const [name, set] of Object.entries(sets ?? {})) {
      const view = {}
      if (set.modelLabel !== undefined) view.modelLabel = set.modelLabel
      if (set.shareMode !== undefined) view.shareMode = set.shareMode
      if (Object.keys(view).length) out[name] = view
    }
    return out
  }

  async enroll(body) {
    return this.withMu(() => this.enrollInner(body))
  }

  async enrollInner(body) {
    const mode = authMode(this.env)
    const now = Date.now()
    let code = null
    if (body.code) {
      code = await this.state.storage.get("c:" + (await sha256hex(String(body.code))))
      const invalid = !code || code.disabled || (code.expiresAt && code.expiresAt < now) || (code.activationsLeft !== -1 && code.activationsLeft <= 0)
      if (invalid) return [403, { ok: false, error: "invalid code" }]
    } else if (mode !== "public" || !codelessOnboarding(this.env)) {
      // codeless onboarding is a deliberate opt-in even on public
      // servers (default OFF): anonymous creating stays open, but
      // ACCOUNTS (escaping the anonymous caps) need a code unless the
      // hoster says otherwise
      return [403, { ok: false, error: mode === "public" ? "code required (codeless onboarding disabled)" : "code required" }]
    }
    if (!code) {
      const rl = await this.rateLimit(String(body.ip ?? "unknown"))
      if (!rl) return [429, { ok: false, error: "too many enrollments, try later" }]
    }
    if (code) {
      code.used += 1
      if (code.activationsLeft !== -1) code.activationsLeft -= 1
      await this.state.storage.put("c:" + code.hash, code)
    }
    const label = String(body.label ?? "").trim().slice(0, 64)
      || (code ? `${code.label || "invite"}-${code.used}` : "user-" + randomId().slice(0, 4))
    const user = { id: "u_" + randomId().slice(0, 10), label, createdAt: now, frozen: false, settings: {}, ...(code ? { createdByCode: code.id } : {}) }
    await this.state.storage.put("u:" + user.id, user)
    const token = await this.mint(user.id, label, this.defaultLimits(), "full", { createdBy: code ? code.id : "enroll" })
    console.log("[authdo] enrolled", user.id, label, code ? "via code" : "codeless")
    return [200, { ok: true, token: token.value, userId: user.id, label }]
  }

  async rateLimit(ip) {
    const key = "rl:" + ip
    const now = Date.now()
    const rl = await this.state.storage.get(key)
    if (!rl || rl.resetAt < now) {
      await this.state.storage.put(key, { n: 1, resetAt: now + 3600000 })
      return true
    }
    if (rl.n >= 10) return false
    rl.n += 1
    await this.state.storage.put(key, rl)
    return true
  }

  /** Global anonymous-create limiter (public mode): unlike per-IP enroll
   * limiting, this one cannot be dodged by rotating source addresses —
   * anonymous creates are ownerless and cost a ShareDO + KV key each.
   * Cap is per rolling hour, ALL anonymous users combined; configurable
   * via ANON_CREATE_HOURLY (default 100). */
  async anonCreateLimit() {
    const cap = Math.max(1, Number(this.env.ANON_CREATE_HOURLY ?? 100) || 100)
    const key = "rl:anon-creates"
    const now = Date.now()
    const rl = await this.state.storage.get(key)
    if (!rl || rl.resetAt < now) {
      await this.state.storage.put(key, { n: 1, resetAt: now + 3600000 })
      return true
    }
    if (rl.n >= cap) return false
    rl.n += 1
    await this.state.storage.put(key, rl)
    return true
  }

  async rotate(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    // limits and expiry are restrictions the minter imposed: a scoped
    // token rotating itself cannot raise either (label rename is fine)
    if (chk.tokenKind === "scoped" && (body?.limits !== undefined || this.normExpiry(body) !== undefined)) {
      return [403, { ok: false, error: "scoped tokens cannot change their own limits or expiry" }]
    }
    const t = chk.token
    t.revokedAt = Date.now()
    await this.state.storage.put("t:" + t.hash, t)
    // successor keeps the class: rotating a scoped token yields a scoped
    // token (service credential), rotating a full token a full one.
    // Optional label/limits overrides ride the rotation (unset = keep the
    // current values); sets always carry over - a rotated credential must
    // not silently lose its named configs
    // successor keeps the class and the provenance; optional expiry
    // override (unset = carry the remaining expiry)
    const expiry = this.normExpiry(body)
    const fresh = await this.mint(
      t.userId,
      body?.label !== undefined ? body.label : t.label,
      body?.limits !== undefined ? this.normLimits(body.limits) : t.limits,
      t.kind === "scoped" ? "scoped" : "full",
      { createdBy: t.createdBy ?? "rotate", expiresAt: expiry !== undefined ? expiry : t.expiresAt },
    )
    const sets = t.sets ?? {}
    if (Object.keys(sets).length) { fresh.rec.sets = sets; await this.state.storage.put("t:" + fresh.rec.hash, fresh.rec) }
    // SCOPED authority is keyed by creatorTokenId: transfer the old
    // token's shares to the successor or rotation orphans its own pages
    if (t.kind === "scoped") await this.transferCreator(t.id, fresh.rec.id)
    return [200, { ok: true, token: fresh.value, userId: t.userId, tokenKind: fresh.rec.kind, label: fresh.rec.label, limits: fresh.rec.limits, expiresAt: fresh.rec.expiresAt }]
  }

  /** Re-point a retiring scoped token's shares at its successor: registry
   * entries inline, ShareDO meta via the chunked fan-out. */
  async transferCreator(oldId, newId) {
    let uc
    const targets = []
    do {
      const page = await this.state.storage.list({ prefix: "uShares:", cursor: uc })
      for (const [k, reg] of page) {
        if (!Array.isArray(reg)) continue
        let dirty = false
        for (const s of reg) {
          if (s.creatorTokenId === oldId) {
            s.creatorTokenId = newId
            targets.push(s.id)
            dirty = true
          }
        }
        if (dirty) await this.state.storage.put(k, reg)
      }
      uc = page.list_complete ? undefined : page.cursor
    } while (uc)
    if (!targets.length) return
    const first = targets.slice(0, 35)
    const rest = targets.slice(35)
    for (const id of first) {
      try {
        await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/set-creator-token", {
          method: "POST", body: JSON.stringify({ tokenId: newId }),
        })
      } catch {}
    }
    if (rest.length) {
      const q = (await this.state.storage.get("fanoutQueue")) ?? []
      q.push({ action: "set-creator-token", tokenId: newId, shareIds: rest })
      await this.state.storage.put("fanoutQueue", q)
      const cur = await this.state.storage.getAlarm()
      if (cur === null || cur > Date.now() + 60 * 1000) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
    }
  }

  /** Self-service mint: only FULL tokens may mint (a scoped credential
   * must never bootstrap more credentials). Scoped mint target is the
   * point - CI/agent credentials without account authority. */
  async tokenSelfMint(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    if (chk.tokenKind === "scoped") return [403, { ok: false, error: "scoped tokens cannot mint tokens" }]
    const kind = body.kind === "scoped" ? "scoped" : "full"
    // sets ride the new token: explicit, else inherit the minter's (a
    // repo's scoped key is provisioned from its full token)
    const sets = body.sets !== undefined ? this.normSets(body.sets) : (chk.token.sets ?? {})
    const t = await this.mint(chk.userId, body.label, this.normLimits(body.limits), kind, { createdBy: chk.tokenId ?? "self", expiresAt: this.normExpiry(body) ?? 0 })
    if (Object.keys(sets).length) { t.rec.sets = sets; await this.state.storage.put("t:" + t.rec.hash, t.rec) }
    return [200, { ok: true, token: t.value, id: t.rec.id, userId: chk.userId, kind: t.rec.kind }]
  }

  /** B4 set fetch: Class B fields only (scoped included - a service
   * credential reads its own config). Never authLogin/authPassword. */
  async tokenSetsGet(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    return [200, { ok: true, sets: this.setsPublicView(chk.token.sets) }]
  }

  /** B4 set provisioning: a FULL token replaces its own sets (Class A
   * secrets ride here - this is the provisioning surface). */
  async tokenSetsPut(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    if (chk.tokenKind === "scoped") return [403, { ok: false, error: "scoped tokens cannot edit sets" }]
    chk.token.sets = this.normSets(body.sets)
    await this.state.storage.put("t:" + chk.token.hash, chk.token)
    return [200, { ok: true, sets: this.setsPublicView(chk.token.sets) }]
  }

  /** Admin variant: root edits any token's sets by id. */
  async tokenSetsAdmin(tokenId, body) {
    const tokens = await this.listPrefix("t:")
    const t = tokens.find((x) => x.id === tokenId)
    if (!t) return [404, { ok: false, error: "no such token" }]
    t.sets = this.normSets(body?.sets)
    await this.state.storage.put("t:" + t.hash, t)
    return [200, { ok: true, id: t.id, sets: this.setsPublicView(t.sets) }]
  }

  /** Revocation kills control: a user whose LAST valid token is gone
   * loses write access to ALL their shares - user token AND share secret
   * both - until an admin unfreezes/reassigns. Viewing is never touched.
   * Rotation never lands here (the replacement is minted before the old
   * token dies). */
  async freezeIfNoValidTokens(userId) {
    if (!userId) return false
    const tokens = await this.listPrefix("t:")
    const now = Date.now()
    // only FULL tokens keep the account alive - a user holding nothing
    // but scoped credentials is dead (scoped = service access, not
    // ownership)
    const alive = tokens.filter((x) => x.userId === userId && x.kind !== "scoped" && !x.revokedAt && !(x.expiresAt && x.expiresAt < now))
    if (alive.length) return false
    const reg = (await this.state.storage.get(`uShares:${userId}`)) ?? []
    if (!reg.length) return false
    console.log("[authdo] no valid tokens left - freezing shares of user", userId)
    await this.userFreeze(true, { userId })
    return true
  }

  async tokenDelete(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    const t = chk.token
    t.revokedAt = Date.now()
    await this.state.storage.put("t:" + t.hash, t)
    const frozen = await this.freezeIfNoValidTokens(t.userId)
    return [200, { ok: true, frozen }]
  }

  // ---- self-service ---------------------------------------------------------

  tokenView(t) {
    return { id: t.id, label: t.label, limits: t.limits, kind: t.kind === "scoped" ? "scoped" : "full", createdBy: t.createdBy ?? null, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, expiresAt: t.expiresAt }
  }

  async me(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    return [200, { ok: true, userId: chk.userId, label: chk.user.label, settings: chk.user.settings ?? {}, token: this.tokenView(chk.token) }]
  }

  async settings(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    if (chk.tokenKind === "scoped") return [403, { ok: false, error: "scoped tokens cannot edit settings" }]
    const u = chk.user
    const patch = body.patch ?? {}
    const next = { ...(u.settings ?? {}) }
    if (patch.defaultTtlDays !== undefined || patch.defaultTtlHours !== undefined) {
      const rawH = Number.isFinite(Number(patch.defaultTtlHours)) && Number(patch.defaultTtlHours) > 0
        ? Math.floor(Number(patch.defaultTtlHours))
        : Math.floor(Number(patch.defaultTtlDays) * 24)
      const max = Math.max(1, Math.floor(Number(body.maxTtlHours) || 90 * 24))
      next.defaultTtlHours = Number.isFinite(rawH) && rawH > 0 ? Math.min(rawH, max) : max
      delete next.defaultTtlDays
    }
    u.settings = next
    await this.state.storage.put("u:" + u.id, u)
    return [200, { ok: true, settings: next }]
  }

  async meShares(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    let reg = (await this.state.storage.get(`uShares:${chk.userId}`)) ?? []
    // scoped tokens see ONLY the shares they created
    if (chk.tokenKind === "scoped") reg = reg.filter((s) => s.creatorTokenId === chk.tokenId)
    // subrequest cap: a /meta DO fetch per share breaks past ~50 on the
    // free tier — resolve statuses for the first 50 (newest listed last),
    // mark the tail unhydrated rather than 500ing the whole call
    const hydrated = reg.slice(-50)
    const tail = reg.slice(0, Math.max(0, reg.length - 50))
    const statuses = await Promise.all(hydrated.map((s) => this.shareField(s.id, "status")))
    const shares = [
      ...tail.map((s) => ({ ...s, status: "unknown" })),
      ...hydrated.map((s, i) => ({ ...s, status: statuses[i] })),
    ]
    return [200, { ok: true, shares, truncated: tail.length > 0 }]
  }

  async shareField(id, field) {
    try {
      const r = await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/meta")
      if (r.status !== 200) return "gone"
      const m = await r.json()
      return m[field] ?? "unknown"
    } catch {
      return "unknown"
    }
  }

  // ---- registry ---------------------------------------------------------------

  async register(body) {
    if (!body?.userId || !body?.shareId) return { ok: false, error: "userId and shareId required" }
    const u = await this.state.storage.get("u:" + body.userId)
    if (!u) return { ok: false, error: "no such user" }
    const key = `uShares:${body.userId}`
    const reg = (await this.state.storage.get(key)) ?? []
    if (!reg.some((s) => s.id === body.shareId)) {
      // creatorTokenId: which credential made the share - scoped-authority
      // resolution, per-token listings, and the bulk freeze-by-token op
      reg.push({ id: body.shareId, sessionID: body.sessionID ?? "", createdAt: Date.now(), ...(body.tokenId ? { creatorTokenId: body.tokenId } : {}) })
      await this.state.storage.put(key, reg.slice(-10000))
    }
    await this.state.storage.put(`shareOwner:${body.shareId}`, body.userId)
    return { ok: true }
  }

  async unregister(body) {
    if (!body?.shareId) return { ok: false }
    const ownerId = body.userId ?? (await this.state.storage.get(`shareOwner:${body.shareId}`))
    await this.state.storage.delete(`shareOwner:${body.shareId}`)
    if (!ownerId) return { ok: true }
    const key = `uShares:${ownerId}`
    const reg = (await this.state.storage.get(key)) ?? []
    const next = reg.filter((s) => s.id !== body.shareId)
    if (next.length !== reg.length) await this.state.storage.put(key, next)
    return { ok: true }
  }

  // ---- admin -------------------------------------------------------------------

  async userCreate(body) {
    const label = String(body?.label ?? "").trim().slice(0, 64) || "user-" + randomId().slice(0, 4)
    const user = { id: "u_" + randomId().slice(0, 10), label, createdAt: Date.now(), frozen: false, settings: {} }
    await this.state.storage.put("u:" + user.id, user)
    return [200, { ok: true, userId: user.id, label }]
  }

  async usersGet() {
    const out = []
    const tokens = await this.listPrefix("t:")
    let cursor
    do {
      const page = await this.state.storage.list({ prefix: "u:", cursor })
      for (const [k, u] of page) {
        const toks = tokens.filter((t) => t.userId === u.id)
        out.push({
          id: u.id, label: u.label, createdAt: u.createdAt, frozen: !!u.frozen,
          createdByCode: u.createdByCode ?? null,
          shares: ((await this.state.storage.get(`uShares:${u.id}`)) ?? []).length,
          tokens: toks.length, tokensActive: toks.filter((t) => !t.revokedAt).length,
        })
      }
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
    return [200, { ok: true, users: out }]
  }

  /** Freeze/unfreeze fan-out: denormalizes the freeze onto every share the
   * user owns so the ShareDO write gate can reject locally (no AuthDO hop
   * in the hot path). Tokens die simultaneously via checkToken's user
   * check, so both control paths sever together. The user row flips
   * immediately; the per-share DO fan-out is chunked through the alarm
   * (bounded subrequests per invocation) so large accounts don't
   * half-freeze behind the free-tier cap. */
  async userFreeze(freeze, body) {
    const u = await this.state.storage.get("u:" + body?.userId)
    if (!u) return [404, { ok: false, error: "no such user" }]
    u.frozen = !!freeze
    await this.state.storage.put("u:" + u.id, u)
    const reg = (await this.state.storage.get(`uShares:${u.id}`)) ?? []
    const first = reg.slice(0, 35)
    const rest = reg.slice(35)
    for (const s of first) {
      try {
        await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(s.id)).fetch("https://do/set-frozen", {
          method: "POST", body: JSON.stringify({ frozen: !!freeze }),
        })
      } catch {}
    }
    if (rest.length) {
      const q = (await this.state.storage.get("fanoutQueue")) ?? []
      q.push({ action: "set-frozen", frozen: !!freeze, shareIds: rest })
      await this.state.storage.put("fanoutQueue", q)
      // sooner of (existing alarm, 60s) — a lazy-armed 24h hygiene alarm
      // must NOT delay a freeze/delete fan-out (the queued shares stay
      // writable until the freeze lands)
      const cur = await this.state.storage.getAlarm()
      if (cur === null || cur > Date.now() + 60 * 1000) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
    }
    console.log("[authdo] user", u.id, freeze ? "frozen" : "unfrozen", `(${reg.length} shares${rest.length ? `, ${rest.length} queued` : ""})`)
    return [200, { ok: true, frozen: !!freeze, shares: reg.length, queued: rest.length }]
  }

  async userDelete(userId, body) {
    const u = await this.state.storage.get("u:" + userId)
    if (!u) return [404, { ok: false, error: "no such user" }]
    if (String(body?.mode ?? "") === "delete") {
      const reg = (await this.state.storage.get(`uShares:${userId}`)) ?? []
      const first = reg.slice(0, 35)
      const rest = reg.slice(35)
      for (const s of first) {
        try {
          await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(s.id)).fetch("https://do/remove-all", { method: "POST" })
        } catch {}
      }
      if (rest.length) {
        const q = (await this.state.storage.get("fanoutQueue")) ?? []
        q.push({ action: "remove-all", shareIds: rest })
        await this.state.storage.put("fanoutQueue", q)
        const cur = await this.state.storage.getAlarm()
        if (cur === null || cur > Date.now() + 60 * 1000) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
      }
      const tokens = await this.listPrefix("t:")
      for (const t of tokens.filter((t) => t.userId === userId)) {
        t.revokedAt = Date.now()
        await this.state.storage.put("t:" + t.hash, t)
      }
      await this.state.storage.delete(`uShares:${userId}`)
      await this.state.storage.delete("u:" + userId)
      console.log("[authdo] user deleted", userId, `(${reg.length} shares removed${rest.length ? `, ${rest.length} queued` : ""})`)
      return [200, { ok: true, mode: "delete", shares: reg.length, queued: rest.length }]
    }
    // default mode: freeze in place (reversible)
    return this.userFreeze(true, { userId })
  }

  async tokenMint(body) {
    const u = await this.state.storage.get("u:" + body?.userId)
    if (!u) return [404, { ok: false, error: "no such user" }]
    const t = await this.mint(u.id, body?.label, this.normLimits(body?.limits), body?.kind === "scoped" ? "scoped" : "full", { createdBy: "admin", expiresAt: this.normExpiry(body) ?? 0 })
    const sets = this.normSets(body?.sets)
    if (Object.keys(sets).length) { t.rec.sets = sets; await this.state.storage.put("t:" + t.rec.hash, t.rec) }
    return [200, { ok: true, token: t.value, id: t.rec.id, userId: u.id, kind: t.rec.kind }]
  }

  async tokensGet() {
    const tokens = (await this.listPrefix("t:")).map((t) => ({ ...this.tokenView(t), userId: t.userId, createdBy: t.createdBy ?? null, revoked: !!t.revokedAt }))
    return [200, { ok: true, tokens }]
  }

  async tokenRevoke(tokenId) {
    const tokens = await this.listPrefix("t:")
    const t = tokens.find((x) => x.id === tokenId)
    if (!t) return [404, { ok: false, error: "no such token" }]
    t.revokedAt = Date.now()
    await this.state.storage.put("t:" + t.hash, t)
    const frozen = await this.freezeIfNoValidTokens(t.userId)
    return [200, { ok: true, frozen }]
  }

  /** Edit a token's label and limits (rename, re-scope). Class, user and
   *  revocation state never change here - rotating or revoking are the
   *  lifecycle moves. Authority: a full token edits ANY of its own user's
   *  tokens (scoped included); a scoped token edits only itself.
   *  The admin route passes any tokenId with no bearer. */
  async tokenUpdate(tokenId, body) {
    if (!tokenId) return [400, { ok: false, error: "token id required" }]
    const bearerChk = body?.token ? await this.checkToken(String(body.token)) : null
    const tokens = await this.listPrefix("t:")
    const t = tokens.find((x) => x.id === tokenId)
    if (!t) return [404, { ok: false, error: "no such token" }]
    if (t.revokedAt) return [400, { ok: false, error: "token is revoked" }]
    if (bearerChk) {
      if (bearerChk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
      const mine = t.userId === bearerChk.userId
      const self = t.id === bearerChk.token?.id
      if (!mine || (bearerChk.tokenKind === "scoped" && !self)) {
        return [403, { ok: false, error: bearerChk.tokenKind === "scoped" ? "scoped tokens can only edit themselves" : "not your token" }]
      }
      // self-escalation guard: a scoped token may rename itself but never
      // lift its own limits or extend its own life
      if (bearerChk.tokenKind === "scoped" && (body?.limits !== undefined || this.normExpiry(body) !== undefined)) {
        return [403, { ok: false, error: "scoped tokens cannot change their own limits or expiry" }]
      }
    }
    if (body?.label !== undefined) t.label = String(body.label).slice(0, 64)
    if (body?.limits !== undefined) t.limits = this.normLimits(body.limits)
    const expiry = this.normExpiry(body)
    if (expiry !== undefined) t.expiresAt = expiry
    await this.state.storage.put("t:" + t.hash, t)
    return [200, { ok: true, token: this.tokenView(t) }]
  }

  async tokenUpdateSelf(body) {
    const chk = await this.checkToken(typeof body.token === "string" ? body.token : "")
    if (chk.kind !== "user") return [401, { ok: false, error: "invalid token" }]
    const id = body.tokenId && String(body.tokenId) !== chk.token.id ? String(body.tokenId) : chk.token.id
    return this.tokenUpdate(id, { ...body, token: body.token })
  }

  async codeCreate(body) {
    const activations = Math.floor(Number(body?.activations))
    const left = Number.isFinite(activations) && activations >= 1 ? activations : -1
    const value = "osc_" + randomId()
    const hash = await sha256hex(value)
    const rec = {
      id: "c_" + randomId().slice(0, 10), hash,
      label: String(body?.label ?? "").trim().slice(0, 64) || "invite",
      activationsLeft: left, used: 0, createdAt: Date.now(),
      expiresAt: Number(body?.ttlHours) > 0 ? Date.now() + Number(body.ttlHours) * 3600000 : 0,
      disabled: false,
    }
    await this.state.storage.put("c:" + hash, rec)
    return [200, { ok: true, code: value, id: rec.id, activationsLeft: left }]
  }

  async codesGet() {
    const codes = (await this.listPrefix("c:")).map((c) => ({
      id: c.id, label: c.label, activationsLeft: c.activationsLeft, used: c.used,
      createdAt: c.createdAt, expiresAt: c.expiresAt, disabled: !!c.disabled,
    }))
    return [200, { ok: true, codes }]
  }

  async codeDisable(codeId) {
    const codes = await this.listPrefix("c:")
    const c = codes.find((x) => x.id === codeId)
    if (!c) return [404, { ok: false, error: "no such code" }]
    c.disabled = true
    await this.state.storage.put("c:" + c.hash, c)
    return [200, { ok: true }]
  }

  /** Code-lineage kill-switch: revoke EVERY token of EVERY user that this
   * code onboarded, freezing each (no valid full token left -> D5 fan-out
   * per user). The code itself is disabled so it cannot onboard anyone
   * else. Viewing is untouched - shares stay readable to TTL. */
  async codeLineageRevoke(codeId) {
    const codes = await this.listPrefix("c:")
    const c = codes.find((x) => x.id === codeId)
    if (!c) return [404, { ok: false, error: "no such code" }]
    c.disabled = true
    await this.state.storage.put("c:" + c.hash, c)
    const tokens = await this.listPrefix("t:")
    let uc
    const affected = []
    do {
      const page = await this.state.storage.list({ prefix: "u:", cursor: uc })
      for (const [, u] of page) if (u?.createdByCode === codeId) affected.push(u.id)
      uc = page.list_complete ? undefined : page.cursor
    } while (uc)
    let revoked = 0
    let frozen = 0
    for (const uid of affected) {
      for (const t of tokens.filter((x) => x.userId === uid && !x.revokedAt)) {
        t.revokedAt = Date.now()
        await this.state.storage.put("t:" + t.hash, t)
        revoked++
      }
      if (await this.freezeIfNoValidTokens(uid)) frozen++
    }
    console.log("[authdo] code-lineage revoke", codeId, `(${affected.length} users, ${revoked} tokens)`)
    return [200, { ok: true, users: affected.length, revoked, frozen, codeDisabled: true }]
  }

  /** Bulk op: freeze every share a specific token created (scoped or
   * full) without touching the rest of the owner's shares. Rides the
   * chunked set-frozen fan-out. Rotation never lands here. */
  async freezeByToken(tokenId, body) {
    const frozen = body?.frozen === false ? false : true
    let uc
    const targets = []
    do {
      const page = await this.state.storage.list({ prefix: "uShares:", cursor: uc })
      for (const [, reg] of page) {
        if (!Array.isArray(reg)) continue
        for (const s of reg) if (s.creatorTokenId === tokenId) targets.push(s.id)
      }
      uc = page.list_complete ? undefined : page.cursor
    } while (uc)
    if (!targets.length) return [404, { ok: false, error: "no shares created by that token" }]
    const first = targets.slice(0, 35)
    const rest = targets.slice(35)
    for (const id of first) {
      try {
        await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/set-frozen", {
          method: "POST", body: JSON.stringify({ frozen }),
        })
      } catch {}
    }
    if (rest.length) {
      const q = (await this.state.storage.get("fanoutQueue")) ?? []
      q.push({ action: "set-frozen", frozen, shareIds: rest })
      await this.state.storage.put("fanoutQueue", q)
      const cur = await this.state.storage.getAlarm()
      if (cur === null || cur > Date.now() + 60 * 1000) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
    }
    console.log("[authdo] freeze-by-token", tokenId, `(${targets.length} shares${rest.length ? `, ${rest.length} queued` : ""})`)
    return [200, { ok: true, shares: targets.length, queued: rest.length }]
  }

  async reassign(shareId, body) {
    const target = await this.state.storage.get("u:" + body?.userId)
    if (!target) return [404, { ok: false, error: "no such user" }]
    const oldOwnerId = await this.state.storage.get(`shareOwner:${shareId}`)
    let entry = { id: shareId, sessionID: "", createdAt: Date.now() }
    if (oldOwnerId) {
      const key = `uShares:${oldOwnerId}`
      const reg = (await this.state.storage.get(key)) ?? []
      const idx = reg.findIndex((s) => s.id === shareId)
      if (idx >= 0) entry = reg[idx]
      const next = reg.filter((s) => s.id !== shareId)
      if (next.length !== reg.length) await this.state.storage.put(key, next)
    }
    const tkey = `uShares:${target.id}`
    const treg = (await this.state.storage.get(tkey)) ?? []
    if (!treg.some((s) => s.id === shareId)) treg.push(entry)
    await this.state.storage.put(tkey, treg)
    await this.state.storage.put(`shareOwner:${shareId}`, target.id)
    try {
      await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(shareId)).fetch("https://do/set-owner", {
        method: "POST", body: JSON.stringify({ userId: target.id }),
      })
    } catch {}
    console.log("[authdo] share", shareId, "reassigned", oldOwnerId ?? "(none)", "->", target.id)
    return [200, { ok: true }]
  }

  async listPrefix(prefix) {
    const out = []
    let cursor
    do {
      const page = await this.state.storage.list({ prefix, cursor })
      for (const [, v] of page) out.push(v)
      const complete = page.listComplete ?? page.list_complete
      cursor = complete ? undefined : page.cursor
    } while (cursor)
    return out
  }
}

// ---------------------------------------------------------------------------
// SweeperDO — daily alarm; deletes shares idle beyond their own TTL.
// ---------------------------------------------------------------------------
export class SweeperDO {
  constructor(state, env) {
    this.state = state
    this.env = env
  }

  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/arm" && req.method === "POST") {
      const cur = await this.state.storage.getAlarm()
      if (!cur) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } })
    }
    if (url.pathname === "/purge" && req.method === "POST") {
      // admin purge, chunked through the alarm loop (bounded subrequests
      // per invocation): purgeAll makes the next pass remove everything
      const st = (await this.state.storage.get("sweepState")) ?? {}
      st.purgeAll = true
      st.pageKeys = []
      st.cursor = undefined
      st.done = false
      await this.state.storage.put("sweepState", st)
      await this.state.storage.setAlarm(Date.now() + 1000)
      // first batch inline so the admin sees immediate progress
      const r = await this.pass(true)
      return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } })
    }
    if (url.pathname === "/sweep" && req.method === "POST") {
      const st = (await this.state.storage.get("sweepState")) ?? {}
      st.done = false
      st.pageKeys = st.pageKeys ?? []
      await this.state.storage.put("sweepState", st)
      await this.state.storage.setAlarm(Date.now() + 1000)
      return new Response(JSON.stringify({ ok: true, started: true }), { headers: { "content-type": "application/json" } })
    }
    if (url.pathname === "/note-active" && req.method === "POST") {
      // a share whose last note is older than the activity TTL (see
      // ShareDO.governCtx): the whole registry in one value, each entry
      // the share's last note time
      const id = await req.text()
      const act = (await this.state.storage.get("active")) ?? {}
      if (id) {
        act[id] = Date.now()
        await this.state.storage.put("active", act)
      }
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } })
    }
    return new Response("nf", { status: 404 })
  }

  /** The governor's tick: count the shares active inside the TTL and
   * publish the advice when the count moved (one KV write per change,
   * nothing per tick). Shares read it at most every two minutes. */
  async governTick() {
    const now = Date.now()
    const day = Math.floor(now / DAY_MS)
    const act = (await this.state.storage.get("active")) ?? {}
    let n = 0
    let stale = false
    for (const [id, at] of Object.entries(act)) {
      if (typeof at === "number" && now - at < ACTIVITY_TTL_MS) n++
      else {
        delete act[id]
        stale = true
      }
    }
    // an idle account paces as one share
    n = Math.max(1, n)
    if (stale) await this.state.storage.put("active", act)
    // the last publication lives in storage: this object sleeps between
    // ticks, so memory cannot tell "unchanged" from "never published"
    const adv = (await this.state.storage.get("advice")) ?? {}
    if (adv.day === day && adv.n === n) return
    try {
      await this.env.SHARE_INDEX.put("pace-advice", JSON.stringify({ day, n }))
      await this.state.storage.put("advice", { day, n })
    } catch {}
  }

  async alarm() {
    // the alarm is the governor's 5-minute tick; the daily sweep rides it
    // when its time comes, and an in-progress pass continues in 60s chunks.
    // NOTE: completion re-arms explicitly (see below) - a pass that finishes
    // during a "busy" continuation would otherwise be followed by an extra
    // full pass on the next tick.
    const st = (await this.state.storage.get("sweepState")) ?? { done: true }
    const now = Date.now()
    const busy = !st.done
    if (!busy && (!(st.nextSweepAt > now))) {
      st.done = false
      st.pageKeys = []
      st.cursor = undefined
      st.listDone = false
      st.purgeAll = false
      st.nextSweepAt = now + 24 * 3600 * 1000
      await this.state.storage.put("sweepState", st)
    }
    let next = now + PACE_TICK_MS
    if (!st.done) next = now + 60 * 1000
    else if (st.nextSweepAt > now && st.nextSweepAt < next) next = st.nextSweepAt
    await this.state.storage.setAlarm(next)
    await this.governTick()
    if (!st.done) await this.pass(false)
  }

  /** One bounded chunk of a sweep/purge pass: at most ~35 DO fetches per
   * invocation (free-tier subrequest cap is 50), cursor + remaining keys
   * persisted in DO storage so the next alarm continues exactly where
   * this run stopped. purgeAll removes every share instead of expiring.
   * `done` means the PASS finished (listing exhausted AND all keys
   * processed) — not merely that the KV listing reached its last page
   * (keys from that page still need their DO visits, chunked). */
  async pass(first) {
    const st = (await this.state.storage.get("sweepState")) ?? { done: true }
    const purgeAll = !!st.purgeAll
    let listed = 0
    let swept = 0
    let budget = 35
    try {
      while (budget > 0) {
        if (!st.pageKeys || !st.pageKeys.length) {
          if (st.listDone) break
          const page = await this.env.SHARE_INDEX.list({ cursor: st.cursor })
          // KV list pagination: `cursor` + `list_complete` (NOT
          // list_cursor — that typo froze the sweep at page 1 forever)
          st.cursor = page.list_complete ? undefined : page.cursor
          if (page.list_complete) st.listDone = true
          st.pageKeys = page.keys.map((k) => k.name).filter((n) => n.startsWith("share:"))
          if (!st.pageKeys.length) {
            if (st.listDone) break
            continue
          }
        }
        const key = st.pageKeys.shift()
        listed++
        budget--
        const id = key.slice("share:".length)
        try {
          if (purgeAll) {
            await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/remove-all", { method: "POST" })
            await this.env.SHARE_INDEX.delete(key)
            swept++
            continue
          }
          const r = await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/meta")
          budget--
          if (r.status !== 200) {
            await this.env.SHARE_INDEX.delete(key)
            continue
          }
          const meta = await r.json()
          const ttlMs = ((meta.ttlHours ?? 90 * 24) || Math.floor((meta.ttlDays ?? 90) * 24)) * 3600 * 1000
          if ((meta.lastActive ?? 0) + ttlMs < Date.now()) {
            await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/remove-all", { method: "POST" })
            budget--
            swept++
            continue
          }
          // backstop: "live" shares whose plugin has been silent past the
          // finalize window (silent socket deaths where even the close
          // never surfaced) settle to interrupted. /meta already carried
          // pluginSeen — calling /finalize for a freshly-seen plugin is a
          // pure no-op DO request per live share per day, so gate on it
          const finalizeAfterMs = resolvePolicy(this.env).finalizeAfterMs
          if (meta.status === "live" && finalizeAfterMs > 0 && (meta.pluginSeen ?? 0) + finalizeAfterMs < Date.now()) {
            await this.env.SHARE_DO.get(this.env.SHARE_DO.idFromName(id)).fetch("https://do/finalize", { method: "POST" })
            budget--
          }
        } catch (e) {
          console.log("[sweep] share error", id, e?.message || e)
        }
      }
    } finally {
      // pass done = listing exhausted AND no keys left to visit
      if (st.listDone && (!st.pageKeys || !st.pageKeys.length)) {
        st.done = true
        st.listDone = false
        if (purgeAll) st.purgeAll = false
      }
      await this.state.storage.put("sweepState", st)
      // re-arm 60s whenever work remains (pageKeys pending, or more pages
      // to list); on completion arm the governor's next tick (the daily
      // sweep rides the ticks, gated by nextSweepAt)
      if (!st.done) await this.state.storage.setAlarm(Date.now() + 60 * 1000)
      else await this.state.storage.setAlarm(Date.now() + PACE_TICK_MS)
    }
    console.log(`[sweep] chunk checked=${listed} swept=${swept} done=${st.done}${purgeAll ? " purge" : ""}`)
    return { ok: true, listed, swept, done: st.done }
  }
}
