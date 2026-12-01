import { useEffect } from 'react'

export interface AnsweredQuery {
  // When the last answer arrived (device epoch ms), 0 before the first; an error leaves it as it is
  dataUpdatedAt: number
  refetch(options?: { cancelRefetch?: boolean }): unknown
}

export interface PageVisibility {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

// One read `delayMs` after the answer, joining a read already in flight instead of cancelling it;
// while the page is hidden it waits until the page shows again. Nothing before a first answer.
// Returns the cancel.
export function refetchAfterAnswer(
  query: AnsweredQuery,
  delayMs: number,
  enabled: boolean,
  page: PageVisibility,
): () => void {
  if (!enabled || query.dataUpdatedAt === 0) return () => {}
  const read = () => void query.refetch({ cancelRefetch: false })
  const onVisible = () => {
    if (page.visibilityState !== 'visible') return
    page.removeEventListener('visibilitychange', onVisible)
    read()
  }
  const timer = setTimeout(
    () => {
      if (page.visibilityState === 'visible') read()
      else page.addEventListener('visibilitychange', onVisible)
    },
    Math.max(0, query.dataUpdatedAt + delayMs - Date.now()),
  )
  return () => {
    clearTimeout(timer)
    page.removeEventListener('visibilitychange', onVisible)
  }
}

// Reads again `delayMs` after each new answer, so reads never overlap and a slow one pushes the
// next back. An error brings no new answer, so nothing follows it until a read succeeds.
export function useRefreshAfterAnswer(
  query: AnsweredQuery,
  delayMs: number,
  enabled: boolean,
): void {
  const { dataUpdatedAt, refetch } = query
  useEffect(
    () => refetchAfterAnswer({ dataUpdatedAt, refetch }, delayMs, enabled, document),
    [dataUpdatedAt, refetch, delayMs, enabled],
  )
}
