import { OperatorCheckIn } from '../operators/operators.model.js'

export interface ActiveOperatorWire {
  operatorId: string
  checkedInAt: string
}

export async function findActiveOperators(
  workCenterIds: string[],
): Promise<Record<string, ActiveOperatorWire[]>> {
  const checkIns = await OperatorCheckIn.find({
    workCenterId: { $in: workCenterIds },
    checkedOutAt: null,
  })
    .select('workCenterId operatorId checkedInAt')
    .sort({ checkedInAt: -1 })
    .lean()

  const result: Record<string, ActiveOperatorWire[]> = Object.fromEntries(
    workCenterIds.map(id => [id, []]),
  )
  for (const checkIn of checkIns) {
    result[String(checkIn.workCenterId)]?.push({
      operatorId: String(checkIn.operatorId),
      checkedInAt: checkIn.checkedInAt.toISOString(),
    })
  }
  return result
}
