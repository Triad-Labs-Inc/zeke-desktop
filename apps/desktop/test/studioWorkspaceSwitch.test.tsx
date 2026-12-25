import type { StudioDocumentPatchRequest } from "@zeke/shared/studioDocumentContracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushPendingDocSavesForScope,
  resetPendingDocSavesForTests,
  saveStudioFile,
  stashPendingDocSave,
} from "../src/renderer/lib/studioWorkspaceSwitch.ts";

type PatchDocument = Parameters<typeof flushPendingDocSavesForScope>[1];
type PatchAnswer = Awaited<ReturnType<PatchDocument>>;

const scope = { accountId: "account", workspaceId: "workspace" };
const request: StudioDocumentPatchRequest = {
  fileId: "file",
  expectedBaseVersionNumber: 1,
  ops: [],
};
const now = "2026-12-26T00:00:00Z";
const saved: PatchAnswer = {
  ok: true,
  data: {
    file: {
      fileId: "file",
      sourceChatId: null,
      projectId: null,
      sourceChatTitle: null,
      origin: "native_document",
      relativePath: "Notes.doc.json",
      storagePath: "library/file/current/Notes.doc.json",
      originalPath: null,
      displayName: "Notes.doc.json",
      mimeType: "application/json",
      sizeBytes: 1,
      latestVersionId: "version-2",
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    version: {
      versionId: "version-2",
      fileId: "file",
      versionNumber: 2,
      snapshotPath: "library/file/versions/v2.json",
      sha256: "sha",
      sizeBytes: 1,
      pinned: false,
      runId: null,
      createdAt: now,
    },
    document: {
      schemaVersion: 1,
      kind: "doc",
      docId: "file",
      title: "Notes",
      elements: [],
      assets: [],
      charts: [],
      metadata: {},
      body: {},
    },
    previousVersionNumber: 1,
  },
};
const refused = (error: "version_conflict" | "scope_mismatch"): PatchAnswer => ({
  ok: false,
  error,
  message: "Not saved",
});

/** Starts the replay of a held save that answers when `answer` is called. */
const replayHeldSave = () => {
  stashPendingDocSave(scope, request);
  const { promise, resolve: answer } = Promise.withResolvers<PatchAnswer>();
  const lost = vi.fn<(fileId: string) => void>();
  void flushPendingDocSavesForScope(scope, () => promise, lost);
  return { answer, lost };
};

describe("saveStudioFile while a held save is on its way", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { zeke: { onSaveStudioEdits: () => () => undefined } });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    resetPendingDocSavesForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("answers that the file has the edit once it was saved", async () => {
    const { answer } = replayHeldSave();
    const isSaved = saveStudioFile(scope, "file");
    answer(saved);
    expect(await isSaved).toBe(true);
  });

  it("answers that the edit is missing when it can never be saved", async () => {
    const { answer, lost } = replayHeldSave();
    const isSaved = saveStudioFile(scope, "file");
    answer(refused("version_conflict"));
    expect(await isSaved).toBe(false);
    expect(lost).toHaveBeenCalledWith("file");
  });

  it("answers that the edit is missing while it is still held", async () => {
    const { answer } = replayHeldSave();
    const isSaved = saveStudioFile(scope, "file");
    answer(refused("scope_mismatch"));
    expect(await isSaved).toBe(false);
  });
});
