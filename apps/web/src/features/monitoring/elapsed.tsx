import { useSession } from '@mes/frontend/core'
import { type ReactNode, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { formatDuration } from './format'

const listeners = new Set<() => void>()
// The device's epoch milliseconds at the last tick, 0 while the ticker sleeps. It is the store's
// snapshot, so a component reads the time only through it and draws again on every tick, compiled
// or not.
let tickedAt = 0
let timer: ReturnType<typeof setInterval> | undefined

// One interval for every clock reader on the page, running only while something listens
function subscribe(listener: () => void) {
  listeners.add(listener)
  if (timer === undefined) {
    timer = setInterval(() => {
      tickedAt = Date.now()
      for (const notify of listeners) notify()
    }, 1000)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer)
      timer = undefined
      tickedAt = 0
    }
  }
}

const getTickedAt = () => tickedAt

// The server clock's now in milliseconds, moved on by the shared one-second ticker
export function useServerNow(): number {
  const { serverClock } = useSession()
  // A component that mounts reads its own moment until the next tick
  const [mountedAt] = useState(Date.now)
  const lastTick = useSyncExternalStore(subscribe, getTickedAt)
  const deviceNow = Math.max(lastTick, mountedAt)
  return serverClock ? serverClock.fromDevice(new Date(deviceNow)).getTime() : deviceNow
}

export function Elapsed(props: { since: string }): ReactNode {
  const { t } = useTranslation()
  const now = useServerNow()
  return <>{formatDuration((now - Date.parse(props.since)) / 1000, t)}</>
}
