import { inject } from 'vitest'
import type { ServiceName } from '../global-setup.js'

// A service directly, or the gateway in front of them all
export type Target = ServiceName | 'gateway'

const baseUrl = (target: Target) =>
  target === 'gateway' ? inject('gateway') : inject('urls')[target]

export class Api {
  constructor(private readonly headers: Record<string, string> = {}) {}

  static internal() {
    return new Api({ 'x-internal-token': inject('internalToken') })
  }

  // The same caller with more headers, such as the trace id a service logs the request under
  with(headers: Record<string, string>) {
    return new Api({ ...this.headers, ...headers })
  }

  async request<T>(service: Target, method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${baseUrl(service)}${path}`, {
      method,
      headers: {
        ...this.headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = (await res.json().catch(() => null)) as { data?: T; error?: unknown } | null
    if (!res.ok) {
      const detail = JSON.stringify(payload?.error ?? payload)
      throw new Error(`${method} ${service} ${path} answered ${res.status}: ${detail}`)
    }
    return payload?.data as T
  }

  get<T>(service: Target, path: string) {
    return this.request<T>(service, 'GET', path)
  }

  post<T>(service: Target, path: string, body: unknown) {
    return this.request<T>(service, 'POST', path, body)
  }

  patch<T>(service: Target, path: string, body: unknown) {
    return this.request<T>(service, 'PATCH', path, body)
  }
}

export async function loginAsAdmin() {
  const { email, password } = inject('admin')
  const session = await new Api().post<{ token: string; user: { _id: string } }>(
    'user',
    '/api/v1/auth/login',
    { email, password },
  )
  return { api: new Api({ authorization: `Bearer ${session.token}` }), userId: session.user._id }
}

// Polls until the value satisfies the check; for state another service builds asynchronously, or
// a cached answer that changes when its lifetime ends.
export async function eventually<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs
  let last: T
  do {
    last = await read()
    if (check(last)) return last
    await new Promise(r => setTimeout(r, 200))
  } while (Date.now() < deadline)
  throw new Error(
    `condition not met within ${timeoutMs / 1000}s, last value: ${JSON.stringify(last)}`,
  )
}
