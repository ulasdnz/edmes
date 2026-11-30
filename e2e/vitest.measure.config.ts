import { configDefaults, defineConfig } from 'vitest/config'

// What the monitoring requests cost, measured on the e2e harness: the Before baseline and the
// monitoring API's durations, Overview and Redis memory. It takes far longer than the functional
// suite, so CI does not run it; docs/performance/monitoring-baseline.md says how to.
// The services the measured requests reach run as containers built from their Dockerfiles, under
// their docker-compose.yml limits, as they run in a plant. The requests at once have a config of
// their own (vitest.concurrent.config.ts), which logs more than these runs should.
export default defineConfig({
  test: {
    include: ['src/**/*.measure.test.ts'],
    exclude: [...configDefaults.exclude, 'src/monitoring/concurrent.measure.test.ts'],
    globalSetup: ['src/global-setup.ts'],
    provide: {
      containerServices: ['user', 'work-center', 'production', 'telemetry', 'performance'],
    },
    testTimeout: 60_000,
    // Building the service images can take minutes without Docker's cache
    hookTimeout: 1_200_000,
    // Teardown lets the services shut down gracefully (up to 10s each) before the containers stop
    teardownTimeout: 60_000,
    fileParallelism: false,
  },
})
