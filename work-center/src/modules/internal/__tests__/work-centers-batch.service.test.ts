import { Types } from 'mongoose'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import WorkCenter from '../../work-center/work-center.model.js'
import {
  ACTIVE_PHYSICAL_FILTER,
  findActivePhysicalIds,
  findWorkCenterSnapshots,
} from '../work-centers-batch.service.js'

const actor = new Types.ObjectId()
let seq = 0

const make = (doc: Record<string, unknown>) => {
  seq++
  return WorkCenter.create({
    code: `WC-${seq}`,
    name: `Work center ${seq}`,
    createdBy: actor,
    updatedBy: actor,
    ...doc,
  })
}

beforeAll(async () => {
  await WorkCenter.createIndexes()
})

beforeEach(async () => {
  await WorkCenter.deleteMany({})
})

describe('findWorkCenterSnapshots', () => {
  it('answers each snapshot with name and code, an archived one included, and null for an unknown id', async () => {
    const runModeTagId = new Types.ObjectId()
    const active = await make({
      type: 'physical',
      productivityMode: 'count_based',
      tagBindings: { runModeTagId },
    })
    const archived = await make({ type: 'virtual', status: 'archived' })
    const unknown = new Types.ObjectId().toHexString()

    const result = await findWorkCenterSnapshots([active.id, archived.id, unknown])

    expect(result[active.id]).toMatchObject({
      _id: active.id,
      code: active.code,
      name: active.name,
      type: 'physical',
      status: 'active',
      productivityMode: 'count_based',
      tagBindings: { runModeTagId: runModeTagId.toHexString() },
    })
    expect(result[archived.id]).toMatchObject({ _id: archived.id, status: 'archived' })
    expect(result[unknown]).toBeNull()
    expect(Object.keys(result).sort()).toEqual([active.id, archived.id, unknown].sort())
  })
})

describe('findActivePhysicalIds', () => {
  it('answers the ids of the physical work centers that are not archived', async () => {
    const a = await make({ type: 'physical' })
    const b = await make({ type: 'physical' })
    await make({ type: 'physical', status: 'archived' })
    await make({ type: 'virtual' })

    const ids = await findActivePhysicalIds()

    expect([...ids].sort()).toEqual([a.id, b.id].sort())
  })

  it('is served by an index on the type and status filter', async () => {
    await make({ type: 'physical' })
    await make({ type: 'virtual' })

    const plan = await WorkCenter.find(ACTIVE_PHYSICAL_FILTER).select('_id').explain('queryPlanner')

    const text = JSON.stringify(plan)
    expect(text).toContain('IXSCAN')
    expect(text).not.toContain('COLLSCAN')
  })
})
