import { defineConfig } from 'vitest/config'

// The monitoring requests at once (concurrent.measure.test.ts), on the measurement harness of
// vitest.measure.config.ts, with what only this file needs: the services performance calls log
// every request they answer, which gives each call's time inside the callee and the batch calls
// production holds at once, and performance runs with --trace-gc, which gives its heap after each
// full garbage collection. The file that sets spec section 8's budgets
// keeps running without either. docs/performance/monitoring-baseline.md says how to run it.
export default defineConfig({
  test: {
    include: ['src/monitoring/concurrent.measure.test.ts'],
    globalSetup: ['src/global-setup.ts'],
    provide: {
      containerServices: ['user', 'work-center', 'production', 'telemetry', 'performance'],
      httpLogServices: ['production', 'telemetry', 'work-center', 'user'],
      traceGcServices: ['performance'],
    },
    testTimeout: 60_000,
    // Building the service images can take minutes without Docker's cache
    hookTimeout: 1_200_000,
    // Teardown lets the services shut down gracefully (up to 10s each) before the containers stop
    teardownTimeout: 60_000,
    fileParallelism: false,
  },
})
