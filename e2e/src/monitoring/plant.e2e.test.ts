import { describe, expect, it } from 'vitest'
import { loginAsAdmin } from '../support/api.js'
import { createRestrictedUser } from '../support/users.js'

// The plant figures need readPlantMetrics, which user-service gives the bootstrapped system admin
// role at startup with every other privilege, and which performance checks on the real token
describe('plant figures through the real auth chain', () => {
  it('the bootstrapped system admin reads GET /monitoring/plant and every range of GET /monitoring/production', async () => {
    const { api } = await loginAsAdmin()

    const plant = await api.get<{ errors: unknown[] }>('performance', '/api/v1/monitoring/plant')
    expect(plant.errors).toEqual([])
    for (const range of ['currentShift', 'today', 'last7Days', 'last30Days']) {
      const chart = await api.get<{ series: unknown[] }>(
        'performance',
        `/api/v1/monitoring/production?range=${range}`,
      )
      expect(chart.series).toEqual(expect.any(Array))
    }
  })

  it('a user with every monitoring section permission but not readPlantMetrics gets 403 from both', async () => {
    const { api } = await loginAsAdmin()
    const restricted = await createRestrictedUser(
      api,
      ['accessWebApp', 'readOee', 'readJobOrders', 'readUnplannedStops', 'readPlannedStops'],
      [],
    )

    for (const path of ['/api/v1/monitoring/plant', '/api/v1/monitoring/production?range=today']) {
      await expect(restricted.get('performance', path)).rejects.toThrow(/answered 403/)
    }
  })
})
