import { Types } from 'mongoose'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../../lib/logger.js'
import { KeptPass } from './kept-pass.model.js'
import {
  __test__,
  beginKeptLoad,
  dropAllKept,
  dropKept,
  endKeptLoad,
  type KeptWrite,
  keptReadLimits,
  lateSampleDrop,
  readKept,
  workCenterOfKeptTag,
  writeKept,
} from './kept-passes.js'
import type { PassRequest, PassResult } from './oee.compute.js'

const A = new Types.ObjectId().toString()
const B = new Types.ObjectId().toString()
// In the future of the real clock: MongoDB's TTL monitor deletes a pass whose expiresAt has passed,
// at any moment of a test
const KEEP_UNTIL = new Date(Date.now() + 24 * 60 * 60_000)
const day = (d: number, hhmm = '00:00') => new Date(`2026-01-0${d}T${hhmm}:00.000Z`)

// A kept pass of a work center over one day, with a summary that says which it is
function keptDay(
  workCenterId: string,
  d: number,
  variant: PassRequest['variant'] = 'production',
  tagId: string | null = null,
): KeptWrite {
  const request: PassRequest = {
    workCenterId,
    from: day(d),
    to: day(d + 1),
    end: day(d + 1),
    step: 'day',
    variant,
    keepUntil: KEEP_UNTIL,
  }
  const result = {
    summary: { label: `${workCenterId}:${d}:${variant}` },
    timeline: null,
    buckets: [],
    detail: null,
  } as unknown as PassResult
  return { key: `${workCenterId}:${variant}:${d}`, request, result, tagId }
}

async function write(...passes: KeptWrite[]) {
  const since = beginKeptLoad()
  try {
    await writeKept(passes, since)
  } finally {
    endKeptLoad(since)
  }
}

const keys = (...passes: KeptWrite[]) => passes.map(p => p.key)
async function keptKeys(): Promise<string[]> {
  return (await KeptPass.find({}, { key: 1 }).lean()).map(d => d.key).sort()
}

beforeEach(async () => {
  await dropAllKept('test')
})

describe('kept passes', () => {
  it('reads back the parts asked, and nothing for a key not kept', async () => {
    const a1 = keptDay(A, 1)
    await write(a1)
    const found = await readKept([a1.key, 'missing'], ['summary', 'buckets'])
    expect(found.get(a1.key)).toEqual({ summary: { label: `${A}:1:production` }, buckets: [] })
    expect(found.has('missing')).toBe(false)
    const stored = await KeptPass.findOne({ key: a1.key }).lean()
    expect(stored?.expiresAt).toEqual(KEEP_UNTIL)
  })

  it("skips a pass past its keepUntil on the service's clock, and the next write deletes it", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(day(1, '12:00'))
      const a1 = keptDay(A, 1)
      await write({ ...a1, request: { ...a1.request, keepUntil: day(5) } })
      expect([...(await readKept([a1.key], ['summary'])).keys()]).toEqual([a1.key])

      vi.setSystemTime(day(5))
      expect(await readKept([a1.key], ['summary'])).toEqual(new Map())
      const b1 = keptDay(B, 1)
      await write({ ...b1, request: { ...b1.request, keepUntil: day(8) } })
      expect(await keptKeys()).toEqual([b1.key])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads many keys in queries of a bounded size, and finds them all', async () => {
    const passes = [1, 2, 3].flatMap(d => [keptDay(A, d), keptDay(B, d)])
    await write(...passes)
    keptReadLimits.keysPerQuery = 2
    const find = vi.spyOn(KeptPass, 'find')
    try {
      const found = await readKept(keys(...passes), ['summary'])
      expect([...found.keys()].sort()).toEqual(keys(...passes).sort())
      expect(find).toHaveBeenCalledTimes(3)
    } finally {
      keptReadLimits.keysPerQuery = 5000
      find.mockRestore()
    }
  })

  it('drops only the passes of the work center that overlap the span', async () => {
    const passes = [1, 2, 3].flatMap(d => [keptDay(A, d), keptDay(B, d)])
    await write(...passes)
    await dropKept({ workCenterId: A, reach: 'all', from: day(2, '10:00'), to: day(2, '11:00') })
    expect(await keptKeys()).toEqual(
      keys(...passes)
        .filter(k => k !== `${A}:production:2`)
        .sort(),
    )
  })

  it('reaches only the variant asked', async () => {
    const production = keptDay(A, 1, 'production')
    const full = keptDay(A, 1, 'full')
    await write(production, full)
    await dropKept({ workCenterId: A, reach: 'full', from: null, to: null })
    expect(await keptKeys()).toEqual([production.key])
    await write(full)
    await dropKept({ workCenterId: A, reach: 'production', from: null, to: null })
    expect(await keptKeys()).toEqual([full.key])
  })

  it('reaches every later pass with an open end, and every work center without one', async () => {
    const passes = [1, 2, 3].flatMap(d => [keptDay(A, d), keptDay(B, d)])
    await write(...passes)
    await dropKept({ workCenterId: A, reach: 'all', from: day(2, '10:00'), to: null })
    expect(await keptKeys()).toEqual(
      keys(keptDay(A, 1), keptDay(B, 1), keptDay(B, 2), keptDay(B, 3)).sort(),
    )
    await dropKept({ workCenterId: null, reach: 'all', from: day(3), to: null })
    expect(await keptKeys()).toEqual(keys(keptDay(A, 1), keptDay(B, 1), keptDay(B, 2)).sort())
  })

  it('does not write a pass a drop made after its load began reaches', async () => {
    const since = beginKeptLoad()
    await dropKept({ workCenterId: A, reach: 'all', from: day(2, '10:00'), to: day(2, '11:00') })
    await writeKept([keptDay(A, 1), keptDay(A, 2), keptDay(B, 2)], since)
    endKeptLoad(since)
    expect(await keptKeys()).toEqual(keys(keptDay(A, 1), keptDay(B, 2)).sort())
    // A load that begins after the drop writes the period
    await write(keptDay(A, 2))
    expect(await keptKeys()).toEqual(keys(keptDay(A, 1), keptDay(A, 2), keptDay(B, 2)).sort())
  })

  it('distrusts the store after a failed drop, until a drop of everything succeeds', async () => {
    const a1 = keptDay(A, 1)
    await write(a1)
    const warn = vi.spyOn(logger, 'warn')
    const info = vi.spyOn(logger, 'info')
    vi.spyOn(KeptPass, 'deleteMany').mockRejectedValueOnce(new Error('MongoDB unreachable'))

    await dropKept({ workCenterId: A, reach: 'all', from: null, to: null })
    expect(await readKept([a1.key], ['summary'])).toEqual(new Map())
    await write(keptDay(B, 1))
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ event: 'oee.kept.distrusted' }),
    )

    await vi.waitFor(() => expect(__test__.trusted()).toBe(true), { timeout: 10_000 })
    expect(info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ event: 'oee.kept.trusted' }),
    )
    expect(await keptKeys()).toEqual([])
    vi.restoreAllMocks()
  })

  it('drops from a late sample of a kept tag on, and nothing for a sample after the last kept end', async () => {
    await write(keptDay(A, 1, 'production', 't1'))
    expect(workCenterOfKeptTag('t1')).toBe(A)
    expect(lateSampleDrop('t1', day(1, '23:00'))).toEqual({
      workCenterId: A,
      reach: 'all',
      from: new Date(day(1, '23:00').getTime() - 1),
      to: null,
    })
    expect(lateSampleDrop('t1', day(2, '00:00'))).toEqual({
      workCenterId: A,
      reach: 'all',
      from: new Date(day(2).getTime() - 1),
      to: null,
    })
    expect(lateSampleDrop('t1', new Date(day(2).getTime() + 30_000))).toBeNull()
    expect(lateSampleDrop('unknown', day(1, '12:00'))).toBeNull()
  })

  it('forgets everything, tags and ends included, when it drops all', async () => {
    await write(keptDay(A, 1, 'production', 't1'))
    await dropAllKept('test')
    expect(await keptKeys()).toEqual([])
    expect(workCenterOfKeptTag('t1')).toBeUndefined()
    expect(lateSampleDrop('t1', day(1, '12:00'))).toBeNull()
  })
})
