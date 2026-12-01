/**
 * The time a write can change figures over, before and after it: the earliest start to the latest
 * end of the spans given, `to: null` when one of them is still open. Events carry it so that a
 * consumer keeping figures of closed periods drops what overlaps (CLAUDE.md routing-key rule: the
 * writer knows the old and new values, a consumer must not fetch the previous state).
 */
export type Affected = { from: string; to: string | null }

export function affectedOf(...spans: Array<{ from: Date; to: Date | null }>): Affected {
  const from = new Date(Math.min(...spans.map(s => s.from.getTime())))
  const open = spans.some(s => s.to === null)
  const to = open ? null : new Date(Math.max(...spans.map(s => (s.to as Date).getTime())))
  return { from: from.toISOString(), to: to?.toISOString() ?? null }
}
