import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    /**
     * Use the Node.js environment so tests have access to:
     *   - crypto.subtle (Web Crypto API — available in Node 20+)
     *   - crypto.randomUUID()
     *   - Buffer (for Base64 assertions in token.test.ts)
     *
     * This matches the runtime API surface of Cloudflare Workers closely
     * enough for unit testing — both expose the WHATWG Web Crypto API.
     */
    environment: "node",

    /**
     * Glob pattern for test files.
     */
    include: ["test/**/*.test.ts"],

    /**
     * Coverage via V8 (fast, no instrumentation).
     * Run with: npm run test:coverage
     */
    coverage: {
      provider:   "v8",
      include:    ["src/**/*.ts"],
      exclude:    ["src/types.ts"],
      reporter:   ["text", "lcov"],
      reportsDirectory: "./coverage",
    },

    /**
     * Increase timeout for crypto operations (importKey can be slow cold).
     */
    testTimeout: 10_000,
  },
});
