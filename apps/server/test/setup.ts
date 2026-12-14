import { afterAll } from "vitest";
import { closeSharedTestPools } from "./testBetterAuth.ts";

afterAll(async () => {
  await closeSharedTestPools();
});
