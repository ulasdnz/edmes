import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApiClient } from '@mes/api-client'
import type { PrivilegeCode } from '@mes/privileges'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it } from 'vitest'
import {
  canSeeMonitoring,
  canSeeOverview,
  overviewRowsOptions,
  permittedSections,
  productionOptions,
  productionRangeSchema,
  SECTION_ORDER,
  workCentersOptions,
} from './monitoring'

const holding =
  (...codes: PrivilegeCode[]) =>
  (code: PrivilegeCode) =>
    codes.includes(code)

function clientFor(baseUrl: string) {
  return createApiClient({
    baseUrl,
    getToken: () => null,
    getLocale: () => 'en',
    onUnauthorized: () => {},
  })
}

describe('monitoring sections', () => {
  it('permits only the job section to a holder of readJobOrders alone', () => {
    expect(permittedSections(holding('readJobOrders'), SECTION_ORDER)).toEqual(['job'])
  })

  it('answers the sections in the fixed order whatever the wanted order', () => {
    const can = holding('readUnplannedStops', 'readPlannedStops')
    expect(permittedSections(can, ['stops', 'state'])).toEqual(['state', 'stops'])
  })

  it('needs readProductionAdjustments besides readJobOrders for production', () => {
    expect(permittedSections(holding('readJobOrders'), ['production'])).toEqual([])
    expect(
      permittedSections(holding('readJobOrders', 'readProductionAdjustments'), ['production']),
    ).toEqual(['production'])
  })

  it('needs both stop permissions for state and stops', () => {
    for (const code of ['readUnplannedStops', 'readPlannedStops'] as const) {
      expect(permittedSections(holding(code), ['state', 'stops'])).toEqual([])
    }
  })

  it('needs the job order and both stop permissions for the timeline', () => {
    const all = ['readJobOrders', 'readUnplannedStops', 'readPlannedStops'] as const
    expect(permittedSections(holding(...all), ['timeline'])).toEqual(['timeline'])
    for (const left of all) {
      const rest = all.filter(code => code !== left)
      expect(permittedSections(holding(...rest), ['timeline'])).toEqual([])
    }
  })

  it('lets readPlantMetrics alone open the overview but not the monitoring screens', () => {
    expect(canSeeOverview(holding('readPlantMetrics'))).toBe(true)
    expect(canSeeMonitoring(holding('readPlantMetrics'))).toBe(false)
  })

  it('shows nothing to a holder of readUsers alone', () => {
    expect(canSeeMonitoring(holding('readUsers'))).toBe(false)
    expect(canSeeOverview(holding('readUsers'))).toBe(false)
  })

  it('opens both for a holder of one complete section', () => {
    expect(canSeeMonitoring(holding('readSchedules'))).toBe(true)
    expect(canSeeOverview(holding('readSchedules'))).toBe(true)
  })
})

describe('monitoring queries', () => {
  let server: Server | undefined
  const asked: URL[] = []

  afterEach(async () => {
    asked.length = 0
    await new Promise(resolve => server?.close(resolve))
  })

  async function serve() {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      asked.push(url)
      res.setHeader('content-type', 'application/json')
      const wanted = (url.searchParams.get('workCenterIds') ?? '').split(',').filter(Boolean)
      res.end(
        JSON.stringify({
          data: wanted.map(id => ({ workCenterId: id, code: id, name: id, errors: [] })),
          meta: { serverTime: `2026-12-01T10:00:0${wanted.length}.000Z`, shifts: null },
        }),
      )
    })
    await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return clientFor(`http://127.0.0.1:${port}`)
  }

  const ids = (answer: { data: { workCenterId: string }[] }) =>
    answer.data.map(entry => entry.workCenterId)

  async function seed(api: Awaited<ReturnType<typeof serve>>, queryClient: QueryClient) {
    await queryClient.fetchQuery(
      workCentersOptions(
        api,
        { include: ['state'], workCenterIds: ['a', 'b', 'd'] },
        { timer: false },
      ),
    )
    asked.length = 0
  }

  it('joins include in the fixed order and ids sorted', async () => {
    const api = await serve()
    const options = workCentersOptions(
      api,
      { include: ['stops', 'state'], workCenterIds: ['c', 'a', 'b'] },
      { timer: false },
    )
    expect(options.queryKey).toEqual([
      'get',
      '/monitoring/work-centers',
      { params: { query: { include: 'state,stops', workCenterIds: 'a,b,c' } } },
    ])
    await new QueryClient().fetchQuery(options)
    expect(asked[0]?.searchParams.get('include')).toBe('state,stops')
    expect(asked[0]?.searchParams.get('workCenterIds')).toBe('a,b,c')
  })

  it('leaves workCenterIds out when not given and sets no meta.realtime', () => {
    const api = clientFor('http://127.0.0.1:1')
    const options = workCentersOptions(api, { include: ['state'] }, { timer: false })
    expect(options.queryKey[2]).toEqual({ params: { query: { include: 'state' } } })
    expect(options.meta).toBeUndefined()
    expect(options.refetchInterval).toBeUndefined()
    expect(workCentersOptions(api, { include: ['state'] }, { timer: true }).refetchInterval).toBe(
      60_000,
    )
  })

  it('asks only for the ids no cached query holds and answers in ids order', async () => {
    const api = await serve()
    const queryClient = new QueryClient()
    await seed(api, queryClient)
    const answer = await queryClient.fetchQuery(
      overviewRowsOptions(api, queryClient, ['a', 'b', 'c'], ['state']),
    )
    expect(asked).toHaveLength(1)
    expect(asked[0]?.searchParams.get('workCenterIds')).toBe('c')
    expect(asked[0]?.searchParams.get('include')).toBe('state')
    expect(ids(answer)).toEqual(['a', 'b', 'c'])
  })

  it('asks nothing when every id is cached and answers the reused meta', async () => {
    const api = await serve()
    const queryClient = new QueryClient()
    await seed(api, queryClient)
    const answer = await queryClient.fetchQuery(
      overviewRowsOptions(api, queryClient, ['a', 'b'], ['state']),
    )
    expect(asked).toHaveLength(0)
    expect(ids(answer)).toEqual(['a', 'b'])
    expect(answer.meta.serverTime).toBe('2026-12-01T10:00:03.000Z')
  })

  it('asks for all ids when its own key has data', async () => {
    const api = await serve()
    const queryClient = new QueryClient()
    await seed(api, queryClient)
    const options = overviewRowsOptions(api, queryClient, ['a', 'b', 'c'], ['state'])
    await queryClient.fetchQuery(options)
    asked.length = 0
    await queryClient.fetchQuery({ ...options, staleTime: 0 })
    expect(asked).toHaveLength(1)
    expect(asked[0]?.searchParams.get('workCenterIds')).toBe('a,b,c')
  })

  it('does not reuse the entries of a query with another include', async () => {
    const api = await serve()
    const queryClient = new QueryClient()
    await queryClient.fetchQuery(
      workCentersOptions(api, { include: ['job'], workCenterIds: ['a', 'b'] }, { timer: false }),
    )
    asked.length = 0
    const answer = await queryClient.fetchQuery(
      overviewRowsOptions(api, queryClient, ['a', 'b'], ['state']),
    )
    expect(asked[0]?.searchParams.get('workCenterIds')).toBe('a,b')
    expect(ids(answer)).toEqual(['a', 'b'])
  })

  it('keeps the list key shape, the timer and disables an empty id list', async () => {
    const api = await serve()
    const queryClient = new QueryClient()
    const options = overviewRowsOptions(api, queryClient, ['b', 'a'], ['state'])
    expect(options.queryKey).toEqual([
      'get',
      '/monitoring/work-centers',
      { params: { query: { include: 'state', workCenterIds: 'a,b' } } },
    ])
    expect(options.meta).toBeUndefined()
    expect(options.refetchInterval).toBe(60_000)
    expect(options.enabled).toBe(true)
    expect(overviewRowsOptions(api, queryClient, [], ['state']).enabled).toBe(false)
    expect(asked).toHaveLength(0)
  })
})

describe('monitoring production', () => {
  const api = clientFor('http://127.0.0.1:1')

  it('keeps the 7 and 30 day charts fresh forever, the shift and today by default', () => {
    expect(productionOptions(api, 'last7Days').staleTime).toBe(Number.POSITIVE_INFINITY)
    expect(productionOptions(api, 'last30Days').staleTime).toBe(Number.POSITIVE_INFINITY)
    expect(productionOptions(api, 'currentShift').staleTime).toBeUndefined()
    expect(productionOptions(api, 'today').staleTime).toBeUndefined()
  })

  it('keeps every production option out of the realtime refetch', () => {
    for (const range of ['currentShift', 'today', 'last7Days', 'last30Days'] as const) {
      expect(productionOptions(api, range).meta).toEqual({ realtime: false })
    }
  })

  it('falls back to currentShift for an unknown range', () => {
    expect(productionRangeSchema.parse('yesterday')).toBe('currentShift')
    expect(productionRangeSchema.parse(5)).toBe('currentShift')
    expect(productionRangeSchema.parse('last7Days')).toBe('last7Days')
  })
})
