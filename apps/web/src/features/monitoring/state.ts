import { z } from 'zod'

export const stateFilterSchema = z.enum(['running', 'unplanned_stop', 'planned_stop', 'idle'])

export type StateFilter = z.infer<typeof stateFilterSchema>

export type PillState = 'running' | 'unplanned' | 'planned' | 'idle'

const PILL_STATES: Record<StateFilter, PillState> = {
  running: 'running',
  unplanned_stop: 'unplanned',
  planned_stop: 'planned',
  idle: 'idle',
}

export function pillState(value: StateFilter): PillState {
  return PILL_STATES[value]
}

export const stateLabelKey = (value: StateFilter) => `monitoring.state.${value}` as const
