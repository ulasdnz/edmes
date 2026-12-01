import type { RunningJob } from '../../lib/internal-api/production.client.js'
import type { ActivePlanned, OpenUnplanned } from './stops.repository.js'

export type StateValue = 'running' | 'unplanned_stop' | 'planned_stop' | 'idle'

export interface State {
  value: StateValue
  since: string | null
  asOf: string
}

export interface StateInput {
  planned: ActivePlanned | null
  unplanned: OpenUnplanned | null
  running: RunningJob | null
  jobReadFailed: boolean
  lastStopEndedAt: Date | null
  lastJobEndedAt: Date | null
}

// The stops decide first, a planned stop before an unplanned one as the OEE interval normalizer
// does. Only when no stop is open does the job read matter; without it the state is unknown.
export function deriveState(input: StateInput, asOf: Date): State | null {
  const state = (value: StateValue, since: Date | null): State => ({
    value,
    since: since?.toISOString() ?? null,
    asOf: asOf.toISOString(),
  })

  if (input.planned) return state('planned_stop', input.planned.startedAt)
  if (input.unplanned) return state('unplanned_stop', input.unplanned.startAt)
  if (input.jobReadFailed) return null
  if (input.running) {
    const { startTime } = input.running
    const stopEnd = input.lastStopEndedAt
    return state(
      'running',
      stopEnd && stopEnd.getTime() > startTime.getTime() ? stopEnd : startTime,
    )
  }
  return state('idle', input.lastJobEndedAt)
}
