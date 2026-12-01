import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

type Section = WorkCenterEntry['errors'][number]['section']

// A section answered null: the reason the answer lacks it, or nothing when null is the answer
// (no job order is running)
export function whyMissing(
  entry: WorkCenterEntry,
  section: Section,
): 'no_context' | 'unavailable' | 'hidden' | null {
  const error = entry.errors.find(item => item.section === section)
  if (!error) return null
  if (error.code === 'monitoring.no_context') return 'no_context'
  if (error.code === 'auth.insufficient_permissions') return 'hidden'
  return 'unavailable'
}

export function Missing(props: { why: 'no_context' | 'unavailable' }): ReactNode {
  const { t } = useTranslation()
  return (
    <span className='text-text-3'>
      {props.why === 'no_context' ? t('monitoring.noContext') : t('monitoring.couldNotLoad')}
    </span>
  )
}

export function initials(name: string | null): string {
  const words = (name ?? '').split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = words[0] as string
  const last = words.length > 1 ? (words[words.length - 1] as string) : ''
  return `${[...first][0] ?? ''}${[...last][0] ?? ''}`.toLocaleUpperCase()
}
