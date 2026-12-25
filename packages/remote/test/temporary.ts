import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Everything the tests and the tool make goes in one folder, removed at the end. */
export default () => {
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-remote-tests-"));
  process.env["TMPDIR"] = folder;
  // The person's own git settings, such as signing, stay out of it.
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  return () => rmSync(folder, { recursive: true, force: true });
};
