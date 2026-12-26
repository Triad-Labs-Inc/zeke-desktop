import { defineConfig } from "vitest/config";

// Each file imports its modules afresh: the jsdom file sets DOM globals that
// the plain Node files must not see (they prove the schema needs no DOM).
export default defineConfig({ test: { environment: "node", maxWorkers: 2 } });
