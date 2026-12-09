import { defineConfig } from "vitest/config";

// The tests import only plain TypeScript (`src/lib`, `src/state`), never
// React Native, so they run on Node. The test files of a worker share one
// module graph (`isolate: false`): no test here mocks a module or stubs a
// global.
export default defineConfig({ test: { isolate: false, include: ["test/**/*.test.ts"] } });
