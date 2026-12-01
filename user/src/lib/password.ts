import { argon2, randomBytes, timingSafeEqual } from 'node:crypto'
import { availableParallelism } from 'node:os'

// argon2id at OWASP's minimum: 19 MiB, 2 passes, 1 lane, about 30 ms of CPU a hash. Stored in the
// PHC string format the reference implementation writes:
// $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>, both in base64 without padding
const PARAMETERS = { memory: 19456, passes: 2, parallelism: 1 }
const SALT_BYTES = 16
const HASH_BYTES = 32
const ENCODED = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/

// Node hashes argon2 on libuv's threadpool, which also runs express.static's fs.stat on every GET,
// compression's zlib and dns.lookup. A hash per CPU the container may use (libuv reads cgroup's
// cpu.max), never the whole pool: at docker-compose.yml's 0.5 CPU that is one at a time. Measured
// with 400 operators logging in at once (docs/performance/login-burst.md): one hash at a time kept
// the names call under 1.4 s; without a limit, hashes filled the pool and it waited up to 42 s.
export const maxHashesInFlight = (cpus: number, threadpoolSize: number): number =>
  Math.max(1, Math.min(cpus, threadpoolSize - 1))

const MAX_IN_FLIGHT = maxHashesInFlight(
  availableParallelism(),
  Number(process.env.UV_THREADPOOL_SIZE) || 4,
)
let inFlight = 0
const waiting: Array<() => void> = []

// The hashes beyond the limit wait here in the order they came
const derive = async (
  password: string,
  salt: Buffer,
  parameters: { memory: number; passes: number; parallelism: number },
  hashBytes: number,
): Promise<Buffer> => {
  if (inFlight < MAX_IN_FLIGHT) inFlight++
  else await new Promise<void>(resolve => waiting.push(resolve))
  try {
    return await new Promise<Buffer>((resolve, reject) =>
      argon2(
        'argon2id',
        { message: password, nonce: salt, tagLength: hashBytes, ...parameters },
        (error, hash) => (error ? reject(error) : resolve(hash)),
      ),
    )
  } finally {
    // The slot passes straight to the next waiting hash
    const next = waiting.shift()
    if (next) next()
    else inFlight--
  }
}

const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '')

export const hashPassword = async (password: string): Promise<string> => {
  const salt = randomBytes(SALT_BYTES)
  const hash = await derive(password, salt, PARAMETERS, HASH_BYTES)
  const { memory, passes, parallelism } = PARAMETERS
  return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${base64(salt)}$${base64(hash)}`
}

// False for a wrong password and for anything that is not an argon2id hash
export const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
  const encoded = ENCODED.exec(stored)
  if (!encoded) return false
  const [, memory, passes, parallelism, salt, hash] = encoded
  const expected = Buffer.from(hash, 'base64')
  const derived = await derive(
    password,
    Buffer.from(salt, 'base64'),
    { memory: Number(memory), passes: Number(passes), parallelism: Number(parallelism) },
    expected.length,
  )
  return timingSafeEqual(derived, expected)
}
