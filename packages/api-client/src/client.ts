import createFetchClient, { type Client, type Middleware } from 'openapi-fetch'
import createQueryClient, { type OpenapiQueryClient } from 'openapi-react-query'
import { apiErrorFromResponse, isAbortError, toApiError } from './api-error'
import type { paths } from './paths'
import { endpointTimeoutMs } from './timeouts'

export interface ApiClientOptions {
  baseUrl?: string
  getToken: () => string | null
  getLocale: () => string
  onUnauthorized: () => void
  // For endpoints with no timeout of their own (timeouts.ts)
  timeoutMs?: number
}

export interface ApiClient {
  fetchClient: Client<paths>
  $api: OpenapiQueryClient<paths>
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const { baseUrl = '/api/v1', getToken, getLocale, onUnauthorized, timeoutMs = 15000 } = options

  const sentWith = new Map<string, string | null>()

  const middleware: Middleware = {
    onRequest({ request, id, schemaPath, params }) {
      const token = getToken()
      sentWith.set(id, token)
      if (token) request.headers.set('Authorization', `Bearer ${token}`)
      request.headers.set('Accept-Language', getLocale())
      const deadline = AbortSignal.timeout(endpointTimeoutMs(schemaPath, params.query) ?? timeoutMs)
      return new Request(request, { signal: AbortSignal.any([request.signal, deadline]) })
    },
    async onResponse({ response, id }) {
      const token = sentWith.get(id)
      sentWith.delete(id)
      if (response.ok) return undefined
      const error = await apiErrorFromResponse(response)
      if (
        error.status === 401 &&
        error.code === 'auth.unauthenticated' &&
        token !== null &&
        token === getToken()
      ) {
        onUnauthorized()
      }
      throw error
    },
    onError({ error, id }) {
      sentWith.delete(id)
      if (isAbortError(error)) return undefined
      return toApiError(error)
    },
  }

  // The global fetch of the time of the call, not of the time the client was made
  const fetchClient = createFetchClient<paths>({ baseUrl, fetch: request => fetch(request) })
  fetchClient.use(middleware)

  return { fetchClient, $api: createQueryClient(fetchClient) }
}
