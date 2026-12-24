import { defineConfig } from "vitest/config";

// The test files of a worker share one module graph (`isolate: false`), so
// each file no longer imports its modules afresh. It holds because no test
// here mocks a module or stubs a global or an environment variable; see
// AGENTS.md's Commands.
export default defineConfig({ test: { isolate: false, maxWorkers: 2 } });
