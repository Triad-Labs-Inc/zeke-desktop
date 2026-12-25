import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

/**
 * Everything the tests and the tool make goes in one folder, removed at the
 * end. Not in TMPDIR: the tests run programs from it, and a memory disk such
 * as /dev/shm may not allow that.
 */
export default () => {
  const parent = path.resolve(import.meta.dirname, "../node_modules/.cache");
  mkdirSync(parent, { recursive: true });
  const folder = mkdtempSync(path.join(parent, "tests-"));
  process.env["TMPDIR"] = folder;
  // The person's own git settings, such as signing, stay out of it.
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  return () => rmSync(folder, { recursive: true, force: true });
};
