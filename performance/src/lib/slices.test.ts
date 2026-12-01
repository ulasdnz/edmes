import { afterEach, describe, expect, it } from 'vitest'
import { sliceLimits, slicer } from './slices.js'

const measured = { ...sliceLimits }
afterEach(() => {
  Object.assign(sliceLimits, measured)
})

// Busy for `ms` without giving the event loop a turn, as a pass's computation is
const busy = (ms: number) => {
  const until = performance.now() + ms
  while (performance.now() < until) {}
}

// 20 ms items against a 50 ms slice: the checks fall at 0, 20, 40 and 60 ms, each 10 ms or more
// from the limit, so the test's own overhead cannot move a yield
describe('slicer', () => {
  it('lets waiting work run once the loop has run the slice, and not before', async () => {
    sliceLimits.ms = 50
    const order: string[] = []
    setImmediate(() => order.push('waiting'))
    const slice = slicer()
    for (let i = 0; i < 6; i++) {
      await slice()
      order.push(`item ${i}`)
      busy(20)
    }
    // The fourth check finds 60 ms run and yields
    expect(order).toEqual(['item 0', 'item 1', 'item 2', 'waiting', 'item 3', 'item 4', 'item 5'])
  })

  it('counts each slice from its last yield', async () => {
    sliceLimits.ms = 50
    const yields: number[] = []
    const slice = slicer()
    for (let i = 0; i < 10; i++) {
      let yielded = false
      setImmediate(() => {
        yielded = true
      })
      await slice()
      if (yielded) yields.push(i)
      busy(20)
    }
    expect(yields).toEqual([3, 6, 9])
  })

  it('never yields within the slice: a loop shorter than the slice keeps the turn', async () => {
    sliceLimits.ms = 1000
    const order: string[] = []
    setImmediate(() => order.push('waiting'))
    const slice = slicer()
    for (let i = 0; i < 100; i++) {
      await slice()
      order.push('item')
    }
    order.push('done')
    expect(order.indexOf('waiting')).toBe(-1)
  })
})
