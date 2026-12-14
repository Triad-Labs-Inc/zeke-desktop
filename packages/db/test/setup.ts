import { afterAll } from "vitest";
import { closeSharedLocalDatabase } from "./testDatabase.ts";

afterAll(async () => {
  await closeSharedLocalDatabase();
});
