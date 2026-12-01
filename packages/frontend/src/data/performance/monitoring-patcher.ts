import { type ApiClient, type paths, toApiError } from '@mes/api-client'
import type { Query, QueryClient } from '@tanstack/react-query'
import { nextPassBoundary } from '../../domain'
import { eventWorkCenterIds, type RealtimeClient } from '../../realtime'
import { CHEAP_SECTIONS, SECTION_ORDER, type Section } from './monitoring'
import type { WorkCenterEntry } from './monitoring-types'

// The events that carry a workCenterId and change a cheap section
export const PATCH_EVENTS: readonly string[] = [
  'job_order.created',
  'job_order.updated',
  'job_order.started',
  'job_order.ended',
  'job_order.deleted',
  'unplanned_stop.opened',
  'unplanned_stop.updated',
  'unplanned_stop.closed',
  'unplanned_stop.converted',
  'planned_stop.created',
  'planned_stop.updated',
  'planned_stop.started',
  'planned_stop.closed',
  'planned_stop.cancelled',
  'planned_stop.deleted',
  'work_center.operator.checked_in',
  'work_center.operator.checked_out',
]

export interface MonitoringPatcherOptions {
  api: ApiClient
  queryClient: QueryClient
  realtime: Pick<RealtimeClient, 'on'>
  // The server clock, in milliseconds
  now?: () => number
  throttleMs?: number
  passBoundaryDelayMs?: number
}

type WorkCentersAnswer =
  paths['/monitoring/work-centers']['get']['responses'][200]['content']['application/json']

const WORK_CENTERS_KEY = ['get', '/monitoring/work-centers'] as const
const PASS_SECTIONS: readonly Section[] = ['production', 'oee']

const sectionsOf = (kind: readonly Section[]) => (include: readonly string[]) =>
  SECTION_ORDER.filter(section => kind.includes(section) && include.includes(section))
const patchSections = sectionsOf(CHEAP_SECTIONS)
const passSections = sectionsOf(PASS_SECTIONS)

function includeOf(query: Query): string[] {
  const init = query.queryKey[2] as { params?: { query?: { include?: unknown } } } | undefined
  const include = init?.params?.query?.include
  return typeof include === 'string' ? include.split(',') : []
}

function holds(query: Query, id: string): boolean {
  const answer = query.state.data as WorkCentersAnswer | undefined
  return answer?.data.some(entry => entry.workCenterId === id) ?? false
}

function isTransient(error: unknown): boolean {
  const { kind, status } = toApiError(error)
  return kind === 'network' || kind === 'timeout' || status >= 500
}

// One read of some sections for the ids collected, merged into every list whose include gives
// the same sections (its members)
interface Read {
  key: string
  sections: readonly Section[]
  sectionsOf: (include: readonly string[]) => Section[]
  ids: Set<string>
  timer?: ReturnType<typeof setTimeout>
  busy: boolean
  // A patch read's window, in which later events collapse into the next read; none for a pass read
  windowMs?: number
}

export function createMonitoringPatcher(options: MonitoringPatcherOptions): { stop(): void } {
  const {
    api,
    queryClient,
    realtime,
    now = () => Date.now(),
    throttleMs = 2000,
    passBoundaryDelayMs = 1000,
  } = options

  const reads = new Map<string, Read>()
  let stopped = false

  function members(read: Read): Query[] {
    const sections = read.sections.join(',')
    return queryClient
      .getQueryCache()
      .findAll({ queryKey: WORK_CENTERS_KEY })
      .filter(query => read.sectionsOf(includeOf(query)).join(',') === sections)
  }

  // A read never overlaps a fetch of its lists (a full answer that started before the event would
  // overwrite the newer patch) nor its own previous read; the first read of a window goes at once
  function flush(read: Read) {
    if (stopped || reads.get(read.key) !== read || read.timer || read.busy) return
    const lists = members(read)
    const running = lists.find(query => query.state.fetchStatus !== 'idle')?.promise
    if (running) {
      read.busy = true
      const settled = () => {
        read.busy = false
        flush(read)
      }
      running.then(settled, settled)
      return
    }
    const ids = [...read.ids]
      .filter(id => lists.some(query => query.isActive() && holds(query, id)))
      .sort()
    read.ids.clear()
    if (ids.length === 0) {
      reads.delete(read.key)
      return
    }
    read.busy = true
    void fetchEntries(read.sections, ids)
      .then(
        entries => merge(read, ids, entries),
        error => {
          // A pass read is not asked again: its lists' timer reads the figures within a minute
          if (read.windowMs !== undefined && isTransient(error)) {
            for (const id of ids) read.ids.add(id)
          }
        },
      )
      .finally(() => {
        read.busy = false
        flush(read)
      })
    if (read.windowMs !== undefined) {
      read.timer = setTimeout(() => {
        read.timer = undefined
        flush(read)
      }, read.windowMs)
    }
  }

  async function fetchEntries(sections: readonly Section[], ids: readonly string[]) {
    const { data, error } = await api.fetchClient.GET('/monitoring/work-centers', {
      params: { query: { include: sections.join(','), workCenterIds: ids.join(',') } },
    })
    if (error || !data) throw error ?? new Error('the monitoring list answered no body')
    return data.data
  }

  function merge(read: Read, ids: readonly string[], answered: readonly WorkCenterEntry[]) {
    if (stopped) return
    const asked = new Set(ids)
    const fresh = new Map(answered.map(entry => [entry.workCenterId, entry]))
    for (const query of members(read)) {
      const list = query.state.data as WorkCentersAnswer | undefined
      if (!list?.data.some(entry => asked.has(entry.workCenterId))) continue
      const figures = read.sections.includes('job') ? passSections(includeOf(query)) : []
      const data = list.data.flatMap(entry => {
        if (!asked.has(entry.workCenterId)) return [entry]
        const answer = fresh.get(entry.workCenterId)
        // No longer visible to the user, or archived
        if (!answer) return []
        const next = replaceSections(entry, answer, read.sections)
        const jobOrderId = answer.job?.jobOrderId
        if (figures.length === 0 || !jobOrderId || jobOrderId === entry.job?.jobOrderId) {
          return [next]
        }
        // Another job started: the figures are the previous job's until the next pass
        schedulePass(figures, entry.workCenterId)
        return [dropSections(next, figures)]
      })
      queryClient.setQueryData<WorkCentersAnswer>(query.queryKey, { ...list, data })
    }
  }

  // A live pass is keyed to "now" floored to 30 s, so a read in the window of the job's start
  // answers the pass cached before it: the read waits for the next boundary
  function schedulePass(sections: readonly Section[], id: string) {
    const at = now()
    const dueAt = nextPassBoundary(at) + passBoundaryDelayMs
    const key = `pass:${sections.join(',')}:${dueAt}`
    let read = reads.get(key)
    if (!read) {
      const created: Read = { key, sections, sectionsOf: passSections, ids: new Set(), busy: false }
      created.timer = setTimeout(() => {
        created.timer = undefined
        flush(created)
      }, dueAt - at)
      reads.set(key, created)
      read = created
    }
    read.ids.add(id)
  }

  function onEvent(payload: Record<string, unknown>) {
    const ids = eventWorkCenterIds(payload)
    if (ids.length === 0) return
    const touched = new Set<Read>()
    for (const query of queryClient
      .getQueryCache()
      .findAll({ queryKey: WORK_CENTERS_KEY, type: 'active' })) {
      const sections = patchSections(includeOf(query))
      if (sections.length === 0) continue
      let named = ids.filter(id => holds(query, id))
      // A first load in flight may answer from before the event; its ids are known once it lands
      if (query.state.data === undefined && query.state.fetchStatus !== 'idle') named = ids
      if (named.length === 0) continue
      const key = `patch:${sections.join(',')}`
      let read = reads.get(key)
      if (!read) {
        read = {
          key,
          sections,
          sectionsOf: patchSections,
          ids: new Set(),
          busy: false,
          windowMs: throttleMs,
        }
        reads.set(key, read)
      }
      for (const id of named) read.ids.add(id)
      touched.add(read)
    }
    for (const read of touched) flush(read)
  }

  const offs = PATCH_EVENTS.map(type => realtime.on(type, onEvent))

  return {
    stop() {
      stopped = true
      for (const off of offs) off()
      for (const read of reads.values()) clearTimeout(read.timer)
      reads.clear()
    },
  }
}

function replaceSections(
  entry: WorkCenterEntry,
  answer: WorkCenterEntry,
  sections: readonly Section[],
): WorkCenterEntry {
  const next: Record<string, unknown> = { ...entry }
  for (const section of sections) next[section] = answer[section]
  next.errors = [
    ...entry.errors.filter(error => !sections.includes(error.section)),
    ...answer.errors.filter(error => sections.includes(error.section)),
  ]
  return next as WorkCenterEntry
}

function dropSections(entry: WorkCenterEntry, sections: readonly Section[]): WorkCenterEntry {
  const next: Record<string, unknown> = { ...entry }
  for (const section of sections) delete next[section]
  next.errors = entry.errors.filter(error => !sections.includes(error.section))
  return next as WorkCenterEntry
}
