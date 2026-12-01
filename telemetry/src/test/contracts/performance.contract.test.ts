// Provider side of the contract with performance/src/lib/internal-api/telemetry.client.ts and
// run-mode-telemetry.client.ts. Performance stubs these endpoints in its own tests, so this test
// feeds samples through the real ingestion pipeline and asserts what the real endpoints answer.
import { INTERNAL_TOKEN_HEADER } from '@mes/auth'
import { setupMongoDatabase } from '@mes/testing'
import type { Express } from 'express'
import { Types } from 'mongoose'
import request from 'supertest'
import { beforeAll, describe, expect, it } from 'vitest'
import { initExpress } from '../../core/loaders/express.js'
import EdgeDevice from '../../modules/edge-device/edge-device.model.js'
import { ingestValue } from '../../modules/ingestion/ingestion.pipeline.js'
import Tag from '../../modules/tag/tag.model.js'
import TagType from '../../modules/tag-type/tag-type.model.js'

setupMongoDatabase()

const INTERNAL_TOKEN = process.env.INTERNAL_API_TOKEN as string
const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 9, 28, 6, minute, second))

let app: Express

beforeAll(async () => {
  app = await initExpress()
})

describe('POST /internal/v1/historian/:tagId/produced-summary (performance producedSummary)', () => {
  it('answers the raw counter delta of each requested window, in request order', async () => {
    const tag = await Tag.create({
      name: 'Press stroke counter',
      tagTypeId: new Types.ObjectId(),
      behavior: 'counter',
    })
    // 10 strokes a minute: the counter goes up by one every 6 seconds from 06:00 to 06:02.
    for (let stroke = 0; stroke <= 20; stroke++) {
      await ingestValue(tag, 1000 + stroke, at(0, stroke * 6))
    }

    const res = await request(app)
      .post(`/internal/v1/historian/${tag.id}/produced-summary`)
      .set({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })
      .send({
        windows: [
          { from: at(0).toISOString(), to: at(1).toISOString() },
          { from: at(1).toISOString(), to: at(1, 30).toISOString() },
        ],
      })

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data).toEqual({
      windows: [
        { from: at(0).toISOString(), to: at(1).toISOString(), value: 10, qualityFlags: [] },
        { from: at(1).toISOString(), to: at(1, 30).toISOString(), value: 5, qualityFlags: [] },
      ],
      total: 15,
    })
  })
})

describe('POST /internal/v1/historian/:tagId/speed-summary (performance speedSummary)', () => {
  it('answers the speed area of each requested window, in request order', async () => {
    const tag = await Tag.create({
      name: 'Loom speed',
      tagTypeId: new Types.ObjectId(),
      behavior: 'speed',
    })
    // The loom runs at 300 picks a minute from 06:00 and at 400 from 06:30.
    await ingestValue(tag, 300, at(0))
    await ingestValue(tag, 400, at(30))

    const res = await request(app)
      .post(`/internal/v1/historian/${tag.id}/speed-summary`)
      .set({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })
      .send({
        windows: [
          { from: at(0).toISOString(), to: at(30).toISOString() },
          { from: at(30).toISOString(), to: at(60).toISOString() },
        ],
      })

    // valueArea is speed × milliseconds; performance divides it by 60 000 for speed × minutes.
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.windows).toMatchObject([
      { from: at(0).toISOString(), to: at(30).toISOString(), valueArea: 300 * 30 * 60_000 },
      { from: at(30).toISOString(), to: at(60).toISOString(), valueArea: 400 * 30 * 60_000 },
    ])
  })
})

describe('GET /internal/v1/historian/:tagId/state-durations (performance run-mode replay)', () => {
  it('answers the stored samples in [from, to) as segments, a page of limit samples at a time', async () => {
    const tag = await Tag.create({
      name: 'Press run mode',
      tagTypeId: new Types.ObjectId(),
      behavior: 'binary',
    })
    // The press stops at 06:00, runs at 06:05, stops at 06:10 and runs again at 06:15.
    await ingestValue(tag, 0, at(0))
    await ingestValue(tag, 1, at(5))
    await ingestValue(tag, 0, at(10))
    await ingestValue(tag, 1, at(15))

    const stateDurations = async (query: Record<string, string>) => {
      const res = await request(app)
        .get(`/internal/v1/historian/${tag.id}/state-durations`)
        .query(query)
        .set({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })
      expect(res.status, JSON.stringify(res.body.error)).toBe(200)
      return res.body.data
    }
    const segment = (state: number, start: Date, end: Date) => ({
      state,
      start: start.toISOString(),
      end: end.toISOString(),
      durationMs: end.getTime() - start.getTime(),
    })
    const window = { from: at(0).toISOString(), to: at(20).toISOString() }

    // As performance asks, without a limit: every sample from its cursor up to the one it holds.
    expect(await stateDurations(window)).toEqual({
      segments: [
        segment(0, at(0), at(5)),
        segment(1, at(5), at(10)),
        segment(0, at(10), at(15)),
        segment(1, at(15), at(20)),
      ],
      hasMore: false,
      nextCursor: null,
    })

    // Clipped to the window: the state before `from` opens it, a sample at or after `to` is left out.
    expect(await stateDurations({ from: at(2).toISOString(), to: at(15).toISOString() })).toEqual({
      segments: [segment(0, at(2), at(5)), segment(1, at(5), at(10)), segment(0, at(10), at(15))],
      hasMore: false,
      nextCursor: null,
    })

    // Two samples a page: the segment still in progress is left to the next page, which starts at
    // nextCursor, the last sample of the page, again (`after` is inclusive).
    expect(await stateDurations({ ...window, limit: '2' })).toEqual({
      segments: [segment(0, at(0), at(5))],
      hasMore: true,
      nextCursor: at(5).toISOString(),
    })
    expect(await stateDurations({ ...window, limit: '2', after: at(5).toISOString() })).toEqual({
      segments: [segment(1, at(5), at(10))],
      hasMore: true,
      nextCursor: at(10).toISOString(),
    })
    expect(await stateDurations({ ...window, limit: '2', after: at(10).toISOString() })).toEqual({
      segments: [segment(0, at(10), at(15)), segment(1, at(15), at(20))],
      hasMore: false,
      nextCursor: null,
    })
  })
})

describe('POST /internal/v1/historian/summaries:batch (performance summariesBatch)', () => {
  const post = (body: object) =>
    request(app)
      .post('/internal/v1/historian/summaries:batch')
      .set({ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN })
      .send(body)

  it('answers what the client parses: produced, speed, latest, device, null for an unknown tag', async () => {
    await EdgeDevice.create({
      name: 'Press gateway',
      deviceKey: 'press-gw',
      ipAddress: '10.0.0.7',
      status: 'online',
    })
    const strokes = await TagType.create({ name: 'Strokes', unit: 'strokes' })
    const counter = await Tag.create({
      name: 'Press stroke counter',
      tagTypeId: strokes._id,
      behavior: 'counter',
      binding: { deviceKey: 'press-gw' },
    })
    for (let stroke = 0; stroke <= 20; stroke++) {
      await ingestValue(counter, 1000 + stroke, at(0, stroke * 6))
    }
    const speed = await Tag.create({
      name: 'Loom speed',
      tagTypeId: new Types.ObjectId(),
      behavior: 'speed',
    })
    await ingestValue(speed, 300, at(0))
    await ingestValue(speed, 400, at(30))
    const unknownId = new Types.ObjectId().toString()

    const res = await post({
      items: [
        {
          tagId: counter.id,
          produced: [{ from: at(0).toISOString(), to: at(1).toISOString() }],
          latest: true,
          device: true,
        },
        {
          tagId: speed.id,
          speed: [{ from: at(0).toISOString(), to: at(30).toISOString() }],
          produced: [{ from: at(0).toISOString(), to: at(30).toISOString() }],
        },
        { tagId: unknownId, latest: true },
      ],
    })

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data).toEqual({
      [counter.id]: {
        produced: {
          windows: [
            { from: at(0).toISOString(), to: at(1).toISOString(), value: 10, qualityFlags: [] },
          ],
          total: 10,
        },
        latest: { value: 1020, occurredAt: at(2).toISOString(), unit: 'strokes' },
        device: { status: 'online' },
      },
      [speed.id]: { error: { code: 'historian.counter_only' } },
      [unknownId]: null,
    })

    const speedRes = await post({
      items: [
        { tagId: speed.id, speed: [{ from: at(0).toISOString(), to: at(30).toISOString() }] },
      ],
    })
    expect(speedRes.status, JSON.stringify(speedRes.body.error)).toBe(200)
    expect(speedRes.body.data[speed.id].speed.windows).toMatchObject([
      { from: at(0).toISOString(), to: at(30).toISOString(), valueArea: 300 * 30 * 60_000 },
    ])
  })

  it('rejects an instant without a trailing Z with 400', async () => {
    const res = await post({
      items: [
        {
          tagId: new Types.ObjectId().toString(),
          produced: [{ from: '2026-10-28T06:00:00', to: '2026-10-28T07:00:00Z' }],
        },
      ],
    })

    expect(res.status).toBe(400)
  })

  // Performance sends up to 200 tags a call, with up to 500 windows of a kind each
  // (telemetry.client.ts, oee.load.ts). The production chart of 400 work centers alone sends 200
  // tags with 25 windows each, over 300 kB.
  it('takes the largest batch its validation allows: 200 tags with 500 produced and 500 speed windows each', async () => {
    const windows = Array.from({ length: 500 }, (_, i) => ({
      from: new Date(at(0).getTime() + i * 60_000).toISOString(),
      to: new Date(at(0).getTime() + (i + 1) * 60_000).toISOString(),
    }))
    const items = Array.from({ length: 200 }, () => ({
      tagId: new Types.ObjectId().toString(),
      produced: windows,
      speed: windows,
      latest: true,
      device: true,
    }))

    const res = await post({ items })

    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(Object.keys(res.body.data)).toHaveLength(200)
  })

  it('answers 401 without the internal token', async () => {
    const res = await request(app)
      .post('/internal/v1/historian/summaries:batch')
      .send({ items: [{ tagId: new Types.ObjectId().toString(), latest: true }] })

    expect(res.status).toBe(401)
  })

  it('is mounted on the internal router only, never on the public /api/v1 router', () => {
    interface RouterLayer {
      name: string
      match(path: string): boolean
      handle: { stack?: RouterLayer[] }
      route?: { path: string }
    }
    const mounts = (app as unknown as { router: { stack: RouterLayer[] } }).router.stack.filter(
      layer => layer.name === 'router',
    )
    const hasRoute = (layer: RouterLayer): boolean =>
      layer.route?.path === '/historian/summaries:batch' ||
      (layer.handle.stack ?? []).some(hasRoute)
    const mountedOn = (prefix: string) =>
      mounts.filter(mount => mount.match(prefix) && hasRoute(mount)).length

    expect(mountedOn('/internal/v1')).toBe(1)
    expect(mountedOn('/api/v1')).toBe(0)
  })
})
