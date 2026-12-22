// @vitest-environment jsdom
import { studioBoardFromYDoc, studioBoardToYDoc } from "@zeke/doc-format/whiteboardFile";
import {
  addWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboardEditing";
import type {
  StudioDocumentEnvelope,
  StudioLibraryFile,
  StudioLibraryFileVersion,
} from "@zeke/shared";
import {
  extractStudioBoardBodyFromEnvelope,
  type StudioBoardBody,
  type StudioFrozenCard,
} from "@zeke/shared/studioBoards";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioFilesView } from "../src/renderer/components/studio/studio-files-view.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { copiedOn } from "../src/renderer/lib/studioBoardCards.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetPendingDocSavesForTests } from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import { useStudioBoardRuns } from "../src/renderer/lib/useStudioBoardRuns.ts";
import type { StudioBoardRun, StudioZekeApi } from "../src/studioIpc.ts";
import type { StudioPublishZekeApi } from "../src/studioPublishIpc.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A private whiteboard in Studio's pane: New whiteboard makes and opens
 * one, its header, name, look and ⋯, its pictures and copied cards, how it
 * is saved as it closes, and that nothing of it asks a server. The canvas
 * is tested in `packages/board-editor`, saving in `studioBoardSession`.
 */

installDialogShims();

beforeAll(async () => {
  await import("../src/renderer/components/whiteboard-canvas.tsx");
  await import("../src/renderer/components/studio/studio-board-editor.tsx");
});

const network: Array<string> = [];

beforeEach(() => {
  network.length = 0;
  vi.stubGlobal("fetch", (input: unknown) => {
    network.push(String(input));
    return Promise.reject(new Error("A private whiteboard asks no server"));
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      ready: Promise.resolve(),
      check: () => true,
      load: () => Promise.resolve([]),
    }),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetPendingDocSavesForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope = { accountId: "ada-id", workspaceId: "w-engine" } as const;
const now = "2026-12-18T12:00:00.000Z";
const emptyBody: StudioBoardBody = { version: 1, look: "clean", items: [] };

const boardOf = (...items: ReadonlyArray<NewWhiteboardItem>): StudioBoardBody => {
  const ydoc = studioBoardToYDoc(emptyBody);
  addWhiteboardItems(ydoc, items);
  return studioBoardFromYDoc(ydoc);
};
const sticky = (id: string, text: string): NewWhiteboardItem => ({
  id,
  type: "sticky",
  box: [0, 0, 160, 160],
  color: "yellow",
  text,
});

/** Studio's library as main keeps it, in memory. */
const fakeLibrary = () => {
  const held = new Map<string, Array<StudioDocumentEnvelope>>();
  const pictures = new Map<string, Uint8Array>();

  const stored = (fileId: string) => {
    const versions = held.get(fileId)!;
    const document = versions.at(-1)!;
    const versionId = `${fileId}-v${versions.length}`;
    const name = `${document.title}.board.json`;
    const file: StudioLibraryFile = {
      fileId,
      sourceChatId: null,
      projectId: null,
      sourceChatTitle: null,
      origin: "generated",
      relativePath: name,
      storagePath: name,
      originalPath: null,
      displayName: name,
      mimeType: "application/json",
      sizeBytes: 512,
      latestVersionId: versionId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const version: StudioLibraryFileVersion = {
      versionId,
      fileId,
      versionNumber: versions.length,
      runId: null,
      snapshotPath: name,
      sha256: versionId,
      sizeBytes: 512,
      pinned: false,
      createdAt: now,
    };
    return { file, version, document };
  };
  const add = (fileId: string, document: Partial<StudioDocumentEnvelope>) => {
    held.set(fileId, [
      ...(held.get(fileId) ?? []),
      {
        schemaVersion: 1,
        kind: "whiteboard",
        docId: fileId,
        title: "Plan",
        elements: [],
        assets: [],
        charts: [],
        metadata: {},
        body: emptyBody,
        ...document,
      },
    ]);
    return stored(fileId);
  };

  const handlers: Partial<StudioZekeApi> = {
    listStudioLibraryFiles: async () => ({
      ok: true,
      data: [...held.keys()].map((fileId) => stored(fileId).file),
    }),
    createStudioDocument: async ({ title, initialBody = emptyBody, initialAssets = [] }) => ({
      ok: true,
      data: add(`board-${held.size + 1}`, { title, body: initialBody, assets: initialAssets }),
    }),
    readStudioDocument: async ({ fileId }) => ({ ok: true, data: stored(fileId) }),
    patchStudioDocument: async ({ fileId, expectedBaseVersionNumber, ops }) => {
      const before = stored(fileId);
      const { versionNumber } = before.version;
      if (expectedBaseVersionNumber !== versionNumber) {
        return { ok: false, error: "version_conflict", message: "It moved." };
      }
      let { document } = before;
      for (const op of ops) {
        if (op.op === "set_title") document = { ...document, title: op.title };
        if (op.op === "replace_body") document = { ...document, body: op.body };
        if (op.op === "upsert_asset") {
          document = { ...document, assets: [...document.assets, op.asset] };
        }
      }
      return {
        ok: true,
        data: { ...add(fileId, document), previousVersionNumber: versionNumber },
      };
    },
    readStudioLibraryFilePreview: async ({ fileId }) => {
      const { file, version, document } = stored(fileId);
      return {
        ok: true,
        data: {
          kind: "whiteboard",
          fileId,
          versionId: version.versionId,
          versionNumber: version.versionNumber,
          isLatest: true,
          displayName: file.displayName,
          relativePath: file.relativePath,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          bytes: new Uint8Array(0),
          file,
          version,
          title: document.title,
          body: extractStudioBoardBodyFromEnvelope(document)!,
          assets: document.assets,
        },
      };
    },
    importStudioDocImage: async ({ bytes }) => {
      const libraryFileId = `picture-${pictures.size + 1}`;
      pictures.set(libraryFileId, bytes);
      return { ok: true, data: { libraryFileId, mimeType: "image/png", width: 40, height: 20 } };
    },
    readStudioDocImage: async ({ libraryFileId }) => ({
      ok: true,
      data: pictures.get(libraryFileId) ?? null,
    }),
  };
  const items = (fileId = "board-1") =>
    readWhiteboardFromYDoc(
      studioBoardToYDoc(extractStudioBoardBodyFromEnvelope(stored(fileId).document)!),
    ).items;
  return { handlers, stored, add, items, count: () => held.size };
};

const spaces = adaSpaces([
  fakeSpaceSummary("q1", "Q1 planning", { role: "edit", memberCount: 6 }),
  fakeSpaceSummary("materials", "Board materials", { role: "view", memberCount: 3 }),
]);

const launch = (
  options: {
    readonly strict?: boolean;
    readonly publish?: StudioPublishZekeApi["publishStudioDocument"];
    /** The agent runs that changed the board, as main lists them. */
    readonly runs?: ReadonlyArray<StudioBoardRun>;
  } = {},
) => {
  const library = fakeLibrary();
  let runs = options.runs ?? [];
  const runHandlers: Partial<StudioZekeApi> = {
    listStudioBoardRuns: async () => ({ ok: true, data: runs }),
    settleStudioBoardRun: async ({ runId, action }) => {
      runs = runs.filter((run) => run.runId !== runId);
      return { ok: true, data: { kept: action === "discard" ? 2 : 0 } };
    },
  };
  const zeke = stubZeke({
    studioHandlers: { ...library.handlers, ...runHandlers },
    ...(options.publish === undefined
      ? {}
      : { studioPublishHandlers: { publishStudioDocument: options.publish } }),
    spaces,
  });
  act(() => {
    studioStore.setState({
      scope,
      enabled: true,
      snapshotLoaded: true,
      activeView: "files",
      libraryFiles: [],
      fileVersionsById: {},
    });
  });
  const panes = (
    <div>
      <StudioFilesView />
      <StudioPreviewPane />
    </div>
  );
  render(options.strict === true ? <StrictMode>{panes}</StrictMode> : panes);
  return { library, zeke, user: userEvent.setup() };
};

const openBoard = async (
  document: Partial<StudioDocumentEnvelope>,
  options?: Parameters<typeof launch>[0],
) => {
  const opened = launch(options);
  const { file } = opened.library.add("board-1", document);
  await act(async () => {
    studioStore.setState({ libraryFiles: [file] });
    await studioStore.getState().actions.openFilePreview("board-1", null);
  });
  return { ...opened, canvas: await screen.findByRole("application", { name: "Whiteboard" }) };
};

const labelsOfItems = () => {
  act(() => screen.getByRole("listbox", { name: /Items on this board/ }).focus());
  return screen.getAllByRole("option").map((option) => option.textContent);
};

describe("New whiteboard", () => {
  it("makes one, opens it and takes its name first", async () => {
    const { user, library } = launch();
    await user.click(screen.getByRole("button", { name: "More new files" }));
    await user.click(await screen.findByRole("menuitem", { name: "New whiteboard" }));
    const canvas = await screen.findByRole("application", { name: "Whiteboard" });
    const name = screen.getByRole("textbox", { name: "Name" });
    await waitFor(() => expect(document.activeElement).toBe(name));
    await user.keyboard("Why new users leave{Enter}");
    expect(document.activeElement).toBe(canvas);
    await waitFor(() =>
      expect(library.stored("board-1").document.title).toBe("Why new users leave"),
    );
    const row = await screen.findByRole("article", { name: "File: Why new users leave" });
    expect(within(row).getByText("Whiteboard")).toBeTruthy();
    expect(screen.queryByText(/board\.json/)).toBeNull();
  });
});

describe("a private whiteboard's header", () => {
  it("says it is only yours, and has nothing meant for others", async () => {
    await openBoard({ body: boardOf(sticky("a", "Setup")) });
    const editor = screen.getByTestId("studio-board-editor");
    expect(within(editor).getByText("Studio · Only you")).toBeTruthy();
    expect(within(editor).getByRole("button", { name: "Publish to a Space" })).toBeTruthy();
    for (const name of [/Share/, /Comment/, /History/]) {
      expect(within(editor).queryByRole("button", { name })).toBeNull();
    }
    expect(within(editor).getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("changes the look, in the file too", async () => {
    const { user, library } = await openBoard({});
    await user.click(await screen.findByText("Sketchy"));
    await waitFor(() =>
      expect(library.stored("board-1").document.body).toMatchObject({ look: "sketchy" }),
    );
  });

  it("duplicates the board as it is on the screen, unsaved edits too", async () => {
    const { user, library, canvas } = await openBoard({
      title: "Plan",
      body: boardOf(sticky("a", "Setup")),
    });
    fireEvent.paste(canvas, {
      clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? "New" : "") },
    });
    await user.click(screen.getByRole("button", { name: "Whiteboard options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Name")).toHaveProperty("value", "Plan (copy)"),
    );
    expect(library.items("board-2").map((item) => "text" in item && item.text)).toEqual([
      "Setup",
      "New",
    ]);
    await waitFor(() => expect(library.items("board-1")).toHaveLength(2));
  });

  it("offers an export and the file itself", async () => {
    const { user } = await openBoard({ body: boardOf(sticky("a", "Setup")) });
    await user.click(screen.getByRole("button", { name: "Whiteboard options" }));
    const names = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(names).toEqual([
      "Duplicate",
      "Export…",
      "Open in app",
      "Show in Finder",
      "Save a copy",
      "New chat with this whiteboard",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Export…" }));
    expect(await screen.findByRole("dialog", { name: "Export whiteboard" })).toBeTruthy();
  });
});

const typeOne = (canvas: HTMLElement) =>
  fireEvent.paste(canvas, {
    clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? "New" : "") },
  });

it.each([false, true])("saves it when the pane closes (strict: %s)", async (strict) => {
  const { user, library, canvas } = await openBoard({}, { strict });
  typeOne(canvas);
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("studio-board-editor")).toBeNull();
  await waitFor(() => expect(library.items()).toMatchObject([{ text: "New" }]));
});

describe("closing right after an edit", () => {
  it("saves it when main says the window closes or the app quits", async () => {
    const { library, canvas, zeke } = await openBoard({});
    typeOne(canvas);
    expect(library.items()).toHaveLength(0);
    await act(async () => {
      await zeke.askToSaveStudioEdits();
    });
    expect(library.items()).toMatchObject([{ text: "New" }]);
    cleanup();
    await waitFor(() => expect(zeke.askToSaveStudioEdits()).toBeNull());
  });

  it("waits for the save of a board that has closed, until it is through", async () => {
    const { library, canvas, zeke, user } = await openBoard({});
    const patch = window.zeke.patchStudioDocument.bind(window.zeke);
    const arrive = Promise.withResolvers<void>();
    vi.spyOn(window.zeke, "patchStudioDocument").mockImplementation(async (request) => {
      await arrive.promise;
      return patch(request);
    });
    typeOne(canvas);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("studio-board-editor")).toBeNull();
    const asked = zeke.askToSaveStudioEdits();
    expect(asked).not.toBeNull();
    arrive.resolve();
    await asked;
    expect(library.items()).toMatchObject([{ text: "New" }]);
    await waitFor(() => expect(zeke.askToSaveStudioEdits()).toBeNull());
  });

  it("saves it before another file takes its place", async () => {
    const { library, canvas } = await openBoard({});
    library.add("board-2", { title: "Other" });
    typeOne(canvas);
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("board-2", null);
    });
    await waitFor(() => expect(library.items()).toMatchObject([{ text: "New" }]));
    expect(library.items("board-2")).toHaveLength(0);
  });
});

describe("a version saved elsewhere", () => {
  it("joins the open board, and the selection stays", async () => {
    const { library, user } = await openBoard({ body: boardOf(sticky("a", "Setup")) });
    expect(labelsOfItems()).toHaveLength(1);
    const { document: before } = library.stored("board-1");
    library.add("board-1", {
      ...before,
      title: "Sorted",
      body: boardOf(sticky("a", "Setup"), sticky("b", "Pricing")),
    });
    await act(async () => {
      await studioStore.getState().actions.refreshLivePreview("board-1");
    });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(1);
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "Sorted");
    await user.keyboard("{Delete}");
    await waitFor(() => expect(library.items()).toMatchObject([{ id: "b" }]));
  });
});

describe("a file a newer app saved", () => {
  it("can neither be named, edited nor published", async () => {
    await openBoard({ title: "Theirs", body: { ...boardOf(sticky("a", "Setup")), version: 2 } });
    const editor = screen.getByTestId("studio-board-editor");
    expect(within(editor).getByText("Theirs")).toBeTruthy();
    expect(within(editor).queryByLabelText("Name")).toBeNull();
    expect(within(editor).queryByRole("button", { name: "Publish to a Space" })).toBeNull();
    expect(within(editor).getByText(/Update Zeke to edit it/)).toBeTruthy();
  });

  it("ends an open board's editing, and says so in Studio when it closes with an edit unsaved", async () => {
    const { library, canvas, user } = await openBoard({});
    const { document: before } = library.stored("board-1");
    library.add("board-1", { ...before, body: { ...emptyBody, version: 2 } });
    typeOne(canvas);
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(studioStore.getState().actionError).toContain("Your last changes to “Plan”"),
    );
    expect(library.stored("board-1").document.body).toMatchObject({ version: 2, items: [] });
    await act(() => studioStore.getState().actions.openFilePreview("board-1", null));
    await screen.findByRole("application", { name: "Whiteboard" });
    expect(screen.queryByLabelText("Name")).toBeNull();
  });
});

const png = () => new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" });

describe("pictures and cards", () => {
  it("keeps an added picture in the private library", async () => {
    const { library, zeke, canvas } = await openBoard({});
    fireEvent.paste(canvas, { clipboardData: { files: [png()], getData: () => "" } });
    await waitFor(() => expect(library.items()).toMatchObject([{ type: "picture" }]));
    const { assets } = library.stored("board-1").document;
    expect(assets).toMatchObject([{ libraryFileId: "picture-1", mimeType: "image/png" }]);
    expect(library.items()).toMatchObject([{ assetId: assets[0]!.assetId }]);
    expect(zeke.studioCalls.map(({ name }) => name)).toContain("importStudioDocImage");
    expect(network).toEqual([]);
  });

  it("adds a picture to the board's own workspace, even when the app has moved on", async () => {
    const { zeke, canvas } = await openBoard({});
    const read = Promise.withResolvers<ArrayBuffer>();
    const picture = Object.assign(png(), { arrayBuffer: () => read.promise });
    fireEvent.paste(canvas, { clipboardData: { files: [picture], getData: () => "" } });
    act(() => {
      studioStore.getState().actions.setScope({ accountId: "ada-id", workspaceId: "w-other" });
    });
    read.resolve(new ArrayBuffer(3));
    const imports = () => zeke.studioCalls.filter(({ name }) => name === "importStudioDocImage");
    await waitFor(() => expect(imports()).toHaveLength(1));
    expect(imports()[0]!.args[0]).toMatchObject({ expectedScope: scope });
  });

  it("shows what a card kept with the day it was copied, and nothing of one that kept none", async () => {
    const frozen: StudioFrozenCard = {
      copiedAt: "2026-12-22T09:30:00Z",
      title: "Week-one retention",
      place: "Sheet",
      body: { kind: "text", text: "31%" },
    };
    const target = {
      kind: "sheets",
      docId: "aaaaaaaa-1111-4111-8111-111111111111",
    } as const;
    const bare = boardOf(
      { id: "kept", type: "card", box: [0, 0, 300, 240], target },
      { id: "none", type: "card", box: [0, 400, 300, 240], target },
    );
    const { zeke, user } = await openBoard({
      body: {
        ...bare,
        items: bare.items.map((item) => (item.id === "kept" ? { ...item, frozen } : item)),
      },
    });
    expect(labelsOfItems()).toEqual([
      `Sheet, Week-one retention, copied ${copiedOn(frozen.copiedAt)}`,
      "You can't open this",
    ]);
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.queryByRole("combobox", { name: "Search Zeke" })).toBeNull();
    expect(screen.getByRole("button", { name: /Picture/ })).toBeTruthy();
    expect(network).toEqual([]);
    expect(zeke.boardCardCalls).toEqual([]);
  });
});

const listOf = (name: string) =>
  within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((item) => item.textContent?.replace(/^[✓–]/, ""));

describe("publishing a private whiteboard", () => {
  const target = { kind: "doc", docId: "aaaaaaaa-1111-4111-8111-111111111111" } as const;

  it("saves first, then says what goes, what never does, and what a card is there", async () => {
    const published: Array<unknown> = [];
    const { user, library } = await openBoard(
      {
        title: "Why new users leave",
        body: boardOf(sticky("a", "Setup"), {
          id: "b",
          type: "card",
          box: [0, 300, 300, 140],
          target,
        }),
      },
      {
        publish: async (request) => {
          published.push(request);
          return {
            status: "published",
            copy: {
              requestId: request.requestId,
              spaceId: "q1",
              spaceName: "Q1 planning",
              docId: "doc-1",
              title: request.title,
              publishedAt: now,
            },
          };
        },
      },
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Sorted" } });
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    const dialog = await screen.findByRole("dialog", { name: "Publish a copy of “Sorted”" });
    expect(library.stored("board-1").document.title).toBe("Sorted");
    expect(listOf("Included")).toEqual([
      "Everything drawn and written on it",
      "The card on it, as a link",
    ]);
    expect(listOf("Never included")).toEqual([
      "What your copy keeps of the cards",
      "This chat and your prompts",
      "Other files in your library",
      "The whiteboard's version history",
    ]);
    expect(
      within(dialog).getByText("A card shows each person only what they can open."),
    ).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Publish to Q1 planning" }));
    await screen.findByRole("dialog", { name: "Published to Q1 planning" });
    expect(published).toMatchObject([
      { fileId: "board-1", spaceId: "q1", title: "Sorted", expectedScope: scope },
    ]);
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByText(/Published to Q1 planning/)).toBeTruthy();
  });

  it("says when something of a newer app is left out, and nothing of cards there are none of", async () => {
    const body = boardOf(sticky("a", "Setup"));
    const { user } = await openBoard({
      body: { ...body, items: [...body.items, { id: "z", type: "hologram" }] },
    });
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    await screen.findByRole("dialog");
    expect(screen.getByText("1 item from a newer version of Zeke is left out.")).toBeTruthy();
    expect(listOf("Included")).toEqual(["Everything drawn and written on it"]);
    expect(listOf("Never included")).not.toContain("What your copy keeps of the cards");
  });
});

const agentRun = (change: Partial<StudioBoardRun> = {}): StudioBoardRun => ({
  runId: "run-1",
  chatId: "chat-1",
  provider: "claude-code",
  status: change.isActive === true ? "running" : "completed",
  isActive: false,
  asked: null,
  problem: null,
  wasRefused: false,
  made: [],
  summary: {
    added: { frame: 3 },
    moved: { sticky: 10 },
    changed: {},
    deleted: {},
    renamed: false,
  },
  shownIds: ["a"],
  ...change,
});

const openWith = async (...runs: ReadonlyArray<StudioBoardRun>) => {
  const opened = await openBoard({ body: boardOf(sticky("a", "Sorted")) }, { runs });
  const settled = () =>
    opened.zeke.studioCalls
      .filter(({ name }) => name === "settleStudioBoardRun")
      .map(({ args }) => args[0]);
  return { ...opened, settled };
};

describe("the agents on an open whiteboard", () => {
  it("says what an agent did, and just clears that on Keep", async () => {
    const { user, settled } = await openWith(agentRun());
    await screen.findByText("Claude Code added 3 groups and moved 10 stickies.");
    await user.click(screen.getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByTestId("studio-board-runs")).toBeNull());
    expect(settled()).toEqual([
      { fileId: "board-1", runId: "run-1", action: "keep", expectedScope: scope },
    ]);
  });

  it("saves the person's last edits before it takes an agent's back, and says what stayed", async () => {
    const { library, user, settled } = await openWith(agentRun());
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.type(name, " today");
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await screen.findByText("2 changes stayed, because those items changed again since.");
    expect(settled()).toHaveLength(1);
    expect(library.stored("board-1").version.versionNumber).toBeGreaterThan(1);
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("studio-board-runs")).toBeNull();
  });

  it("offers nothing to settle while an agent works, and shows it on the board", async () => {
    await openWith(agentRun({ isActive: true }));
    const bar = await screen.findByTestId("studio-board-runs");
    expect(within(bar).getByRole("status").textContent).toBe("Claude Code is working for you");
    expect(
      within(bar)
        .getAllByRole("button")
        .map(({ textContent }) => textContent),
    ).toEqual(["Stop"]);
    const listStudioBoardRuns = vi.fn<StudioZekeApi["listStudioBoardRuns"]>(async () => ({
      ok: true,
      data: [
        agentRun({ isActive: true }),
        agentRun({ runId: "run-2", provider: "codex", isActive: true, shownIds: ["b"] }),
      ],
    }));
    const { result } = renderHook(() =>
      useStudioBoardRuns({
        fileId: "board-1",
        versionId: "v1",
        scope,
        isOn: true,
        save: () => Promise.resolve(true),
        api: {
          listStudioBoardRuns,
          settleStudioBoardRun: vi.fn<StudioZekeApi["settleStudioBoardRun"]>(),
          stopStudioBoardRuns: vi.fn<StudioZekeApi["stopStudioBoardRuns"]>(),
        },
      }),
    );
    await waitFor(() => expect(result.current.people).toHaveLength(2));
    expect(result.current.people.map(({ name, cursor }) => [name, cursor.itemIds])).toEqual([
      ["Codex · editing", ["b"]],
      ["Claude Code · editing", ["a"]],
    ]);
    expect(result.current.people[0]!.color).not.toBe(result.current.people[1]!.color);
  });
});
