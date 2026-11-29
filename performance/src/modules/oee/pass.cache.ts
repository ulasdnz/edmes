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
import { loadContexts } from './oee.load.js'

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

// One load for all the passes, then each pass on its own: a pass that cannot be computed fails
// alone, a load that fails fails all of them, and only the computed ones are written. A pass that
// throws its tag's failed summaries call fails for that outage, not for itself.
async function loadAndCompute(requests: PassRequest[]): Promise<Computed> {
  const computed: Computed = new Map()
  try {
    const contexts = await loadContexts(requests)
    for (const request of requests) {
      const context = contexts.get(request) as OeeContext
      try {
        const result = computePass(context, request)
        computed.set(request, { ok: true, result })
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
    for (const request of requests) computed.set(request, { ok: false, error, outage: true })
  }
  const passes: Array<[PassRequest, PassResult]> = []
  for (const [request, outcome] of computed) if (outcome.ok) passes.push([request, outcome.result])
  countPass(passes.length)
  await writeParts(passes)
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
 * 3. the rest are loaded with one loadContexts call and computed;
 * 4. all four parts of each computed pass are written with one pipeline, 30 s for a live period and
 *    60 s for a closed one;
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
