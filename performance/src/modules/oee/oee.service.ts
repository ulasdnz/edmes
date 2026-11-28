import { CustomError } from '@mes/core'
import { SYSTEM_IDENTITY } from '../../constants/identity.js'
import * as workCenterClient from '../../lib/internal-api/work-center.client.js'
import {
  computeOee,
  type OeeContext,
  type OeeOutput,
  type OeePublicResponse,
  type PassRequest,
  resolveOeeStatus,
  toPercentage,
  toPublicResponse,
} from './oee.compute.js'
import { loadContexts } from './oee.load.js'
import type { OeeRange } from './oee.types.js'
import { calculateVirtualOee } from './virtual-work-center.js'

export type { OeeOutput, OeePublicResponse }

export type OeeInput = {
  workCenterId: string
  range: OeeRange
}

export type CalculateInput = {
  workCenterId: string
  from: Date
  to: Date
  userId: string
  // The caller's visible work centers, from its auth context
  workCenterIds?: string[]
}

export async function calculate(input: CalculateInput): Promise<OeePublicResponse> {
  const { workCenterId, from, to, userId, workCenterIds = [] } = input
  const range: OeeRange = { from, to }

  if (userId !== SYSTEM_IDENTITY && !workCenterIds.includes(workCenterId)) {
    throw new CustomError(404, 'error.not_found')
  }

  const wc = await workCenterClient.getById(workCenterId)
  if (!wc) {
    throw new CustomError(404, 'error.not_found')
  }

  if (wc.type === 'virtual') {
    const virtualResult = await calculateVirtualOee(workCenterId, range, async (wcId, r) =>
      calculateOeeInternal(wcId, r, SYSTEM_IDENTITY),
    )

    const aStatus = virtualResult.availability.status
    const pStatus = virtualResult.productivity.status
    const qStatus = virtualResult.quality.status
    const oeeStatus = resolveOeeStatus(aStatus, pStatus, qStatus)

    const oeeRatio =
      oeeStatus === 'ok'
        ? virtualResult.availability.ratio *
          virtualResult.productivity.ratio *
          virtualResult.quality.ratio
        : 0

    return {
      workCenterId,
      range: { from: from.toISOString(), to: to.toISOString() },
      availability: {
        percentage: toPercentage(virtualResult.availability.ratio),
        status: aStatus,
        diagnostics: virtualResult.availability.diagnostics,
      },
      productivity: {
        percentage: toPercentage(virtualResult.productivity.ratio),
        status: pStatus,
        diagnostics: virtualResult.productivity.diagnostics,
      },
      quality: {
        percentage: toPercentage(virtualResult.quality.ratio),
        status: qStatus,
        diagnostics: virtualResult.quality.diagnostics,
      },
      oee: {
        percentage: toPercentage(oeeRatio),
        status: oeeStatus,
        diagnostics: [],
      },
      diagnostics: virtualResult.diagnostics,
    }
  }

  return toPublicResponse(workCenterId, range, await calculateOee({ workCenterId, range }))
}

async function calculateOeeInternal(
  workCenterId: string,
  range: OeeRange,
  _userId: string,
): Promise<OeeOutput> {
  const wc = await workCenterClient.getById(workCenterId)
  if (wc?.type === 'virtual') {
    const virtualResult = await calculateVirtualOee(workCenterId, range, async (wcId, r) =>
      calculateOeeInternal(wcId, r, SYSTEM_IDENTITY),
    )
    const aStatus = virtualResult.availability.status
    const pStatus = virtualResult.productivity.status
    const qStatus = virtualResult.quality.status
    return {
      availability: {
        status: aStatus,
        ratio: virtualResult.availability.ratio,
        jobOrderTimeMs: 0,
        oeeEligibleTimeMs: 0,
        effectiveRunTimeMs: 0,
        oeeAffectingStopMs: 0,
        nonEffectiveStopMs: 0,
      },
      productivity: {
        status: pStatus,
        ratio: virtualResult.productivity.ratio,
        actualOutput: 0,
        effectiveTargetOutput: 0,
        fullJobTargetOutput: 0,
        quantityAdjustment: 0,
        actualOutputWindowMode: 'execution_span',
        aggregationMode: 'total_ratio',
        jobOrders: [],
      },
      quality: {
        status: qStatus,
        ratio: virtualResult.quality.ratio,
        good: 0,
        total: 0,
        oeeAffectingScrap: 0,
        excludedScrap: 0,
        totalScrap: 0,
        diagnostics: [],
      },
    }
  }
  return calculateOee({ workCenterId, range })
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
