import { canSeeMonitoring, canSeeOverview } from '@mes/frontend/data/performance/monitoring'
import type { PrivilegeCode } from '@mes/privileges'
import { ActivityIcon, type LucideIcon, SlidersHorizontalIcon } from 'lucide-react'

type Can = (code: PrivilegeCode) => boolean

export interface NavItem {
  id: string
  to: string
  labelKey: string
  visible: (can: Can) => boolean
}

export interface NavGroup {
  id: string
  labelKey: string
  icon: LucideIcon
  items: readonly NavItem[]
}

export const navigation: readonly NavGroup[] = [
  {
    id: 'monitoring',
    labelKey: 'nav.monitoring',
    icon: ActivityIcon,
    items: [
      { id: 'overview', to: '/', labelKey: 'nav.overview', visible: canSeeOverview },
      { id: 'liveFloor', to: '/live-floor', labelKey: 'nav.liveFloor', visible: canSeeMonitoring },
    ],
  },
  {
    id: 'system',
    labelKey: 'nav.system',
    icon: SlidersHorizontalIcon,
    items: [{ id: 'users', to: '/users', labelKey: 'nav.users', visible: can => can('readUsers') }],
  },
]

export function visibleNavigation(can: Can): readonly NavGroup[] {
  return navigation
    .map(group => ({ ...group, items: group.items.filter(item => item.visible(can)) }))
    .filter(group => group.items.length > 0)
}

// Where `/` sends a user who cannot see the Overview; null when the Overview opens or nothing does
export function startPageRedirect(can: Can): string | null {
  if (canSeeOverview(can)) return null
  for (const group of visibleNavigation(can)) {
    const item = group.items.find(candidate => candidate.to !== '/')
    if (item) return item.to
  }
  return null
}
