// Vitest's global setup: creates and migrates the test database, once
// before any test of this package runs.
export { prepareTestDatabase as default } from "../src/prepareTestDatabase.ts";
