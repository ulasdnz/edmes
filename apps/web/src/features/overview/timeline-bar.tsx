import { useSession } from '@mes/frontend/core'
import type { WorkCenterEntry } from '@mes/frontend/data/performance/monitoring-types'
import { formatInstant } from '@mes/frontend/time'
import { cn } from '@mes/ui/lib/utils'
import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useServerNow } from '../monitoring/elapsed'
import { formatDuration } from '../monitoring/format'

type Segment = NonNullable<WorkCenterEntry['timeline']>[number]
type Shift = NonNullable<WorkCenterEntry['shift']>
type Look = 'running' | 'unplanned' | 'unplannedNoReason' | 'planned' | 'idle'

const LOOKS: readonly Look[] = ['running', 'unplanned', 'unplannedNoReason', 'planned', 'idle']

const FILL: Record<Look, string> = {
  running: 'bg-state-running',
  unplanned: 'bg-state-unplanned',
  unplannedNoReason:
    'bg-[repeating-linear-gradient(135deg,var(--color-state-unplanned)_0_3px,var(--color-state-unplanned-bg)_3px_6px)]',
  planned: 'bg-state-planned',
  idle: 'bg-state-idle',
}

function lookOf(segment: Segment): Look {
  switch (segment.kind) {
    case 'running':
      return 'running'
    case 'unplanned_stop':
      return segment.reasonId === null ? 'unplannedNoReason' : 'unplanned'
    case 'planned_stop':
      return 'planned'
    default:
      return 'idle'
  }
}

function labelOf(look: Look, t: TFunction): string {
  switch (look) {
    case 'running':
      return t('monitoring.state.running')
    case 'unplanned':
      return t('monitoring.state.unplanned_stop')
    case 'unplannedNoReason':
      return t('overview.rows.unplannedNoReason')
    case 'planned':
      return t('monitoring.state.planned_stop')
    default:
      return t('monitoring.state.idle')
  }
}

function usePlantTime(): (ms: number) => string {
  const { i18n } = useTranslation()
  const { plantTimezone } = useSession()
  return ms =>
    formatInstant(new Date(ms).toISOString(), {
      timeZone: plantTimezone ?? 'UTC',
      locale: i18n.language,
      style: 'time',
    })
}

// The shift from its start to its end, or without a shift from the first segment to now; the
// marker is now on the server clock
export function TimelineBar(props: {
  name: string
  shift: Shift | null | undefined
  timeline: readonly Segment[]
}): ReactNode {
  const { t } = useTranslation()
  const time = usePlantTime()
  const now = useServerNow()
  const { shift, timeline } = props
  const start = shift
    ? Date.parse(shift.startedAt)
    : Math.min(...timeline.map(segment => Date.parse(segment.from)))
  const end = shift ? Date.parse(shift.endsAt) : now
  if (!Number.isFinite(start) || end <= start) return null
  const span = end - start
  const at = (ms: number) => ((Math.min(end, Math.max(start, ms)) - start) / span) * 100

  let running = 0
  let stopped = 0
  const until = Math.min(end, now)
  for (const segment of timeline) {
    const lasted =
      Math.min(until, Date.parse(segment.to)) - Math.max(start, Date.parse(segment.from))
    if (lasted <= 0) continue
    if (segment.kind === 'running') running += lasted
    else if (segment.kind !== 'idle') stopped += lasted
  }

  return (
    <div
      role='img'
      aria-label={t('overview.rows.timeline', {
        name: props.name,
        start: time(start),
        running: formatDuration(running / 1000, t),
        stopped: formatDuration(stopped / 1000, t),
      })}
      className='relative mt-[9px] h-3'
    >
      <div className='absolute inset-0 overflow-hidden rounded-md bg-line-2'>
        {timeline.map(segment => {
          const from = Date.parse(segment.from)
          const to = Date.parse(segment.to)
          const left = at(from)
          const width = at(to) - left
          if (width <= 0) return null
          const look = lookOf(segment)
          return (
            <i
              key={`${segment.from}-${segment.kind}`}
              title={`${labelOf(look, t)} ${time(from)}–${time(to)}`}
              className={cn(
                'absolute inset-y-0 shadow-[inset_-1.5px_0_0_var(--color-surface)]',
                FILL[look],
              )}
              style={{ left: `${left}%`, width: `${width}%` }}
            />
          )
        })}
      </div>
      <span
        aria-hidden='true'
        data-slot='now-marker'
        className="absolute -top-1 -bottom-1 -ml-px w-0.5 rounded-[1px] bg-text before:absolute before:-top-1 before:-left-[3px] before:size-2 before:rounded-full before:bg-text before:content-['']"
        style={{ left: `${at(now)}%` }}
      />
    </div>
  )
}

// What the bars span, read from the rows' shifts, and the five looks of a segment
export function TimelineLegend(props: { shifts: readonly Shift[] }): ReactNode {
  const { t } = useTranslation()
  const time = usePlantTime()
  const nowMs = useServerNow()
  const now = time(nowMs)
  const distinct = new Set(props.shifts.map(shift => `${shift.startedAt} ${shift.endsAt}`))
  const [only] = props.shifts
  let lead = t('overview.rows.legendNoShift', { now })
  if (distinct.size > 1) lead = t('overview.rows.legendShifts', { now })
  else if (only) {
    lead = t('overview.rows.legendShift', {
      start: time(Date.parse(only.startedAt)),
      end: time(Date.parse(only.endsAt)),
      now,
    })
  }
  return (
    <div
      data-slot='timeline-legend'
      className='flex flex-wrap items-center gap-x-[18px] gap-y-1.5 px-2 text-[12.5px] font-medium text-text-2'
    >
      <span className='font-semibold text-text'>{lead}</span>
      {LOOKS.map(look => (
        <span key={look} className='inline-flex items-center gap-1.5'>
          <i aria-hidden='true' className={cn('h-2 w-4 rounded', FILL[look])} />
          {labelOf(look, t)}
        </span>
      ))}
    </div>
  )
}
