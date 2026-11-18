import { defineConfig } from 'vitest/config';

// globals: cashscript/vitest registers its matchers on the global `expect`.
export default defineConfig({ test: { globals: true, testTimeout: 180_000 } });
