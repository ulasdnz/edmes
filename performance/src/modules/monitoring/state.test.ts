import { describe, expect, it } from 'vitest'
import type { RunningJob } from '../../lib/internal-api/production.client.js'
import { deriveState } from './state.js'
import type { ActivePlanned, OpenUnplanned } from './stops.repository.js'

const at = (value: string) => new Date(value)
const asOf = at('2026-11-23T07:42:00.000Z')

const unplanned: OpenUnplanned = {
  unplannedStopId: 'a'.repeat(24),
  reasonId: 'b'.repeat(24),
  reasonName: 'Jam',
  source: 'run_mode',
  startAt: at('2026-11-23T07:10:00.000Z'),
}
const planned: ActivePlanned = {
  plannedStopId: 'c'.repeat(24),
  reasonId: 'd'.repeat(24),
  reasonName: 'Break',
  source: 'scheduled',
  startedAt: at('2026-11-23T07:20:00.000Z'),
  plannedEndAt: at('2026-11-23T07:50:00.000Z'),
}
const job = (startTime: string): RunningJob => ({
  jobOrderId: 'e'.repeat(24),
  code: 'JO-1',
  productId: 'f'.repeat(24),
  productCode: 'P-1',
  productName: 'Widget',
  uom: 'pcs',
  targetQuantity: 100,
  plannedStartAt: null,
  dueAt: null,
  startTime: at(startTime),
})

const base = {
  planned: null,
  unplanned: null,
  running: null,
  jobReadFailed: false,
  lastStopEndedAt: null,
  lastJobEndedAt: null,
}

describe('deriveState', () => {
  it('an active planned stop is planned_stop since its start', () => {
    expect(deriveState({ ...base, planned }, asOf)).toEqual({
      value: 'planned_stop',
      since: '2026-11-23T07:20:00.000Z',
      asOf: '2026-11-23T07:42:00.000Z',
    })
  })

  it('an open unplanned stop alone is unplanned_stop since its start', () => {
    expect(deriveState({ ...base, unplanned }, asOf)).toEqual({
      value: 'unplanned_stop',
      since: '2026-11-23T07:10:00.000Z',
      asOf: '2026-11-23T07:42:00.000Z',
    })
  })

  it('a running job with no stop after its start is running since the job start', () => {
    const state = deriveState({ ...base, running: job('2026-11-23T04:00:00.000Z') }, asOf)
    expect(state).toEqual({
      value: 'running',
      since: '2026-11-23T04:00:00.000Z',
      asOf: '2026-11-23T07:42:00.000Z',
    })
  })

  it('idle since the end of the last job order', () => {
    const state = deriveState({ ...base, lastJobEndedAt: at('2026-11-23T06:54:00.000Z') }, asOf)
    expect(state).toEqual({
      value: 'idle',
      since: '2026-11-23T06:54:00.000Z',
      asOf: '2026-11-23T07:42:00.000Z',
    })
  })

  it('running after a stop that ended after the job start is running since that end', () => {
    const state = deriveState(
      {
        ...base,
        running: job('2026-11-23T04:00:00.000Z'),
        lastStopEndedAt: at('2026-11-23T05:12:00.000Z'),
      },
      asOf,
    )
    expect(state?.value).toBe('running')
    expect(state?.since).toBe('2026-11-23T05:12:00.000Z')
  })

  it('running with the last stop ended before the job start is running since the job start', () => {
    const state = deriveState(
      {
        ...base,
        running: job('2026-11-23T04:00:00.000Z'),
        lastStopEndedAt: at('2026-11-23T03:30:00.000Z'),
      },
      asOf,
    )
    expect(state?.since).toBe('2026-11-23T04:00:00.000Z')
  })

  it('idle on a work center that never had a job order has since null', () => {
    expect(deriveState(base, asOf)).toEqual({
      value: 'idle',
      since: null,
      asOf: '2026-11-23T07:42:00.000Z',
    })
  })

  it('a planned and an unplanned stop together are planned_stop', () => {
    const state = deriveState({ ...base, planned, unplanned }, asOf)
    expect(state?.value).toBe('planned_stop')
    expect(state?.since).toBe('2026-11-23T07:20:00.000Z')
  })

  it('an open unplanned stop with the job read failed is still unplanned_stop', () => {
    const state = deriveState({ ...base, unplanned, jobReadFailed: true }, asOf)
    expect(state?.value).toBe('unplanned_stop')
  })

  it('an active planned stop with the job read failed is still planned_stop', () => {
    const state = deriveState({ ...base, planned, jobReadFailed: true }, asOf)
    expect(state?.value).toBe('planned_stop')
  })

  it('no open stop and the job read failed gives null', () => {
    expect(deriveState({ ...base, jobReadFailed: true }, asOf)).toBeNull()
    expect(
      deriveState(
        { ...base, jobReadFailed: true, lastJobEndedAt: at('2026-11-23T06:00:00.000Z') },
        asOf,
      ),
    ).toBeNull()
  })

  it('answers asOf and since as ISO 8601 UTC with Z', () => {
    const state = deriveState({ ...base, planned }, at('2026-11-23T07:42:30.250Z'))
    expect(state?.asOf).toBe('2026-11-23T07:42:30.250Z')
    expect(state?.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('only the four values ever appear', () => {
    const inputs = [
      base,
      { ...base, planned },
      { ...base, unplanned },
      { ...base, running: job('2026-11-23T04:00:00.000Z') },
      { ...base, lastJobEndedAt: at('2026-11-23T06:54:00.000Z') },
      { ...base, planned, unplanned, running: job('2026-11-23T04:00:00.000Z') },
    ]
    const values = new Set(inputs.map(input => deriveState(input, asOf)?.value))
    expect([...values].sort()).toEqual(['idle', 'planned_stop', 'running', 'unplanned_stop'])
  })
})
