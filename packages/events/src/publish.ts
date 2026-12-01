import { randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'

const DEFAULT_MAX_LEN = 10000

// Every entry this process publishes carries it, so a consumer can follow each publisher's sequence
const PUBLISHER = randomUUID()

// The last sequence number given on each stream. It grows before XADD, so an XADD that fails leaves
// a hole the consumer sees.
const sequences = new Map<string, number>()

/**
 * Publish an event to a Redis Stream.
 *
 * Besides `type`, `data` and `timestamp`, the entry carries `publisher` (an id drawn once per
 * process) and `seq` (1, 2, 3 … per stream in this process). The process's entries go through the
 * one connection in call order, so they reach the stream in `seq` order, and a consumer that sees a
 * `seq` skip knows an entry was lost (see StreamGap).
 *
 * @param redis  - Redis client (must NOT have a keyPrefix).
 * @param stream - Stream name, e.g. 'events.user'.
 * @param type   - Event type, e.g. 'user.created'.
 * @param data   - Arbitrary payload. Serialised as JSON.
 * @param maxLen - Approximate max stream length for trimming. Default 10 000.
 * @returns The message ID assigned by Redis.
 */
export async function publishEvent(
  redis: Redis,
  stream: string,
  type: string,
  data: Record<string, unknown>,
  maxLen = DEFAULT_MAX_LEN,
): Promise<string | null> {
  const seq = (sequences.get(stream) ?? 0) + 1
  sequences.set(stream, seq)
  return redis.xadd(
    stream,
    'MAXLEN',
    '~',
    String(maxLen),
    '*',
    'type',
    type,
    'data',
    JSON.stringify(data),
    'timestamp',
    new Date().toISOString(),
    'publisher',
    PUBLISHER,
    'seq',
    String(seq),
  )
}
