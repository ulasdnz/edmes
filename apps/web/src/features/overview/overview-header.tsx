import { useSession } from '@mes/frontend/core'
import type { PlantAnswer } from '@mes/frontend/data/performance/monitoring-types'
import { formatInstant } from '@mes/frontend/time'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useServerNow } from '../monitoring/elapsed'
import { formatDuration } from '../monitoring/format'

export function OverviewHeader(props: { plant?: PlantAnswer; canReadPlant: boolean }): ReactNode {
  const { t, i18n } = useTranslation()
  const { plantTimezone } = useSession()
  const timeZone = plantTimezone ?? 'UTC'
  // Ticks each second; the line it draws changes once a minute
  const nowMs = useServerNow()
  const now = new Date(nowMs)
  const time = (instant: string) =>
    formatInstant(instant, { timeZone, locale: i18n.language, style: 'time' })
  const date = new Intl.DateTimeFormat(i18n.language, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone,
  }).format(now)
  const shifts = props.canReadPlant ? (props.plant?.data.shifts ?? []) : []

  const parts: string[] = []
  const [only] = shifts
  if (shifts.length === 1 && only) {
    parts.push(
      t('overview.shiftOne', {
        name: only.name,
        start: time(only.startedAt),
        end: time(only.endsAt),
      }),
      date,
    )
    const remaining = Math.max(0, Date.parse(only.endsAt) - now.getTime())
    const minutes = Math.ceil(remaining / 60_000)
    parts.push(
      t('overview.toShiftEnd', {
        duration:
          minutes >= 60 ? formatDuration(minutes * 60, t) : t('overview.minutes', { minutes }),
      }),
    )
  } else {
    for (const shift of shifts) {
      parts.push(
        t('overview.shiftMany', {
          name: shift.name,
          start: time(shift.startedAt),
          end: time(shift.endsAt),
        }),
      )
    }
    parts.push(date)
  }

  return (
    <div className='flex flex-col gap-1'>
      <h1 className='font-display text-[28px] leading-[1.15] font-semibold'>{t('nav.overview')}</h1>
      <p className='text-[13px] text-text-3'>{parts.join(' · ')}</p>
    </div>
  )
}
