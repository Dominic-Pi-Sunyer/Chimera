import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20_000,
    // the perception/A* speed checks are wall-clock: keep the CPU-heavy combat sims from running beside them
    fileParallelism: false,
  },
})
