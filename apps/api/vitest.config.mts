import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    fileParallelism: false, // tous les fichiers partagent la même base de test
    testTimeout: 20000,
    hookTimeout: 30000,
  },
});
