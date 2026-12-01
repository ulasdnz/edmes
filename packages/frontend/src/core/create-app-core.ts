import { type ApiClient, createApiClient, ownTimeoutPaths, toApiError } from '@mes/api-client'
import { QueryClient } from '@tanstack/react-query'
import { createMonitoringPatcher } from '../data/performance/monitoring-patcher'
import { createRealtimeClient, invalidationMap, type RealtimeClient } from '../realtime'
import { createSessionStore, type SessionStatus, type SessionStore } from '../session'

export interface AppCore {
  api: ApiClient
  session: SessionStore
  queryClient: QueryClient
  realtime: RealtimeClient
}

export interface AppCoreOptions {
  app: 'web' | 'operator'
  storage: Storage
  getLocale: () => string
  realtimeUrl?: string
  apiBaseUrl?: string
  heartbeatMs?: number
  onRoomsDenied?: (denied: string[]) => void
  // Where another tab's changes to `storage` arrive as `storage` events; `window` by default
  storageEvents?: Pick<EventTarget, 'addEventListener'>
}

const RETRIED_KINDS = new Set(['network', 'timeout'])
// The server goes on computing a monitoring read the client gave up on: after a timeout, asking
// again only adds to its load, so the screen shows the timeout
const RETRIED_KINDS_OF_LONG_READS = new Set(['network'])

const retryOn = (kinds: Set<string>) => (failureCount: number, error: unknown) =>
  failureCount < 2 && kinds.has(toApiError(error).kind)
const HEARTBEAT_STATUSES = new Set<SessionStatus>(['authenticated', 'unreachable'])

export function createAppCore(options: AppCoreOptions): AppCore {
  const {
    app,
    storage,
    getLocale,
    realtimeUrl,
    apiBaseUrl,
    heartbeatMs = 30000,
    onRoomsDenied,
    storageEvents = typeof window === 'undefined' ? undefined : window,
  } = options

  const storageKey = app === 'web' ? 'edmes.web.token' : 'edmes.operator.token'
  const session = createSessionStore({ storageKey, storage, api: () => api })

  const api = createApiClient({
    baseUrl: apiBaseUrl,
    getToken: session.getToken,
    getLocale,
    onUnauthorized: session.logout,
  })

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: retryOn(RETRIED_KINDS),
      },
      mutations: { retry: false },
    },
  })

  for (const path of ownTimeoutPaths) {
    queryClient.setQueryDefaults(['get', path], { retry: retryOn(RETRIED_KINDS_OF_LONG_READS) })
  }

  const realtime = createRealtimeClient({
    url: realtimeUrl,
    getToken: session.getToken,
    queryClient,
    invalidation: invalidationMap,
    onUnauthenticated: session.logout,
    onRoomsDenied,
  })

  createMonitoringPatcher({
    api,
    queryClient,
    realtime,
    now: () => session.getState().serverClock?.now().getTime() ?? Date.now(),
  })

  const refreshIf =
    (matches: (payload: Record<string, unknown>) => boolean) =>
    (payload: Record<string, unknown>) => {
      if (matches(payload)) void session.refresh()
    }
  const holdsRole = refreshIf(payload => {
    // Ids: the session reads /users/me without populate
    const roles = session.getState().user?.roles ?? []
    return typeof payload.roleId === 'string' && roles.includes(payload.roleId)
  })
  // The gateway sends an entity event only to its entity room.
  realtime.subscribe(['role', 'user'])
  for (const type of ['role.created', 'role.updated', 'role.deleted']) realtime.on(type, holdsRole)
  realtime.on(
    'user.updated',
    refreshIf(payload => {
      const userId = session.getState().user?._id
      return userId !== undefined && payload.userId === userId
    }),
  )

  let heartbeat: ReturnType<typeof setInterval> | undefined
  let beating = false
  let previous = session.getState().status

  function beat() {
    if (beating) return
    beating = true
    void session.refresh().finally(() => {
      beating = false
    })
  }

  session.subscribe(({ status }) => {
    if (status === previous) return
    previous = status
    if (status === 'authenticated') realtime.start()
    // `unknown` again: another tab put another user's token in place, and this tab signs in anew
    if (status === 'anonymous' || status === 'unknown') {
      realtime.stop()
      queryClient.clear()
    }
    if (HEARTBEAT_STATUSES.has(status)) {
      heartbeat ??= setInterval(beat, heartbeatMs)
    } else {
      clearInterval(heartbeat)
      heartbeat = undefined
    }
  })

  // Another tab signed out (the key removed, or the storage cleared) or signed in: this tab reads
  // the session again from the stored token. A tab gets no event for its own changes.
  storageEvents?.addEventListener('storage', event => {
    const { key, storageArea } = event as StorageEvent
    if (storageArea !== storage || (key !== null && key !== storageKey)) return
    void session.bootstrap()
  })

  return { api, session, queryClient, realtime }
}
