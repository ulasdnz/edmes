import type { PlantAnswer, WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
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
