import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Compiled as the build compiles it: the React Compiler caches what a component computes, and a
  // test without it passes a component the build freezes
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), tailwindcss()],
  resolve: { dedupe: ['react', 'react-dom'] },
  // Bundled before the first test: a dependency found mid-run makes Vite reload the tests, which
  // then fail on a cold cache (CI).
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-dev-runtime',
      'vitest-browser-react',
      '@tanstack/react-form',
      '@tanstack/react-query',
      '@tanstack/react-router',
      '@tanstack/react-table',
      'echarts/core',
      'echarts/charts',
      'echarts/components',
      'echarts/renderers',
      'i18next',
      'lucide-react',
      'react-i18next',
      'sonner',
      'zod',
      '@mes/ui > @base-ui/react/button',
      '@mes/ui > @base-ui/react/dialog',
      '@mes/ui > @base-ui/react/input',
      '@mes/ui > @base-ui/react/menu',
      '@mes/ui > @base-ui/react/popover',
      '@mes/ui > class-variance-authority',
      '@mes/ui > cn',
      '@mes/frontend > @date-fns/tz',
      '@mes/frontend > socket.io-client',
      '@mes/frontend > zustand/vanilla',
      '@mes/api-client > openapi-fetch',
      '@mes/api-client > openapi-react-query',
    ],
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          environment: 'node',
          include: ['src/**/*.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'browser',
          include: ['src/**/*.browser.test.tsx'],
          setupFiles: ['./src/test/setup.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
})
