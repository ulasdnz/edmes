import type {
  TimelinesBatchItem,
  UnitJobWindow,
  WorkCenterJobs,
} from '../../lib/internal-api/production.client.js'
import * as productionClient from '../../lib/internal-api/production.client.js'
import type { SummaryRequest, SummaryWindow } from '../../lib/internal-api/telemetry.client.js'
import * as telemetryClient from '../../lib/internal-api/telemetry.client.js'
import { unreachable } from '../../lib/internal-api/telemetry-request.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { logger } from '../../lib/logger.js'
import { timeSection } from '../../lib/request-metrics.js'
import { slicer } from '../../lib/slices.js'
import { clip } from '../../utils/intervals.js'
import * as policyService from '../policy/policy.service.js'
import * as reasonService from '../reason/reason.service.js'
import {
  measuredTag,
  type OeeContext,
  oeeWindows,
  type PassRequest,
  readsSpeed,
  TAG_KIND_MISMATCH,
  type TelemetryFacts,
  telemetryWindows,
  type WindowFacts,
  windowKey,
} from './oee.compute.js'
import * as oeeRepository from './oee.repository.js'

// Telemetry answers at most this many windows of one tag in one call
const WINDOWS_PER_ITEM = 500

const DAY_MS = 24 * 60 * 60 * 1000

// What a request weighs in a load: its work center's measured period, in days, and for a kept piece
// its own share (passLoadWeights). At a given density of
// history (job orders, stops, scrap and adjustments a day; see passLoadLimits) the memory a load takes
// grows with the sum, the work center-days of history it holds
// What a kept piece adds to its period, in work center-days. A chart's closed days and shifts are
// passes of their own, thousands in a load where a whole range was one pass a work center, and each
// holds its context and its result while its chunk and its reader's batch last. Measured with the
// store empty at plant 460 (docs/performance/monitoring-baseline.md, "Closed periods kept"): with
// pieces weighed by their period alone, the heap after a full GC stood 20.4 MB above the whole-range
// loads' while 3,666 pieces were held, 0.0056 MB a piece, the highest of the three scenarios; at
// passLoadLimits' 0.0200 MB a work center-day that is 0.28 work center-days, rounded up.
export const passLoadWeights = { keptPiece: 0.3 }

export const workCenterDaysOf = (r: PassRequest): number =>
  Math.max(0, r.to.getTime() - r.from.getTime()) / DAY_MS +
  (r.keepUntil === undefined ? 0 : passLoadWeights.keptPiece)

const heapUsedMb = () => Math.round(process.memoryUsage().heapUsed / 2 ** 20)

export interface LoadOptions {
  // The contexts serve computeOee alone, as calculateOee does: telemetry is asked only for the
  // windows the OEE of each period reads, and no running job is read
  factorsOnly?: boolean
}

type Stages = Record<string, number>

// A stage's duration goes in the load's log line and, under `oee.load.<name>`, in the request's
// metrics
async function stage<T>(stages: Stages, name: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now()
  try {
    return await timeSection(`oee.load.${name}`, fn)
  } finally {
    stages[name] = Math.round(performance.now() - started)
  }
}

// One item per key, widened to cover every range asked for it: the batch routes answer by key, and
// the records route rejects a key asked twice
function widen<T extends { from: Date; to: Date }>(items: Map<string, T>, key: string, item: T) {
  const known = items.get(key)
  if (!known) {
    items.set(key, item)
    return
  }
  if (item.from.getTime() < known.from.getTime()) known.from = item.from
  if (item.to.getTime() > known.to.getTime()) known.to = item.to
}

interface TagWindows {
  kind: 'produced' | 'speed'
  windows: Map<string, SummaryWindow>
  latest: boolean
}

// Each tag's windows in calls of at most 500 windows per tag: the first call carries the first 500
// of every tag, the next the following 500 of the tags that have more, and so on
function summaryCalls(tags: Map<string, TagWindows>): SummaryRequest[][] {
  const calls: SummaryRequest[][] = []
  for (const [tagId, tag] of tags) {
    const windows = [...tag.windows.values()]
    const rounds = Math.max(1, Math.ceil(windows.length / WINDOWS_PER_ITEM))
    for (let round = 0; round < rounds; round++) {
      const chunk = windows.slice(round * WINDOWS_PER_ITEM, (round + 1) * WINDOWS_PER_ITEM)
      if (chunk.length === 0 && !(round === 0 && tag.latest)) continue
      const item: SummaryRequest = { tagId }
      if (chunk.length > 0) item[tag.kind] = chunk
      if (round === 0 && tag.latest) item.latest = true
      if (!calls[round]) calls[round] = []
      calls[round]?.push(item)
    }
  }
  return calls
}

async function loadTelemetry(tags: Map<string, TagWindows>): Promise<Map<string, TelemetryFacts>> {
  const calls = summaryCalls(tags)
  const answers = await Promise.all(calls.map(items => telemetryClient.summariesBatch(items)))

  const facts = new Map<string, TelemetryFacts>()
  const slice = slicer()
  for (const [round, items] of calls.entries()) {
    for (const item of items) {
      await slice()
      const answer = answers[round]?.[item.tagId]
      const tag = tags.get(item.tagId) as TagWindows
      const known = facts.get(item.tagId) ?? { measured: new Map(), error: null, latest: null }
      facts.set(item.tagId, known)
      if (answer === undefined) throw unreachable(`summaries answer has no entry for ${item.tagId}`)
      if (answer === null) {
        known.measured = null
        continue
      }
      if (answer.error) {
        known.error = answer.error.code
        continue
      }
      if (round === 0 && item.latest) known.latest = answer.latest ?? null

      const asked = item[tag.kind] ?? []
      const measured = answer[tag.kind]?.windows ?? []
      if (measured.length !== asked.length) {
        throw unreachable(`summaries answer has ${measured.length} of ${asked.length} windows`)
      }
      asked.forEach((w, i) => {
        known.measured?.set(windowKey(w), measured[i] as never)
      })
    }
  }
  return facts
}

/**
 * Everything the passes of many requests read, with one call or query per source whatever the
 * number of requests: snapshots, job windows, running jobs, stops (one query per collection),
 * standards, scrap and adjustments, and every telemetry window of every request in one summaries
 * call (a further call only for a tag's windows beyond 500). Requests may name the same work
 * center with different periods; each context holds its own period. A missing or virtual work
 * center gets a context that computePass rejects as calculateOee always did. Telemetry is asked
 * only for windows a pass reads: a request without a job order in its period asks for none. A
 * failed telemetry call fails only the passes that read it; any other failed read rejects the load.
 * The work done for every request (its facts, its job orders, its telemetry windows, its context)
 * runs in slices of the event loop, a request at a time.
 */
export async function loadContexts(
  requests: PassRequest[],
  options: LoadOptions = {},
): Promise<Map<PassRequest, OeeContext>> {
  const { factorsOnly = false } = options
  const contexts = new Map<PassRequest, OeeContext>()
  if (requests.length === 0) return contexts
  const started = performance.now()
  const heapAtStart = heapUsedMb()
  const stages: Stages = {}
  const workCenterIds = [...new Set(requests.map(r => r.workCenterId))]

  // Job windows: one item per work center over all its requests' periods, cut back per request. A
  // period with no length, a shift's first instant, holds no job time, and production refuses it.
  const windowItems = new Map<string, { workCenterId: string; from: Date; to: Date }>()
  for (const r of requests) {
    if (r.to.getTime() <= r.from.getTime()) continue
    widen(windowItems, r.workCenterId, { workCenterId: r.workCenterId, from: r.from, to: r.to })
  }

  const [snapshots, policies, nonOeeReasonIds, windowsByWorkCenter, stops, jobs] = await stage(
    stages,
    'context',
    () =>
      Promise.all([
        workCenterClient.getWorkCentersByIds(workCenterIds),
        Promise.all(workCenterIds.map(id => policyService.resolveForWorkCenter(id))),
        reasonService.findIds({
          affectsOee: false,
          usages: ['planned_stop', 'unplanned_stop', 'scrap'],
        }),
        productionClient.findJobWindowsBatch([...windowItems.values()]),
        oeeRepository.findStopsForOeeBatch(
          requests.map(r => ({
            workCenterId: r.workCenterId,
            from: r.from,
            to: r.to,
            end: r.end,
            unplanned: r.variant === 'full',
          })),
        ),
        factorsOnly
          ? ({} as Record<string, WorkCenterJobs>)
          : productionClient.findWorkCenterJobs(workCenterIds),
      ]),
  )

  const policyOf = new Map(workCenterIds.map((id, i) => [id, policies[i]]))
  const slice = slicer()
  const facts: WindowFacts[] = []
  for (const [i, r] of requests.entries()) {
    await slice()
    const workCenter = snapshots[r.workCenterId] ?? null
    const computable = workCenter !== null && workCenter.type !== 'virtual'
    const jobWindows: UnitJobWindow[] = computable
      ? (windowsByWorkCenter[r.workCenterId] ?? []).filter(
          w => w.start.getTime() < r.to.getTime() && w.end.getTime() > r.from.getTime(),
        )
      : []
    const running = jobs[r.workCenterId]?.running
    const found = stops[i] as oeeRepository.FindStopsBatchResult
    facts.push({
      workCenter,
      policy: policyOf.get(r.workCenterId) as WindowFacts['policy'],
      nonOeeReasonIds,
      microStopReasonId: found.microStopReasonId,
      jobWindows,
      planned: found.planned,
      unplanned: found.unplanned,
      upcomingPlanned: found.upcoming,
      standards: {},
      quantityAdjustmentsByJobOrderId: {},
      scrapEntriesByJobOrderId: {},
      runningJob:
        computable && running && running.startTime.getTime() < r.to.getTime()
          ? { jobOrderId: running.jobOrderId, startTime: running.startTime, uom: running.uom }
          : null,
    })
  }

  const withoutUnit = new Set(
    facts.flatMap(f => f.jobWindows.filter(w => w.uom === null).map(w => w.jobOrderId)),
  )
  if (withoutUnit.size > 0) {
    logger.warn('Job orders without a unit are counted under no unit', {
      event: 'oee.job_unit_missing',
      jobOrderIds: [...withoutUnit],
    })
  }

  // Standards and records: one item per job order over every range asked for it. A running job's
  // standards also cover its time since its start and the rest of the period, whether or not it
  // has job time in the period.
  const standardItems = new Map<string, TimelinesBatchItem>()
  const recordItems = new Map<string, { jobOrderId: string; from: Date; to: Date }>()
  for (const [i, r] of requests.entries()) {
    await slice()
    const f = facts[i] as WindowFacts
    for (const jw of f.jobWindows) {
      const inside = clip(jw, { start: r.from, end: r.to })
      if (!inside) continue
      const { jobOrderId, workCenterId, productId } = jw
      widen(standardItems, jobOrderId, {
        jobOrderId,
        workCenterId,
        productId,
        from: inside.start,
        to: inside.end,
      })
      widen(recordItems, jobOrderId, { jobOrderId, from: inside.start, to: inside.end })
    }
    const running = f.runningJob && jobs[r.workCenterId]?.running
    if (f.runningJob && running) {
      widen(standardItems, running.jobOrderId, {
        jobOrderId: running.jobOrderId,
        workCenterId: r.workCenterId,
        productId: running.productId,
        from: f.runningJob.startTime,
        to: r.end.getTime() > r.to.getTime() ? r.end : r.to,
      })
    }
  }

  // Without a job order in any period there is nothing to read
  const [standards, records] = await stage(stages, 'records', () =>
    Promise.all([
      standardItems.size > 0
        ? productionClient.findProductStandardTimelinesBatch([...standardItems.values()])
        : {},
      recordItems.size > 0
        ? productionClient.findJobOrderRecordsBatch({
            items: [...recordItems.values()],
            include: ['quantity_adjustments', 'scrap_entries'],
          })
        : { quantityAdjustmentsByJobOrderId: {}, scrapEntriesByJobOrderId: {} },
    ]),
  )
  for (const f of facts) {
    f.standards = standards
    f.quantityAdjustmentsByJobOrderId = records.quantityAdjustmentsByJobOrderId
    f.scrapEntriesByJobOrderId = records.scrapEntriesByJobOrderId
  }

  // Telemetry: every window a request's pass reads, one item per tag. For the OEE alone, only the
  // windows its factors read over the period
  const tags = new Map<string, TagWindows>()
  for (const [i, r] of requests.entries()) {
    await slice()
    const f = facts[i] as WindowFacts
    const tag = f.workCenter && measuredTag(f.workCenter)
    if (!tag) continue
    const known = tags.get(tag.tagId) ?? { kind: tag.kind, windows: new Map(), latest: false }
    tags.set(tag.tagId, known)
    const windows = factorsOnly ? oeeWindows(f, r) : telemetryWindows(f, r)
    for (const w of windows) known.windows.set(windowKey(w), w)
    if (!factorsOnly && readsSpeed(f, r)) known.latest = true
  }
  const scrapReasonIds = [
    ...new Set(
      Object.values(records.scrapEntriesByJobOrderId)
        .flat()
        .map(e => e.reasonId)
        .filter((id): id is string => id !== null),
    ),
  ]

  // A failed summaries call fails only the passes that read telemetry: each tag's reads throw its
  // error, and a pass that reads no window computes as usual
  const [telemetry, knownReasonIds] = await stage(stages, 'telemetry', () =>
    Promise.all([
      loadTelemetry(tags).catch(
        (failure: unknown) =>
          new Map<string, TelemetryFacts>(
            [...tags.keys()].map(tagId => [
              tagId,
              { measured: new Map(), error: null, latest: null, failure },
            ]),
          ),
      ),
      reasonService.findExistingIds(scrapReasonIds),
    ]),
  )

  // A tag that cannot give what its work center's mode needs fails that work center's passes until
  // its binding is changed: one line per work center and load says which tag
  const mismatched = new Map<string, { tagId: string; cause: string }>()
  for (const [i, r] of requests.entries()) {
    await slice()
    const f = facts[i] as WindowFacts
    const tag = f.workCenter && measuredTag(f.workCenter)
    const error = tag ? telemetry.get(tag.tagId)?.error : null
    if (tag && error) mismatched.set(r.workCenterId, { tagId: tag.tagId, cause: error })
    contexts.set(r, {
      ...f,
      knownReasonIds,
      telemetry: (tag && telemetry.get(tag.tagId)) || {
        measured: new Map(),
        error: null,
        latest: null,
      },
    })
  }
  for (const [workCenterId, { tagId, cause }] of mismatched) {
    logger.warn('The tag bound to a work center cannot measure its productivity mode', {
      event: 'oee.tag_kind_mismatch',
      workCenterId,
      tagId,
      code: TAG_KIND_MISMATCH,
      cause,
    })
  }

  logger.info('OEE contexts loaded', {
    event: 'oee.loaded',
    workCenters: workCenterIds.length,
    passes: requests.length,
    durationMs: Math.round(performance.now() - started),
    stages,
    workCenterDays:
      Math.round(requests.reduce((sum, r) => sum + workCenterDaysOf(r), 0) * 100) / 100,
    // With whatever garbage has not been collected yet
    heapUsedMb: { start: heapAtStart, loaded: heapUsedMb() },
  })
  return contexts
}
