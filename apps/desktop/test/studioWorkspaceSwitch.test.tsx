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
// Only `ok`, `error` and the new version's number are read here.
const saved = { ok: true, data: { version: { versionNumber: 2 } } } as unknown as PatchAnswer;
const refused = (error: string) =>
  ({ ok: false, error, message: "Not saved" }) as unknown as PatchAnswer;

/** Starts the replay of a held save that answers when `answer` is called. */
const replayHeldSave = () => {
  stashPendingDocSave(scope, request);
  let answer: (value: PatchAnswer) => void = () => undefined;
  const patch: PatchDocument = () => new Promise((resolve) => (answer = resolve));
  const lost = vi.fn();
  void flushPendingDocSavesForScope(scope, patch, lost);
  return { answer: (value: PatchAnswer) => answer(value), lost };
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
