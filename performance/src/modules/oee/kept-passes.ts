import { setTimeout as sleep } from 'node:timers/promises'
import { Types } from 'mongoose'
import { logger } from '../../lib/logger.js'
import { slicer } from '../../lib/slices.js'
import { retryDelayMs } from '../run-mode/run-mode.decisions.js'
import { KeptPass } from './kept-pass.model.js'
import type { PassRequest, PassResult } from './oee.compute.js'

type PassPart = keyof PassResult

// What a change can alter: production figures, OEE passes, or both
export type Reach = 'production' | 'full' | 'all'

// A drop: the kept passes of a work center (every one when null) that the reach takes in and whose
// period overlaps [from, to); a null end is open
export interface KeptDrop {
  workCenterId: string | null
  reach: Reach
  from: Date | null
  to: Date | null
}

export interface KeptWrite {
  key: string
  request: PassRequest
  result: PassResult
  // The counter or speed tag the pass read, null when it read none
  tagId: string | null
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

// The keys one find asks for. A pass key is about 130 bytes, so 5,000 keep a query near 0.7 MB, far
// below MongoDB's 16 MB command limit, which a 30-day chart over a plant of about 5,000 work centers
// would cross in one query (29 keys a work center). Tests shorten it.
export const keptReadLimits = { keysPerQuery: 5000 }

// False after a drop failed: a pass it should have deleted may still be there, so nothing is read or
// written until a drop of everything succeeds
let trusted = true
let recovering: Promise<void> | null = null

// Every drop is numbered. A load notes the number when it begins, and does not write a pass a later
// drop reaches: it may have read the data before the change that drop announces. A drop is kept
// while a load that began before it is still open.
let dropSeq = 0
const drops: Array<KeptDrop & { seq: number }> = []
const openLoads = new Map<number, number>()

// The latest kept `to` of each work center, and the work center of each tag a kept pass read: a
// sample of the tag at or before that `to` arrived late (spec 6.4). Complete because everything kept
// is dropped when the service starts.
const keptEnd = new Map<string, number>()
const keptTag = new Map<string, string>()

const reaches = (drop: KeptDrop, variant: PassRequest['variant']) =>
  drop.reach === 'all' || drop.reach === variant

const overlaps = (drop: KeptDrop, request: PassRequest) =>
  (drop.workCenterId === null || drop.workCenterId === request.workCenterId) &&
  reaches(drop, request.variant) &&
  (drop.to === null || request.from.getTime() < drop.to.getTime()) &&
  (drop.from === null || request.to.getTime() > drop.from.getTime())

function prune(): void {
  const oldest = openLoads.size > 0 ? Math.min(...openLoads.keys()) : dropSeq
  while (drops.length > 0 && (drops[0] as { seq: number }).seq <= oldest) drops.shift()
}

/** The drop number a load begins at; endKeptLoad(since) must follow, success or failure. */
export function beginKeptLoad(): number {
  openLoads.set(dropSeq, (openLoads.get(dropSeq) ?? 0) + 1)
  return dropSeq
}

export function endKeptLoad(since: number): void {
  const open = (openLoads.get(since) ?? 1) - 1
  if (open > 0) openLoads.set(since, open)
  else openLoads.delete(since)
  prune()
}

/** The asked parts of each kept key, with one query; nothing while the store is distrusted. */
export async function readKept(
  keys: string[],
  parts: PassPart[],
): Promise<Map<string, Partial<PassResult>>> {
  const found = new Map<string, Partial<PassResult>>()
  if (!trusted || keys.length === 0 || parts.length === 0) return found
  let docs: Array<{ key: string; parts: string }>
  try {
    const batches: string[][] = []
    for (let i = 0; i < keys.length; i += keptReadLimits.keysPerQuery) {
      batches.push(keys.slice(i, i + keptReadLimits.keysPerQuery))
    }
    docs = (
      await Promise.all(
        batches.map(batch =>
          KeptPass.find(
            { key: { $in: batch }, expiresAt: { $gt: new Date() } },
            { key: 1, parts: 1, _id: 0 },
          ).lean(),
        ),
      )
    ).flat()
  } catch (error) {
    logger.warn('Kept passes could not be read, computing without them', {
      event: 'oee.kept.read_failed',
      error: errorMessage(error),
    })
    return found
  }
  // A long range reads thousands: they are parsed in slices of the event loop, a pass at a time
  const slice = slicer()
  for (const doc of docs) {
    await slice()
    try {
      const all = JSON.parse(doc.parts) as PassResult
      found.set(doc.key, Object.fromEntries(parts.map(part => [part, all[part]])))
    } catch (error) {
      logger.warn('Kept pass unreadable, computing it again', {
        event: 'oee.kept.entry_unreadable',
        key: doc.key,
        error: errorMessage(error),
      })
    }
  }
  // A drop that failed meanwhile may have left one of them wrong
  return trusted ? found : new Map()
}

/**
 * Keeps the passes of a load that began at `since`, with one bulkWrite, until each request's
 * `keepUntil`. A pass a drop made since then reaches is not kept, nor is anything while the store is
 * distrusted; a drop that lands while the write is on its way deletes what it reaches once more.
 */
export async function writeKept(passes: KeptWrite[], since: number): Promise<void> {
  if (!trusted) return
  const reached = (p: KeptWrite) => drops.some(d => d.seq > since && overlaps(d, p.request))
  const fresh = passes.filter(p => p.request.keepUntil !== undefined && !reached(p))
  if (fresh.length === 0) return
  try {
    // Each pass serialised in slices of the event loop, as writeParts does
    const slice = slicer()
    const writes = []
    for (const { key, request, result, tagId } of fresh) {
      await slice()
      writes.push({
        updateOne: {
          filter: { key },
          update: {
            $set: {
              workCenterId: new Types.ObjectId(request.workCenterId),
              variant: request.variant,
              from: request.from,
              to: request.to,
              parts: JSON.stringify(result),
              tagIds: tagId ? [tagId] : [],
              expiresAt: request.keepUntil as Date,
            },
          },
          upsert: true,
        },
      })
    }
    await KeptPass.bulkWrite(writes, { ordered: false })
    const late = fresh.filter(reached).map(p => p.key)
    if (late.length > 0) await KeptPass.deleteMany({ key: { $in: late } })
    // The passes no range asks for any more: the store grows only with writes, so it is bounded
    await KeptPass.deleteMany({ expiresAt: { $lte: new Date() } })
  } catch (error) {
    logger.warn('Kept passes could not be written', {
      event: 'oee.kept.write_failed',
      passes: fresh.length,
      error: errorMessage(error),
    })
    return
  }
  for (const { request, tagId } of fresh) {
    if (reached({ request } as KeptWrite)) continue
    const end = request.to.getTime()
    keptEnd.set(request.workCenterId, Math.max(keptEnd.get(request.workCenterId) ?? end, end))
    if (tagId) keptTag.set(tagId, request.workCenterId)
  }
}

// After a drop open to the end, nothing of the work center is kept after its start
function lowerEnd(workCenterId: string | null, from: Date | null): void {
  for (const id of workCenterId === null ? [...keptEnd.keys()] : [workCenterId]) {
    const end = keptEnd.get(id)
    if (end === undefined) continue
    if (from === null) keptEnd.delete(id)
    else keptEnd.set(id, Math.min(end, from.getTime()))
  }
}

async function recover(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    // Never keeps the process alive: on shutdown the store is distrusted anyway
    await sleep(retryDelayMs(attempt), undefined, { ref: false })
    try {
      await KeptPass.deleteMany({})
      trusted = true
      recovering = null
      logger.info('Every kept pass dropped after a failed drop; they are read again', {
        event: 'oee.kept.trusted',
        attempts: attempt,
      })
      return
    } catch {
      // The next attempt waits longer
    }
  }
}

function distrust(error: unknown): void {
  if (trusted) {
    logger.warn('A kept pass could not be dropped; none is read until all are dropped', {
      event: 'oee.kept.distrusted',
      error: errorMessage(error),
    })
  }
  trusted = false
  keptEnd.clear()
  keptTag.clear()
  recovering ??= recover()
}

/** Deletes the kept passes the drop reaches; the next read that needs one computes it again. */
export async function dropKept(drop: KeptDrop): Promise<void> {
  drops.push({ ...drop, seq: ++dropSeq })
  if (drop.to === null) lowerEnd(drop.workCenterId, drop.from)
  if (trusted) {
    const filter: Record<string, unknown> = {}
    if (drop.workCenterId !== null) filter.workCenterId = new Types.ObjectId(drop.workCenterId)
    if (drop.reach !== 'all') filter.variant = drop.reach
    if (drop.to !== null) filter.from = { $lt: drop.to }
    if (drop.from !== null) filter.to = { $gt: drop.from }
    try {
      await KeptPass.deleteMany(filter)
    } catch (error) {
      distrust(error)
    }
  }
  prune()
}

/** Every kept pass, for a start, a gap in the events, or a change that reaches them all. */
export async function dropAllKept(reason: string): Promise<void> {
  logger.info('Dropping every kept pass', { event: 'oee.kept.dropped_all', reason })
  keptTag.clear()
  await dropKept({ workCenterId: null, reach: 'all', from: null, to: null })
}

/**
 * The drop a sample of the tag calls for: from just before it (a counter window `(from, to]` owns a
 * sample at its `to`) to the end, when a kept pass of the tag's work center ends at or after it.
 */
export function lateSampleDrop(tagId: string, occurredAt: Date): KeptDrop | null {
  const workCenterId = keptTag.get(tagId)
  if (workCenterId === undefined) return null
  const end = keptEnd.get(workCenterId)
  if (end === undefined || occurredAt.getTime() > end) return null
  return { workCenterId, reach: 'all', from: new Date(occurredAt.getTime() - 1), to: null }
}

export function workCenterOfKeptTag(tagId: string): string | undefined {
  return keptTag.get(tagId)
}

export const __test__ = { trusted: () => trusted }
