import { Types } from 'mongoose'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperatorCheckIn } from '../../operators/operators.model.js'
import { findActiveOperators } from '../operators-batch.service.js'

const actor = new Types.ObjectId()

const checkIn = (workCenterId: Types.ObjectId, checkedInAt: string, checkedOutAt?: string) =>
  OperatorCheckIn.create({
    workCenterId,
    operatorId: new Types.ObjectId(),
    checkedInAt: new Date(checkedInAt),
    checkedOutAt: checkedOutAt ? new Date(checkedOutAt) : null,
    createdBy: actor,
    updatedBy: actor,
  })

beforeEach(async () => {
  await OperatorCheckIn.deleteMany({})
})

describe('findActiveOperators', () => {
  it('answers the open check-ins of each work center, newest first, and no closed one', async () => {
    const a = new Types.ObjectId()
    const b = new Types.ObjectId()
    const empty = new Types.ObjectId()
    const older = await checkIn(a, '2026-11-23T03:00:00.000Z')
    const newer = await checkIn(a, '2026-11-23T05:00:00.000Z')
    const other = await checkIn(b, '2026-11-23T04:00:00.000Z')
    await checkIn(a, '2026-11-22T20:00:00.000Z', '2026-11-23T02:00:00.000Z')

    const result = await findActiveOperators([
      a.toHexString(),
      b.toHexString(),
      empty.toHexString(),
    ])

    expect(result).toEqual({
      [a.toHexString()]: [
        { operatorId: newer.operatorId.toHexString(), checkedInAt: '2026-11-23T05:00:00.000Z' },
        { operatorId: older.operatorId.toHexString(), checkedInAt: '2026-11-23T03:00:00.000Z' },
      ],
      [b.toHexString()]: [
        { operatorId: other.operatorId.toHexString(), checkedInAt: '2026-11-23T04:00:00.000Z' },
      ],
      [empty.toHexString()]: [],
    })
  })

  it('reads any number of work centers with one query', async () => {
    const ids = Array.from({ length: 50 }, () => new Types.ObjectId())
    await checkIn(ids[0] as Types.ObjectId, '2026-11-23T03:00:00.000Z')
    const find = vi.spyOn(OperatorCheckIn, 'find')

    await findActiveOperators(ids.map(id => id.toHexString()))

    expect(find).toHaveBeenCalledTimes(1)
    find.mockRestore()
  })
})
