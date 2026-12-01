export interface AuthMiddlewareConfig {
  jwtSecret: string
  /**
   * Internal URL to User service. Defaults to http://localhost:3000
   * Used as fallback when Redis cache misses.
   */
  userServiceInternalUrl: string

  /** Shared service-to-service token sent to the User service's /internal routes. */
  internalApiToken: string

  /** How long to wait for the User service before answering 503. Defaults to 3000 ms. */
  userServiceTimeoutMs?: number

  /**
   * Cache wrapper to be injected by the consuming service: @mes/cache's cacheWrapVersioned on the
   * shared client. The auth context changes in user-service while other services load it, so the
   * cache must refuse a context loaded before an invalidation (cacheInvalidate), which a plain
   * cache-aside wrapper does not.
   */
  cacheWrapVersioned: <T>(key: string, ttlSeconds: number, fetcher: () => Promise<T>) => Promise<T>
}

let _config: AuthMiddlewareConfig | null = null

export const configureAuth = (cfg: AuthMiddlewareConfig) => {
  _config = cfg
}

export const getAuthConfig = (): AuthMiddlewareConfig => {
  if (!_config) {
    throw new Error(
      '[@mes/auth] Auth middleware used before initialization. Call configureAuth() first.',
    )
  }
  return _config
}
