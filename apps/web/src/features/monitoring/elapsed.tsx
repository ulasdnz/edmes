import { useSession } from '@mes/frontend/core'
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

export function Elapsed(props: { since: string }): ReactNode {
  const { t } = useTranslation()
  const { serverClock } = useSession()
  useSyncExternalStore(subscribe, getTicks)
  const now = serverClock ? serverClock.now() : new Date()
  return <>{formatDuration((now.getTime() - Date.parse(props.since)) / 1000, t)}</>
}
