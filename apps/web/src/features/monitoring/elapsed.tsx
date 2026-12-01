import { useSession } from '@mes/frontend/core'
import type { ServerClock } from '@mes/frontend/time'
import { type ReactNode, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { formatDuration } from './format'

const listeners = new Set<() => void>()
let ticks = 0
let timer: ReturnType<typeof setInterval> | undefined

// One interval for every Elapsed on the page, running only while something listens
function subscribe(listener: () => void) {
  listeners.add(listener)
  if (timer === undefined) {
    timer = setInterval(() => {
      ticks++
      for (const notify of listeners) notify()
    }, 1000)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }
}

const getTicks = () => ticks

// The React Compiler caches a call by its arguments: the tick is one, so the clock is read again on
// every tick instead of once per server clock
function readNow(clock: ServerClock | null, _tick: number): number {
  return clock ? clock.now().getTime() : Date.now()
}

// The server clock's now in milliseconds, read again on the shared one-second ticker
export function useServerNow(): number {
  const { serverClock } = useSession()
  const tick = useSyncExternalStore(subscribe, getTicks)
  return readNow(serverClock, tick)
}

export function Elapsed(props: { since: string }): ReactNode {
  const { t } = useTranslation()
  const now = useServerNow()
  return <>{formatDuration((now - Date.parse(props.since)) / 1000, t)}</>
}
