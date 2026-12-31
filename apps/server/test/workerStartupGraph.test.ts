import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const serverSrcDir = path.join(repoRoot, "apps/server/src");
const serverEntry = path.join(serverSrcDir, "Server.ts");

/**
 * Matches top-level static ESM `import` / `export ... from` statements without
 * crossing `;` statement boundaries:
 * - side-effect imports: `import "pkg";`
 * - value imports/re-exports: `import ... from "pkg";`, `export ... from "pkg";`
 * - optional import attributes: `... with { type: "json" };`
 */
const staticModulePattern =
  /^\s*(?:import\s+["']([^"']+)["']|(?:import|export)\s+[^;"']*\s+from\s+["']([^"']+)["'])(?:\s+(?:with|assert)\s*\{[^}]*\})?\s*;?/gm;

/**
 * Returns every static runtime module specifier imported or re-exported by
 * `source`. `stripTypeScriptTypes` erases `import type` and type-only named
 * imports/exports, while dynamic `import(...)` never matches static statements.
 */
const runtimeSpecifiersInSource = (source: string): ReadonlyArray<string> => {
  const stripped = stripTypeScriptTypes(source, { mode: "transform" });
  const specifiers: Array<string> = [];
  for (const match of stripped.matchAll(staticModulePattern)) {
    const specifier = match[1] ?? match[2];
    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
  }
  return specifiers;
};

const loadWorkspaceExports = (pkgDir: string): Readonly<Record<string, string>> => {
  const raw: unknown = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  if (typeof raw !== "object" || raw === null || !("exports" in raw)) {
    return {};
  }
  const exportsField: unknown = raw.exports;
  if (typeof exportsField !== "object" || exportsField === null) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(exportsField)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
};

const sharedDir = path.join(repoRoot, "packages/shared");
const sharedExports = loadWorkspaceExports(sharedDir);

const resolveWorkspaceSubpath = (specifier: string): string | undefined => {
  if (!specifier.startsWith("@zeke/shared/")) {
    return undefined;
  }
  const subpath = `./${specifier.slice("@zeke/shared/".length)}`;
  const target = sharedExports[subpath];
  if (target === undefined) {
    throw new Error(`Unknown @zeke/shared subpath in startup graph: ${specifier}`);
  }
  return path.resolve(sharedDir, target);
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
    for (const specifier of runtimeSpecifiersInSource(readFileSync(current, "utf8"))) {
      if (specifier.startsWith(".")) {
        const resolved = path.resolve(path.dirname(current), specifier);
        if (!existsSync(resolved)) {
          throw new Error(
            `Unresolved relative import "${specifier}" in ${path.relative(repoRoot, current)}`,
          );
        }
        queue.push(resolved);
        continue;
      }
      const list = externalImports.get(specifier) ?? [];
      list.push(path.relative(repoRoot, current));
      externalImports.set(specifier, list);

      const workspaceTarget = resolveWorkspaceSubpath(specifier);
      if (workspaceTarget !== undefined) {
        if (!existsSync(workspaceTarget)) {
          throw new Error(`Missing workspace target ${workspaceTarget} for ${specifier}`);
        }
        queue.push(workspaceTarget);
      }
    }
  }
  return {
    internalFiles: new Set([...visitedFiles].map((file) => path.relative(serverSrcDir, file))),
    externalImports,
  };
};

describe("Worker static startup graph", () => {
  it("parses side-effect imports, import attributes, and strips type-only imports", () => {
    const sample = `
      import type { Database } from "@zeke/db";
      import "yjs";
      import { Effect, type Option } from "effect";
      import data from "./config.json" with { type: "json" };
      export { readMarkKeyString } from "./slackReadMarkKeys.ts";
      export type { Foo } from "@zeke/shared";
      const lazy = () => import("./serverRuntime.ts");
    `;
    expect(runtimeSpecifiersInSource(sample)).toEqual([
      "yjs",
      "effect",
      "./config.json",
      "./slackReadMarkKeys.ts",
    ]);
  });

  it("never statically imports heavy DB, auth, editor, or runtime modules from Server.ts", () => {
    const { internalFiles, externalImports } = walkStartupGraph(serverEntry);

    // Sanity check: the walker traverses Server.ts and its binding modules.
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
      "@better-auth/",
      "@modelcontextprotocol/",
      "zod",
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
      "connectedAgents/agentsBetterAuth.ts",
      "connectedAgents/connectedAgentsService.ts",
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

  it("loads the OAuth plugins and the MCP server of connected agents behind imports of their own", () => {
    for (const entry of ["serverRuntime.ts", "handleRequest.ts", "betterAuth.ts"]) {
      const { internalFiles, externalImports } = walkStartupGraph(path.join(serverSrcDir, entry));
      expect([entry, internalFiles.has("connectedAgents/agentsBetterAuth.ts")]).toEqual([
        entry,
        false,
      ]);
      const heavy = [...externalImports.keys()].filter((specifier) =>
        /^(@better-auth\/(oauth-provider|mcp|cimd)|@modelcontextprotocol\/|zod)/.test(specifier),
      );
      expect(heavy, `${entry} statically reached them`).toEqual([]);
    }
    const service = walkStartupGraph(
      path.join(serverSrcDir, "connectedAgents/connectedAgentsService.ts"),
    );
    for (const file of ["agentsBetterAuth.ts", "agentMcpServer.ts"]) {
      expect([file, service.internalFiles.has(`connectedAgents/${file}`)]).toEqual([file, false]);
    }
  });

  it("starts the MCP server without the document formats, which only a read of a doc needs", () => {
    const { internalFiles, externalImports } = walkStartupGraph(
      path.join(serverSrcDir, "connectedAgents/agentMcpServer.ts"),
    );
    expect(internalFiles.has("connectedAgents/tools/readDoc.ts")).toBe(true);
    const heavy = [...externalImports.keys()].filter((specifier) =>
      /^(@zeke\/doc-format|yjs|y-protocols|lib0|@tiptap\/)/.test(specifier),
    );
    expect(heavy).toEqual([]);
  });
});
