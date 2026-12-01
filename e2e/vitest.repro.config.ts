import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/repro/**/*.repro.test.ts'],
    globalSetup: ['src/global-setup.ts'],
    provide: process.env.REPRO_CONTAINERS
      ? { containerServices: ['user', 'work-center', 'production'] }
      : {},
    hookTimeout: 1_200_000,
    teardownTimeout: 60_000,
    fileParallelism: false,
  },
})
