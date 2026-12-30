import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverSrcDir = fileURLToPath(new URL("../src", import.meta.url));
const serverEntry = path.join(serverSrcDir, "Server.ts");

const staticModulePattern = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']\s*;/gm;

/**
 * Returns every static runtime module specifier imported or re-exported by
 * `filePath`. `stripTypeScriptTypes` erases `import type` and type-only named
 * imports/exports, while dynamic `import(...)` does not match top-level static
 * statements.
 */
const runtimeSpecifiersOf = (filePath: string): ReadonlyArray<string> => {
  const stripped = stripTypeScriptTypes(readFileSync(filePath, "utf8"));
  const specifiers: Array<string> = [];
  for (const match of stripped.matchAll(staticModulePattern)) {
    const specifier = match[1];
    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
  }
  return specifiers;
};

const walkStartupGraph = (entry: string) => {
  const visitedFiles = new Set<string>();
  const externalImports = new Map<string, Array<string>>();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visitedFiles.has(current)) {
      continue;
    }
    visitedFiles.add(current);
    for (const specifier of runtimeSpecifiersOf(current)) {
      if (specifier.startsWith(".")) {
        const resolved = path.resolve(path.dirname(current), specifier);
        if (existsSync(resolved)) {
          queue.push(resolved);
        }
        continue;
      }
      const list = externalImports.get(specifier) ?? [];
      list.push(path.relative(serverSrcDir, current));
      externalImports.set(specifier, list);
    }
  }
  return {
    internalFiles: new Set([...visitedFiles].map((file) => path.relative(serverSrcDir, file))),
    externalImports,
  };
};

describe("Worker static startup graph", () => {
  it("never statically imports heavy DB, auth, editor, or runtime modules from Server.ts", () => {
    const { internalFiles, externalImports } = walkStartupGraph(serverEntry);

    // Sanity check: the walker actually traverses Server.ts and its binding modules.
    expect(internalFiles.has("Server.ts")).toBe(true);
    expect(internalFiles.has("serverDatabase.ts")).toBe(true);
    expect(internalFiles.has("docs/DocRoom.ts")).toBe(true);
    expect(internalFiles.has("live/Room.ts")).toBe(true);

    const forbiddenExact = [
      "@zeke/shared",
      "@zeke/shared/Server",
      "@zeke/db",
      "@zeke/db/localDatabase",
    ];
    for (const pkg of forbiddenExact) {
      const matched = [...externalImports.entries()].filter(([specifier]) => specifier === pkg);
      expect(matched, `Server.ts statically reached ${pkg}`).toEqual([]);
    }

    const forbiddenPrefixes = [
      "@zeke/db/",
      "@zeke/doc-format",
      "yjs",
      "better-auth",
      "drizzle-orm",
      "@tiptap/",
    ];
    for (const prefix of forbiddenPrefixes) {
      const matched = [...externalImports.entries()].filter(
        ([specifier]) =>
          specifier === prefix ||
          (prefix.endsWith("/")
            ? specifier.startsWith(prefix)
            : specifier.startsWith(`${prefix}/`)),
      );
      expect(matched, `Server.ts statically reached ${prefix}`).toEqual([]);
    }

    const forbiddenInternal = [
      "serverRuntime.ts",
      "handleRequest.ts",
      "betterAuth.ts",
      "productionDatabase.ts",
      "localDatabaseConnection.ts",
      "live/roomRuntime.ts",
      "docs/docRoomCore.ts",
      "docs/docRoomStorage.ts",
      "docs/docRoomProtocol.ts",
      "docs/docProjectionService.ts",
    ];
    for (const file of forbiddenInternal) {
      expect(
        internalFiles.has(file),
        `Server.ts statically reached ${file} instead of loading it lazily`,
      ).toBe(false);
    }
  });
});
