import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { refetchAfterAnswer } from './refresh-after-answer'

// The page's visibility, as the document reports it
class Page extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'

  set(state: DocumentVisibilityState) {
    this.visibilityState = state
    this.dispatchEvent(new Event('visibilitychange'))
  }
}

const MINUTE = 60_000

// A real query whose n-th read answers as `read` says; every read's signal is kept
function chart(read: (call: number) => Promise<number>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const signals: AbortSignal[] = []
  const observer = new QueryObserver(client, {
    queryKey: ['get', '/monitoring/production', { params: { query: { range: 'currentShift' } } }],
    queryFn: ({ signal }) => {
      signals.push(signal)
      return read(signals.length)
    },
  })
  const unsubscribe = observer.subscribe(() => {})
  const refetch = vi.fn((options?: { cancelRefetch?: boolean }) => observer.refetch(options))
  // What the hook hands over on each render: the answer's time and the query's refetch
  const answered = () => ({ dataUpdatedAt: observer.getCurrentResult().dataUpdatedAt, refetch })
  return { observer, signals, refetch, answered, unsubscribe }
}

describe('refetchAfterAnswer', () => {
  let page: Page
  const stops: Array<() => void> = []

  beforeEach(() => {
    vi.useFakeTimers()
    page = new Page()
  })

  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    vi.useRealTimers()
  })

  // scenario: RefreshAfterAnswer / happy path / answer at t → refetch at t + 60 s, cancelRefetch false
  it('reads again a minute after the answer, without cancelling', async () => {
    const production = chart(async call => call)
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    stops.push(refetchAfterAnswer(production.answered(), MINUTE, true, page))

    await vi.advanceTimersByTimeAsync(MINUTE - 1)
    expect(production.refetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(production.refetch).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false })
    expect(production.signals).toHaveLength(2)
    expect(production.observer.getCurrentResult().data).toBe(2)
  })

  it('counts the minute from the answer, not from the call', async () => {
    const production = chart(async call => call)
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    const answer = production.answered()
    await vi.advanceTimersByTimeAsync(40_000)
    stops.push(refetchAfterAnswer(answer, MINUTE, true, page))
    await vi.advanceTimersByTimeAsync(19_999)
    expect(production.refetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(production.refetch).toHaveBeenCalledOnce()
  })

  it('joins a read already in flight instead of cancelling it', async () => {
    let release: (value: number) => void = () => {}
    const production = chart(call =>
      call === 1 ? Promise.resolve(1) : new Promise<number>(resolve => (release = resolve)),
    )
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    stops.push(refetchAfterAnswer(production.answered(), MINUTE, true, page))
    await vi.advanceTimersByTimeAsync(MINUTE - 1000)
    // another read starts first, as a window focus would
    void production.observer.refetch()
    expect(production.signals).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1000)
    expect(production.refetch).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false })
    expect(production.signals).toHaveLength(2)
    expect(production.signals[1]?.aborted).toBe(false)
    release(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(production.observer.getCurrentResult().data).toBe(2)
  })

  // scenario: RefreshAfterAnswer / edge cases / after an error → no refetch
  it('waits from no answer when the read failed', async () => {
    const production = chart(async () => {
      throw new Error('monitoring.section_unavailable')
    })
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    expect(production.observer.getCurrentResult().isError).toBe(true)
    stops.push(refetchAfterAnswer(production.answered(), MINUTE, true, page))

    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(production.refetch).not.toHaveBeenCalled()
    expect(production.signals).toHaveLength(1)
  })

  // scenario: RefreshAfterAnswer / edge cases / after an error → no refetch
  it('reads once per answer, so a failed refresh is not followed by another', async () => {
    const production = chart(async call => {
      if (call > 1) throw new Error('monitoring.section_unavailable')
      return call
    })
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    const answer = production.answered()
    stops.push(refetchAfterAnswer(answer, MINUTE, true, page))
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(production.signals).toHaveLength(2)

    // The failure keeps the answer's time: the hook, keyed on it, starts no new wait
    expect(production.observer.getCurrentResult()).toMatchObject({
      isError: true,
      dataUpdatedAt: answer.dataUpdatedAt,
    })
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(production.refetch).toHaveBeenCalledOnce()
    expect(production.signals).toHaveLength(2)
  })

  // scenario: RefreshAfterAnswer / edge cases / hidden at t + 60 s → refetch when visible
  it('waits while the page is hidden and reads again when it shows', async () => {
    const production = chart(async call => call)
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    stops.push(refetchAfterAnswer(production.answered(), MINUTE, true, page))
    page.set('hidden')

    await vi.advanceTimersByTimeAsync(MINUTE)
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
    expect(production.refetch).not.toHaveBeenCalled()

    page.set('visible')
    expect(production.refetch).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false })
    page.set('hidden')
    page.set('visible')
    expect(production.refetch).toHaveBeenCalledOnce()
  })

  it('reads at the minute when the page was hidden and showed again before it', async () => {
    const production = chart(async call => call)
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    stops.push(refetchAfterAnswer(production.answered(), MINUTE, true, page))
    page.set('hidden')
    await vi.advanceTimersByTimeAsync(10_000)
    page.set('visible')
    expect(production.refetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(MINUTE - 10_000)
    expect(production.refetch).toHaveBeenCalledOnce()
  })

  it('stops waiting when cancelled, hidden or not', async () => {
    const production = chart(async call => call)
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    const cancelBefore = refetchAfterAnswer(production.answered(), MINUTE, true, page)
    await vi.advanceTimersByTimeAsync(30_000)
    cancelBefore()
    await vi.advanceTimersByTimeAsync(MINUTE)
    expect(production.refetch).not.toHaveBeenCalled()

    page.set('hidden')
    const cancelHidden = refetchAfterAnswer(production.answered(), MINUTE, true, page)
    await vi.advanceTimersByTimeAsync(MINUTE)
    cancelHidden()
    page.set('visible')
    expect(production.refetch).not.toHaveBeenCalled()
  })

  // scenario: RefreshAfterAnswer / edge cases / disabled → no refetch
  it('does nothing when disabled', async () => {
    const production = chart(async call => call)
    stops.push(production.unsubscribe)
    await vi.advanceTimersByTimeAsync(0)
    stops.push(refetchAfterAnswer(production.answered(), MINUTE, false, page))
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    page.set('hidden')
    page.set('visible')
    expect(production.refetch).not.toHaveBeenCalled()
    expect(production.signals).toHaveLength(1)
  })
})
