import { defineConfig } from "vitest/config";

// The test files of a worker share one module graph (`isolate: false`), so
// each file no longer imports Effect, Drizzle and the rest afresh: about a
// third of this package's test CPU. It holds because no test here mocks a
// module or stubs a global or an environment variable, and every spy is
// restored after its test; see AGENTS.md's Commands.
export default defineConfig({ test: { isolate: false } });
