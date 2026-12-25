import { describe, expect, it } from "vitest";
import {
  isStudioEnvFileName,
  isStudioPrivateFilePath,
  listStudioPrivateFileNames,
  pickStudioPrivateFiles,
} from "../src/studioPrivateFiles.ts";

describe("Studio private files", () => {
  it("knows env files by name", () => {
    expect([".env", ".env.local", ".env.a.b"].every(isStudioEnvFileName)).toBe(true);
    expect([".envrc", "env", ".env.", "x.env"].some(isStudioEnvFileName)).toBe(false);
  });

  it("takes only paths that stay inside the repo and out of .git", () => {
    expect([".env", "apps/web/.env.local", "a b/[id]/.env"].every(isStudioPrivateFilePath)).toBe(
      true,
    );
    for (const path of [
      "",
      "/etc/passwd",
      "C:/x",
      "../.env",
      "a/../.env",
      "a//b",
      "./.env",
      ".git/config",
      "sub/.GIT/config",
      "a\0b",
      "a\\..\\b",
      "x".repeat(1_025),
      42,
    ]) {
      expect(isStudioPrivateFilePath(path)).toBe(false);
    }
  });

  it("puts the repo's choice before the setting, which adds env files only", () => {
    const files = [".env", ".env.new", "certs/key.pem"];
    const choice = { files: [".env"], skipped: [], addsNew: false };
    const pick = (
      source: "env_files" | "worktreeinclude",
      saved: typeof choice | null,
      always = true,
    ) => pickStudioPrivateFiles({ source, files, choice: saved, always });
    expect(pick("env_files", null).copied).toEqual([".env", ".env.new"]);
    expect(pick("env_files", null, false).copied).toEqual([]);
    expect(pick("env_files", choice).copied).toEqual([".env"]);
    expect(pick("env_files", { ...choice, addsNew: true }).copied).toEqual([".env", ".env.new"]);
    expect(pick("worktreeinclude", choice)).toEqual({
      copied: [".env"],
      needsApproval: [".env.new", "certs/key.pem"],
    });
  });

  it("lists names in plain words", () => {
    expect(listStudioPrivateFileNames([], 3)).toBe("");
    expect(listStudioPrivateFileNames(["a"], 3)).toBe("a");
    expect(listStudioPrivateFileNames(["a", "b", "c"], 3)).toBe("a, b and c");
    expect(listStudioPrivateFileNames(["a", "b", "c", "d", "e"], 3)).toBe("a, b, c and 2 more");
  });
});
