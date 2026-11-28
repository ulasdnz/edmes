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
 * The work center the caller asked for, as a node of physical contributors, and the asked parts of
 * each physical one's `full` pass over its period. A failed pass fails the read with its error.
 */
export async function readPasses(
  input: CalculateInput,
  parts: PassPart[],
): Promise<{ node: OeeNode; passes: LeafPasses }> {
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
  const periods = await periodsOf(ids, input, new Date())
  const step = input.range !== undefined && HOURLY.has(input.range) ? 'hour' : null

  const requests = new Map<string, PassRequest>()
  for (const id of ids) {
    const period = periods.get(id)
    if (!period) continue
    const { from, to, end } = period
    requests.set(id, { workCenterId: id, from, to, end, step, variant: 'full' })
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
  return { node, passes }
}

// From the earliest start to the latest end of the contributors' periods; null when none has one
function spanOf(passes: LeafPasses): OeePublicResponse['range'] {
  const periods = [...passes.values()].flatMap(pass => (pass ? [pass.period] : []))
  if (periods.length === 0) return null
  const from = Math.min(...periods.map(p => p.from.getTime()))
  const to = Math.max(...periods.map(p => p.to.getTime()))
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

// A virtual work center's answer over its contributors' passes
export function composedAnswer(node: VirtualNode, passes: LeafPasses): OeePublicResponse {
  const composed = composeNode(node, id => {
    const detail = passes.get(id)?.parts.detail
    return factorsOf(detail ?? noContextResponse(id))
  })
  return composedResponse(node.workCenterId, spanOf(passes), composed)
}

export async function calculate(input: CalculateInput): Promise<OeePublicResponse> {
  const { node, passes } = await readPasses(input, ['detail'])
  if (node.virtual) return composedAnswer(node, passes)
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
