import {
  applyStudioBoardOps,
  studioBoardItemMark,
  studioBoardRunChangesBetween,
  takeBackStudioBoardRunChanges,
} from "@zeke/doc-format/studioBoardAgents";
import {
  checkStudioBoardBody,
  studioBoardFromYDoc,
  studioBoardToYDoc,
} from "@zeke/doc-format/whiteboardFile";
import {
  addWhiteboardItems,
  deleteWhiteboardItems,
  moveWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
  setWhiteboardLook,
  styleWhiteboardItems,
  whiteboardItemText,
} from "@zeke/doc-format/whiteboardEditing";
import type { StudioDocumentAssetRef, StudioDocumentPatchRequest } from "@zeke/shared";
import {
  studioBoardAssetIds,
  type StudioBoardBody,
  type StudioFrozenCard,
} from "@zeke/shared/studioBoards";
import { studioMaxDocumentPatchOps } from "@zeke/shared/studioDocumentContracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import {
  boardSaveDelayMs,
  boardSaveMaxDelayMs,
  type StudioBoardSaved,
  StudioBoardSession,
} from "../src/renderer/lib/studioBoardSession.ts";
import {
  afterStudioSaves,
  dropPendingDocSave,
  flushPendingDocSavesForScope,
  pendingDocSaveCountForTests,
  resetPendingDocSavesForTests,
  stashPendingDocSave,
} from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import type { StudioBoardFile } from "../src/renderer/lib/studioStoreTypes.ts";
import type { StudioDocumentIpcAnswer } from "../src/studioIpc.ts";

/**
 * An open private whiteboard and its file: every edit is saved a moment
 * later or at once on closing, and a version saved elsewhere joins the open
 * board instead of replacing it or losing to it.
 */

/** What the window does before it closes, while there is anything to wait for. */
let savesOnClose: (() => Promise<unknown>) | undefined;
const onSaveStudioEdits = (save: () => Promise<unknown>) => {
  savesOnClose = save;
  return () => {
    savesOnClose = undefined;
  };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { zeke: { onSaveStudioEdits } });
});
afterEach(() => {
  resetPendingDocSavesForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const sticky = (id: string, text: string, x = 0): NewWhiteboardItem => ({
  id,
  type: "sticky",
  box: [x, 0, 160, 160],
  color: "yellow",
  text,
});

type Refusal = Extract<StudioDocumentIpcAnswer<StudioBoardSaved>, { ok: false }>;

const boardIn = (
  body: unknown,
  declared: ReadonlySet<string> = new Set(["p1"]),
): StudioBoardBody => {
  const checked = checkStudioBoardBody(body, declared);
  if (!checked.ok) throw new Error(checked.problem.message);
  return checked.body;
};

/** The board's file as main keeps it, with the same check of the version a save builds on. */
const fakeFile = (...items: ReadonlyArray<NewWhiteboardItem>) => {
  const empty = studioBoardToYDoc({ version: 1, look: "clean", items: [] });
  addWhiteboardItems(empty, items);
  let latest: StudioBoardFile & { readonly versionNumber: number } = {
    versionNumber: 1,
    title: "Plan",
    body: studioBoardFromYDoc(empty),
    assets: [],
  };
  const patches: Array<StudioDocumentPatchRequest> = [];
  const leftUnsaved: Array<string> = [];
  let refusal: Refusal | null = null;
  let arrive: Promise<void> = Promise.resolve();
  const save = (request: StudioDocumentPatchRequest) => {
    let { title, body, assets } = latest;
    if (request.ops.length > studioMaxDocumentPatchOps) throw new Error("Too many operations.");
    for (const op of request.ops) {
      if (op.op === "set_title") title = op.title;
      // As it crosses to main: nothing of the window's own objects.
      if (op.op === "replace_body") {
        body = boardIn(structuredClone(op.body), new Set(assets.map(({ assetId }) => assetId)));
      }
      if (op.op === "upsert_asset") assets = [...assets, op.asset];
    }
    const shown = studioBoardAssetIds(body);
    assets = assets.filter(({ assetId }) => shown.has(assetId));
    latest = { versionNumber: latest.versionNumber + 1, title, body, assets };
  };
  const patch = async (
    request: StudioDocumentPatchRequest,
  ): Promise<StudioDocumentIpcAnswer<StudioBoardSaved>> => {
    patches.push(request);
    await arrive;
    if (refusal !== null) return refusal;
    if (request.expectedBaseVersionNumber !== latest.versionNumber) {
      return { ok: false, error: "version_conflict", message: "It moved." };
    }
    save(request);
    const { title, assets, versionNumber } = latest;
    return {
      ok: true,
      data: { document: { title, assets }, version: { versionNumber } },
    };
  };
  return {
    patches,
    leftUnsaved,
    access: {
      patch,
      readLatest: () => Promise.resolve(latest),
      onLeftUnsaved: (title: string) => void leftUnsaved.push(title),
    },
    latest: () => latest,
    items: () => readWhiteboardFromYDoc(studioBoardToYDoc(latest.body)).items,
    /** Another window or an agent saves the file. */
    changeElsewhere: (
      edit: (ydoc: Y.Doc) => void,
      more: { title?: string; assets?: ReadonlyArray<StudioDocumentAssetRef> } = {},
    ) => {
      const ydoc = studioBoardToYDoc(latest.body);
      edit(ydoc);
      latest = {
        ...latest,
        ...more,
        versionNumber: latest.versionNumber + 1,
        body: studioBoardFromYDoc(ydoc),
      };
      return latest;
    },
    /** The file as a newer app writes it, or as an earlier state in this app's format puts it back. */
    saveInFormat: (version: number) => {
      latest = {
        ...latest,
        versionNumber: latest.versionNumber + 1,
        body: { ...latest.body, version },
      };
      return latest;
    },
    refuse: (next: Refusal | null) => {
      refusal = next;
    },
    hold: () => {
      const held = Promise.withResolvers<void>();
      arrive = held.promise;
      return held.resolve;
    },
  };
};

const openOn = (file: ReturnType<typeof fakeFile>, readOnly = false) => {
  const session = new StudioBoardSession({
    fileId: "board",
    file: file.latest(),
    scope: { accountId: "ada", workspaceId: "w" },
    readOnly,
    access: file.access,
  });
  const close = session.open();
  return {
    session,
    close,
    items: () => readWhiteboardFromYDoc(session.ydoc).items,
    item: (id: string) => readWhiteboardFromYDoc(session.ydoc).items.find((each) => each.id === id),
  };
};

const pause = (ms = boardSaveDelayMs) => vi.advanceTimersByTimeAsync(ms);
const box = (x: number, y = 0) => ({ box: [x, y, 160, 160] });

describe("saving a private whiteboard", () => {
  it("saves once, a moment after the last of several edits, and nothing when opened", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    await pause(10_000);
    expect(file.patches).toHaveLength(0);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await pause(boardSaveDelayMs - 1);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    expect(session.state().status).toBe("saving");
    await pause(boardSaveDelayMs - 1);
    expect(file.patches).toHaveLength(0);
    await pause(1);
    expect(file.patches).toHaveLength(1);
    expect(file.items()).toMatchObject([box(20)]);
    expect(session.state()).toMatchObject({ status: "saved", error: null });
  });

  it("does not wait for someone who never pauses", async () => {
    const file = fakeFile(sticky("a", ""));
    const { session } = openOn(file);
    for (let spent = 0; spent < boardSaveMaxDelayMs + 200; spent += 200) {
      whiteboardItemText(session.ydoc, "a")!.insert(0, "x");
      await pause(200);
    }
    expect(file.patches.length).toBeGreaterThan(0);
  });

  it("saves what is left when it closes at once after an edit, one save on its way too", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session, close } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    const arrive = file.hold();
    await pause();
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    session.setTitle("Week one");
    void close();
    arrive();
    await pause(0);
    expect(file.items()).toMatchObject([box(20)]);
    expect(file.latest().title).toBe("Week one");
    expect(session.ydoc.isDestroyed).toBe(true);
  });

  it("goes on when it is closed and shown again at once", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session, close } = openOn(file);
    void close();
    session.open();
    await pause(0);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await pause();
    expect(file.items()).toMatchObject([box(10)]);
  });

  it("writes no version for an edit that was taken back", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    moveWhiteboardItems(session.ydoc, ["a"], -10, 0);
    await pause();
    expect(file.patches).toHaveLength(0);
    expect(session.state().status).toBe("saved");
  });

  it("says what went wrong, and saves everything once it can", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    file.refuse({ ok: false, error: "storage_error", message: "The disk is full." });
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await pause();
    expect(session.state()).toMatchObject({ status: "unsaved", error: "The disk is full." });
    file.refuse(null);
    session.setTitle("Plan B");
    await pause();
    expect(file.items()).toMatchObject([box(10)]);
    expect(session.state()).toMatchObject({ status: "saved", error: null });
  });

  it("keeps the old name while the new one is empty", async () => {
    const file = fakeFile();
    const { session } = openOn(file);
    session.setTitle("   ");
    await pause();
    expect(file.latest().title).toBe("Plan");
  });

  it("never saves an older version", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session, close } = openOn(file, true);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    session.setTitle("Mine");
    void close();
    await pause(10_000);
    expect(file.patches).toHaveLength(0);
  });

  it("declares a picture with the save that shows it, and again when an undo brings it back", async () => {
    const file = fakeFile();
    const { session } = openOn(file);
    const asset = { assetId: "p1", libraryFileId: "lib1", mimeType: "image/png" };
    session.addAsset(asset);
    addWhiteboardItems(session.ydoc, [
      { id: "p", type: "picture", box: [0, 0, 10, 10], assetId: "p1" },
    ]);
    await pause();
    expect(file.latest().assets).toEqual([asset]);
    // Main lets go of a picture nothing shows; here it comes back.
    await session.takeSaved(
      file.changeElsewhere((ydoc) => deleteWhiteboardItems(ydoc, ["p"]), { assets: [] }),
    );
    addWhiteboardItems(session.ydoc, [
      { id: "q", type: "picture", box: [0, 0, 10, 10], assetId: "p1" },
    ]);
    await pause();
    expect(file.latest().assets).toEqual([asset]);
  });

  it("saves more pictures brought back at once than one save may declare", async () => {
    const file = fakeFile();
    const { session } = openOn(file);
    const ids = Array.from({ length: 250 }, (_, index) => `p${index}`);
    for (const id of ids) {
      session.addAsset({ assetId: id, libraryFileId: `lib-${id}`, mimeType: "image/png" });
    }
    const pictures = (prefix: string) =>
      ids.map((id): NewWhiteboardItem => ({
        id: `${prefix}${id}`,
        type: "picture",
        box: [0, 0, 10, 10],
        assetId: id,
      }));
    addWhiteboardItems(session.ydoc, [...pictures("a"), sticky("note", "Kept")]);
    session.setTitle("Photos");
    await pause();
    expect(file.patches).toHaveLength(2);
    expect(file.latest().assets).toHaveLength(250);
    expect(file.items()).toHaveLength(251);
    expect(file.latest().title).toBe("Photos");
    expect(session.state()).toMatchObject({ status: "saved", error: null });
    await pause(10_000);
    expect(file.patches).toHaveLength(2);
  });
});

describe("a version saved elsewhere", () => {
  it("joins the open board, and is not saved again", async () => {
    const file = fakeFile(sticky("a", "Setup"), sticky("b", "Pricing", 200));
    const { session, items } = openOn(file);
    await session.takeSaved(
      file.changeElsewhere(
        (ydoc) => {
          styleWhiteboardItems(ydoc, ["a"], { color: "pink" });
          deleteWhiteboardItems(ydoc, ["b"]);
          setWhiteboardLook(ydoc, "sketchy");
        },
        { title: "Sorted" },
      ),
    );
    expect(items()).toMatchObject([{ id: "a", color: "pink" }]);
    expect(session.state().title).toBe("Sorted");
    await pause(10_000);
    expect(file.patches).toHaveLength(0);
  });

  it("keeps what is not saved here yet, and both end up in the file", async () => {
    const file = fakeFile(sticky("a", "Setup"), sticky("b", "Pricing", 200));
    const { session, item } = openOn(file);
    whiteboardItemText(session.ydoc, "a")!.insert(5, " is slow");
    session.setTitle("My name");
    await session.takeSaved(
      file.changeElsewhere((ydoc) => moveWhiteboardItems(ydoc, ["a", "b"], 0, 300), {
        title: "Their name",
      }),
    );
    expect(item("a")).toMatchObject({ text: "Setup is slow", box: [0, 300, 160, 160] });
    await pause();
    expect(file.items()).toMatchObject([
      { id: "a", text: "Setup is slow", box: [0, 300, 160, 160] },
      { id: "b", box: [200, 300, 160, 160] },
    ]);
    expect(file.latest().title).toBe("My name");
    expect(file.patches.map((patch) => patch.expectedBaseVersionNumber)).toEqual([2]);
  });

  it("is taken in by a save that comes too late, even one made while closing", async () => {
    const file = fakeFile(sticky("a", "Setup"), sticky("b", "Pricing", 200));
    const { session, close } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    file.changeElsewhere((ydoc) => moveWhiteboardItems(ydoc, ["b"], 0, 70));
    void close();
    await pause(0);
    expect(file.items()).toMatchObject([box(10), { box: [200, 70, 160, 160] }]);
    expect(file.patches.map((patch) => patch.expectedBaseVersionNumber)).toEqual([1, 2]);
  });

  it("joins edits made while a save was on its way", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    const arrive = file.hold();
    await pause();
    addWhiteboardItems(session.ydoc, [sticky("mine", "Mine", 400)]);
    arrive();
    await pause(0);
    const theirs = file.changeElsewhere((ydoc) =>
      addWhiteboardItems(ydoc, [sticky("theirs", "Theirs", 800)]),
    );
    await session.takeSaved(theirs);
    await pause();
    expect(file.items().map((item) => item.id)).toEqual(
      expect.arrayContaining(["a", "mine", "theirs"]),
    );
    expect(file.items()).toHaveLength(3);
  });

  it("makes two windows on one board end the same", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const [one, two] = [openOn(file), openOn(file)];
    whiteboardItemText(one.session.ydoc, "a")!.insert(0, "One. ");
    whiteboardItemText(two.session.ydoc, "a")!.insert(5, " two.");
    await pause();
    await pause();
    await one.session.takeSaved(file.latest());
    await two.session.takeSaved(file.latest());
    expect(one.items()).toEqual(two.items());
    expect(file.items()).toMatchObject([{ text: "One. Setup two." }]);
  });

  it("is an older one: nothing changes", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const first = file.latest();
    const { session, item } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await pause();
    await session.takeSaved(first);
    expect(item("a")).toMatchObject(box(10));
  });

  it("restores an earlier state over what was saved", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const first = file.latest();
    const { session, items } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    addWhiteboardItems(session.ydoc, [sticky("b", "Later")]);
    await pause();
    await session.takeSaved({ ...first, versionNumber: file.latest().versionNumber + 1 });
    expect(items()).toMatchObject([{ id: "a", ...box(0) }]);
  });
});

describe("a file a newer app saved", () => {
  const notSaved = {
    status: "unsaved",
    canEdit: false,
    error:
      "This whiteboard was saved by a newer version of Zeke, so your last changes are not saved. Duplicate it to keep them, or update Zeke.",
  };

  it("is only shown: neither its name nor its board is saved", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    file.saveInFormat(2);
    const { session, close } = openOn(file);
    expect(session.state()).toMatchObject({ canEdit: false, status: "idle", error: null });
    session.setTitle("Mine");
    expect(session.state().title).toBe("Plan");
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await pause(10_000);
    expect(await session.save()).toBe(false);
    void close();
    await pause(0);
    expect(file.patches).toHaveLength(0);
  });

  it("is never written over by a save that meets it, and the person is told", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session, item, close } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    session.setTitle("Mine");
    const newer = file.saveInFormat(2);
    await pause();
    expect(session.state()).toMatchObject({ ...notSaved, title: "Mine" });
    expect(item("a")).toMatchObject(box(10));
    expect(await session.save()).toBe(false);
    await pause(10_000);
    void close();
    await pause(0);
    expect(file.patches.map((patch) => patch.expectedBaseVersionNumber)).toEqual([1]);
    expect(file.latest()).toBe(newer);
    expect(file.leftUnsaved).toEqual(["Mine"]);
  });

  it("is met by the last try of a save, which stops there and says so", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    const { patch } = file.access;
    file.access.patch = (request) => {
      // Someone else is first every time; the fifth is a newer app.
      file.saveInFormat(file.patches.length === 4 ? 2 : 1);
      return patch(request);
    };
    await pause();
    expect(file.patches).toHaveLength(5);
    expect(session.state()).toMatchObject(notSaved);
  });

  it("ends the editing of an open board, and drops nothing of it quietly", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await session.takeSaved(file.saveInFormat(2));
    expect(session.state()).toMatchObject(notSaved);
    await pause(10_000);
    expect(file.patches).toHaveLength(0);
  });

  it("can be edited again, and gets what was not saved, once an earlier state is put back", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await session.takeSaved(file.saveInFormat(2));
    await session.takeSaved(file.saveInFormat(1));
    await pause();
    expect(session.state()).toMatchObject({ canEdit: true, status: "saved", error: null });
    expect(file.items()).toMatchObject([box(10)]);
    expect(file.latest().body.version).toBe(1);
    expect(file.leftUnsaved).toEqual([]);
  });
});

describe("a save the app moved to another workspace before", () => {
  it("is held, sent once the board's workspace is open again, and then counts as saved", async () => {
    const file = fakeFile(sticky("a", "Setup"));
    const { session } = openOn(file);
    file.refuse({ ok: false, error: "scope_mismatch", message: "It moved on." });
    moveWhiteboardItems(session.ydoc, ["a"], 10, 0);
    await pause();
    expect(session.state()).toMatchObject({ status: "unsaved", error: null });
    file.refuse(null);
    const sent: Array<StudioDocumentPatchRequest> = [];
    await flushPendingDocSavesForScope({ accountId: "other", workspaceId: "w" }, () =>
      Promise.reject(new Error("Not this account's")),
    );
    await flushPendingDocSavesForScope({ accountId: "ada", workspaceId: "w" }, async (request) => {
      sent.push(request);
      await file.access.patch(request);
      return { ok: false, error: "not_found", message: "Only what was sent matters here." };
    });
    expect(sent).toHaveLength(1);
    expect(file.items()).toMatchObject([box(10)]);
    await session.takeSaved(file.latest());
    expect(session.state().status).toBe("saved");
  });
});

describe("a whiteboard whose new pictures take several saves, left before they were done", () => {
  const scope = { accountId: "ada", workspaceId: "w" };
  type Patch = Parameters<typeof flushPendingDocSavesForScope>[1];
  const moved: Refusal = { ok: false, error: "scope_mismatch", message: "It moved on." };

  const leftOpen = async (pictures: number) => {
    const file = fakeFile(sticky("note", "Setup"));
    const { session, close } = openOn(file);
    const ids = Array.from({ length: pictures }, (_, index) => `p${index}`);
    for (const id of ids) {
      session.addAsset({ assetId: id, libraryFileId: `lib-${id}`, mimeType: "image/png" });
    }
    file.refuse(moved);
    addWhiteboardItems(
      session.ydoc,
      ids.map((id) => ({ id, type: "picture", box: [0, 0, 10, 10], assetId: id })),
    );
    session.setTitle("Photos");
    await pause();
    void close();
    await pause(10_000);
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- the file answers what a save reads
    const patch = file.access.patch as unknown as Patch;
    return { file, patch };
  };

  it("saves all of them once its workspace is active again, though its editor is gone", async () => {
    const { file, patch } = await leftOpen(250);
    expect(file.items()).toHaveLength(1);
    file.refuse(null);
    const onLost = vi.fn<(fileId: string) => void>();
    await flushPendingDocSavesForScope(scope, patch, onLost);
    expect(file.items()).toHaveLength(251);
    expect(file.latest().assets).toHaveLength(250);
    expect(file.latest().title).toBe("Photos");
    expect(onLost).not.toHaveBeenCalled();
    expect(pendingDocSaveCountForTests()).toBe(0);
  });

  it("keeps the rest when the app moves on again in between", async () => {
    const { file, patch } = await leftOpen(250);
    file.refuse(null);
    await flushPendingDocSavesForScope(scope, async (request, docScope) => {
      const answer = await patch(request, docScope);
      file.refuse(moved);
      return answer;
    });
    expect(file.items().length).toBeLessThan(251);
    expect(pendingDocSaveCountForTests()).toBe(1);
    file.refuse(null);
    await flushPendingDocSavesForScope(scope, patch);
    expect(file.items()).toHaveLength(251);
    expect(pendingDocSaveCountForTests()).toBe(0);
  });

  it("says so when someone changed the file before the rest was saved", async () => {
    const { file, patch } = await leftOpen(250);
    file.refuse(null);
    const onLost = vi.fn<(fileId: string) => void>();
    await flushPendingDocSavesForScope(
      scope,
      async (request, docScope) => {
        const answer = await patch(request, docScope);
        if (answer.ok) {
          file.changeElsewhere((ydoc) => moveWhiteboardItems(ydoc, ["note"], 5, 0));
        }
        return answer;
      },
      onLost,
    );
    expect(onLost).toHaveBeenCalledExactlyOnceWith("board");
    expect(file.items()[0]).toMatchObject(box(5));
    expect(pendingDocSaveCountForTests()).toBe(0);
  });
});

describe("a held save on its way", () => {
  const scope = { accountId: "ada", workspaceId: "w" };
  type Patch = Parameters<typeof flushPendingDocSavesForScope>[1];
  type Answer = Awaited<ReturnType<Patch>>;
  const moved: Answer = { ok: false, error: "scope_mismatch", message: "It moved on." };
  const ops = [{ op: "set_title" as const, title: "Photos" }];
  const saved = (versionNumber: number) =>
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- all that is read of an answer
    ({ ok: true, data: { version: { versionNumber } } }) as Answer;
  /** Two saves held, and each answered by hand. */
  const onItsWay = () => {
    stashPendingDocSave(scope, { fileId: "board", expectedBaseVersionNumber: 1, ops }, [ops]);
    const waiting: Array<(answer: Answer) => void> = [];
    const bases: Array<number | undefined> = [];
    const patch: Patch = (request) => {
      bases.push(request.expectedBaseVersionNumber);
      return new Promise((resolve) => waiting.push(resolve));
    };
    const answer = async (next: Answer) => {
      waiting.shift()?.(next);
      await vi.advanceTimersByTimeAsync(0);
    };
    return { patch, bases, answer };
  };

  it("is waited for by a closing window and a workspace switch, with all that follows it", async () => {
    const { patch, answer } = onItsWay();
    void flushPendingDocSavesForScope(scope, patch);
    expect(savesOnClose).toBeDefined();
    const done: Array<string> = [];
    void savesOnClose?.().then(() => done.push("closed"));
    void afterStudioSaves(() => Promise.resolve(done.push("switched")));
    await answer(saved(2));
    expect(done).toEqual([]);
    await answer(saved(3));
    expect(done.toSorted()).toEqual(["closed", "switched"]);
    expect(savesOnClose).toBeUndefined();
  });

  it("is sent again when the app left its workspace and came back before it was refused", async () => {
    const { patch, bases, answer } = onItsWay();
    void flushPendingDocSavesForScope(scope, patch);
    await answer(saved(2));
    void flushPendingDocSavesForScope(scope, patch);
    await answer(moved);
    await answer(saved(3));
    expect(bases).toEqual([1, 2, 2]);
    expect(pendingDocSaveCountForTests()).toBe(0);
  });

  it("is not called lost once a newer save of the whole file replaced it", async () => {
    const { patch, answer } = onItsWay();
    const onLost = vi.fn<(fileId: string) => void>();
    void flushPendingDocSavesForScope(scope, patch, onLost);
    dropPendingDocSave(scope, "board");
    await answer({ ok: false, error: "version_conflict", message: "It changed." });
    expect(onLost).not.toHaveBeenCalled();
  });
});

describe("a duplicated card", () => {
  it("shows what the first one kept, in the file too", async () => {
    const target = { kind: "doc", docId: "aaaaaaaa-1111-4111-8111-111111111111" } as const;
    const frozen: StudioFrozenCard = {
      copiedAt: "2026-12-22T09:30:00Z",
      title: "Exit interviews",
      place: "Doc",
      body: { kind: "text", text: "Alone" },
    };
    const file = fakeFile({ id: "c", type: "card", box: [0, 0, 300, 146], target });
    file.changeElsewhere((ydoc) =>
      ydoc.getMap<Y.Map<unknown>>("items").get("c")!.set("frozen", frozen),
    );
    const { session } = openOn(file);
    addWhiteboardItems(session.ydoc, [
      { id: "copy", type: "card", box: [400, 0, 300, 146], target },
      {
        id: "other",
        type: "card",
        box: [800, 0, 300, 146],
        target: { ...target, docId: "bbbbbbbb-1111-4111-8111-111111111111" },
      },
    ]);
    await pause();
    const kept = new Map(file.latest().body.items.map((item) => [item.id, item["frozen"]]));
    expect(kept.get("copy")).toEqual(frozen);
    expect(kept.get("other")).toBeUndefined();
  });
});

const seenIn = (body: StudioBoardBody) =>
  new Map(body.items.map((item) => [item.id, studioBoardItemMark(item)]));

/** An agent's operations on the saved file. */
const agentChanges = (file: ReturnType<typeof fakeFile>, ops: ReadonlyArray<unknown>) => {
  const { body, title } = file.latest();
  const applied = applyStudioBoardOps(body, ops, seenIn(body));
  if (!applied.ok) throw new Error(JSON.stringify(applied.problems));
  const changes = studioBoardRunChangesBetween(
    { title, body, assets: [] },
    { title, body: applied.body, assets: [] },
  );
  const put = (next: StudioBoardBody) => {
    const latest = file.changeElsewhere(() => undefined);
    Object.assign(latest, { body: next });
    return file.latest();
  };
  put(applied.body);
  return {
    ids: applied.ids,
    discard: () => {
      const now = file.latest();
      const { state } = takeBackStudioBoardRunChanges(
        { title, body: now.body, assets: [] },
        changes,
      );
      return put(state.body);
    },
  };
};

describe("an agent on the open board", () => {
  it("leaves what the person is typing, and Discard leaves the sticky they wrote on", async () => {
    const file = fakeFile(sticky("a", "Mine"), sticky("b", "b", 300));
    const { session } = openOn(file);
    const typed = whiteboardItemText(session.ydoc, "a")!;
    typed.insert(4, " and more");
    const { ids, discard } = agentChanges(file, [
      { op: "add_frame", id: "g", title: "Group", items: ["a", "b"] },
      { op: "add_sticky", id: "n", text: "Agent" },
    ]);
    await session.takeSaved(file.latest());
    const at = (id: string) =>
      readWhiteboardFromYDoc(session.ydoc).items.find((item) => item.id === id);
    expect(at("a")).toMatchObject({ text: "Mine and more" });
    // The same text to type into: the caret and the undo steps in it stay.
    expect(whiteboardItemText(session.ydoc, "a")).toBe(typed);
    const added = whiteboardItemText(session.ydoc, ids["n"]!)!;
    added.insert(5, "'s, now mine");
    await session.takeSaved(discard());
    expect(at(ids["g"]!)).toBeUndefined();
    expect(at("a")).toMatchObject({ text: "Mine and more", box: [0, 0, 160, 160] });
    expect(at(ids["n"]!)).toMatchObject({ text: "Agent's, now mine" });
    await vi.advanceTimersByTimeAsync(boardSaveDelayMs);
    expect(file.items().map(({ id }) => id)).toEqual(
      readWhiteboardFromYDoc(session.ydoc).items.map(({ id }) => id),
    );
  });
});
