import WorkCenter from '../work-center/work-center.model.js'

export const ACTIVE_PHYSICAL_FILTER = { type: 'physical', status: 'active' } as const

const SNAPSHOT_FIELDS = 'code name type productivityMode status tagBindings metricComposition'

export type WorkCenterSnapshotWire = Record<string, unknown>

export async function findWorkCenterSnapshots(
  ids: string[],
): Promise<Record<string, WorkCenterSnapshotWire | null>> {
  const docs = await WorkCenter.find({ _id: { $in: ids } })
    .select(SNAPSHOT_FIELDS)
    .lean()

  const result: Record<string, WorkCenterSnapshotWire | null> = Object.fromEntries(
    ids.map(id => [id, null]),
  )
  for (const doc of docs) {
    // JSON turns ObjectIds into hex strings and Dates into ISO strings, as the single-snapshot route does
    result[String(doc._id)] = JSON.parse(JSON.stringify(doc)) as WorkCenterSnapshotWire
  }
  return result
}

export async function findActivePhysicalIds(): Promise<string[]> {
  const docs = await WorkCenter.find(ACTIVE_PHYSICAL_FILTER).select('_id').lean()
  return docs.map(doc => String(doc._id))
}
