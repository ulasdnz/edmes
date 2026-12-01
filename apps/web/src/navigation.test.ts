import type { PrivilegeCode } from '@mes/privileges'
import { describe, expect, it } from 'vitest'
import { navigation, startPageRedirect, visibleNavigation } from './navigation'

const holding =
  (...codes: PrivilegeCode[]) =>
  (code: PrivilegeCode) =>
    codes.includes(code)

const VIEWER: PrivilegeCode[] = [
  'readUnplannedStops',
  'readPlannedStops',
  'readSchedules',
  'readJobOrders',
  'readProductionAdjustments',
  'readOperators',
  'readOee',
  'readEdgeDevices',
  'readPlantMetrics',
]

const itemsOf = (can: (code: PrivilegeCode) => boolean) =>
  visibleNavigation(can).map(group => ({ id: group.id, items: group.items.map(item => item.to) }))

describe('visibleNavigation', () => {
  it('drops a group with no visible item', () => {
    expect(visibleNavigation(() => false)).toEqual([])
  })

  it('keeps the items the user may open', () => {
    expect(itemsOf(holding('readUsers'))).toEqual([{ id: 'system', items: ['/users'] }])
  })

  it('ships the monitoring group before the system group', () => {
    expect(navigation.map(g => g.id)).toEqual(['monitoring', 'system'])
  })

  // scenario: Navigation.monitoring / authorization / Viewer's permissions
  it('shows Overview and Live floor to a viewer', () => {
    expect(itemsOf(holding(...VIEWER))).toEqual([{ id: 'monitoring', items: ['/', '/live-floor'] }])
  })

  // scenario: Navigation.monitoring / authorization / readJobOrders only
  it('shows both items to a holder of one section permission alone', () => {
    expect(itemsOf(holding('readJobOrders'))).toEqual([
      { id: 'monitoring', items: ['/', '/live-floor'] },
    ])
  })

  // scenario: Navigation.monitoring / authorization / readPlantMetrics only
  it('shows only Overview to a holder of readPlantMetrics alone', () => {
    expect(itemsOf(holding('readPlantMetrics'))).toEqual([{ id: 'monitoring', items: ['/'] }])
  })

  // scenario: Navigation.monitoring / authorization / readUsers only
  it('shows no Monitoring group to a holder of readUsers alone', () => {
    expect(itemsOf(holding('readUsers')).map(group => group.id)).toEqual(['system'])
  })
})

describe('startPageRedirect', () => {
  // scenario: Routes.startPage / authorization / a user who can see the Overview
  it('is null for a user who can see the Overview', () => {
    expect(startPageRedirect(holding(...VIEWER))).toBeNull()
    expect(startPageRedirect(holding('readPlantMetrics', 'readUsers'))).toBeNull()
  })

  // scenario: Routes.startPage / authorization / a holder of readUsers only
  it('is the first visible item for a holder of readUsers only', () => {
    expect(startPageRedirect(holding('readUsers'))).toBe('/users')
  })

  // scenario: Routes.startPage / authorization / no menu permission
  it('is null for a holder of no menu permission', () => {
    expect(startPageRedirect(() => false)).toBeNull()
  })
})
