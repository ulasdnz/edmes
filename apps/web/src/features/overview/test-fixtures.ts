import type {
  PlantAnswer,
  ProductionAnswer,
  ProductionSeries,
  WorkCenterEntry,
} from '@mes/frontend/data/performance/monitoring-types'
import { expect } from 'vitest'
import { type ApiAnswer, type ApiRequest, serveApi } from '../../test/fake-api'
import { createTestCore } from '../../test/render'
import { fakeToken, signIn } from '../../test/session'

// 10:55 in the plant (Europe/Istanbul)
export const NOW = '2026-12-01T07:55:00.000Z'
export const ASOF = '2026-12-01T07:54:30.000Z'

// 06:00–14:00 in the plant
export const SHIFT = {
  shiftId: 's1',
  name: 'Morning',
  startedAt: '2026-12-01T03:00:00.000Z',
  endsAt: '2026-12-01T11:00:00.000Z',
}

export const VIEWER = [
  'accessWebApp',
  'readPlantMetrics',
  'readUnplannedStops',
  'readPlannedStops',
  'readSchedules',
  'readJobOrders',
  'readProductionAdjustments',
  'readOperators',
  'readOee',
  'readEdgeDevices',
]

const ME = {
  _id: '0123456789abcdef01234567',
  roles: [],
  workCenterIds: [],
  specialities: [],
  props: {},
}

const at = (time: string) => `2026-12-01T${time}:00.000Z`

type Stops = NonNullable<WorkCenterEntry['stops']>
type StateValue = NonNullable<WorkCenterEntry['state']>['value']

// Request 1's entry: state and stops only
export function listEntry(
  code: string,
  value: StateValue,
  since: string,
  stops: Partial<Stops> = {},
): WorkCenterEntry {
  return {
    workCenterId: `id-${code}`,
    code,
    name: `Press ${code}`,
    state: { value, since: at(since), asOf: ASOF },
    stops: { unplanned: null, planned: null, ...stops },
    errors: [],
  }
}

export function unplanned(
  startAt: string,
  reason: { id: string; name: string } | null,
  source: 'run_mode' | 'manual' = 'run_mode',
): Partial<Stops> {
  return {
    unplanned: {
      unplannedStopId: `u-${startAt}`,
      reasonId: reason?.id ?? null,
      reasonName: reason?.name ?? null,
      source,
      startAt: at(startAt),
    },
  }
}

export function planned(
  startedAt: string,
  plannedEndAt: string,
  reason: string,
  source: 'manual' | 'scheduled' | 'converted' | 'template',
): Partial<Stops> {
  return {
    planned: {
      plannedStopId: `p-${startedAt}`,
      reasonId: `r-${reason}`,
      reasonName: reason,
      source,
      startedAt: at(startedAt),
      plannedEndAt: at(plannedEndAt),
    },
  }
}

// Ranked: INJ-02 (unplanned, no reason), PCK-01 (unplanned), ASM-01 (planned, overrun), INJ-04
// (planned), then the running ones by code: ASM-02, EXT-01, INJ-01, INJ-03; PCK-02 and the idle
// EXT-02 are left out
export function tenWorkCenters(): WorkCenterEntry[] {
  return [
    listEntry('INJ-01', 'running', '06:43'),
    listEntry('PCK-02', 'running', '03:35'),
    listEntry(
      'INJ-04',
      'planned_stop',
      '07:35',
      planned('07:35', '08:13', 'Mold change', 'template'),
    ),
    listEntry('EXT-02', 'idle', '07:07'),
    listEntry('INJ-03', 'running', '04:15'),
    listEntry('ASM-01', 'planned_stop', '07:28', planned('07:28', '07:43', 'Break', 'scheduled')),
    listEntry('ASM-02', 'running', '05:07'),
    listEntry(
      'PCK-01',
      'unplanned_stop',
      '07:17',
      unplanned('07:17', { id: 'r-mat', name: 'Material shortage' }, 'manual'),
    ),
    listEntry('EXT-01', 'running', '03:00'),
    listEntry('INJ-02', 'unplanned_stop', '07:41', unplanned('07:41', null)),
  ]
}

export const URGENT_CODES = [
  'INJ-02',
  'PCK-01',
  'ASM-01',
  'INJ-04',
  'ASM-02',
  'EXT-01',
  'INJ-01',
  'INJ-03',
]

// Request 2's entry: the row's details
export function rowEntry(code: string, overrides: Partial<WorkCenterEntry> = {}): WorkCenterEntry {
  return {
    workCenterId: `id-${code}`,
    code,
    name: `Press ${code}`,
    shift: SHIFT,
    job: {
      jobOrderId: `j-${code}`,
      code: `JO-${code}`,
      productId: 'p1',
      productCode: 'P1',
      productName: 'Cap 28 mm white',
      uom: 'pcs',
      targetQuantity: 24000,
      plannedStartAt: null,
      dueAt: null,
      startTime: at('03:10'),
    },
    production: {
      produced: 18400,
      good: 18000,
      scrap: 400,
      adjustments: 0,
      expected: 20000,
      plannedSeconds: 20000,
      jobProduced: 18400,
      pace: 'on_pace',
      speed: null,
      asOf: ASOF,
    },
    operators: [{ operatorId: 'o-ha', name: 'Hakan Aydın', checkedInAt: at('03:00') }],
    oee: {
      status: 'ok',
      oee: 0.782,
      availability: 0.844,
      productivity: 0.942,
      quality: 0.983,
      asOf: ASOF,
    },
    oeePrevious: {
      status: 'ok',
      oee: 0.768,
      availability: 0.85,
      productivity: 0.92,
      quality: 0.98,
      from: '2026-11-30T19:00:00.000Z',
      to: at('03:00'),
    },
    timeline: [{ kind: 'running', from: at('03:00'), to: ASOF, reasonId: null, jobOrderId: null }],
    signal: 'receiving',
    errors: [],
    ...overrides,
  }
}

// The canvas's Injection 2: stopped without a reason, behind pace, 61.5% against 62.3%
export function injection2(): WorkCenterEntry {
  const base = rowEntry('INJ-02')
  return {
    ...base,
    job: {
      ...(base.job as NonNullable<WorkCenterEntry['job']>),
      code: 'JO-1043',
      productName: 'Cap 38 mm blue',
      targetQuantity: 20000,
    },
    production: {
      ...(base.production as NonNullable<WorkCenterEntry['production']>),
      jobProduced: 6150,
      pace: 'behind',
    },
    oee: {
      status: 'ok',
      oee: 0.615,
      availability: 0.899,
      productivity: 0.703,
      quality: 0.974,
      asOf: ASOF,
    },
    oeePrevious: {
      ...(base.oeePrevious as NonNullable<WorkCenterEntry['oeePrevious']>),
      oee: 0.623,
    },
    operators: [{ operatorId: 'o-bc', name: 'Burak Çelik', checkedInAt: at('03:00') }],
    timeline: [
      { kind: 'running', from: at('03:00'), to: at('05:00'), reasonId: null, jobOrderId: 'j' },
      {
        kind: 'unplanned_stop',
        from: at('05:00'),
        to: at('05:10'),
        reasonId: null,
        jobOrderId: 'j',
      },
      { kind: 'running', from: at('05:10'), to: at('07:41'), reasonId: null, jobOrderId: 'j' },
      { kind: 'unplanned_stop', from: at('07:41'), to: ASOF, reasonId: null, jobOrderId: 'j' },
    ],
  }
}

export function plant(): PlantAnswer {
  return {
    data: {
      oee: {
        current: {
          status: 'ok',
          oee: 0.714,
          availability: 0.842,
          productivity: 0.881,
          quality: 0.963,
          asOf: ASOF,
        },
        previous: {
          status: 'ok',
          oee: 0.73,
          availability: 0.863,
          productivity: 0.872,
          quality: 0.97,
        },
        workCenterCount: 10,
      },
      states: {
        running: 5,
        unplanned_stop: 2,
        planned_stop: 2,
        idle: 1,
        total: 10,
        overrunPlannedStops: 1,
      },
      shifts: [{ ...SHIFT, workCenterCount: 10 }],
      errors: [],
    },
    meta: { serverTime: NOW },
  }
}

// The answer's now: 10:42 in the plant
export const CHART_NOW = '2026-12-01T07:42:00.000Z'

const addMinutes = (instant: string, minutes: number) =>
  new Date(Date.parse(instant) + minutes * 60_000).toISOString()

type Totals = ProductionSeries['totals']

// The canvas's current shift, 06:00–14:00 in 20-minute steps: 14 buckets of 750 good and 800 plan
// and the 2 minutes to now add up to its totals
export function shiftSeries(totals: Partial<Totals> = {}): ProductionSeries {
  return {
    uom: 'pcs',
    buckets: Array.from({ length: 15 }, (_, index) => ({
      from: addMinutes(SHIFT.startedAt, index * 20),
      to: index === 14 ? CHART_NOW : addMinutes(SHIFT.startedAt, (index + 1) * 20),
      label: null,
      good: index === 14 ? 120 : 750,
      plan: index === 14 ? 80 : 800,
      scrap: index === 14 ? 25 : 35,
    })),
    totals: {
      good: 10620,
      plan: 11280,
      scrap: 515,
      planMinutes: 282,
      planAtEnd: 19200,
      forecastAtEnd: 18077,
      ...totals,
    },
  }
}

// The same shift measured in metres: more planned time than the pieces
export function metreSeries(): ProductionSeries {
  return {
    uom: 'm',
    buckets: Array.from({ length: 15 }, (_, index) => ({
      from: addMinutes(SHIFT.startedAt, index * 20),
      to: index === 14 ? CHART_NOW : addMinutes(SHIFT.startedAt, (index + 1) * 20),
      label: null,
      good: index === 14 ? 12 : 222,
      plan: index === 14 ? 10 : 235,
      scrap: 0,
    })),
    totals: {
      good: 3120,
      plan: 3300,
      scrap: 0,
      planMinutes: 410,
      planAtEnd: 5600,
      forecastAtEnd: 5295,
    },
  }
}

export function shiftProduction(series: ProductionSeries[] = [shiftSeries()]): ProductionAnswer {
  return {
    data: {
      range: { name: 'currentShift', from: SHIFT.startedAt, to: CHART_NOW, end: SHIFT.endsAt },
      step: { kind: 'time', seconds: 1200 },
      series,
      asOf: CHART_NOW,
      errors: [],
    },
  }
}

// Plant midnight to midnight by hour: eleven hours to 10:42
export function todayProduction(series?: ProductionSeries[]): ProductionAnswer {
  const from = '2026-11-30T21:00:00.000Z'
  const buckets = Array.from({ length: 11 }, (_, index) => ({
    from: addMinutes(from, index * 60),
    to: index === 10 ? CHART_NOW : addMinutes(from, (index + 1) * 60),
    label: null,
    good: 1900,
    plan: 2000,
    scrap: 50,
  }))
  return {
    data: {
      range: { name: 'today', from, to: CHART_NOW, end: '2026-12-01T21:00:00.000Z' },
      step: { kind: 'time', seconds: 3600 },
      series: series ?? [
        {
          uom: 'pcs',
          buckets,
          totals: {
            good: 20900,
            plan: 22000,
            scrap: 550,
            planMinutes: 600,
            planAtEnd: null,
            forecastAtEnd: null,
          },
        },
      ],
      asOf: CHART_NOW,
      errors: [],
    },
  }
}

// Each shift's own figures; the morning of 1 December runs now
export function weekProduction(asOf = CHART_NOW): ProductionAnswer {
  const shifts = [
    ['Morning 30 Nov', '2026-11-30T03:00:00.000Z', '2026-11-30T11:00:00.000Z', 18800],
    ['Afternoon 30 Nov', '2026-11-30T11:00:00.000Z', '2026-11-30T19:00:00.000Z', 18100],
    ['Night 30 Nov', '2026-11-30T19:00:00.000Z', '2026-12-01T03:00:00.000Z', 17600],
    ['Morning 1 Dec', '2026-12-01T03:00:00.000Z', asOf, 10620],
  ] as const
  return {
    data: {
      range: {
        name: 'last7Days',
        from: '2026-11-24T21:00:00.000Z',
        to: asOf,
        end: '2026-12-01T21:00:00.000Z',
      },
      step: { kind: 'shift' },
      series: [
        {
          uom: 'pcs',
          buckets: shifts.map(([label, from, to, good]) => ({
            from,
            to,
            label,
            good,
            plan: label === 'Morning 1 Dec' ? 11280 : 19200,
            scrap: 300,
          })),
          totals: {
            good: 65120,
            plan: 68880,
            scrap: 1200,
            planMinutes: 1500,
            planAtEnd: null,
            forecastAtEnd: null,
          },
        },
      ],
      asOf,
      errors: [],
    },
  }
}

// Each plant day's own figures; 1 December runs now
export function monthProduction(): ProductionAnswer {
  const days = [
    ['2026-11-28T21:00:00.000Z', '2026-11-29T21:00:00.000Z', 55100],
    ['2026-11-29T21:00:00.000Z', '2026-11-30T21:00:00.000Z', 54500],
    ['2026-11-30T21:00:00.000Z', CHART_NOW, 20900],
  ] as const
  return {
    data: {
      range: {
        name: 'last30Days',
        from: '2026-11-01T21:00:00.000Z',
        to: CHART_NOW,
        end: '2026-12-01T21:00:00.000Z',
      },
      step: { kind: 'day' },
      series: [
        {
          uom: 'pcs',
          buckets: days.map(([from, to, good]) => ({
            from,
            to,
            label: null,
            good,
            plan: to === CHART_NOW ? 22000 : 57600,
            scrap: 400,
          })),
          totals: {
            good: 130500,
            plan: 137200,
            scrap: 1200,
            planMinutes: 4000,
            planAtEnd: null,
            forecastAtEnd: null,
          },
        },
      ],
      asOf: CHART_NOW,
      errors: [],
    },
  }
}

export function productionAnswer(range: string | null): ProductionAnswer {
  if (range === 'today') return todayProduction()
  if (range === 'last7Days') return weekProduction()
  if (range === 'last30Days') return monthProduction()
  return shiftProduction()
}

// An answer of its own, or undefined for the usual one
type Answer = (request: ApiRequest) => ApiAnswer | Promise<ApiAnswer> | undefined

// Answers request 1 (no ids) with `list` and request 2 with `details` for the asked ids, in the
// reverse of the asked order: the rows keep their own order whatever the answer's
export function serve(
  options: {
    list?: WorkCenterEntry[]
    details?: (code: string) => WorkCenterEntry
    permissions?: string[]
    listAnswer?: Answer
    rowsAnswer?: Answer
    productionAnswer?: Answer
  } = {},
) {
  const list = options.list ?? tenWorkCenters()
  const details = options.details ?? ((code: string) => rowEntry(code))
  const meta = { serverTime: NOW, shifts: [{ ...SHIFT, workCenterCount: list.length }] }
  return serveApi(request => {
    if (request.path === '/monitoring/work-centers') {
      const ids = request.query.get('workCenterIds')
      if (!ids) return options.listAnswer?.(request) ?? { body: { data: list, meta } }
      const own = options.rowsAnswer?.(request)
      if (own) return own
      const data = ids
        .split(',')
        .reverse()
        .map(id => details(id.slice('id-'.length)))
      return { body: { data, meta } }
    }
    if (request.path === '/monitoring/plant') return { body: plant() }
    if (request.path === '/monitoring/production') {
      return (
        options.productionAnswer?.(request) ?? {
          body: productionAnswer(request.query.get('range')),
        }
      )
    }
    return {
      body: {
        data: ME,
        meta: {
          plantTimezone: 'Europe/Istanbul',
          serverTime: NOW,
          permissions: options.permissions ?? VIEWER,
        },
      },
    }
  })
}

export async function signedInCore() {
  const core = createTestCore()
  await signIn(core, fakeToken(new Date()))
  return core
}

export const monitoringRequests = (asked: ApiRequest[]) =>
  asked.filter(request => request.path.startsWith('/monitoring/'))

// A block's text with its cells run together: the layout decides where one cell ends, the test
// only says what the block must tell
const squash = (text: string | null) => (text ?? '').replace(/\s+/g, '')

export async function has(region: { element(): Element }, expected: string) {
  await expect.poll(() => squash(region.element().textContent)).toContain(squash(expected))
}
