import { StatePill } from '@mes/ui/components/state-pill'
import { cn } from '@mes/ui/lib/utils'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { pillState, type StateFilter, stateLabelKey } from '../monitoring/state'

const STATES: readonly StateFilter[] = ['running', 'unplanned_stop', 'planned_stop', 'idle']

const chip = (pressed: boolean) =>
  cn(
    'inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent',
    pressed
      ? 'border-accent-line bg-accent-bg font-semibold text-accent-hover'
      : 'border-line bg-surface text-text-2 hover:bg-surface-2',
  )

export function StateFilterChips(props: {
  value: StateFilter | undefined
  total: number
  counts: Record<StateFilter, number>
  onChange: (state: StateFilter | undefined) => void
}): ReactNode {
  const { t } = useTranslation()
  return (
    <section
      aria-label={t('liveFloor.filters')}
      className='flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-4 py-3'
    >
      <span className='w-14 text-xs font-semibold text-text-3'>{t('liveFloor.stateLabel')}</span>
      <button
        type='button'
        aria-pressed={props.value === undefined}
        className={chip(props.value === undefined)}
        onClick={() => props.onChange(undefined)}
      >
        {t('liveFloor.all')} <span className='text-text-3'>{props.total}</span>
      </button>
      {STATES.map(state => (
        <button
          key={state}
          type='button'
          aria-pressed={props.value === state}
          className={chip(props.value === state)}
          onClick={() => props.onChange(state)}
        >
          <StatePill state={pillState(state)}>{t(stateLabelKey(state))}</StatePill>{' '}
          <span className='text-text-3'>{props.counts[state]}</span>
        </button>
      ))}
    </section>
  )
}
