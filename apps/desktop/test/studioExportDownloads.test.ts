import { assert, describe, it } from "@effect/vitest";
import type { StudioScope } from "@zeke/shared";
import type { StudioDocumentExportResult } from "@zeke/shared/studioDocumentContracts";
import { Effect } from "effect";
import { readdirSync } from "node:fs";
import { afterEach } from "vitest";
import { makeStudioExportDownloads } from "../src/main/studio/studioExportDownloads.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const scopeA: StudioScope = { accountId: "acct-a", workspaceId: "ws-a" };
const scopeB: StudioScope = { accountId: "acct-a", workspaceId: "ws-b" };

const exported: StudioDocumentExportResult = {
  fileId: "file-1",
  versionId: "ver-1",
  versionNumber: 1,
  format: "pptx",
  mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  fileName: "Deck.pptx",
  encoding: "base64",
  contentBase64: Buffer.from("deck bytes").toString("base64"),
  byteLength: 10,
  isLatestVersion: true,
};

/** Downloads export whose active workspace, read before the file takes its name, is `activeNow`. */
const makeDownloads = (folder: string, activeNow: StudioScope | null) =>
  makeStudioExportDownloads({
    exportDocument: () => Effect.succeed({ ok: true as const, data: exported }),
    directories: { downloadsFolder: Effect.succeed(folder), revealPath: () => Effect.void },
    activeScope: Effect.succeed(activeNow),
  });

describe("exporting to Downloads", () => {
  it.effect("saves the file while its workspace stays active", () =>
    Effect.gen(function* () {
      const folder = makeTempDir("zeke-export-downloads-");
      const saved = yield* makeDownloads(folder, scopeA).saveToDownloads({
        fileId: "file-1",
        format: "pptx",
        expectedScope: scopeA,
      });
      assert.isTrue(saved.ok);
      assert.deepStrictEqual(readdirSync(folder), ["Deck.pptx"]);
    }),
  );

  it.effect(
    "leaves nothing in Downloads when the workspace changed before the file is placed",
    () =>
      Effect.gen(function* () {
        const folder = makeTempDir("zeke-export-downloads-");
        for (const activeNow of [scopeB, null]) {
          const saved = yield* makeDownloads(folder, activeNow).saveToDownloads({
            fileId: "file-1",
            format: "pptx",
            expectedScope: scopeA,
          });
          assert.isFalse(saved.ok);
          assert.strictEqual(saved.ok ? "" : saved.error, "scope_mismatch");
          // No file under its name, and no temporary one either.
          assert.deepStrictEqual(readdirSync(folder), []);
        }
      }),
  );
});
