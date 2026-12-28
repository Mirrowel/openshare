# Open(code)Share — re:share

Deploy-time settings (vars, secrets, branding) and the whole cross-package config surface are inventoried in [../CONFIGURATION.md](../CONFIGURATION.md); this file is the API and policy reference.

Self-hosted session sharing for opencode. Upstream discontinued share
links (opncd.ai); this replaces the whole chain with infrastructure you
own. One data contract everywhere: the OpenShare envelope `v: 2`
(session / message / session_diff / model / prefs items — messages carry
their content embedded (opencode v2 session shapes), keyed-merge
last-write-wins, keys derived server-side) — live and archived sessions
are the same bytes and render with the same viewer.

Storage is priced per row (Cloudflare bills one row per key written,
whatever its size), so a share keeps two rows of its own: a small control
row (`meta`: auth, pause, title, TTL, private facts) and one content row
(`live`) that every persisted sync rewrites once, whatever the frame
changed. Messages live on that content row in a window and, once the
window fills, in frozen rows per session, about 16 MB of transcript each,
stored as compressed blocks; a frozen row is never edited (a changed or
deleted message gets a new row and the old one goes in the same sync);
the message index is derived from both. A sync that
lands nothing (a plugin activation resending the session it already
shares, a replayed chunk) answers `noop` and writes no row. A viewer
that just loaded `/data` may open the WS with `?since=<rev>` — when the
rev is unchanged the worker answers with an empty frame instead of
re-sending anything. Details: [Storage layout](#storage-layout).

## Deploy

From the repo root (details and prerequisites: the [root README's Quick start](../README.md#quick-start)):

```sh
cd share-viewer && npm install && npm run build && cd ..   # the viewer ships as worker assets
cd share-worker
npx wrangler kv namespace create KV                        # YOUR namespace — replace the id in wrangler.toml
npx wrangler secret put CREATE_TOKEN                       # root admin token (treat like a password)
npx wrangler deploy
curl -s https://<your-worker>.workers.dev/health           # {"ok":true,"service":"openshare","version":"v0.2.1-59-gb82360b","policy":{...},"auth":{"mode":"private"}}
```

Vars (`AUTH_MODE`, `SOCKET_POLICY`, TTL caps, branding…) are `[vars]` in
`wrangler.toml` — edit and redeploy. The portable Bun alternative lives
in [`../share-server`](../share-server/README.md).

## Server policy

The worker owns the connection rules; the plugin clamps itself into these on connect (WS init ack + `/health` both carry the resolved policy). All are `[vars]` in `wrangler.toml` with code defaults:

| Var | Default | Meaning |
|---|---|---|
| `SOCKET_POLICY` | `auto` | `auto` -> Cloudflare runtime detected -> `persistent` (WebSocket hibernation makes idle sockets free; dropping would just re-wake DOs); anything else (VPS/self-host) -> `turn`. |
| `TURN_GRACE_MS` | `120000` | Turn mode: after a turn settles the socket stays warm this long (typing time for the next prompt), then drops cleanly. Any activity cancels; the next event reconnects on demand and the spool replays the gap. |
| `IDLE_DROP_MS` | `600000` | Turn mode: no-signal fallback (hosts that never emit idle). |
| `FINALIZE_AFTER_MS` | `300000` | Plugin socket died WITHOUT a goodbye (kill -9, crash, power cut): after this long the share settles to `interrupted` (never `completed` - the run's truth is unknown). DO alarm on socket close; the daily sweeper backstops silent deaths where even the close never surfaced. Reconnects cancel it. |
| `MAX_TTL_HOURS` | `2160` (90d) | Per-share TTL cap, **hours-native** (per-token `maxTtlHours` caps below this; the user's `defaultTtlHours` setting is clamped to it). Legacy `MAX_TTL_DAYS` / `maxTtlDays` / `defaultTtlDays` / `ttlDays` inputs are all accepted and converted x24; the floor is 1 hour. |
| `ANON_CREATE_HOURLY` | `100` | Public mode: global cap on anonymous (ownerless) share creations per rolling hour, ALL anonymous visitors combined. Each create costs a Durable Object + one KV write. |
| `DEBOUNCE_MIN_MS` / `DEBOUNCE_MAX_MS` | `1000` / `3600000` | Allowed client sync interval (the clamp window, for the live and the unwatched cadence alike). |
| `COMPLETED_DELAY_MAX_MS` | `60000` | Allowed client completed-delay. |
| `DAILY_ROW_BUDGET` | `70000` | Rows a day the shares together may write (the free tier's 100k less room for the auth object, the sweeper and expiring shares). Each share counts its own rows; see [Write governor](#write-governor). |
| `DAILY_REQ_BUDGET` | `80000` | Billed requests a day the shares together may cause (an incoming socket message bills a twentieth of one). Hints slow first; see [Write governor](#write-governor). |

Share statuses: `live`, `completed`, `error` (terminal turn failure -
recovered retries are forgiven), `interrupted` (server-side only: plugin
vanished mid-live), `gone`.

## Architecture

**Live** — the plugin (`share-plugin/` — package
`@mirrowel/opencode-openshare` or its single-file `openshare.js` bundle)
streams events over one WebSocket per main session to the worker; viewers
watch via hibernating WebSockets. Free-tier friendly by construction:
sockets sleep while idle (zero cost), outgoing pushes are free, incoming
frames bill 20:1. A 30s-debounced batch costs a few request-equivalents
per session; a watched page costs exactly one request to open.

## Resource budget (what the worker actually spends)

The binding constraint on the Workers **free plan is Durable Object
SQLite row writes** - 100k/day for the whole account, with puts, deletes
and `setAlarm` each counting as one row, and every write past it failing
until 00:00 UTC. The accounting is simple:

- every applied sync that changed something writes ONE row, the
  share's content row: everything the sync carries rides it (messages,
  each session's index, the status and the governor's counters). A sync
  that lands nothing writes none. More rows go to history sealed into
  permanent storage (past 3 MB stored, 5,000 messages, or the end of a
  backfill), an index bucket that outgrows itself, and stored pictures;
- a session's initial backfill is the big burst: a 2,268-message, 47 MB
  session is about 590 rows (24 frames), and re-attaching to it writes
  none;
- persistence is viewer-aware: while a viewer has the share on screen
  the plugin flushes at its configured interval (30s by default), with
  none every 240s, or in turn mode (the CI bundle's default) only at
  each turn's end; live viewers see streaming through hints, which
  write nothing. A viewer whose tab is hidden tells the share so over
  its socket (`{"op":"watch","on":false}`) and counts as none;
- an admin's acks carry the usage view (`gov.kinds`, `gov.triggers`):
  the day's rows by class (content, sealed, index, skeleton, payloads,
  control) and by what asked for them (the flush reason the plugin
  named, or the worker's own upkeep); the plugin's chip prints both.
- the plugin's socket is its presence (no keepalive writes at any
  cadence), and each sync is one inbound socket message on the share's
  own object (billed 1/20 of a request), never a forwarded request;
- reads are cheap (5M rows/day free) and viewer traffic is nearly free
  (hibernating sockets, free outgoing pushes, `?since` deltas answer
  ~200 bytes when nothing changed; nothing polls: a viewer without a
  socket catches up once per reconnect or tab focus).

A persisted sync costs **one row** whatever it carries (three changed
messages or thirty), so ten users running three agents each spend about
17k rows a day on a 4-hours-watched schedule, most of it one row per
sync. A first share of a 2,500-message session costs about 400 rows
(mostly the session, model and system-prompt items, one row each); a
plugin re-attach costs none.

### Write governor

The worker keeps the shares under `DAILY_ROW_BUDGET` (default 70k: the
free 100k less room for the auth object, the sweeper's ticks, share
registrations and the row deletes of expiring shares):

- each share counts its own rows per apply; the counter and the
  governor's state ride the content-row write the apply pays for anyway,
  so they survive the object's eviction between events at no extra row;
- the budget is split across the shares active in the last 6 hours (a
  share notes the sweeper when its last note is older; the sweeper
  recounts every 5 minutes and publishes the count to KV only when it
  moved; yesterday's count seeds the minutes after midnight);
- a share's demand is its base-normalized write rate over 30- and
  6-minute windows; when it passes what the remaining fair share allows
  for the rest of the day, every ack tells the plugin a factor to
  stretch its intervals by, inside ceilings (live 120s, unwatched 900s,
  hints 1s). It brakes at once and eases at most a quarter per sample;
- past its fair share with 20% slack, a frame carrying items is refused
  with a retry time (30 min) and writes nothing: the plugin holds those
  chunks spooled and keeps live hints flowing; a status-only frame
  always lands.

Requests are the other wall (100k a day free, and a Durable Object
request bills for each twentieth of an incoming socket message). Each
share counts its billed requests the same way under
`DAILY_REQ_BUDGET` (default 80k: page loads, auth checks and the
sweeper keep the rest). Hints are the bulk of a watched share's traffic,
so they slow first: past 60% of the fair share the hint interval steps
to 1s, past 85% to 2s, and a stage holds for the day (a slowed stream
must not read as falling demand). Persistence follows the row factor
alone.

KV writes (1k/day free) are one per share create and one per change of
the active-share count. On public servers the global anonymous-create
cap (`ANON_CREATE_HOURLY`, default 100 - all anonymous visitors
combined, per rolling hour) bounds the former; note free tier is not
expected to host public servers in the first place.

**Passive** - after a run, [`tools/view-export.py`](../tools/README.md)
(agent-side companion) renders any exported session tree (main + every
subagent session) as the same viewer page locally - the durable CI
artifact path, no server involved.

## Delivery reliability (no expensive pulls)

- Every accepted sync bumps a monotonic rev; the worker acks it on the
  socket (seq-tagged — one ack per chunk-frame, so a partial
  acknowledgment can never retire unsent chunks). The plugin retains
  unacked frames in a disk spool (temporary
  buffer) and replays them on reconnect.
- The share binding `{id, secret, rev, url}` is persisted INSIDE
  opencode — session metadata (`metadata.openshare`, written via the
  session PATCH API) — so recovery never depends on the spool. The
  plugin strips the key from everything it syncs, and the worker strips
  session `metadata` on all read paths (belt and suspenders: the write
  secret must never reach viewers).
- Mismatch protocol (all logged loudly): attach refused / share gone /
  worker rev below our acked rev → fresh create (never merge into a bad
  base); nacked or dropped frames → spool replay; stale extras → left
  for the next prompt's keyed merge (and the revert marker) to correct.
- Degradation: if the session-metadata API is unreachable (e.g. a
  foreign server squats Server.url's port), the spool covers
  reconnects; a process crash loses only in-flight frames.

## States (last signal wins, always resumable)

`live` (busy) / `completed` (idle, no bad signals) / `error` (idle
after any part error or retry). The next busy flips live again — old
open pages wake in place via their hibernating socket. Viewer header
shows a colored dot (green/blue/red).

**Undo**: opencode publishes `info.revert` on the session item while a
revert marker is set (the viewer folds from it); the NEXT prompt then
hard-deletes the reverted range — the plugin emits **tombstones**
(`del: true` frames) so the share physically drops those items. See
[Worker API](#worker-api) for the tombstone wire form.

## Branding

The deployment skin is config-first: **`openshare.config.json`** next to
`wrangler.toml` (bundled at deploy) holds `name`, `logoUrl`,
`wordmarkUrl`, `linkUrl`, `accent`, `faviconUrl`, `backgroundUrl`,
`description`, `ogTitle`, `ogImage` — all optional, all defaulting to the
neutral upstream look. `BRAND_*` env vars override the file when both
exist (same ENV > file > defaults chain as the plugin config). Edit the
file, redeploy, done — no code. A complete worked example (config +
logo + steps) ships in **`branding-example/`**.

Identity model on the page: **left header = the deployment** (logo,
links to its git when `linkUrl` is set), **right header = Open(code)
Share itself** (github mark → repo, fixed in source so the product
always promotes itself), **version badge = the tool that ran** (opencode
mark + version), **footer** = brand wordmark image or styled text
("Open(code)Share" by default), **login + gone pages** = logo + name +
description, **accent** = status dot, login card, prompt-rail marker,
agent-switch name.

### Link previews (og: tags + rendered cards)

Two mechanisms, both deployment-branded, both leak-proof for gated shares:

- **Crawler tags** — crawler user-agents (Discordbot, TelegramBot,
  Slackbot, WhatsApp, Twitterbot, ...) never run the SPA, so the worker
  serves them `index.html` with `og:`/`twitter:` tags injected from the
  branding: `og:title` = `ogTitle` (or `name · Open(code)Share` — the
  **deployment** identity; public share pages swap in the session
  title, gated pages never do), `og:description` =
  `description`, `og:image` = the per-share card below (or `ogImage` /
  `logoUrl`). `/s/*` and `/` are in `run_worker_first` for this; regular
  browsers pass straight through to the static assets, and the viewer
  injects the same tags client-side as a fallback.
- **Per-share cards** — `GET /api/share/:id/og.png` (1200x630 PNG,
  rendered once per rev into a bounded isolate cache; resvg-wasm with
  embedded Inter subsets, OFL): deployment wordmark + accent, session
  title, status pill, stat line (turns · tools · duration · model).
  Gated shares render the GENERIC card ("Private share — log in to
  view") with no title and no stats — a preview never leaks what a
  gated share contains. `?v=<rev>` in the served og:image URL busts
  Discord's per-URL preview cache.

Five card styles, selected by the `OG_STYLE` var (`aurora` default;
`minimap`, `poster`, `blueprint`, `terminal` the alternatives; unknown
values fall back to `aurora`): a gradient glass panel, a turn strip, a
paper poster, a spec sheet, an editor window. Sample renders of every
state: `example/og-samples/`.

## Viewer settings (cookie)

The gear in the header (or Ctrl+K, in every view) opens the settings
panel — persisted in a `osh_settings` cookie, applied pre-paint (no
theme flash). Every setting, its default, and the cookie shape live in
one place: [CONFIGURATION.md §5](../CONFIGURATION.md) (behavior notes:
[viewer README](../share-viewer/README.md)).

## Read auth (optional, casual-eyes resistance)

`authLogin`/`authPassword` in the plugin config gate the share pages:
per-share PBKDF2-SHA256 hashes (10k iterations, per-share salt), a
branded login card, 7-day cookie session tokens (up to 5 devices), and
exponential lockout (5 fails per IP → 1min doubling to 24h; 20 total →
share-locked 24h). Credentials are sent on create AND attach: resuming
retroactively applies/updates them; empty-on-resume removes protection
(intentional owner action — write access is separately keyed).

**Write access is a different lock**: on a private server, creating
shares requires a valid
identity (user token or the root bootstrap), writing (sync/delete)
requires the owner's token or the per-share secret held only by the
plugin that created it. A URL plus valid login still cannot write a
byte. See "Identity & enrollment" below.

## Identity & enrollment

Two roles, one secret store (singleton AuthDO, tokens SHA-256-hashed at
rest):

- **Admin** = the root `CREATE_TOKEN` secret (env, forever-valid
  bootstrap). Manages everything operational: users, tokens, codes,
  shares. (Connection *policy* — socket mode, timers, TTL caps,
  AUTH_MODE — is deploy-time config in `wrangler.toml`, not an admin
  API surface.) No admin *tokens* — root is the only admin in this
  model.
- **Users** — anyone the hoster lets in. Full control of their OWN
  shares, tokens and settings; nothing else.

**Enrollment** (`POST /api/enroll`): a code mints a user PLUS their
first **full** token (one activation = one user). Private servers
(default) require an **access code** (`osc_…`) minted by the admin
with an activation budget — 1 for a personal invite, `-1` unlimited
for a team code. Public servers also require a code unless
`CODELESS_ONBOARDING` is enabled (default OFF — anonymous CREATING
stays open on public regardless; the gate is about minting ACCOUNTS).
Holders of any valid token mint more tokens without a code
(`POST /api/token`, full tokens only). Holding a valid token lets you
rotate (`POST /api/token/rotate`) without a code, forever — tokens
are long-lived by design (the OAuth-ish part without the refresh
churn).

**Ownership**: every share created by an enrolled user records its
owner; root-bootstrap and anonymous public creates are ownerless
(secret-only control, never frozen). Control ops accept the
owner's valid token **or** the per-share secret while the owner is in
good standing. **Freezing a user** severs BOTH paths on all their
shares at once (a valid secret no longer writes; viewing is unaffected
until TTL) — the kill switch for leaked identities. Unfreeze and
reassign-to-another-user are the admin rescue paths. Revoking a single
token only invalidates that token — unless it was the user's last valid
full token, which triggers the freeze above.

**Token classes** (both stay `osk_:` - the server knows the class):
- **full** (default) - the account credential: creates, syncs any of
  the owner's shares, mints/revokes tokens, edits settings. ONLY full
  tokens keep the account alive.
- **scoped** - a service credential (CI/agents), minted by a full
  token (`POST /api/token {kind:"scoped"}`): creates within its own
  limits, syncs/deletes/lists ONLY the shares it created (every share
  stamps `creatorTokenId`), self-rotates (successor inherits the
  scope), and nothing else. A scoped rotation TRANSFERS its shares to
  the successor - rotation never orphans the pages it made.

Per-token limits (enforced server-side at create): `maxLiveShares`,
`maxTtlHours`, `dailyCreates` (0 = unlimited; defaults via
`DEFAULT_*` vars; scoped tokens count only their own shares). Default-limit knobs users may change themselves:
`GET`/`PUT /api/me/settings` — `defaultTtlHours` (clamped by the
server; applied at create when the request omits `ttlHours`, the
explicit value always wins).

Self-service: `GET /api/me`, `GET /api/me/shares`,
`GET`/`PUT /api/me/settings` (full tokens only), `POST /api/token`
(self-mint full/scoped; full tokens only), `POST /api/token/rotate`,
`POST /api/token/update` (rename/re-limit a token; see below),
`DELETE /api/token` (self-revoke).

`POST /api/token/rotate {label?, limits?}` — the successor keeps the
token's class, named config sets, and (unless overridden) label and
limits; a scoped rotation transfers its shares to the successor. A scoped
token rotating itself may override `label` but never `limits` (they are
the restriction its minter imposed).

`POST /api/token/update {tokenId?, label?, limits?}` — edit a token in
place: rename, change limits. A full token edits any of its own user's
tokens (scoped included); a scoped token edits only itself, label only.
Omitting `tokenId` targets the bearer itself. Class, user, and revocation
state never change here (rotate or revoke are the lifecycle moves).

Token provenance and expiry: every token records `createdBy` (the
minting admin, the enroll code id, or the self-minting token id - the
`GET /api/admin/tokens` list and `/api/me` expose it), and mint/update
accept `expiresInMinutes` | `expiresInHours` | `expiresInDays`
(days x24h, hours x60m, floor **one minute** - short-lived CI
credentials; `0` clears the expiry). Scoped tokens can never change
their own expiry (that would be extending their own life). `users-get`
reports each user's `createdByCode`, so code → users → tokens → shares
is one visible chain.

**Revocation freezes control**: when a
user's last valid FULL token is revoked (self or admin) — or they all
expire —
every share that user created turns read-only for EVERYONE holding its
secret too (both write paths reject with `frozen`); viewing continues to
TTL, and only the admin can unfreeze or reassign. Rotation never
triggers this (the replacement is minted first). An `init` attach may
also carry `ttlHours` (explicit per-session override only; legacy `ttlDays` converts): clamped like
create and applied to the live share — the plugin sends it when the
session's TTL override changes mid-life.

Admin API (Bearer `CREATE_TOKEN`):

- `POST /api/admin/users {label}` · `GET /api/admin/users`
- `POST /api/admin/users/:id/freeze` · `/unfreeze`
- `DELETE /api/admin/users/:id {mode?}` — default freezes; `{"mode":
  "delete"}` also removes every share and token
- `POST /api/admin/tokens {userId, label?, limits?, kind?}` · `GET
  /api/admin/tokens` · `DELETE /api/admin/tokens/:id` ·
  `PATCH /api/admin/tokens/:id {label?, limits?}` (rename/re-limit any
  token)
  - `POST /api/admin/tokens/:id/freeze-shares` — bulk-freeze just the
    shares that token created (scoped blast radius without touching the
    owner's other shares; rotation never does this)
- `POST /api/admin/codes {label, activations, ttlHours?}` · `GET
  /api/admin/codes` · `DELETE /api/admin/codes/:id` (disable)
  - `POST /api/admin/codes/:id/revoke-lineage` — kill switch: revokes
    EVERY token of EVERY user that code onboarded (freezing each),
    disables the code. Users record `createdByCode`.
- `GET /api/admin/shares` (global, with ownerId; entries carry any
  `custom` labels the plugin stamped at create)
- `POST /api/admin/shares/:id/reassign {userId}`
- `POST /api/admin/shares/:id/freeze` · `/unfreeze` - freeze ONE share
  (a leaked secret on a single page without freezing the account):
  writes reject with `frozen`, viewing continues until TTL
- `DELETE /api/share/:id` — root may delete any share directly (the
  TUI admin console uses this)
- `POST /api/admin/purge` — removes EVERY share; details in
  [Worker API](#worker-api) below

`version` in `/health` is the exact `git describe` of the source the worker
was deployed from (`npm run deploy` writes it from the release tags; a
local `wrangler dev` reads the committed `dev` placeholder).

`GET /health` reports `auth.mode` (`public`/`private`) next to thesocket policy so clients adapt without config.

Migration: shares created with the bare `CREATE_TOKEN` bearer are
ownerless (secret-only control, never frozen) — the legacy plugin
config keeps working unchanged.

## Subagent pages

Child sessions (`info.parentID`) route into the parent's share. URLs:
`/s/<id>` main, `/s/<id>/1`, `/2`, ... subagents ordered by first task
appearance. Task rows link to the sub-page (a plain click switches
in-page, preserving scroll; ctrl/cmd-click opens a new tab). Sub-pages
render the same view bound to the child session, with their own
title/version/model.

## Storage layout

A share's rows on the worker (`share-worker/store.mjs` holds the pure
logic; `worker.js` the frame chain around it):

| row | holds | written |
| --- | --- | --- |
| `meta` | the control row: secret, auth, pause, title, TTL, private facts, per-session summaries | by the owner paths (auth, opts, attach), never by a sync unless a session summary or a private fact changed |
| `live` | the content row: rev, status, presence, the governor's counters, the message **window** and its **open rows**, the picture references, the frozen-row lists, the next row number | once per persisted sync, by the frame chain only, inside the sync's transaction |
| `m:<sid>:<n>` | a frozen row of one session: up to about 3 MB of compressed blocks (about 16 MB of transcript), each message once | once; a row is never edited (see below) |
| `ix:<sid>:<b>` | index bucket `b` of a session: at most 4 000 wire tuples `[id, created, bytes, role, tools, preview]`, each id's frozen row number and content hash, and the permanent delete markers | when the window seals or a sealed message is deleted |
| `attix` | where every stored payload sits: `{hash: [row, offset, length, packed, writtenAt]}` and its type and name | only when payloads come or go |
| `a:<n>` | payloads as bytes, packed end to end, at most 7.5 MB per row | when a payload joins its row, or the sweep compacts it |
| `i:<type>/…` | every non-message item (session, model, prefs, diff, system prompt, tools) and legacy part shards: one key each | once, unless the item changes |

- **Bodies are text in compressed blocks.** A message is stored as the
  JSON the plugin sent, and every multi-message row is made of blocks:
  JSON arrays of `[id, rev, item]`, about 256 KB of text each, compressed
  once with zstd (`tools/block-codec.mjs`; `node:zlib` in the worker,
  which is why the compatibility date is 2026-12-01). 256 KB of
  transcript is about 45 KB on disk; a page read decompresses the one
  block its messages sit in. A change rewrites the one block it touches
  and carries every other block over as it is.
- **Window.** Every message a sync changes lands in its session's open
  row on the content row, each id once (a streaming message is
  replaced, never appended): as plain text on the row's tail, and once
  the tail passes 256 KB, in a block. Readers merge the buckets' tuples
  with the window's (the window wins) and subtract pending deletes, so
  the index a page walks is always exact.
- **Seal.** Past 3 MB on disk (about 16 MB of transcript) or 5 000
  messages the window seals per session: the open row becomes one frozen
  row, its blocks untouched; changed sealed messages get their row
  rewritten under a new number; the tuples fold into the buckets; and
  the window empties. The plugin also asks for a seal with
  `"seal": true` on the last chunk of a session backfill (plugin start,
  re-share, a server joining), so the row a share rests on is small
  again; a replay that lands nothing seals nothing. The seal is part of
  the sync's transaction, so a reader never sees a half-sealed share.
- **No body outlives its message.** A deleted or changed message that
  already sits in a frozen row rewrites that row without (or with) it
  under a new number and deletes the old key in the same sync; only the
  delete marker stays (for the share's life). Nothing is compacted later
  because nothing is left behind.
- **Bounded transactions per sync.** A step lands whole or not at all; a
  plugin that died before the ack replays the same chunk and reaches the
  same state (identical items are skipped by content hash, a deleted id
  is final, pending or sealed). The object's frame chain runs every sync,
  the finalize flip and the removal, so no two of them interleave. A
  transaction holds the whole object while it runs and the object dies
  near 128 MB of writes in one commit, so one transaction rewrites at
  most 16 frozen rows (`BLOCK_BUDGET`). A frame that touches more leaves
  the rest recorded on the content row: a delete becomes a pending
  marker that still names its row (the message is gone for every reader
  at once), a changed sealed message stays in the window. The worker then
  runs the leftover in further transactions of the same size and answers
  the frame after the last; the next write finishes anything a death
  between steps left.
- **Payload rows.** Attachments (see Worker API) are stored as their
  bytes, compressed too when that saves at least a tenth (text does, a
  picture does not), packed end to end into `a:<n>` rows of at most
  7.5 MB. They are not part of any page. The content row keeps which
  `media:` hashes each message references, so a sweep reads no body: a
  payload nothing references (and older than the grace) is removed
  without a trace, its row rewritten and what follows moved up.
- **Reads inside one transaction.** A page, a catch-up delta, a viewer's
  first frame and a payload read are each built inside one transaction,
  so no sync lands while they are built and each parses the content row
  once. A delta that would read more than the single-response ceiling is
  refused (413) or, on the socket, replaced by a paged boot the viewer
  restarts from.
- **What a page read, on the wire.** A paged `/data` answer carries
  `Server-Timing`: `page;desc="layout=content|legacy frozenRows=…
  oldRows=… readKB=… windowBodies=… keyRows=… indexRebuilt=…"` and, on a
  first page, `boot;desc="skeleton=… sessions=… tuples=…"`. The object's
  clock does not advance while it executes, so the header counts what was
  read instead of timing it. A slow page is explained by its counts (rows
  from before the block format deserialize every item to answer for a
  few) or, when they are small, by the trip to the object: a share's
  object lives where it was created, and one created on another continent
  answered every request about 115 ms later for a reader elsewhere.
- **Refusals that are final.** A frame the server can never take (a
  400: an id that collides with `Object.prototype`, a delete naming no
  session, a payload whose bytes do not hash to its name) and a body
  past the size cap are refused with `fatal: true` and a `reason`
  (`bad_frame`, `too_large`, `bad_json`) on the socket's nack or error
  frame and on the HTTP status. The plugin sets such a frame aside (kept
  on disk, reported on the chip) instead of replaying it. Every other
  refusal is a standing state with its own handling: gone, paused,
  frozen, quota, fair share.
- **Sessions another tool started.** A child session belongs to a share
  only when a task call of the conversation spawned it. Magic Context's
  dreamer, historian and note-compiler sessions carry the shared session
  as their parent, but no call spawned them; plugins before 2026-11-30
  synced them anyway. The server takes none of them: a frame's record of
  one is refused on every write, and what an older plugin stored is
  dropped once per share, when the plugin attaches or on the next write
  (each with its rows, index, session, model and diff items and its
  summary, about four rows a session; a payload sent for it in the
  same frame goes with it). A dropped session is remembered, so a
  replay of it lands nothing. A session some task call of the share
  spawned is a subagent and never touched, whatever its title or agent,
  and whoever made the call (a subagent's own subagent included): a
  call counts from the same frame as the child's record, and a call
  that arrives later takes the session back (its record can reach the
  server one frame before its call), so long as the call is its own
  parent's. Shares older than the call
  stamp are judged by the child's prompts carrying the plugin's
  back-link stamp instead, as the viewer judges them, and such a stamp
  takes a session back too. A dropped session takes the children of
  the tool's kind with it, whatever it called, and neither is the
  share's own session a candidate.
  The pass knows the tool by kind: session titles starting with
  `magic-context-`, agents named `dreamer*`, `historian` or
  `smart-note-compiler`. A child no call names of any other kind (say,
  a subagent of a turn that was later reverted) stays as it was.
- **Ids are keys.** Message and session ids become keys of plain-object
  maps on the content row, so a name that collides with
  `Object.prototype` (`constructor`, `__proto__`, ...) is refused with
  400 on sync, create and `session=` reads. opencode mints ids with a
  prefix; nothing else needs another shape.
- **Cost.** A sync that changes anything writes the content row, plus
  one row per changed non-message item, plus a seal's rows when the
  window is full or a backfill ended (one frozen row and one or two
  buckets per session that got new messages, once). A sync that changes
  nothing writes nothing.
- **Older shares.** Two generations read exactly as before and move to
  the blocks in place, without moving the rev: a share written when
  every message had its own key moves inside its next sync, in one pass
  that streams the old rows and deletes them (the ack says
  `migrated: true`); a share written with uncompressed rows converts on
  the plugin's next attach, or inside its next write, one row at a time
  under the same block budget, each row rewritten at its own key. The
  rows these passes cost are counted like any write. The moves are one
  way: a previous worker version reads a migrated share as empty, so do
  not roll the worker back past the content-row layout (roll forward
  instead).

The Bun server keeps its SQLite tables (no row billing there; payloads
as bytes too) and the same wire protocol.

## Worker API

- `GET /api/share/:id/ws` — viewer socket (hibernating; auth cookie).
  Handshake params: `?since=<rev>` (the viewer already holds the share at
  `<rev>`), optionally `&delta=1` (announces delta-merge capability).
  First frame cases: `since === rev` → **empty** frame (nothing changed);
  `since < rev` with `delta=1` → **delta** frame (`kind:"delta"`, only the
  items touched since, tombstone markers re-emitted so clients delete);
  anything else (no `since`, or `since > rev` — server rewound/recreated)
  → **full** frame, the complete live item set, so the client prunes what
  no longer exists. Later frames are always deltas.
- `GET /api/share/:id/ws?role=plugin[&token=…]` - the plugin's socket,
  one per share, on the share's own object (the plugin mints the id
  before connecting; a taken id is refused, never re-initialized):
  `init` (create/attach; user tokens create OWNED shares under their
  limits, the root token creates ownerless legacy shares; attach works
  with the share secret OR - for the socket's own token holder - by
  ownership), `sync` -> ack, `hint`, `delete`. Acks are **seq-tagged**: the
  plugin chunks a logical frame and the ack identifies the chunk it
  applied, so only that chunk retires from the client's spool. The token
  may also arrive as a first `auth` frame instead of the query string
  (keeps it out of proxy logs; `/health` advertises `frameAuth`).
  A sync that changes nothing answers `noop: true` (same rev, no row,
  no broadcast): every plugin activation resends the session it shares,
  and a lost ack replays its chunk. Past its fair share with slack, only
  a frame that would actually write is refused. The socket is the plugin's presence: closing it arms the finalize
  clock, so no cadence needs keepalive writes. The init create frame may
  carry `meta` (free-form string labels, max 20 keys / 64-char names /
  500-char values) - stored on the share and shown in the admin shares
  listing. The init **ack carries `auth: true|false`** - the share's
  resolved read-gate state after the exchange - so a client that asked
  for a gate can detect a half-pair no-op instead of assuming protection.
- Viewer-aware cadence: every ack and init-ok carries `viewers` (open
  viewer sockets; a viewer without one is not a viewer) and `joins` (the
  object's viewer-attach counter: a viewer that re-wires leaves the
  count unchanged and still needs its snapshot); a viewer attaching or
  leaving pushes `{op:"viewers", n, joins}` to the plugin. The plugin
  persists at the live interval while someone watches and at the
  unwatched interval otherwise (or only at turn end in turn mode).
- Live hints: `{op:"hint", rev, hseq, e:[…], snapshot?}` from the plugin
  is relayed to the viewer sockets and never stored. Whole items and
  parts pass the same masking the persisted frame gets (from cached
  facts); a text suffix rides as-is (assistant text is never rewritten at
  serve time, and a rewritten prefix would break its offset). Paused or
  frozen shares drop hints; a frame past 300 KB is dropped.
- Attachments: a message too large for the item cap (1.5 MB of JSON: a
  prompt with a few screenshots, a tool that read images) arrives with
  its payloads moved out. Each payload is its own item
  (`{type:"attachment", data:{id, hash, mime, name?, bytes, data}}`,
  `data` base64, `hash` the sha256 of the bytes) sent ahead of the
  message, which keeps `media:<hash>` references in place of the bytes.
  `/health` and every init-ok carry `caps: {atts: true}`; the plugin
  sends this shape only to servers that say so (any other server gets the
  message with those payloads left out). Attachment items are never
  clipped by the item cap, never appear in a page, the skeleton or a
  delta, and never move the rev: they are stored as their bytes in
  packed rows (`a:<n>`, at most 7.5 MB each, one write per row a frame
  touches plus the index row), and refused as final when their bytes do
  not hash to the name they travel under. A hash the share already holds
  is not stored twice; the init-ok of an attach lists what the share
  holds (`atts: [[hash, 1], ...]`) so a replay sends none of it again.
  Payloads are kept for images and text; anything else (a PDF) is an
  `omitted` note on the reference and never sent. A payload no message
  references any more is deleted from the reference list the content row
  keeps of every message (a complete list, never a running count), once
  it is older than
  `ATTACHMENT_GC_GRACE_MS` (default 1 h; its message may still be
  travelling), at most once per `ATTACHMENT_GC_EVERY_MS` (default 5 min)
  on writes that changed a message, and at least daily otherwise; the ack
  of a sweeping write names the dropped hashes (`attsGone`) so the plugin
  may send them again.
  Offline snapshots (the viewer's download, the `osh` CLI, and the
  server route when enabled) embed the payloads their messages
  reference, up to 24 MB of base64; past that a reference reads as not
  available offline.
- `GET /api/share/:id/attachment/<hash>` - one stored payload for the
  viewer, behind the same read gate as `/data` (bearer or the share's
  cookie). The type is decided by the bytes, never by the mime the
  client declared: PNG/JPEG/GIF/WebP/SVG serve as images, text that
  reads as text serves as `text/plain`, everything else is a download
  (`application/octet-stream` + `Content-Disposition: attachment`).
  `nosniff`, a sandbox CSP, a strong ETag (304 on `If-None-Match`); a
  public share caches for 5 minutes, a gated one only in the browser
  (1 h).
- Tombstones: a sync item may carry `del: true` (`{type:"message",
  del:true, data:{id}}` / part variant) — the worker deletes the keyed
  item and broadcasts the tombstone so live viewers drop it. Message
  tombstones cascade-delete that message's parts (opencode's undo
  cleanup removes messages without per-part events). A deleted message
  id is final: a later replay of it stays dead, and its delete marker
  (a few dozen bytes, no body) stays on the share so a viewer that
  reconnects days later still receives the delete.
- HTTP fallback: `POST /api/share/<hex-suffix>` (Bearer user token or
  CREATE_TOKEN; anonymous ownerless allowed on public servers; the URL
  suffix is required by routing but ignored, the share id is generated
  server-side),
  `POST /api/share/:id/sync` (secret or Bearer owner token; bodies over
  8 MB are refused before parsing),
  `POST /api/share/:id/auth {login, password}` (viewer login for a gated
  share; rate-limited, returns the 7-day session cookie),
  `GET /api/share/:id/meta` (**private**: root or the share's owner
  only - viewers and strangers get 403; the page itself is a viewer's
  whole world. Carries status/rev, per-session summaries
  `{title, agent, parentID, model}` stamped at sync (old shares
  backfill once), gate state, viewer-session count, `pluginSeen`,
  `lastViewerAt` (viewer-liveness, throttled to one stamp/minute),
  `expiresAt`/`ttlHours`, `ownerId`, `creatorTokenId`, custom labels),
  `GET /api/share/:id/data` (accepts `?since=<rev>`: empty `data` array
  when `since >= rev` (unchanged, or the server rewound/recreated — the
  client prunes), only the items touched since when `since < rev`),

  **Non-browser consumers**: on `*.workers.dev` domains Cloudflare's
  bot management can answer script-like user agents (python-requests,
  bare curl) with error 1010 "Access denied" instead of JSON. Fix by
   moving the API to a custom domain with a WAF skip rule for `/api/*`,
   disabling Bot Fight Mode on the zone, or sending a browser-like
   `User-Agent` header,

   **Paged reads (`?paged=1`)** — long sessions never render whole: a
   share past a few thousand messages exceeded the Durable Object memory
   limit. A paged `GET /data` answers `{v, status, rev, title, index,
   data, cursor, total}` (the WebSocket first frame uses the same shape
   with the bodies under `items`). `index` is the skeleton (every
   non-message item) plus `messages`: per session, a list of
   `[messageID, created, bytes, role, tools, preview]` tuples in display
   order. `preview` is the first 120 characters of a user prompt, so the
   turn nav can title a turn whose body is not loaded yet (shares
   written before the slot existed rebuild their index once on first
   read). `data` is the newest body page and `cursor` the position the
   next older page ends at (`null` = nothing older). Query parameters:
   `budget=first|chunk` (512 KB / 1 MB per page; absent = 1.5 MB, the
   bulk budget search, copy and export use), each capped at 400 items;
   `cursor=<pos>` the page ending before `pos`; `at=<pos>` the page
   ending at `pos` (a far jump is one request); `dir=after&cursor=<pos>`
   the page starting after `pos` (closing the gap a jump left);
   `session=<sid>` another session's page, carrying only that session's
   index (an unknown session is an empty page, not an error) — the first
   frame of a share carries every session's index (up to 20 000 tuples;
   the rest load on demand). `since=<rev>` on a paged share answers only
   the items touched since, tombstones included, with no index. An
    unpaged `/data` on a share whose messages exceed `MAX_CACHE_JSON`
    (8 MB) is refused with 413: update the viewer,

   **Request-capture items** ride the skeleton: `system_prompt`
   (`data = {id, text, created, model?, agent?}`, one per change of a
   session's prompt) and `tools` (`data = {id, tools: [{name,
   description, input}], created, source}`), keyed
   `<type>/<sessionID>/<id>`, tombstoned by the same key. The prompt's
   text gets the same path rewriting as tool inputs (the session's working
   folder and home directory, in either slash form, become `.`/relative
   and `~`, matched only at a name boundary so a sibling folder sharing
   the prefix is left alone); the facts come per session from its
   `pmeta` entry, so a share whose session item carries no inline
   directory is rewritten too.

  `GET /api/share/:id/snapshot` and `GET /s/:id/snapshot` (ONE
  self-contained HTML file: the viewer, every chunk it can reach and the
  provider sprite inlined, the share frozen as a JSON island, a boot
  script that turns the chunks into Blob modules; opens offline in any
  browser as a point-in-time record. The read gate applies exactly as
  `/data` - a gated share demands a satisfied viewer session (login
  cookie or bearer viewer token), no bypass. `?download=1` adds an
  attachment disposition. **Off by default**: set `SNAPSHOT_ENDPOINT=1`
  to serve it. The build costs one subrequest per asset (~1500) plus the
  assembly CPU, which the free plan (50 subrequests, 10 ms) cannot pay;
  prefer the viewer's download button, `tools/osh-snapshot.mjs` (any share,
  CI-friendly) or `tools/osh-snapshot-local.mjs` (a plain `opencode
  export`, no share at all): they fetch the same static assets through the
  CDN and assemble locally - free and unlimited on every plan),
- `PATCH /api/share/:id` (#13) — edit ANY share setting after creation:
  body `{secret|Bearer owner, authLogin+authPassword (both-or-none),
  ttlHours (legacy ttlDays), meta, title, paused}`; a credential change rotates viewer tokens; `title:""`
  clears back to the live session title (a set title survives session
  renames and wins on the page envelope, OG card and admin listings);
   `paused:true` is freeze-parity self-served — data writes reject with 423,
   the page reports the status `paused` (nothing runs or animates), the
   finalize backstop stands down, and the same PATCH unpauses back to the
   live status, after which the plugin-gone clock applies as usual. A
   create body may carry `paused` (a share born while its plugin is
   paused is never live), and the init-ok and sync acks carry `paused`, so
   a plugin whose local gate disagrees with the server takes the server's
   word. Identity-gated exactly like sync (scoped tokens reach only their
   own shares)
- `GET|PUT /api/token/sets` and `PUT /api/admin/tokens/:id/sets` — named
  config sets on a token: Class A (authLogin/authPassword/ttlHours)
  applies server-side at create and never appears in a client response;
  Class B (modelLabel/shareMode) is the fetchable suggestion view. Creates
  carry an optional `set` name; unset = the token's first set. Mints
  accept inline `sets` and inherit the minter's when omitted.
- `GET /api/share/:id/og.png` — the per-share OG card. Rendering, gating
  and style selection: [Link previews](#link-previews-og-tags--rendered-cards) above.
- `GET /branding` — the deployment's resolved skin (name, logoUrl,
  wordmarkUrl, linkUrl, accent, faviconUrl, backgroundUrl, description,
  ogTitle, ogImage; all optional — absent = neutral default; see
  [Branding](#branding) and `branding-example/`)
- `POST /api/admin/purge` (Bearer CREATE_TOKEN) — owner maintenance:
  iterates the share index and removes EVERY share (DO storage + index;
  connected viewers get a final `gone` frame). Returns `{removed}`.
- ShareDO per share (items and the plugin's socket live on the same
  object, so a sync is one inbound socket message instead of a forwarded
  request); AuthDO singleton
  (users/tokens/codes/registry; freeze denormalized onto each ShareDO so
  the write gate rejects locally); SweeperDO alarm: the governor's
  5-minute tick, carrying the daily sweep that
  deletes shares idle beyond their own ttlHours (create-time override,
  capped at MAX_TTL_HOURS).

## Plugin config

The plugin lives in `share-plugin/` — its README covers the three
artifacts (`ci/openshare.js`, `dist/server.js`, `dist/tui.js`) and the
TUI surface. The full config contract (precedence chain, every key,
env vars, recipes) is documented once in
[CONFIGURATION.md](../CONFIGURATION.md).

## Local viewing (agent-side)

`python tools/view-export.py` serves the same viewer on localhost with
any exported session injected — see [`tools/README.md`](../tools/README.md).

## Viewer (share-viewer)

The share page — built on the vendored **opencode v2 component kit**
(session-ui + ui + core utils + sdk types; vite+solid+tailwind
client-only build). Tailwind scan roots are explicit (`source(none)` in
the vendored ui entry + `@source` lines in src/app.css) — without them,
vendor-only utilities silently never generate. Views are skins over one
base (the [views SDK](../share-viewer/src/views/README.md)); every view
virtualizes. Branding swaps at runtime: logo/wordmark images, header
link, page title, favicon, accent, login/gone pages, link previews.
Default = neutral upstream look.

Host-integration empirical notes (v1 event shapes, client quirks, the
v2 adapter posture) moved to [`../DEVELOPMENT.md`](../DEVELOPMENT.md#host-integration-notes-v1v2).
