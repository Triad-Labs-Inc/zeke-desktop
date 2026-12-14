// Vitest's global setup: creates and migrates the test database and the
// clean plan-test template database, once before any test of this package runs.
import { preparePlanTemplateDatabase, prepareTestDatabase } from "../src/prepareTestDatabase.ts";

export default async function globalSetup() {
  await prepareTestDatabase();
  await preparePlanTemplateDatabase();
}
