// Vitest's global setup: creates and migrates the test database and the
// clean plan-test template database, once before any test of this package runs.
import { Client } from "pg";
import { testDatabaseUrlFor } from "../src/localTestDatabase.ts";
import { preparePlanTemplateDatabase, prepareTestDatabase } from "../src/prepareTestDatabase.ts";

export default async function globalSetup() {
  const runId = `${Date.now()}_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
  process.env["ZEKE_PLAN_RUN_ID"] = runId;
  await prepareTestDatabase();
  await preparePlanTemplateDatabase();
  return async () => {
    const client = new Client({ connectionString: testDatabaseUrlFor("postgres") });
    await client.connect();
    try {
      const prefix = `zeke_plan_${runId}_`;
      const result = await client.query<{ datname: string }>(
        "select datname from pg_database where datname like $1",
        [`${prefix.replaceAll("_", "\\_")}%`],
      );
      for (const { datname } of result.rows) {
        await client.query(`drop database if exists "${datname}" with (force)`).catch(() => {});
      }
    } finally {
      await client.end();
    }
  };
}
