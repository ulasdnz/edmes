import mongoose, { Types } from 'mongoose'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Calendar, DateException } from '../../schedule/schedule.model.js'
import { Shift } from '../../shift/shift.model.js'
import WorkCenter from '../../work-center/work-center.model.js'
import { findShiftOccurrences, findShifts } from '../shifts-batch.service.js'

const actor = new Types.ObjectId()
let seq = 0

const makeShift = (name: string, startHour: number, endHour: number) =>
  Shift.create({
    name,
    startHour,
    startMinute: 0,
    endHour,
    endMinute: 0,
    createdBy: actor,
    updatedBy: actor,
  })

const makeWorkCenter = (shiftIds: Types.ObjectId[] = []) => {
  seq++
  return WorkCenter.create({
    code: `WC-${seq}`,
    name: `Work center ${seq}`,
    type: 'physical',
    shiftIds,
    createdBy: actor,
    updatedBy: actor,
  })
}

type Day = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday'
const DAYS: Day[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

const makeCalendar = (
  workCenterId: Types.ObjectId,
  validFrom: string,
  shiftIds: Types.ObjectId[],
  days: Day[] = DAYS,
) =>
  Calendar.create({
    workCenterId,
    validFrom: new Date(`${validFrom}T00:00:00.000Z`),
    validTo: new Date('2027-12-31T00:00:00.000Z'),
    weeklyPattern: Object.fromEntries(DAYS.map(d => [d, days.includes(d) ? shiftIds : []])),
    createdBy: actor,
    updatedBy: actor,
  })

let morning: Awaited<ReturnType<typeof makeShift>>
let afternoon: Awaited<ReturnType<typeof makeShift>>
let night: Awaited<ReturnType<typeof makeShift>>

beforeEach(async () => {
  await Promise.all([
    WorkCenter.deleteMany({}),
    Shift.deleteMany({}),
    Calendar.deleteMany({}),
    DateException.deleteMany({}),
  ])
  morning = await makeShift('Morning', 6, 14)
  afternoon = await makeShift('Afternoon', 14, 22)
  night = await makeShift('Night', 22, 6)
})

afterEach(() => {
  mongoose.set('debug', false)
})

// Monday 23 Nov 2026, 07:42 Istanbul (UTC+3)
const AT_0742 = new Date('2026-11-23T04:42:00.000Z')

describe('findShifts', () => {
  it('answers the current and previous shift of a 3-shift calendar, with the night shift as previous', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(wc._id, '2026-11-01', [morning._id, afternoon._id, night._id])

    const result = await findShifts([wc.id], AT_0742)

    expect(result[wc.id]).toEqual({
      current: {
        shiftId: morning.id,
        name: 'Morning',
        startedAt: '2026-11-23T03:00:00.000Z',
        endsAt: '2026-11-23T11:00:00.000Z',
      },
      previous: {
        shiftId: night.id,
        name: 'Night',
        startedAt: '2026-11-22T19:00:00.000Z',
        endsAt: '2026-11-23T03:00:00.000Z',
      },
    })
  })

  it('takes the current shift from a date exception that replaces the day', async () => {
    const wc = await makeWorkCenter()
    const special = await makeShift('Special', 5, 13)
    await makeCalendar(wc._id, '2026-11-01', [morning._id, afternoon._id, night._id])
    await DateException.create({
      workCenterId: wc._id,
      localDate: '2026-11-23',
      shiftIds: [special._id],
      createdBy: actor,
      updatedBy: actor,
    })

    const result = await findShifts([wc.id], AT_0742)

    expect(result[wc.id]?.current).toEqual({
      shiftId: special.id,
      name: 'Special',
      startedAt: '2026-11-23T02:00:00.000Z',
      endsAt: '2026-11-23T10:00:00.000Z',
    })
  })

  it('answers many work centers in one call, each with its own calendar', async () => {
    const withCalendar = await makeWorkCenter()
    const withDefault = await makeWorkCenter([afternoon._id])
    const withNothing = await makeWorkCenter()
    await makeCalendar(withCalendar._id, '2026-11-01', [morning._id])

    const result = await findShifts([withCalendar.id, withDefault.id, withNothing.id], AT_0742)

    expect(result[withCalendar.id]?.current?.name).toBe('Morning')
    expect(result[withDefault.id]).toEqual({
      current: null,
      previous: {
        shiftId: afternoon.id,
        name: 'Afternoon',
        startedAt: '2026-11-22T11:00:00.000Z',
        endsAt: '2026-11-22T19:00:00.000Z',
      },
    })
    expect(result[withNothing.id]).toEqual({ current: null, previous: null })
  })

  it('counts a previous occurrence ending exactly at the start of the current one', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(wc._id, '2026-11-01', [morning._id, afternoon._id])

    // 14:00 Istanbul: the afternoon shift starts the moment the morning shift ends
    const result = await findShifts([wc.id], new Date('2026-11-23T11:00:00.000Z'))

    expect(result[wc.id]?.current?.name).toBe('Afternoon')
    expect(result[wc.id]?.previous).toEqual({
      shiftId: morning.id,
      name: 'Morning',
      startedAt: '2026-11-23T03:00:00.000Z',
      endsAt: '2026-11-23T11:00:00.000Z',
    })
  })

  it('answers no current shift 5 seconds after the only shift ended, and that day as previous', async () => {
    const wc = await makeWorkCenter([morning._id])

    const result = await findShifts([wc.id], new Date('2026-11-23T11:00:05.000Z'))

    expect(result[wc.id]).toEqual({
      current: null,
      previous: {
        shiftId: morning.id,
        name: 'Morning',
        startedAt: '2026-11-23T03:00:00.000Z',
        endsAt: '2026-11-23T11:00:00.000Z',
      },
    })
  })

  it('walks back over a shift-free weekend to the last occurrence of Friday', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(
      wc._id,
      '2026-11-01',
      [morning._id, afternoon._id, night._id],
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
    )

    // Monday 23 Nov 07:00 Istanbul
    const result = await findShifts([wc.id], new Date('2026-11-23T04:00:00.000Z'))

    expect(result[wc.id]?.current?.name).toBe('Morning')
    // Friday 20 Nov 22:00 -> Saturday 06:00 Istanbul
    expect(result[wc.id]?.previous).toEqual({
      shiftId: night.id,
      name: 'Night',
      startedAt: '2026-11-20T19:00:00.000Z',
      endsAt: '2026-11-21T03:00:00.000Z',
    })
  })

  it('answers null as previous when the calendars start today and the first shift has not begun', async () => {
    const wc = await makeWorkCenter()
    const late = await makeShift('Late', 12, 20)
    await makeCalendar(wc._id, '2026-11-23', [late._id])

    const result = await findShifts([wc.id], new Date('2026-11-23T04:00:00.000Z'))

    expect(result[wc.id]).toEqual({ current: null, previous: null })
  })

  it('finds a shift running over midnight as current in its second day', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(wc._id, '2026-11-01', [night._id])

    // 02:00 Istanbul on 23 Nov: the night shift of 22 Nov
    const result = await findShifts([wc.id], new Date('2026-11-22T23:00:00.000Z'))

    expect(result[wc.id]?.current).toEqual({
      shiftId: night.id,
      name: 'Night',
      startedAt: '2026-11-22T19:00:00.000Z',
      endsAt: '2026-11-23T03:00:00.000Z',
    })
    expect(result[wc.id]?.previous?.startedAt).toBe('2026-11-21T19:00:00.000Z')
  })

  it('sends a fixed number of MongoDB commands whatever the number of work centers or days walked', async () => {
    const commands = async (count: number) => {
      const ids: string[] = []
      for (let i = 0; i < count; i++) {
        const wc = await makeWorkCenter()
        await makeCalendar(
          wc._id,
          '2026-01-01',
          [morning._id, afternoon._id, night._id],
          ['monday'],
        )
        ids.push(wc.id)
      }
      const seen: string[] = []
      mongoose.set('debug', (collection: string, method: string) => {
        // The audit log of the setup writes may still land; it is not part of the read
        if (collection !== 'audit_logs') seen.push(`${collection}.${method}`)
      })
      try {
        // Saturday: the walk back goes to the Monday before
        await findShifts(ids, new Date('2026-11-28T10:00:00.000Z'))
      } finally {
        mongoose.set('debug', false)
      }
      return seen.sort()
    }

    const one = await commands(1)
    const many = await commands(30)

    expect(many).toEqual(one)
    expect(one).toEqual([
      'dateexceptions.find',
      'shifts.find',
      'workcentercalendars.find',
      'workcenters.find',
    ])
  })
})

describe('findShiftOccurrences', () => {
  const FROM = new Date('2026-11-15T21:00:00.000Z') // 16 Nov 00:00 Istanbul
  const TO = new Date('2026-11-22T21:00:00.000Z') // 23 Nov 00:00 Istanbul

  it('answers every occurrence overlapping the range in time order, including a night shift running into it', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(wc._id, '2026-11-01', [morning._id, afternoon._id, night._id])

    const result = await findShiftOccurrences([wc.id], FROM, TO)
    const occurrences = result[wc.id] ?? []

    expect(occurrences).toHaveLength(22)
    expect(occurrences[0]).toEqual({
      shiftId: night.id,
      name: 'Night',
      startedAt: '2026-11-15T19:00:00.000Z',
      endsAt: '2026-11-16T03:00:00.000Z',
    })
    const starts = occurrences.map(o => o.startedAt)
    expect([...starts].sort()).toEqual(starts)
    expect(occurrences.at(-1)).toEqual({
      shiftId: night.id,
      name: 'Night',
      startedAt: '2026-11-22T19:00:00.000Z',
      endsAt: '2026-11-23T03:00:00.000Z',
    })
  })

  it('leaves out the occurrences of a shift-free exception day', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(wc._id, '2026-11-01', [morning._id, afternoon._id, night._id])
    await DateException.create({
      workCenterId: wc._id,
      localDate: '2026-11-18',
      shiftIds: [],
      createdBy: actor,
      updatedBy: actor,
    })

    const occurrences = (await findShiftOccurrences([wc.id], FROM, TO))[wc.id] ?? []

    expect(occurrences).toHaveLength(19)
    const dayStart = Date.parse('2026-11-17T21:00:00.000Z')
    const dayEnd = Date.parse('2026-11-18T21:00:00.000Z')
    const startedOnTheDay = occurrences.filter(o => {
      const started = Date.parse(o.startedAt)
      return started >= dayStart && started < dayEnd
    })
    expect(startedOnTheDay).toEqual([])
  })

  it('answers an empty list for a work center with no calendar and no default shifts', async () => {
    const wc = await makeWorkCenter()

    expect(await findShiftOccurrences([wc.id], FROM, TO)).toEqual({ [wc.id]: [] })
  })

  it('does not count an occurrence that ends exactly at the start of the range', async () => {
    const wc = await makeWorkCenter()
    await makeCalendar(wc._id, '2026-11-01', [morning._id])

    // the morning shift of 16 Nov ends 11:00Z; the range starts then
    const result = await findShiftOccurrences(
      [wc.id],
      new Date('2026-11-16T11:00:00.000Z'),
      new Date('2026-11-16T12:00:00.000Z'),
    )

    expect(result[wc.id]).toEqual([])
  })

  it('sends a fixed number of MongoDB commands whatever the number of work centers or days', async () => {
    const commands = async (count: number, to: Date) => {
      const ids: string[] = []
      for (let i = 0; i < count; i++) {
        const wc = await makeWorkCenter()
        await makeCalendar(wc._id, '2026-01-01', [morning._id, afternoon._id, night._id])
        ids.push(wc.id)
      }
      const seen: string[] = []
      mongoose.set('debug', (collection: string, method: string) => {
        // The audit log of the setup writes may still land; it is not part of the read
        if (collection !== 'audit_logs') seen.push(`${collection}.${method}`)
      })
      try {
        await findShiftOccurrences(ids, FROM, to)
      } finally {
        mongoose.set('debug', false)
      }
      return seen.sort()
    }

    const one = await commands(1, new Date('2026-11-17T21:00:00.000Z'))
    const many = await commands(20, new Date('2026-12-15T21:00:00.000Z'))

    expect(many).toEqual(one)
    expect(one).toEqual([
      'dateexceptions.find',
      'shifts.find',
      'workcentercalendars.find',
      'workcenters.find',
    ])
  })
})
