import { currentShiftKnown, currentShiftsKnown } from '../../lib/internal-api/shift.client.js'
import { logger } from '../../lib/logger.js'
import { redisClient } from '../../lib/redis.js'
import { countCache, countPass } from '../../lib/request-metrics.js'
import { slicer } from '../../lib/slices.js'
import { beginKeptLoad, endKeptLoad, type KeptWrite, readKept, writeKept } from './kept-passes.js'
import {
  computePass,
  measuredTag,
  type OeeContext,
  type PassRequest,
  type PassResult,
  type PassStep,
} from './oee.compute.js'
import { loadContexts, workCenterDaysOf } from './oee.load.js'

export type PassPart = keyof PassResult

const PARTS: PassPart[] = ['summary', 'timeline', 'buckets', 'detail']

// What one request gets: the parts it asked for, or the error its pass failed with. `outage` says
// whether a read the pass needed failed (the load itself, or the summaries call it reads), which
// fails every pass of the load alike, or the pass's own computation did, such as a work center
// whose tag cannot measure its mode.
export type PassOutcome =
  | { ok: true; parts: Partial<PassResult> }
  | { ok: false; error: unknown; outage: boolean }

type Settled = { ok: true; result: PassResult } | { ok: false; error: unknown; outage: boolean }

// How long a pass is kept, in seconds: over a live period, whose `to` moves on every 30 s, and over
// a closed one. Tests shorten them.
export const passTtlSeconds = { live: 30, closed: 60 }

// A shift step's buckets come from the request's occurrences, which are not in the key: its one
// caller, the production chart, reads them for the work center, `from` and `to` the key holds
const stepKey = (step: PassStep): string => {
  if (step === null) return 'none'
  if (typeof step === 'string') return step
  return step.origin ? `s${step.seconds}@${step.origin.toISOString()}` : `s${step.seconds}`
}

// `end` is part of the pass: the plan to the end differs between two periods with the same from
// and to, such as a shift starting at plant midnight and today. The version changes with what a
// pass holds, so no pass computed before is read (v2: shift steps outside the shifts, Ruling 57;
// v3: the composition leaves out jobs that cannot be calculated, Ruling 59).
const passKey = (r: PassRequest): string =>
  `pass:v3:${r.workCenterId}:${r.variant}:${stepKey(r.step)}:${r.from.toISOString()}:${r.to.toISOString()}:${r.end.toISOString()}`

const isLive = (r: PassRequest, now: number): boolean =>
  r.end.getTime() > r.to.getTime() || r.to.getTime() > now

// A closed pass its reader asks to keep lives in MongoDB until a change drops it or its keepUntil
// (closed-period figures spec, sections 3 and 5); every other pass lives in Redis
const isKept = (r: PassRequest, now: number): boolean =>
  r.keepUntil !== undefined && !isLive(r, now)

/** Whether the pass is read from the kept store, as of now. */
export const isKeptPass = (r: PassRequest): boolean => isKept(r, Date.now())

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

// The passes this process is computing, by key, until their parts are written
const inflight = new Map<string, Promise<Settled>>()

type Computed = Map<PassRequest, Settled>

// One read that asks for its passes in several getPasses calls, some side by side: the first outage
// any of them meets. A load of the read checks it before it cuts a chunk and again once the chunk has
// room, so after an outage no further load of the read sends a call to the struggling service; its
// passes fail with the same outage.
export interface PassRead {
  outage: { error: unknown } | null
}

// The asked parts of each pass that Redis holds whole, read with one MGET. A pass missing any of
// them, or holding one that cannot be parsed, is not cached. A failed read is no cache, as a failed
// cacheGet is.
async function readParts(
  keys: string[],
  parts: PassPart[],
): Promise<Map<string, Partial<PassResult>>> {
  const found = new Map<string, Partial<PassResult>>()
  if (keys.length === 0 || parts.length === 0) return found
  let values: Array<string | null>
  try {
    values = await redisClient.mget(keys.flatMap(key => parts.map(part => `${key}:${part}`)))
  } catch (error) {
    logger.warn('Pass cache read failed, computing without it', {
      event: 'oee.pass_cache.read_failed',
      error: errorMessage(error),
    })
    return found
  }
  keys.forEach((key, i) => {
    const raw = values.slice(i * parts.length, (i + 1) * parts.length)
    if (raw.some(value => value === null)) return
    try {
      found.set(
        key,
        Object.fromEntries(parts.map((part, j) => [part, JSON.parse(raw[j] as string)])),
      )
    } catch (error) {
      logger.warn('Pass cache entry unreadable, computing it again', {
        event: 'oee.pass_cache.entry_unreadable',
        key,
        error: errorMessage(error),
      })
    }
  })
  return found
}

// All four parts of every computed pass with one pipeline, each kept for its period's lifetime. A
// failed write only logs: the passes are answered all the same. The parts are serialised in slices
// of the event loop, a pass at a time.
async function writeParts(passes: Array<[PassRequest, PassResult]>): Promise<void> {
  if (passes.length === 0) return
  try {
    const now = Date.now()
    const pipeline = redisClient.pipeline()
    const slice = slicer()
    for (const [request, result] of passes) {
      await slice()
      const key = passKey(request)
      const ttl = isLive(request, now) ? passTtlSeconds.live : passTtlSeconds.closed
      for (const part of PARTS) {
        pipeline.set(`${key}:${part}`, JSON.stringify(result[part]), 'EX', ttl)
      }
    }
    const failed = ((await pipeline.exec()) ?? []).filter(([error]) => error !== null)
    if (failed.length > 0) {
      logger.warn('Pass cache write failed', {
        event: 'oee.pass_cache.write_failed',
        failed: failed.length,
        error: errorMessage(failed[0]?.[0]),
      })
    }
  } catch (error) {
    logger.warn('Pass cache write failed', {
      event: 'oee.pass_cache.write_failed',
      error: errorMessage(error),
    })
  }
}

/**
 * The most the loads of this process hold at once, summed, in work center-days of measured period
 * (workCenterDaysOf): one load's chunk alone, and every load holding contexts at the same moment
 * together. Measured under the compose limits over 30 days of history
 * (docs/performance/monitoring-baseline.md, "After, under compose limits"): one unchunked last30Days
 * load of 6,843.5 work center-days raised the heap from 48 MB to 185 MB, 0.0200 MB a work center-day;
 * the service's heap started its loads at up to 57 MB; Node gives a process in the 512 MB container a
 * 268.0 MB heap. The loads may take the heap to half of that, 134 MB: (134 − 57) ÷ 0.0200 = 3,846,
 * rounded down to two figures. That history (e2e/src/support/seed-history.ts) held, per work
 * center-day, 6 job orders, 42 unplanned stops, 3 planned breaks, 12 scrap entries and 6 adjustments;
 * a plant whose history is denser holds more per work center-day and needs the bound measured again.
 * Today over a plant of 460 (460 work center-days at most) and the last 7 days (about 3,040) stay one
 * load. Tests shorten it.
 *
 * Part of the bound is the current shift's lane (owner, 2026-11-30). A pass's lane follows its
 * period, not the request that asked for it (passLoadOf): a pass over its work center's current shift
 * loads in the lane, whoever asks for it (the Live floor, the plant's current figures, the chart's
 * current shift, GET /oee and /oee/series for the current shift), so a request sharing it never waits
 * behind history; every other pass is history (the previous shift, today, yesterday, the last 7 and 30
 * days, a from/to), also one reaching back before the current shift into it. History loads hold
 * together at most the bound less the reserve; current-shift loads may use any room, the reserve
 * included, and never wait behind history. The reserve is what a current-shift load over the plant
 * weighs at its shift's end: the sum, in days, of the lengths of the current shifts the service has
 * read (currentShiftReserve), which every current-shift reader reads before its passes; the
 * Overview's plant card and the chart's current shift read every active physical work center's. So
 * the Live floor finds room however long the charts being loaded are, and history chunks are cut to
 * what history may hold, at the price of more chunks. Each history chunk is cut when its turn comes,
 * with the reserve as it is then. After a restart, or as a shift changes, the reserve holds only the
 * work centers read since, so a history chunk cut before a current-shift reader has read its shifts
 * may take the room it needs: that reader's load waits for the chunks already cut and holding weight
 * when it arrives, and the chunks cut after its read leave it room.
 */
export const passLoadLimits = { workCenterDays: 3800 }

// The loads a pass load belongs to: the current shift's lane, or history
export type PassLoad = 'currentShift' | 'history'

/**
 * The lane a pass loads in: the current shift's when its period is its work center's current shift,
 * from the shift's start to its end, as this process last read it (currentShiftKnown: the shifts the
 * reserve sums); history otherwise. Every reader of a current-shift pass reads its work centers'
 * shifts first, so the pass is in the lane whichever request starts it. A pass reaching back before
 * the current shift into it, such as a GET /oee from/to up to now, is history, whole: it shares no
 * key with a current-shift reader, splitting it at the shift's start would compose two passes in time,
 * and in the lane a from/to of any length would take the room the reserve keeps for current shifts.
 */
export function passLoadOf(r: PassRequest, at = new Date()): PassLoad {
  const shift = currentShiftKnown(r.workCenterId, at)
  return shift !== null &&
    shift.startedAt.getTime() === r.from.getTime() &&
    shift.endsAt.getTime() === r.end.getTime()
    ? 'currentShift'
    : 'history'
}

const DAY_MS = 24 * 60 * 60 * 1000

// The reserve: the lengths, in days, of the current shifts this process has read and that have not
// ended, summed. Nothing is read for it: it costs a sum over the work centers.
const currentShiftReserve = (at: Date): number =>
  currentShiftsKnown(at).reduce(
    (days, shift) => days + (shift.endsAt.getTime() - shift.startedAt.getTime()) / DAY_MS,
    0,
  )

// The weight held now, all of it and history's, and the loads waiting for theirs to fit, each lane
// in arrival order. A load fits when the total stays within the bound and, for history, history's
// share within its budget (the bound less the reserve), or when nothing else holds any: a request
// heavier than that alone still runs, alone.
const held = { weight: 0, loads: 0, history: 0, historyLoads: 0 }
type Waiter = { weight: number; budget: number; start: () => void }
const waiting: Record<PassLoad, Waiter[]> = { currentShift: [], history: [] }

const fits = (load: PassLoad, weight: number, budget: number): boolean =>
  held.loads === 0 ||
  (held.weight + weight <= passLoadLimits.workCenterDays &&
    (load === 'currentShift' || held.history + weight <= budget))

function take(load: PassLoad, weight: number): void {
  held.weight += weight
  held.loads += 1
  if (load === 'history') {
    held.history += weight
    held.historyLoads += 1
  }
}

// Current-shift loads first; history starts only when no current-shift load waits, so it never
// takes the room one waits for
function startWaiting(): void {
  for (const load of ['currentShift', 'history'] as const) {
    const queue = waiting[load]
    for (let next = queue[0]; next && fits(load, next.weight, next.budget); next = queue[0]) {
      queue.shift()
      take(load, next.weight)
      next.start()
    }
    if (queue.length > 0) return
  }
}

// Holds a load's weight while it runs, from before its first fetch until its contexts are released,
// success or failure. A load waits behind every load of its lane that arrived before it, so a heavy
// one is never passed over, and a history load also behind every waiting current-shift load. Each
// chunk is a load of its own and releases its weight before the next chunk asks, so nothing waits
// for weight while it holds some.
async function withLoadWeight<T>(
  load: PassLoad,
  weight: number,
  budget: number,
  run: () => Promise<T>,
): Promise<T> {
  const ahead = waiting.currentShift.length + (load === 'history' ? waiting.history.length : 0)
  if (ahead === 0 && fits(load, weight, budget)) take(load, weight)
  else await new Promise<void>(start => waiting[load].push({ weight, budget, start }))
  try {
    return await run()
  } finally {
    held.weight -= weight
    held.loads -= 1
    if (load === 'history') {
      held.history -= weight
      held.historyLoads -= 1
    }
    if (held.loads === 0) held.weight = 0
    if (held.historyLoads === 0) held.history = 0
    startWaiting()
  }
}

// The next chunk: the requests from `start` on, in their order, no heavier than the limit; a request
// heavier than the limit alone makes a chunk of its own
function nextChunk(requests: PassRequest[], start: number, limit: number): PassRequest[] {
  let end = start
  let weight = 0
  while (end < requests.length) {
    const w = workCenterDaysOf(requests[end] as PassRequest)
    if (end > start && weight + w > limit) break
    weight += w
    end += 1
  }
  return requests.slice(start, end)
}

// One load for the chunk's passes, within the process's weight limit, then each pass on its own, in
// slices of the event loop (a chunk of a long range computes for seconds): a pass that cannot be
// computed fails alone, a load that fails fails all of the chunk's as an outage,
// and only the computed ones are written. A pass that throws its tag's failed summaries call fails for
// that outage, not for itself. The contexts are released, and the weight with them, before the parts
// are written; the outcomes keep only the passes' results. Answers the chunk's first outage, if any.
async function computeChunk(
  chunk: PassRequest[],
  computed: Computed,
  load: PassLoad,
  budget: number,
  read: PassRead | undefined,
): Promise<{ error: unknown } | undefined> {
  const passes: Array<[PassRequest, PassResult]> = []
  // The tag each computed pass read, for a kept one's late samples
  const tags = new Map<PassRequest, string | null>()
  let outage: { error: unknown } | undefined
  const weight = chunk.reduce((sum, r) => sum + workCenterDaysOf(r), 0)
  // The drops numbered after this, which the loaded data may predate, keep a pass from being kept
  let since: number | null = null
  try {
    await withLoadWeight(load, weight, budget, async () => {
      // Another load of the read met an outage while this one waited for room
      if (read?.outage) {
        const { error } = read.outage
        for (const request of chunk) computed.set(request, { ok: false, error, outage: true })
        outage = read.outage
        return
      }
      since = beginKeptLoad()
      try {
        const contexts = await loadContexts(chunk)
        const slice = slicer()
        for (const request of chunk) {
          await slice()
          const context = contexts.get(request) as OeeContext
          try {
            const result = computePass(context, request)
            computed.set(request, { ok: true, result })
            passes.push([request, result])
            tags.set(
              request,
              context.workCenter && (measuredTag(context.workCenter)?.tagId ?? null),
            )
          } catch (error) {
            const { failure } = context.telemetry
            const isOutage = failure !== undefined && error === failure
            computed.set(request, { ok: false, error, outage: isOutage })
            if (isOutage && !outage) outage = { error }
            // Before the weight is released: the read's load waiting for it starts at once
            if (isOutage && read) read.outage ??= outage as { error: unknown }
          }
        }
      } catch (error) {
        for (const request of chunk) computed.set(request, { ok: false, error, outage: true })
        outage = { error }
        if (read) read.outage ??= outage
      }
    })
    countPass(passes.length)
    const now = Date.now()
    const kept: KeptWrite[] = passes
      .filter(([request]) => isKept(request, now))
      .map(([request, result]) => ({
        key: passKey(request),
        request,
        result,
        tagId: tags.get(request) ?? null,
      }))
    await Promise.all([
      writeParts(passes.filter(([request]) => !isKept(request, now))),
      since === null ? undefined : writeKept(kept, since),
    ])
  } finally {
    if (since !== null) endKeptLoad(since)
  }
  return outage
}

// The passes in chunks of measured weight, one after the other: a short range is one load, so its
// downstream calls are what they were. A history load cuts each chunk when its turn comes, to what
// history may hold then: the bound less the reserve as it is at that moment. Between chunks the event
// loop serves what waits: run-mode samples, stop writes, other requests, readiness checks. After a chunk's outage the chunks not yet started never load:
// their passes fail with the same outage, so the read answers once the failed call's deadline has
// passed and sends the struggling service nothing more. The reads that come in chunks, the long
// chart ranges and GET /oee over long periods, fail whole on any outage anyway (Ruling 32); a Live
// floor's current shift stays one chunk.
async function loadAndCompute(
  requests: PassRequest[],
  load: PassLoad,
  read: PassRead | undefined,
): Promise<Computed> {
  const computed: Computed = new Map()
  for (let start = 0; start < requests.length; ) {
    if (start > 0) await new Promise(setImmediate)
    if (read?.outage) {
      const { error } = read.outage
      for (const request of requests.slice(start)) {
        computed.set(request, { ok: false, error, outage: true })
      }
      break
    }
    const budget =
      passLoadLimits.workCenterDays - (load === 'history' ? currentShiftReserve(new Date()) : 0)
    const chunk = nextChunk(requests, start, budget)
    start += chunk.length
    const outage = await computeChunk(chunk, computed, load, budget, read)
    if (outage) {
      if (read) read.outage ??= outage
      for (const request of requests.slice(start)) {
        computed.set(request, { ok: false, error: outage.error, outage: true })
      }
      break
    }
  }
  return computed
}

// Starts the passes and holds each in the in-flight map, from before the load's first await until
// its parts are written or it failed. Requests reach here only for keys not in flight. The entries
// leave in the load's own chain, so every promise it makes is one a caller awaits.
function startPasses(
  requests: PassRequest[],
  kind: PassLoad,
  read: PassRead | undefined,
): Map<string, Promise<Settled>> {
  const keys = requests.map(passKey)
  const load = loadAndCompute(requests, kind, read).finally(() => {
    for (const key of keys) inflight.delete(key)
  })
  const started = new Map<string, Promise<Settled>>()
  requests.forEach((request, i) => {
    const pass = load.then(computed => computed.get(request) as Settled)
    inflight.set(keys[i] as string, pass)
    started.set(keys[i] as string, pass)
  })
  return started
}

/**
 * The asked parts of each request's pass, shared by every request and caller in this process:
 * 1. every needed key is read with one MGET;
 * 2. a pass another request is computing is waited for;
 * 3. the rest are loaded and computed in chunks no heavier than passLoadLimits, one loadContexts call
 *    a chunk, in one load for the current-shift passes and one for the others (passLoadOf); a short
 *    range is one chunk; a chunk waits, in arrival order, until it fits within passLoadLimits beside
 *    the chunks of every other load holding contexts in the process, a history load within the
 *    bound less the current shift's reserve and behind any current-shift load that waits;
 * 4. all four parts of each chunk's computed passes are written with one pipeline as the chunk ends,
 *    30 s for a live period and 60 s for a closed one; a closed pass whose request names a
 *    keepUntil is kept in MongoDB instead, until a change drops it or keepUntil (kept-passes.ts),
 *    and read from there in queries of at most keptReadLimits.keysPerQuery keys;
 * 5. countPass gets the number computed.
 * A failed pass is never cached; the requests waiting on it get the same error, and the other
 * passes of the call are answered. A read that asks in several calls passes them one PassRead: after
 * an outage in any of them, none of its loads sends a further call.
 */
export async function getPasses(
  requests: PassRequest[],
  parts: PassPart[],
  read?: PassRead,
): Promise<Map<PassRequest, PassOutcome>> {
  const byKey = new Map<string, PassRequest[]>()
  for (const request of requests) {
    const key = passKey(request)
    const same = byKey.get(key)
    if (same) same.push(request)
    else byKey.set(key, [request])
  }
  const keys = [...byKey.keys()]
  // One pass per key, kept until the latest keepUntil any of its requests asks
  const passOf = new Map<string, PassRequest>()
  for (const [key, same] of byKey) {
    const first = same[0] as PassRequest
    const until = Math.max(...same.map(r => r.keepUntil?.getTime() ?? Number.NEGATIVE_INFINITY))
    passOf.set(key, Number.isFinite(until) ? { ...first, keepUntil: new Date(until) } : first)
  }
  const readAt = Date.now()
  const keptKeys = keys.filter(key => isKept(passOf.get(key) as PassRequest, readAt))
  const kept = new Set(keptKeys)
  const [fromRedis, fromKept] = await Promise.all([
    readParts(
      keys.filter(key => !kept.has(key)),
      parts,
    ),
    readKept(keptKeys, parts),
  ])
  const cached = new Map([...fromRedis, ...fromKept])

  // Nothing awaits between this check and the in-flight entries startPasses adds, so two requests
  // never start the same pass
  const pending = new Map<string, Promise<Settled>>()
  const missing: PassRequest[] = []
  for (const key of keys) {
    countCache(cached.has(key))
    if (cached.has(key)) continue
    const running = inflight.get(key)
    if (running) pending.set(key, running)
    else missing.push(passOf.get(key) as PassRequest)
  }
  const now = new Date()
  const lanes: Record<PassLoad, PassRequest[]> = { currentShift: [], history: [] }
  for (const request of missing) lanes[passLoadOf(request, now)].push(request)
  for (const load of ['currentShift', 'history'] as const) {
    if (lanes[load].length === 0) continue
    for (const [key, pass] of startPasses(lanes[load], load, read)) pending.set(key, pass)
  }

  const outcomes = new Map<string, PassOutcome>(
    await Promise.all(
      [...pending].map(async ([key, pass]): Promise<[string, PassOutcome]> => {
        try {
          const settled = await pass
          if (!settled.ok) return [key, settled]
          const asked = Object.fromEntries(parts.map(part => [part, settled.result[part]]))
          return [key, { ok: true, parts: asked as Partial<PassResult> }]
        } catch (error) {
          return [key, { ok: false, error, outage: true }]
        }
      }),
    ),
  )
  for (const [key, found] of cached) outcomes.set(key, { ok: true, parts: found })

  const answer = new Map<PassRequest, PassOutcome>()
  for (const [key, same] of byKey) {
    for (const request of same) answer.set(request, outcomes.get(key) as PassOutcome)
  }
  return answer
}

/**
 * A long read's requests in batches no heavier than passLoadLimits, for a reader that asks getPasses
 * for one batch at a time and folds its outcomes before asking for the next: it then holds one
 * batch's results, never the whole range's (closed-period figures spec, section 7). The passes not
 * kept come first, so a refresh, which finds every kept pass in the store, computes the others in as
 * few loads as one getPasses call would.
 */
export function passBatches(requests: PassRequest[]): PassRequest[][] {
  const now = Date.now()
  const ordered = [
    ...requests.filter(r => !isKept(r, now)),
    ...requests.filter(r => isKept(r, now)),
  ]
  const batches: PassRequest[][] = []
  for (let start = 0; start < ordered.length; ) {
    const batch = nextChunk(ordered, start, passLoadLimits.workCenterDays)
    batches.push(batch)
    start += batch.length
  }
  return batches
}
