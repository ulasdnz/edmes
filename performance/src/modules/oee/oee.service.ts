import { CustomError } from '@mes/core'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import * as shiftClient from '../../lib/internal-api/shift.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import { type MonitoringRange, resolveRange } from '../monitoring/range.js'
import {
  computeOee,
  noContextResponse,
  type OeeContext,
  type OeeOutput,
  type OeePublicResponse,
  type PassRequest,
  type PassResult,
} from './oee.compute.js'
import { loadContexts } from './oee.load.js'
import type { OeeRange } from './oee.types.js'
import { getPasses, type PassOutcome, type PassPart } from './pass.cache.js'
import {
  composedResponse,
  composeNode,
  factorsOf,
  type OeeNode,
  physicalIds,
  resolveNode,
  type VirtualNode,
} from './virtual-work-center.js'

export type { OeeOutput, OeePublicResponse }

export type OeeInput = {
  workCenterId: string
  range: OeeRange
}

export type OeeRangeName = 'currentShift' | 'previousShift' | 'today' | 'yesterday'

// The `full` passes of these ranges carry hourly buckets, so GET /oee, the series and the
// monitoring sections share one key per work center; previousShift and from/to have none
const HOURLY = new Set<OeeRangeName>(['currentShift', 'today', 'yesterday'])

type Caller = {
  userId: string
  // The caller's visible work centers, from its auth context
  workCenterIds?: string[]
}

export type CalculateInput = Caller & { workCenterId: string } & (
    | { range: OeeRangeName; from?: undefined; to?: undefined }
    | { from: Date; to: Date; range?: undefined }
  )

// Each physical work center's pass, or null when its period does not exist (no such shift)
export type LeafPasses = Map<string, { period: MonitoringRange; parts: Partial<PassResult> } | null>

// The period of each physical work center: each one's own shift for a shift range
async function periodsOf(
  ids: string[],
  input: CalculateInput,
  now: Date,
): Promise<Map<string, MonitoringRange | null>> {
  if (input.range === undefined) {
    const period = { from: input.from, to: input.to, end: input.to, live: false }
    return new Map(ids.map(id => [id, period]))
  }
  const { range } = input
  const shifts =
    range === 'currentShift' || range === 'previousShift'
      ? await shiftClient.getShifts(ids, now)
      : {}
  return new Map(ids.map(id => [id, resolveRange(range, now, shifts[id] ?? null)]))
}

/**
 * The range the answer covers: the from/to asked, or the plant day resolved, whatever work centers
 * contribute. For a shift range, from the earliest start to the latest end of the contributors' own
 * shifts, and null when none of them has that shift.
 */
function answerRange(
  input: CalculateInput,
  now: Date,
  periods: Map<string, MonitoringRange | null>,
): MonitoringRange | null {
  if (input.range === undefined)
    return { from: input.from, to: input.to, end: input.to, live: false }
  if (input.range === 'today' || input.range === 'yesterday') {
    return resolveRange(input.range, now, null)
  }
  const found = [...periods.values()].filter((p): p is MonitoringRange => p !== null)
  if (found.length === 0) return null
  const latest = (pick: (p: MonitoringRange) => Date) =>
    new Date(Math.max(...found.map(p => pick(p).getTime())))
  return {
    from: new Date(Math.min(...found.map(p => p.from.getTime()))),
    to: latest(p => p.to),
    end: latest(p => p.end),
    live: found.some(p => p.live),
  }
}

/**
 * The work center the caller asked for, as a node of physical contributors, the asked parts of each
 * physical one's `full` pass over its period, and the range the answer covers. A failed pass fails
 * the read with its error.
 */
export async function readPasses(
  input: CalculateInput,
  parts: PassPart[],
): Promise<{ node: OeeNode; passes: LeafPasses; range: MonitoringRange | null }> {
  const { workCenterId, userId, workCenterIds = [] } = input
  if (userId !== SYSTEM_IDENTITY && !workCenterIds.includes(workCenterId)) {
    throw new CustomError(404, 'error.not_found')
  }
  const wc = await workCenterClient.getById(workCenterId)
  if (!wc) {
    throw new CustomError(404, 'error.not_found')
  }

  const node = await resolveNode(workCenterId, wc)
  const ids = physicalIds(node)
  const now = new Date()
  const periods = await periodsOf(ids, input, now)
  const step = input.range !== undefined && HOURLY.has(input.range) ? 'hour' : null

  const requests = new Map<string, PassRequest>()
  for (const id of ids) {
    const period = periods.get(id)
    if (!period) continue
    const { from, to, end, keepUntil } = period
    requests.set(id, { workCenterId: id, from, to, end, step, variant: 'full', keepUntil })
  }
  const outcomes = await getPasses([...requests.values()], parts)

  const passes: LeafPasses = new Map()
  for (const id of ids) {
    const request = requests.get(id)
    if (!request) {
      passes.set(id, null)
      continue
    }
    const outcome = outcomes.get(request) as PassOutcome
    if (!outcome.ok) throw outcome.error
    passes.set(id, { period: periods.get(id) as MonitoringRange, parts: outcome.parts })
  }
  return { node, passes, range: answerRange(input, now, periods) }
}

// A virtual work center's answer over its contributors' passes
export function composedAnswer(
  node: VirtualNode,
  passes: LeafPasses,
  range: MonitoringRange | null,
): OeePublicResponse {
  const composed = composeNode(node, id => {
    const detail = passes.get(id)?.parts.detail
    return factorsOf(detail ?? noContextResponse(id))
  })
  return composedResponse(
    node.workCenterId,
    range && { from: range.from.toISOString(), to: range.to.toISOString() },
    composed,
  )
}

export async function calculate(input: CalculateInput): Promise<OeePublicResponse> {
  const { node, passes, range } = await readPasses(input, ['detail'])
  if (node.virtual) return composedAnswer(node, passes, range)
  return passes.get(node.workCenterId)?.parts.detail ?? noContextResponse(node.workCenterId)
}

// The OEE of one physical work center over the range: its context loaded, then computed
export async function calculateOee(input: OeeInput): Promise<OeeOutput> {
  const { workCenterId, range } = input
  const request: PassRequest = {
    workCenterId,
    from: range.from,
    to: range.to,
    end: range.to,
    step: null,
    variant: 'full',
  }
  const contexts = await loadContexts([request], { factorsOnly: true })
  return computeOee(contexts.get(request) as OeeContext, range)
}
