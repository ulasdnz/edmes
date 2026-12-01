import {
  chunked,
  requestWorkCenter,
  WORK_CENTER_BATCH_LIMIT,
} from './work-center-request.client.js'

export interface ActiveOperator {
  operatorId: string
  checkedInAt: Date
}

interface RawActiveOperator {
  operatorId: string
  checkedInAt: string
}

/**
 * The open check-ins of many work centers, newest first, not cached. Ids beyond 200 go in further
 * calls sent in parallel; one failed call fails the whole one.
 */
export async function getActiveOperators(ids: string[]): Promise<Record<string, ActiveOperator[]>> {
  const answers = await Promise.all(
    chunked([...new Set(ids)], WORK_CENTER_BATCH_LIMIT).map(chunk =>
      requestWorkCenter<Record<string, RawActiveOperator[]>>(
        '/internal/v1/operators/active:batch',
        { method: 'POST', body: JSON.stringify({ workCenterIds: chunk }) },
      ),
    ),
  )

  const merged: Record<string, ActiveOperator[]> = {}
  for (const answer of answers) {
    for (const [id, operators] of Object.entries(answer)) {
      merged[id] = operators.map(o => ({
        operatorId: o.operatorId,
        checkedInAt: new Date(o.checkedInAt),
      }))
    }
  }
  return merged
}
