# A login burst at shift change: password checks

**Load model (Ruling 41):** the measured plant's 400 operators, one a physical work center, log in at
once. [monitoring-baseline.md](monitoring-baseline.md#a-login-burst-at-shift-change) found that
user-service then stopped answering everything else; this page measures the cause, the methods compared,
and the fix.

## How it is measured

[`e2e/login-burst/login-burst.mjs`](../../e2e/login-burst/login-burst.mjs) builds user-service's image
from its Dockerfile and runs it under its docker-compose.yml limits (0.5 CPU, 512 MB), with MongoDB and
Redis from docker-compose.yml, and seeds 400 operators through the public API. A container on the same
network ([`burst-driver.mjs`](../../e2e/login-burst/burst-driver.mjs)) then sends the 400 logins at once,
each on a connection of its own as 400 terminals do, while two probes run back to back: performance's
names call for the 400 ids (`POST /internal/v1/users/names:batch` with `accept-encoding: gzip, deflate`,
as undici's fetch sends it, on one keep-alive connection) and `/health/live` (a new connection each
time). [`loop-monitor.mjs`](../../e2e/login-burst/loop-monitor.mjs) is preloaded into the service with
`NODE_OPTIONS` and logs, every second, the main thread's longest event-loop hold, its CPU time and the
container's cgroup CPU and memory.

```sh
pnpm install
node e2e/login-burst/login-burst.mjs --label <name>   # results in e2e/logs/login-burst/<name>
node e2e/login-burst/summarize.mjs e2e/logs/login-burst
```

Machine: Intel Core Ultra 7 155U (14 threads), Docker Desktop on WSL2, **mains power for every comparison
run**; the confirming run on this change's build ran on battery (below). Each run records
`Win32_Battery` at its start and before and after the burst. Its speed drifts with load and heat: the
same variant's CPU for the burst differed up to threefold between rounds, so variants compare within a
round, and the per-check CPU cost comes from an interleaved benchmark. Runs took the shared measurement
lock, so no other measurement or gate ran beside them.

## Before and after

| Measure | Before: bcryptjs on the event loop | After: argon2id, one hash at a time |
|---|---|---|
| The burst clears | 52.1 s | 100.6 s on battery (64.9 and 68.0 s on mains, below) |
| Names call before the burst (median / max) | 12 ms / 87 ms | 9 ms / 191 ms |
| Names call during the burst: first / peak / last | 196 ms / **51.7 s** (sent at 0.2 s) / 282 ms | 238 ms / **1.15 s** (sent at 0.2 s) / 120 ms |
| Names call during the burst, median | 282 ms | 81 ms, over 1,749 calls |
| `/health/live` during the burst, peak | **30.8 s** (sent at 0.2 s), then 8.4, 8.0 and 4.5 s | **1.22 s** (sent at 0.4 s); median 6 ms over 3,564 calls |
| Longest event-loop hold | 3.0 s, and 1.5 to 3 s every second for the whole burst | 0.53 s |
| CPU (cgroup) / memory peak | 26.4 s / 184 MB | 50.7 s / 122 MB |
| Logins answered 200 | 400 / 400 | 400 / 400 |

Before: run `bcryptjs-r1` of the comparison (2026-12-01 10:04 UTC). After: run `final-argon2` on this
change's build (2026-12-01 13:44 UTC, commit f692653). The full outputs of both are in [login-burst/](login-burst/), and every comparison run's
`results.json` in [login-burst/compare/](login-burst/compare/).

**The after run was on battery.** The laptop was on mains when the run took the lock and went on
battery while the image built: `Win32_Battery` read 1 before and after the burst. Battery roughly
halves this machine's speed, so the burst took twice the CPU time and twice as long as the same method
on mains (64.9 and 68.0 s). The names call's peak, 1.15 s, lies between the two mains runs' 1.0 and
1.3 s.

**Why bcryptjs held the service.** bcryptjs computes a check in chunks of up to 100 ms and schedules the
next with `setImmediate`. Every pass of the event loop runs one chunk of every check in flight, so each
pass took 1.5 to 3 s for the whole 52 s burst. No single hold reached 32 s, but a request needs about
ten passes (its body, express.static's `fs.stat`, the MongoDB round trip, gzip), so the names call sent
with the burst waited until the burst was over.

**Why native hashing alone does not help.** Native bcrypt, `@node-rs/bcrypt` and Node's `crypto.argon2`
hash on libuv's threadpool (4 threads). The same pool runs `fs.stat` for every GET, since
`express.static('public')` comes before every route, `compression`'s zlib for every answer over 1 KB,
and `dns.lookup`. It works in order, so with 400 checks queued a GET or a gzipped answer waits behind
all of them: the event loop held at most 1.6 to 2.5 s, yet the names call waited up to 44 s.

## The methods compared

The same burst on each method (base 40500f1, the monitoring branch with `names:batch`). Round 1 ran on
2026-11-30 13:00–14:16 UTC (bcryptjs and the worker again on 2026-12-01 10:00–10:18), round 2 on
2026-12-01 10:19–11:15, when the machine was markedly slower.

| Method | Round | Burst clears | Names call: first / peak / last | Names median | `/health/live` peak | Longest hold | CPU | Memory |
|---|---|---|---|---|---|---|---|---|
| bcryptjs (today) | 1 | 52.1 s | 196 ms / 51.7 s / 282 ms | 282 ms | 30.8 s | 3.0 s | 26.4 s | 184 MB |
| bcrypt 6.0.0 (native), no limit | 1 | 44.9 s | 305 ms / 44.3 s / 99 ms | 104 ms | 24.1 s | 2.5 s | 22.5 s | 96 MB |
| @node-rs/bcrypt 2.0.0, no limit | 1 | 42.9 s | 258 ms / 22.9 s / 292 ms | 19.5 s | 42.1 s | 2.0 s | 21.5 s | 96 MB |
| crypto.argon2, no limit | 1 | 42.5 s | 189 ms / 41.9 s / 102 ms | 189 ms | 21.6 s | 1.6 s | 21.6 s | 167 MB |
| bcryptjs in one worker thread | 1 / 2 | 140.0 / 227.7 s | peak 3.1 / 3.5 s | 10 / 85 ms | 3.0 / 9.7 s | 2.0 / 2.7 s | 70.3 / 113.9 s | 120 / 108 MB |
| bcrypt (native), one at a time | 1 / 2 | 76.3 / 221.5 s | peak 0.8 / 4.8 s | 7 / 91 ms | 2.5 / 6.3 s | 0.5 / 2.2 s | 38.5 / 110.7 s | 102 / 115 MB |
| @node-rs/bcrypt, one at a time | 1 | 86.7 s | peak 1.8 s | 8 ms | 1.5 s | 1.2 s | 43.5 s | 110 MB |
| @node-rs/bcrypt, two at a time | 1 / 2 | 95.2 / 57.2 s | peak 5.7 / 1.2 s | 95 / 91 ms | 3.4 / 5.5 s | 1.7 / 0.5 s | 47.9 / 29.0 s | 107 / 106 MB |
| **crypto.argon2, one at a time** | 1 / 2 | **64.9 / 68.0 s** | **peak 1.0 / 1.3 s** | **8 / 9 ms** | **2.3 / 3.7 s** | **0.5 / 0.2 s** | 32.5 / 34.2 s | 120 / 124 MB |

CPU of one check, one at a time in the service's image, round robin over the candidates (two runs of
15 rounds):

| Check | CPU |
|---|---|
| bcryptjs, cost 10 | 58–62 ms |
| bcrypt (native), cost 10 | 43 ms |
| @node-rs/bcrypt, cost 10 | 42 ms |
| scrypt N=2^17, r=8, p=1 (128 MiB) | 267–278 ms |
| scrypt N=2^14, r=8, p=5 (16 MiB) | 135–138 ms |
| **argon2id 19 MiB, t=2, p=1** | **31 ms** |
| argon2id 7 MiB, t=5, p=1 | 22 ms |

- **Without a limit** every native method froze the rest of user-service as bcryptjs did, through the
  threadpool instead of the event loop.
- **scrypt** at OWASP's settings costs 4 to 9 times argon2id's CPU a check; it was not run as a burst.
- **A worker thread** keeps the service answering but runs bcryptjs's slow checks one after another,
  so the last operator waited 2 to 4 minutes.
- **argon2id one at a time** cleared the burst fastest of the methods that keep the service answering,
  the same in both rounds. It is OWASP's first recommendation, ships with Node (no dependency, no native
  addon), and replaces bcryptjs.

## The change

[`user/src/lib/password.ts`](../../user/src/lib/password.ts) hashes with argon2id at OWASP's minimum
(19 MiB, 2 passes, 1 lane, a 16-byte salt and a 32-byte hash) and stores the PHC string the reference
implementation writes. At most one hash per CPU the container may use runs at a time
(`os.availableParallelism()`, which libuv reads from cgroup's `cpu.max`: 1 at 0.5 CPU), and never more
than the pool's size less one, so a pool thread always stays free. Every place that hashes or checks a
password uses it: login, register, admin create and password reset, the system-admin bootstrap and the
seeder. Stored bcrypt hashes are not read: nothing is released, so a dev database's system admin and
seeded users must be created again.

Tests: [`password.test.ts`](../../user/src/lib/password.test.ts) checks hashes the reference `argon2`
command made, tampered hashes, and that 40 hashes leave the threadpool free (with no limit, 37 of the
40 finished before an `fs.stat` got a thread); [`login-burst.test.ts`](../../user/src/modules/user/__tests__/login-burst.test.ts)
sends 50 logins over HTTP and fails when `/health/live` stops answering between the first and the last
(checks on the event loop let 2 to 4 through; it needs 10).

## performance's user deadline

Twice the slowest names call during the burst sizes it. The slowest of the three runs of this method is
1.3 s (round 2, mains), so about 2.6 s, well under the 11,000 ms user deadline in
`performance/src/lib/internal-api/deadlines.ts`, which holds the screens' own load (5,214 ms). The
login burst needs no change to it.
