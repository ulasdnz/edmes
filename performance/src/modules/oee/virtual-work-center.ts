import { CustomError } from '@mes/core'
import type { WorkCenterSnapshot } from '../../lib/internal-api/work-center.client.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import {
  type AvailabilityFigures,
  type OeePublicResponse,
  type ProductivityFigures,
  type QualityFigures,
  toPercentage,
} from './oee.compute.js'

export type FactorStatus = 'ok' | 'no_context' | 'not_calculable'

export type FactorResult<Figures> = {
  status: FactorStatus
  ratio: number
  figures: Figures | null
}

export type OeeFactors = {
  availability: FactorResult<AvailabilityFigures>
  productivity: FactorResult<ProductivityFigures>
  quality: FactorResult<QualityFigures>
}

export type ComposedOee = OeeFactors & { oee: { status: FactorStatus; ratio: number } }

type CompositionRule = 'primary_work_center' | 'average' | 'weighted'

type Contributor = {
  workCenterId: string
  weight: number | null
}

type FactorComposition = {
  rule: CompositionRule
  contributors: Contributor[]
}

export type MetricComposition = {
  availability: FactorComposition
  productivity: FactorComposition
  quality: FactorComposition
}

const notCalculable = { status: 'not_calculable' as const, ratio: 0, figures: null }

// The primary contributor's figures explain its ratio; an average or a weighted ratio has no
// figures of its own (owner, 2026-11-28)
function composeFactor<Figures>(
  rule: CompositionRule,
  contributors: Contributor[],
  resultOf: (workCenterId: string) => FactorResult<Figures> | undefined,
): FactorResult<Figures> {
  if (contributors.length === 0) {
    return { status: 'no_context', ratio: 0, figures: null }
  }

  const mapped = contributors.map(c => ({
    contributor: c,
    ...(resultOf(c.workCenterId) ?? notCalculable),
  }))

  if (rule === 'primary_work_center') {
    const primary = mapped[0]
    return { status: primary.status, ratio: primary.ratio, figures: primary.figures }
  }

  if (rule === 'average') {
    if (mapped.some(m => m.status === 'not_calculable')) return notCalculable
    const withContext = mapped.filter(m => m.status !== 'no_context')
    if (withContext.length === 0) {
      return { status: 'no_context', ratio: 0, figures: null }
    }
    const avg = withContext.reduce((sum, m) => sum + m.ratio, 0) / withContext.length
    return { status: 'ok', ratio: avg, figures: null }
  }

  // weighted
  if (mapped.some(m => m.status === 'not_calculable')) return notCalculable
  const withContext = mapped.filter(m => m.status !== 'no_context')
  if (withContext.length === 0) {
    return { status: 'no_context', ratio: 0, figures: null }
  }

  const allWeightsNull = withContext.every(m => m.contributor.weight === null)
  let totalWeight = 0
  let weightedSum = 0
  for (const m of withContext) {
    const w = allWeightsNull ? 1 : (m.contributor.weight ?? 1)
    totalWeight += w
    weightedSum += w * m.ratio
  }
  const ratio = totalWeight > 0 ? weightedSum / totalWeight : 0
  return { status: 'ok', ratio, figures: null }
}

const toContributors = (fc: FactorComposition): Contributor[] =>
  fc.contributors.map(c => ({ workCenterId: String(c.workCenterId), weight: c.weight ?? null }))

// Every contributor of the three factors, each once
export function contributorIds(composition: MetricComposition): string[] {
  return [
    ...new Set(
      [composition.availability, composition.productivity, composition.quality].flatMap(fc =>
        toContributors(fc).map(c => c.workCenterId),
      ),
    ),
  ]
}

/**
 * The OEE of a virtual work center from its contributors' results, with each factor's rule. A
 * virtual work center without a composition is not calculable; a contributor without a result
 * counts as not calculable.
 */
export function composeOee(
  composition: MetricComposition | null,
  resultOf: (workCenterId: string) => OeeFactors | undefined,
): ComposedOee {
  if (!composition) {
    return {
      availability: notCalculable,
      productivity: notCalculable,
      quality: notCalculable,
      oee: { status: 'not_calculable', ratio: 0 },
    }
  }

  const availability = composeFactor(
    composition.availability.rule,
    toContributors(composition.availability),
    id => resultOf(id)?.availability,
  )
  const productivity = composeFactor(
    composition.productivity.rule,
    toContributors(composition.productivity),
    id => resultOf(id)?.productivity,
  )
  const quality = composeFactor(
    composition.quality.rule,
    toContributors(composition.quality),
    id => resultOf(id)?.quality,
  )

  let oeeStatus: FactorStatus
  if (
    availability.status === 'not_calculable' ||
    productivity.status === 'not_calculable' ||
    quality.status === 'not_calculable'
  ) {
    oeeStatus = 'not_calculable'
  } else if (
    availability.status === 'no_context' &&
    productivity.status === 'no_context' &&
    quality.status === 'no_context'
  ) {
    oeeStatus = 'no_context'
  } else {
    oeeStatus = 'ok'
  }

  const oeeRatio = oeeStatus === 'ok' ? availability.ratio * productivity.ratio * quality.ratio : 0

  return { availability, productivity, quality, oee: { status: oeeStatus, ratio: oeeRatio } }
}

// ── The contributor tree ─────────────────────────────────────────────────────

// A physical work center is computed from its own pass; a virtual one composes its contributors,
// which may be virtual too
export type OeeNode =
  | { workCenterId: string; virtual: false }
  | {
      workCenterId: string
      virtual: true
      composition: MetricComposition | null
      contributors: Map<string, OeeNode>
    }

export type VirtualNode = Extract<OeeNode, { virtual: true }>

/**
 * The work center and, when it is virtual, its contributors down to the physical ones, with one
 * snapshot read per virtual work center. A contributor that does not exist answers 404, as its OEE
 * always did.
 */
export async function resolveNode(
  workCenterId: string,
  snapshot: WorkCenterSnapshot,
): Promise<OeeNode> {
  if (snapshot.type !== 'virtual') return { workCenterId, virtual: false }
  const composition = (snapshot.metricComposition as MetricComposition | undefined) ?? null
  if (!composition)
    return { workCenterId, virtual: true, composition: null, contributors: new Map() }

  const ids = contributorIds(composition)
  const snapshots = await workCenterClient.getWorkCentersByIds(ids)
  const children = await Promise.all(
    ids.map(id => {
      const contributor = snapshots[id]
      if (!contributor) throw new CustomError(404, 'error.not_found')
      return resolveNode(id, contributor)
    }),
  )
  return {
    workCenterId,
    virtual: true,
    composition,
    contributors: new Map(ids.map((id, i) => [id, children[i] as OeeNode])),
  }
}

// The physical work centers the node is computed from, each once
export function physicalIds(node: OeeNode): string[] {
  if (!node.virtual) return [node.workCenterId]
  return [...new Set([...node.contributors.values()].flatMap(physicalIds))]
}

// The node's composition, each physical contributor answered by leafOf
export function composeNode(
  node: VirtualNode,
  leafOf: (workCenterId: string) => OeeFactors,
): ComposedOee {
  return composeOee(node.composition, id => {
    const child = node.contributors.get(id)
    if (!child) return undefined
    return child.virtual ? composeNode(child, leafOf) : leafOf(child.workCenterId)
  })
}

export const factorsOf = (answer: OeePublicResponse): OeeFactors => ({
  availability: answer.availability,
  productivity: answer.productivity,
  quality: answer.quality,
})

// The public answer of a composed OEE
export function composedResponse(
  workCenterId: string,
  range: OeePublicResponse['range'],
  composed: ComposedOee,
): OeePublicResponse {
  const factor = <Figures>(f: FactorResult<Figures>) => ({
    percentage: toPercentage(f.ratio),
    status: f.status,
    diagnostics: [],
    ratio: f.ratio,
    figures: f.figures,
  })
  return {
    workCenterId,
    range,
    availability: factor(composed.availability),
    productivity: factor(composed.productivity),
    quality: factor(composed.quality),
    oee: {
      percentage: toPercentage(composed.oee.ratio),
      status: composed.oee.status,
      diagnostics: [],
      ratio: composed.oee.ratio,
    },
    diagnostics: [],
  }
}
