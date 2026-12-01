import { describe, expect, it } from 'vitest'
import {
  composeOee,
  type FactorStatus,
  type MetricComposition,
  type OeeFactors,
} from './virtual-work-center.js'

const WC_A = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const WC_B = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const WC_C = 'cccccccccccccccccccccccc'

function makeInnerResult(
  avail: number,
  prod: number,
  qual: number,
  availStatus: FactorStatus = 'ok',
  prodStatus: FactorStatus = 'ok',
  qualStatus: FactorStatus = 'ok',
): OeeFactors {
  return {
    availability: {
      status: availStatus,
      ratio: avail,
      figures: { plannedMs: 1000, runMs: avail * 1000, downtimeMs: 0, excludedStopMs: 0 },
    },
    productivity: {
      status: prodStatus,
      ratio: prod,
      figures: { actualOutput: prod * 100, idealOutput: 100, jobs: [] },
    },
    quality: {
      status: qualStatus,
      ratio: qual,
      figures: { total: 100, good: qual * 100, oeeScrap: 100 - qual * 100, excludedScrap: 0 },
    },
  }
}

const every = (
  rule: 'primary_work_center' | 'average' | 'weighted',
  ids: string[],
): MetricComposition['availability'] => ({
  rule,
  contributors: ids.map(workCenterId => ({ workCenterId, weight: null })),
})

describe('composeOee', () => {
  it('primary_work_center rule returns first contributor values', () => {
    const composition: MetricComposition = {
      availability: every('primary_work_center', [WC_A]),
      productivity: every('primary_work_center', [WC_A]),
      quality: every('primary_work_center', [WC_A]),
    }

    const result = composeOee(composition, () => makeInnerResult(0.9, 0.8, 0.95))

    expect(result.availability.ratio).toBe(0.9)
    expect(result.productivity.ratio).toBe(0.8)
    expect(result.quality.ratio).toBe(0.95)
    expect(result.availability.status).toBe('ok')
    expect(result.oee.ratio).toBeCloseTo(0.9 * 0.8 * 0.95)
    expect(result.oee.status).toBe('ok')
  })

  it('average rule computes arithmetic mean, excludes no_context from denominator', () => {
    const composition: MetricComposition = {
      availability: every('average', [WC_A, WC_B, WC_C]),
      productivity: every('average', [WC_A]),
      quality: every('average', [WC_A]),
    }

    const result = composeOee(composition, wcId => {
      if (wcId === WC_A) return makeInnerResult(0.8, 0.9, 0.95)
      if (wcId === WC_B) return makeInnerResult(0, 0, 0, 'no_context', 'no_context', 'no_context')
      if (wcId === WC_C) return makeInnerResult(0.6, 0.7, 0.8)
      return makeInnerResult(0, 0, 0)
    })

    // WC_B is no_context → excluded from denominator; average of A(0.8) and C(0.6) = 0.7
    expect(result.availability.ratio).toBeCloseTo(0.7)
    expect(result.availability.status).toBe('ok')
  })

  it('average rule bubbles up not_calculable', () => {
    const composition: MetricComposition = {
      availability: every('average', [WC_A, WC_B]),
      productivity: every('average', [WC_A]),
      quality: every('average', [WC_A]),
    }

    const result = composeOee(composition, wcId => {
      if (wcId === WC_A) return makeInnerResult(0.8, 0.9, 0.95)
      if (wcId === WC_B)
        return makeInnerResult(0, 0, 0, 'not_calculable', 'not_calculable', 'not_calculable')
      return makeInnerResult(0, 0, 0)
    })

    expect(result.availability.status).toBe('not_calculable')
    expect(result.oee.status).toBe('not_calculable')
  })

  it('3-level recursion computes correctly (WC_TOP → WC_MID virtual → WC_LEAF physical)', () => {
    const WC_MID = 'ffffffffffffffffffffffff'
    const WC_LEAF = 'aaaaaaaaaaaaaaaaaaaaaaab'
    const top: MetricComposition = {
      availability: every('primary_work_center', [WC_MID]),
      productivity: every('primary_work_center', [WC_MID]),
      quality: every('primary_work_center', [WC_MID]),
    }
    const mid: MetricComposition = {
      availability: every('primary_work_center', [WC_LEAF]),
      productivity: every('primary_work_center', [WC_LEAF]),
      quality: every('primary_work_center', [WC_LEAF]),
    }

    const leafOf = (wcId: string) =>
      wcId === WC_LEAF ? makeInnerResult(1.0, 0.9, 0.8) : makeInnerResult(0, 0, 0)
    // WC_MID is virtual: its result is its own composition
    const result = composeOee(top, wcId =>
      wcId === WC_MID ? composeOee(mid, leafOf) : leafOf(wcId),
    )

    expect(result.availability.ratio).toBeCloseTo(1.0)
    expect(result.productivity.ratio).toBeCloseTo(0.9)
    expect(result.quality.ratio).toBeCloseTo(0.8)
    expect(result.availability.status).toBe('ok')
    expect(result.oee.status).toBe('ok')
  })

  it('weighted rule with missing weights treats them as equal weights', () => {
    const composition: MetricComposition = {
      availability: every('weighted', [WC_A, WC_B]),
      productivity: every('average', [WC_A]),
      quality: every('average', [WC_A]),
    }

    const result = composeOee(composition, wcId => {
      if (wcId === WC_A) return makeInnerResult(0.8, 0.9, 0.95)
      if (wcId === WC_B) return makeInnerResult(0.6, 0.7, 0.8)
      return makeInnerResult(0, 0, 0)
    })

    // Equal weights: (0.8 + 0.6) / 2 = 0.7
    expect(result.availability.ratio).toBeCloseTo(0.7)
  })

  it('a virtual work center without a composition is not calculable', () => {
    const result = composeOee(null, () => makeInnerResult(1, 1, 1))

    expect(result.availability).toEqual({ status: 'not_calculable', ratio: 0, figures: null })
    expect(result.oee.status).toBe('not_calculable')
  })
})

describe('composeOee figures (owner, 2026-11-28)', () => {
  it('primary_work_center gives the primary contributor figures', () => {
    const composition: MetricComposition = {
      availability: every('primary_work_center', [WC_B, WC_A]),
      productivity: every('primary_work_center', [WC_B, WC_A]),
      quality: every('primary_work_center', [WC_B, WC_A]),
    }
    const results: Record<string, OeeFactors> = {
      [WC_A]: makeInnerResult(0.8, 0.9, 0.95),
      [WC_B]: makeInnerResult(0.6, 0.7, 0.75),
    }

    const result = composeOee(composition, wcId => results[wcId])

    expect(result.availability.figures).toEqual(results[WC_B]?.availability.figures)
    expect(result.productivity.figures).toEqual(results[WC_B]?.productivity.figures)
    expect(result.quality.figures).toEqual(results[WC_B]?.quality.figures)
  })

  it.each(['average', 'weighted'] as const)('%s gives no figures', rule => {
    const composition: MetricComposition = {
      availability: every(rule, [WC_A, WC_B]),
      productivity: every(rule, [WC_A, WC_B]),
      quality: every(rule, [WC_A, WC_B]),
    }

    const result = composeOee(composition, wcId =>
      wcId === WC_A ? makeInnerResult(0.8, 0.9, 0.95) : makeInnerResult(0.6, 0.7, 0.8),
    )

    expect(result.availability).toMatchObject({ status: 'ok', figures: null })
    expect(result.productivity).toMatchObject({ status: 'ok', figures: null })
    expect(result.quality).toMatchObject({ status: 'ok', figures: null })
  })
})
