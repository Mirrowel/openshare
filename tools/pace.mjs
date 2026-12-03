// Write pacing for the share worker's free-tier row budget.
//
// Cloudflare's free tier allows 100k Durable Object row writes a day for
// the whole account and fails every write past it until 00:00 UTC. Each
// share counts its own rows exactly (the counter and the governor's state
// ride the meta write the apply already pays for, so they survive the
// object's eviction between events at no extra row), projects the rest of
// its day from a windowed demand, and when the projection passes its fair
// share tells the plugin to keep a slower cadence. Past its fair share
// with slack, writes are refused until a retry. Pure math: the worker
// calls it per apply, the unit suite checks its shape.

/** Rows a day the shares together may write: the free 100k less room for
 * the auth object, the sweeper's ticks, share registrations and the row
 * deletes of expiring shares. */
export const ROW_BUDGET_PER_DAY = 70_000
/** A share may run this far past its fair share before writes are refused
 * (one hot share among quiet ones still gets its day's work done; every
 * share at the slack still fits the account's real ceiling). */
export const FAIR_SLACK = 1.2
/** How long a refused share waits before it writes again (its fair share
 * can grow as other shares go idle). */
export const FAIR_RETRY_MS = 30 * 60_000
/** A share counts toward the day's active shares for this long after its
 * last write: a share that wrote once at 00:10 must not dilute the fair
 * share of one streaming all afternoon. */
export const ACTIVITY_TTL_MS = 6 * 3600_000
/** Demand windows over the base-normalized row count: the long one is
 * the trend, the short one leads a sharp rise within one sample. */
export const PACE_WINDOW_MS = 30 * 60_000
export const PACE_RECENT_MS = 6 * 60_000
/** How far past its allowance a share may run before the brake engages:
 * measured rates jitter, and a share pacing exactly at its fair share
 * must read as factor 1. The budget itself already carries headroom
 * against the account's real ceiling. */
export const PACE_MARGIN = 1.05
/** Easing: the factor comes down at most this share per sample, so a
 * pacing share settles at its equilibrium instead of swinging between
 * the base and the stretched cadence. */
export const PACE_RELEASE_STEP = 0.25
/** Ceilings the advice never names past (the plugin maps its own base
 * intervals through the factor inside these). The row factor takes the
 * hint interval to at most 1s; the request budget's stages (REQ_STAGES)
 * are a separate floor on top of it. */
export const PACE_LIVE_MAX_MS = 120_000
export const PACE_UNWATCHED_MAX_MS = 900_000
export const PACE_HINT_MAX_MS = 1000
/** The largest factor worth naming: the live ceiling over its base, so a
 * spent day sits at the ceilings without inflating the demand measure
 * (which multiplies rows by the factor in force). */
export const PACE_FACTOR_MAX = 12

/** Billed Durable Object requests a day the shares together may cause:
 * the free 100k less room for viewer page loads, auth checks and the
 * sweeper. An incoming WebSocket message bills a twentieth of a request;
 * outgoing messages are free. Hints are the bulk of a watched share's
 * traffic (two messages a second while it streams), so the request
 * budget is what bounds them. */
export const REQ_BUDGET_PER_DAY = 80_000
/** Hint slowdown stages by the share's spent fraction of its fair share
 * of the request budget: hints slow FIRST, persistence follows only on
 * the row factor. A ratchet: a stage, once reached, holds for the day,
 * because a slowed stream reads as falling demand and a controller that
 * eased on it would swing (slow, measure less, speed up, slow again). */
export const REQ_STAGES = [
  [0.6, 1000],
  [0.85, 2000],
]

/**
 * The slowest hint interval the share's request spend calls for today.
 *
 * `reqs` is the share's billed request count for the current day, `fair`
 * its fair share of `REQ_BUDGET_PER_DAY`, `prevMs` the stage already
 * reached today (0 for none). Returns the stage's interval, never below
 * `prevMs`; a share past every stage, or without a fair share, sits at
 * the top one until the day resets.
 */
export function hintMsFor(reqs, fair, prevMs = 0) {
  if (!(fair > 0)) return Math.max(prevMs, REQ_STAGES[REQ_STAGES.length - 1][1])
  const spent = reqs / fair
  let ms = 0
  for (const [frac, hint] of REQ_STAGES) if (spent >= frac) ms = hint
  return Math.max(prevMs, ms)
}

/**
 * Next pace factor from a share's own numbers.
 *
 * `rows` is the share's row count for the current day. `rate30` / `rate6`
 * are BASE-NORMALIZED rows per millisecond over the last 30 and 6 minutes:
 * each chunk of rows times the factor in force when it was written,
 * i.e. the rate the share would hold unpaced. The demand measured
 * that way does not depend on the pacing itself, so there is no feedback
 * loop: the factor is the demand against the rate the remaining budget
 * allows for the rest of the day (with a small margin), taken from the
 * heavier of the two windows (the short one leads a sharp rise within one
 * sample). Braking is immediate; easing sheds at most `PACE_RELEASE_STEP`
 * per sample, so the cadence settles instead of following every jitter.
 * A spent fair share paces at the ceilings; the worker refuses writes
 * past the slack (see `overFair`).
 *
 * Returns the next factor: 1 when the share is inside its budget,
 * `PACE_FACTOR_MAX` once the day's share is spent.
 */
export function governPace({ rows, rate30, rate6, fair, prev = 1, now, dayEnd }) {
  const remainingRows = fair - rows
  let next
  if (!(fair > 0) || remainingRows <= 0) {
    next = PACE_FACTOR_MAX
  } else {
    const allowedPerMs = (remainingRows / Math.max(dayEnd - now, 1)) * PACE_MARGIN
    next = Math.min(PACE_FACTOR_MAX, Math.max(1, Math.max(rate30, rate6) / allowedPerMs))
  }
  if (next >= prev) return next
  return Math.max(1, Math.max(next, prev * (1 - PACE_RELEASE_STEP)))
}

/**
 * Base-normalized rate over a window, from the samples `[time, norm]` of
 * one day (newest last) and the current totals. The window is shortened
 * to the share's first sample inside it, so a share that started writing
 * a minute ago shows its true rate at once instead of a diluted average;
 * that first sample's own chunk stays out (its rows are already in the
 * day's count), so a lone flush after hours idle never reads as a spike.
 * A floor keeps a very short span from exploding.
 */
export function windowRate(samples, norm, now, windowMs, floorMs = 60_000) {
  const first = samples[0]
  if (!first || samples.length < 2) return 0
  const limit = now - windowMs
  let base = null
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i][0] <= limit) {
      base = samples[i]
      break
    }
  }
  const from = base ? base[0] : first[0]
  const fromNorm = base ? base[1] : first[1]
  const span = Math.max(floorMs, now - from)
  return (norm - fromNorm) / span
}

/**
 * The governor's in-memory state for a share whose object just woke:
 * restored from the meta row when it is from the current day, fresh
 * otherwise. `restored` seeds the demand window with the last sample the
 * previous instance took, so a share writing every few minutes (whose
 * object is evicted between events) is paced from its second apply on,
 * exactly as a continuously-resident one would be.
 */
export function restoreGovern(meta, day, now) {
  if (meta?.govDay === day && typeof meta.govNorm === "number" && typeof meta.govAt === "number" && now - meta.govAt < PACE_WINDOW_MS) {
    return { factor: clampFactor(meta.govF), norm: meta.govNorm, samples: [[meta.govAt, meta.govNorm]], fresh: false }
  }
  return { factor: 1, norm: 0, samples: [], fresh: true }
}

const clampFactor = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 1 ? Math.min(PACE_FACTOR_MAX, n) : 1
}

/** Whether a share's writes are refused: past its fair share (with the
 * slack) for the day. A status-only frame (one meta row) always lands. */
export function overFair(rows, fair, hasItems) {
  return hasItems && fair > 0 && rows >= fair * FAIR_SLACK
}

/**
 * The advice a plugin acts on for one share: the factor, the ceilings it
 * applies to its own base intervals, and `hintMs`, the floor the request
 * budget puts under the hint interval (0 = none). The plugin stretches
 * whichever interval its remotes are on.
 */
export function paceAdvice(factor, hintMs = 0) {
  return {
    factor,
    liveMaxMs: PACE_LIVE_MAX_MS,
    unwatchedMaxMs: PACE_UNWATCHED_MAX_MS,
    hintMaxMs: PACE_HINT_MAX_MS,
    hintMs,
  }
}

/**
 * Apply advice to a base interval: never below the base (a base past the
 * ceiling is the user's own slower cadence, not something to speed up),
 * never past the ceiling. The plugin performs the same arithmetic.
 */
export function paced(base, advice, maxKey) {
  const f = Math.max(1, Number(advice?.factor) || 1)
  const cap = Number(advice?.[maxKey]) || Infinity
  return Math.max(base, Math.min(cap, Math.round(base * f)))
}
