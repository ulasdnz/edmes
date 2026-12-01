import { stat } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { hashPassword, maxHashesInFlight, verifyPassword } from './password.js'

// Encoded by argon2's reference implementation (the argon2 command of phc-winner-argon2, Alpine's
// argon2 package), for example: printf %s password | argon2 somesalt -id -t 2 -k 19456 -p 1 -l 32 -e
const REFERENCE = [
  {
    password: 'password',
    encoded:
      '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$PL01amPyeUuxG7H0vIr5X+qHkZvWnHmGBGXFYvh8z2E',
  },
  {
    password: 'Burst-Operator-2026',
    encoded:
      '$argon2id$v=19$m=4096,t=3,p=2$YS1zaXh0ZWVuLWItc2FsdA$ZZTTp3CzNWFzXM4zWv0tMSTDSl6KGYur',
  },
  {
    password: 'şifre-Ğüç-2026',
    encoded:
      '$argon2id$v=19$m=19456,t=2,p=1$dHV6bHUtdHV6LTEyMzQ1Ng$oabzbo3Nh4/cMAP8J+9Wz59Ll8gLzw5xBMlN/I7U3tk',
  },
]
const [PASSWORD_HASH] = REFERENCE

describe('verifyPassword', () => {
  it.each(REFERENCE)('accepts $password against the reference hash', async ({
    password,
    encoded,
  }) => {
    expect(await verifyPassword(password, encoded)).toBe(true)
  })

  it.each(REFERENCE)('rejects another password against the hash of $password', async ({
    encoded,
  }) => {
    expect(await verifyPassword('Password', encoded)).toBe(false)
  })

  it.each([
    ['the hash', PASSWORD_HASH.encoded.replace('$PL01', '$PL02')],
    // "somesalt" becomes "sonesalt"
    ['the salt', PASSWORD_HASH.encoded.replace('$c29tZXNhbHQ$', '$c29uZXNhbHQ$')],
    ['the passes', PASSWORD_HASH.encoded.replace(',t=2,', ',t=3,')],
    ['the memory', PASSWORD_HASH.encoded.replace('m=19456', 'm=19457')],
    ['the variant', PASSWORD_HASH.encoded.replace('$argon2id$', '$argon2i$')],
  ])('rejects the right password once %s is changed', async (_part, tampered) => {
    expect(await verifyPassword(PASSWORD_HASH.password, tampered)).toBe(false)
  })

  it.each([
    ['a bcrypt hash', '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'],
    ['an empty string', ''],
    ['the password itself', 'password'],
    ['a hash cut short', PASSWORD_HASH.encoded.slice(0, -10)],
  ])('rejects %s as a stored hash', async (_kind, stored) => {
    expect(await verifyPassword('password', stored)).toBe(false)
  })
})

describe('hashPassword', () => {
  it('stores argon2id at OWASP’s minimum, 19 MiB, 2 passes, 1 lane, a 16-byte salt and a 32-byte hash', async () => {
    expect(await hashPassword('password')).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    )
  })

  it('stores a hash that verifies the password and no other', async () => {
    const stored = await hashPassword('Burst-Operator-2026')
    expect(await verifyPassword('Burst-Operator-2026', stored)).toBe(true)
    expect(await verifyPassword('Burst-Operator-2027', stored)).toBe(false)
  })

  it('salts every hash differently', async () => {
    const [first, second] = await Promise.all([hashPassword('password'), hashPassword('password')])
    expect(first).not.toBe(second)
  })

  it('leaves libuv’s threadpool free for other work while many hashes wait', async () => {
    let hashed = 0
    const hashes = Array.from({ length: 40 }, () =>
      hashPassword('password').then(() => {
        hashed++
      }),
    )
    // express.static's fs.stat on every GET, compression's zlib and dns.lookup run on the same
    // pool, which works in order: queued behind 40 hashes, this would wait for nearly all of them
    await stat('.')
    const hashedBeforeStat = hashed
    await Promise.all(hashes)
    expect(hashedBeforeStat).toBeLessThanOrEqual(10)
  })
})

describe('maxHashesInFlight', () => {
  it.each([
    // docker-compose.yml's 0.5 CPU: libuv reads cpu.max and reports 1
    { cpus: 1, threadpool: 4, max: 1 },
    { cpus: 2, threadpool: 4, max: 2 },
    // More CPU than the pool: one pool thread stays free for fs, zlib and dns.lookup
    { cpus: 14, threadpool: 4, max: 3 },
    { cpus: 8, threadpool: 16, max: 8 },
    { cpus: 4, threadpool: 1, max: 1 },
  ])('allows $max with $cpus CPUs and $threadpool threadpool threads', ({
    cpus,
    threadpool,
    max,
  }) => {
    expect(maxHashesInFlight(cpus, threadpool)).toBe(max)
  })
})
