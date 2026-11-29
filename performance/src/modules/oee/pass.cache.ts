import { logger } from '../../lib/logger.js'
import { redisClient } from '../../lib/redis.js'
import { countCache, countPass } from '../../lib/request-metrics.js'
import {
  computePass,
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
// and to, such as a shift starting at plant midnight and today
const passKey = (r: PassRequest): string =>
  `pass:v1:${r.workCenterId}:${r.variant}:${stepKey(r.step)}:${r.from.toISOString()}:${r.to.toISOString()}:${r.end.toISOString()}`

const isLive = (r: PassRequest, now: number): boolean =>
  r.end.getTime() > r.to.getTime() || r.to.getTime() > now

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

// The passes this process is computing, by key, until their parts are written
const inflight = new Map<string, Promise<Settled>>()

type Computed = Map<PassRequest, Settled>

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
// failed write only logs: the passes are answered all the same.
async function writeParts(passes: Array<[PassRequest, PassResult]>): Promise<void> {
  if (passes.length === 0) return
  try {
    const now = Date.now()
    const pipeline = redisClient.pipeline()
    for (const [request, result] of passes) {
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
 * The most one load holds, in work center-days of measured period (workCenterDaysOf). Measured under
 * the compose limits over 30 days of history (docs/performance/monitoring-baseline.md, "After, under
 * compose limits"): one unchunked last30Days load of 6,843.5 work center-days raised the heap from
 * 48 MB to 185 MB, 0.0200 MB a work center-day; the service's heap started its loads at up to 57 MB;
 * Node gives a process in the 512 MB container a 268.0 MB heap. A chunk may take the heap to half of
 * that, 134 MB: (134 − 57) ÷ 0.0200 = 3,846, rounded down to two figures. Today over a plant of 460
 * (460 work center-days at most) and the last 7 days (about 3,040) stay one load. Tests shorten it.
 */
export const passLoadLimits = { workCenterDays: 3800 }

// The requests in their order, cut into chunks no heavier than the bound; a request heavier than the
// bound alone makes a chunk of its own
function chunksOf(requests: PassRequest[]): PassRequest[][] {
  const chunks: PassRequest[][] = []
  let chunk: PassRequest[] = []
  let weight = 0
  for (const request of requests) {
    const w = workCenterDaysOf(request)
    if (chunk.length > 0 && weight + w > passLoadLimits.workCenterDays) {
      chunks.push(chunk)
      chunk = []
      weight = 0
    }
    chunk.push(request)
    weight += w
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks
}

// One load for the chunk's passes, then each pass on its own: a pass that cannot be computed fails
// alone, a load that fails fails all of the chunk's as an outage, and only the computed ones are
// written. A pass that throws its tag's failed summaries call fails for that outage, not for itself.
// The contexts are released when it returns; the outcomes keep only the passes' results.
async function computeChunk(chunk: PassRequest[], computed: Computed): Promise<void> {
  const passes: Array<[PassRequest, PassResult]> = []
  try {
    const contexts = await loadContexts(chunk)
    for (const request of chunk) {
      const context = contexts.get(request) as OeeContext
      try {
        const result = computePass(context, request)
        computed.set(request, { ok: true, result })
        passes.push([request, result])
      } catch (error) {
        const { failure } = context.telemetry
        computed.set(request, {
          ok: false,
          error,
          outage: failure !== undefined && error === failure,
        })
      }
    }
  } catch (error) {
    for (const request of chunk) computed.set(request, { ok: false, error, outage: true })
  }
  countPass(passes.length)
  await writeParts(passes)
}

// The passes in chunks of measured weight, one after the other: a short range is one load, so its
// downstream calls are what they were. Between chunks the event loop serves what waits: run-mode
// samples, stop writes, other requests, readiness checks.
async function loadAndCompute(requests: PassRequest[]): Promise<Computed> {
  const computed: Computed = new Map()
  const chunks = chunksOf(requests)
  for (const [n, chunk] of chunks.entries()) {
    if (n > 0) await new Promise(setImmediate)
    await computeChunk(chunk, computed)
  }
  return computed
}

// Starts the passes and holds each in the in-flight map, from before the load's first await until
// its parts are written or it failed. Requests reach here only for keys not in flight. The entries
// leave in the load's own chain, so every promise it makes is one a caller awaits.
function startPasses(requests: PassRequest[]): Map<string, Promise<Settled>> {
  const keys = requests.map(passKey)
  const load = loadAndCompute(requests).finally(() => {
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
 *    a chunk; a short range is one chunk;
 * 4. all four parts of each chunk's computed passes are written with one pipeline as the chunk ends,
 *    30 s for a live period and 60 s for a closed one;
 * 5. countPass gets the number computed.
 * A failed pass is never cached; the requests waiting on it get the same error, and the other
 * passes of the call are answered.
 */
export async function getPasses(
  requests: PassRequest[],
  parts: PassPart[],
): Promise<Map<PassRequest, PassOutcome>> {
  const byKey = new Map<string, PassRequest[]>()
  for (const request of requests) {
    const key = passKey(request)
    const same = byKey.get(key)
    if (same) same.push(request)
    else byKey.set(key, [request])
  }
  const keys = [...byKey.keys()]
  const cached = await readParts(keys, parts)

  // Nothing awaits between this check and the in-flight entries startPasses adds, so two requests
  // never start the same pass
  const pending = new Map<string, Promise<Settled>>()
  const missing: PassRequest[] = []
  for (const key of keys) {
    countCache(cached.has(key))
    if (cached.has(key)) continue
    const running = inflight.get(key)
    if (running) pending.set(key, running)
    else missing.push(byKey.get(key)?.[0] as PassRequest)
  }
  if (missing.length > 0) {
    for (const [key, pass] of startPasses(missing)) pending.set(key, pass)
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
