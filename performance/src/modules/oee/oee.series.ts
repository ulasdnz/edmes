import { bucketsOf, hourStart, type MonitoringRange } from '../monitoring/range.js'
import { noContextResponse, type OeePublicResponse, type PassBucket } from './oee.compute.js'
import { composedAnswer, type LeafPasses, readPasses } from './oee.service.js'
import {
  composedResponse,
  composeNode,
  factorsOf,
  type VirtualNode,
} from './virtual-work-center.js'

export type SeriesRange = 'currentShift' | 'today' | 'yesterday'

export type SeriesBucket = OeePublicResponse & { from: string; to: string }

export interface OeeSeries {
  workCenterId: string
  step: 'hour'
  total: OeePublicResponse
  buckets: SeriesBucket[]
}

export type SeriesInput = {
  workCenterId: string
  range: SeriesRange
  userId: string
  workCenterIds?: string[]
}

const asBucket = (b: PassBucket): SeriesBucket => ({
  ...(b.detail as OeePublicResponse),
  from: b.from,
  to: b.to,
})

const hourOf = (at: string) => hourStart(new Date(at)).getTime()

/**
 * A virtual work center's hours. For today and yesterday they are the hours of the plant day; for a
 * shift range, the hours its contributors' buckets start in, each spanning the earliest start to
 * the latest end among them. The contributors' buckets of an hour are composed together; a
 * contributor without a bucket in it counts as no_context there.
 */
function composedBuckets(
  node: VirtualNode,
  passes: LeafPasses,
  day: MonitoringRange | null,
): SeriesBucket[] {
  const byHour = new Map<number, Map<string, PassBucket>>()
  for (const [id, pass] of passes) {
    for (const bucket of pass?.parts.buckets ?? []) {
      const inHour = byHour.get(hourOf(bucket.from)) ?? new Map<string, PassBucket>()
      inHour.set(id, bucket)
      byHour.set(hourOf(bucket.from), inHour)
    }
  }

  const hours = day
    ? bucketsOf(day, 'hour').map(b => ({ from: b.from.toISOString(), to: b.to.toISOString() }))
    : [...byHour.keys()]
        .sort((a, b) => a - b)
        .map(hour => {
          const inHour = [...(byHour.get(hour) as Map<string, PassBucket>).values()]
          return {
            from: new Date(Math.min(...inHour.map(b => Date.parse(b.from)))).toISOString(),
            to: new Date(Math.max(...inHour.map(b => Date.parse(b.to)))).toISOString(),
          }
        })

  return hours.map(({ from, to }) => {
    const composed = composeNode(node, id => {
      const detail = byHour.get(hourOf(from))?.get(id)?.detail
      return factorsOf(detail ?? noContextResponse(id))
    })
    return { ...composedResponse(node.workCenterId, { from, to }, composed), from, to }
  })
}

/**
 * The OEE of the range and of each plant clock hour in it, from the same `full` passes GET /oee
 * reads. A named shift that does not exist answers a no_context total and no buckets.
 */
export async function getSeries(input: SeriesInput): Promise<OeeSeries> {
  const { workCenterId } = input
  const { node, passes, range } = await readPasses(input, ['detail', 'buckets'])

  if (node.virtual) {
    return {
      workCenterId,
      step: 'hour',
      total: composedAnswer(node, passes, range),
      buckets: composedBuckets(node, passes, input.range === 'currentShift' ? null : range),
    }
  }

  const pass = passes.get(workCenterId)
  return {
    workCenterId,
    step: 'hour',
    total: pass?.parts.detail ?? noContextResponse(workCenterId),
    buckets: (pass?.parts.buckets ?? []).map(asBucket),
  }
}
