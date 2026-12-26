// @vitest-environment jsdom
import { studioBoardFromYDoc, studioBoardToYDoc } from "@zeke/doc-format/whiteboardFile";
import {
  addWhiteboardItems,
  type NewWhiteboardItem,
  readWhiteboardFromYDoc,
} from "@zeke/doc-format/whiteboardEditing";
import type {
  RunnerProviderCapability,
  StudioBoardAsk,
  StudioDocumentEnvelope,
  StudioLibraryFile,
  StudioLibraryFileVersion,
  StudioRun,
} from "@zeke/shared";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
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
import { StudioPage } from "../src/renderer/components/studio/studio-page.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { copiedOn } from "../src/renderer/lib/studioBoardCards.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import { resetPendingDocSavesForTests } from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import { useStudioBoardRuns } from "../src/renderer/lib/useStudioBoardRuns.ts";
import type { StudioBoardRun, StudioStartRunRequest, StudioZekeApi } from "../src/studioIpc.ts";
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
    readonly studio?: Partial<StudioZekeApi>;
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
    studioHandlers: { ...library.handlers, ...runHandlers, ...options.studio },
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
  it("has over it what a download from the board's row left out", async () => {
    const { user } = await openBoard(
      { body: boardOf(sticky("a", "Setup")) },
      {
        studio: {
          saveStudioDocumentExport: async () => ({
            ok: true,
            data: { saved: true, fileName: "Board.png", warnings: ["2 pictures were left out."] },
          }),
        },
      },
    );
    await user.click(screen.getByRole("button", { name: /^Actions for / }));
    await user.click(await screen.findByRole("menuitem", { name: /^Picture/ }));
    const preview = screen.getByRole("complementary", { name: /^Preview of/ });
    expect(await within(preview).findByText("2 pictures were left out.")).toBeTruthy();
    expect(within(preview).getAllByTestId("file-preview-disclosure")).toHaveLength(1);
  });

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

  it("offers downloads, and never the file itself", async () => {
    const { user } = await openBoard({ body: boardOf(sticky("a", "Setup")) });
    await user.click(screen.getByRole("button", { name: "Whiteboard options" }));
    const names = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(names).toEqual([
      "Picture.png",
      "PDF.pdf",
      "Duplicate",
      "New thread with this whiteboard",
    ]);
    await user.click(screen.getByRole("menuitem", { name: /^PDF/ }));
    expect(await screen.findByRole("dialog", { name: "Download as a PDF" })).toBeTruthy();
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
      "This thread and your prompts",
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

  it("says so when Keep could not be saved, and still offers the choice", async () => {
    const message = "Zeke could not save this. Try again.";
    const { user } = await openBoard(
      { body: boardOf(sticky("a", "Sorted")) },
      {
        runs: [agentRun()],
        studio: {
          settleStudioBoardRun: async () => ({ ok: false, error: "storage_error", message }),
        },
      },
    );
    await user.click(await screen.findByRole("button", { name: "Keep" }));
    await screen.findByText(message);
    screen.getByText("Claude Code added 3 groups and moved 10 stickies.");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Keep" }).disabled).toBe(false);
  });

  it("settles once, however fast the second click comes", async () => {
    const { settled } = await openWith(agentRun());
    const discard = await screen.findByRole("button", { name: "Discard" });
    const keep = screen.getByRole("button", { name: "Keep" });
    act(() => {
      discard.click();
      discard.click();
      keep.click();
    });
    await screen.findByText(/changes stayed/);
    expect(settled()).toMatchObject([{ action: "discard" }]);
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

const agentCapability = (
  provider: "claude-code" | "codex",
  status: "ready" | "signed_out" = "ready",
): RunnerProviderCapability => ({
  provider,
  status,
  binaryPath: null,
  version: "1",
  minimumVersion: null,
  configDir: null,
  authCommand: null,
  installCommand: null,
  models: [`${provider}-model`],
  detail: null,
});
const chatSummary = (chatId: string) => ({
  chat: {
    chatId,
    title: "Chat",
    titleSource: "auto" as const,
    ...topLevelStudioChatPlace,
    projectId: null,
    codebaseId: null,
    executionMode: "project_only" as const,
    worktreePath: null,
    worktreeBranch: null,
    status: "active" as const,
    workDir: null,
    draftText: "",
    lastTarget: {
      provider: "claude-code" as const,
      providerInstanceId: "claude-code:default",
      model: "claude-code-model",
      options: { permissionMode: "supervised" as const },
    },
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  },
  activeRunStatus: null,
  pendingApprovalCount: 0,
  hasInterruptedRun: false,
});
const workingRun = (chatId: string): StudioRun => ({
  runId: "run-9",
  chatId,
  userMessageId: "m",
  assistantMessageId: null,
  clientRequestId: "r",
  requestHash: "h",
  target: chatSummary(chatId).chat.lastTarget,
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "running",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: now,
  startedAt: now,
  finishedAt: null,
  suspendedAt: null,
});

/** Two stickies on an open board, and what was asked of main. */
const readyToAsk = async (
  options: Parameters<typeof launch>[0] = {},
  state: Partial<ReturnType<typeof studioStore.getState>> = {},
) => {
  const body = boardOf(sticky("a", "Slow setup"), sticky("b", "No teammates"));
  const opened = await openBoard({ title: "Plan", body }, options);
  act(() =>
    studioStore.setState({
      capabilities: [agentCapability("claude-code"), agentCapability("codex")],
      selectedProvider: "claude-code",
      selectedModel: "claude-code-model",
      ...state,
    }),
  );
  const { zeke, user } = opened;
  const calls = (name: string) =>
    zeke.studioCalls.filter((call) => call.name === name).map(({ args }) => args[0]);
  return {
    ...opened,
    calls,
    asked: async () => {
      await waitFor(() => expect(calls("startStudioRun")).toHaveLength(1));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the window sent, as it is typed to
      return calls("startStudioRun")[0] as StudioStartRunRequest;
    },
    box: async () => {
      await user.click(screen.getByRole("button", { name: "Ask an agent" }));
      return screen.getByRole("combobox");
    },
  };
};
const besideChat = {
  activeView: "chats",
  selectedChatId: "chat-1",
  chats: [chatSummary("chat-1")],
} as const;

const fieldHasFocus = () =>
  waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox")));

describe("asking an agent from the open whiteboard", () => {
  it("saves the board, then asks about what is selected in a new chat beside it", async () => {
    const { user, canvas, calls, asked, library } = await readyToAsk();
    await user.type(screen.getByRole("textbox", { name: "Name" }), " B");
    canvas.focus();
    await user.keyboard("{Meta>}a{/Meta}q");
    const field = screen.getByRole("combobox", {
      name: "What should happen with these 2 stickies?",
    });
    expect(document.activeElement).toBe(field);
    await user.type(field, "Which matters most?{Enter}");
    const request = await asked();
    expect(library.stored("board-1").document.title).toBe("Plan B");
    expect(request).toMatchObject({
      prompt: "Which matters most?",
      board: { fileId: "board-1", itemIds: ["a", "b"], job: null },
      target: { provider: "claude-code", options: { permissionMode: "supervised" } },
      expectedScope: scope,
    });
    expect(calls("createStudioChat")).toHaveLength(1);
    await waitFor(() => expect(studioStore.getState().selectedChatId).toBe(request.chatId));
    expect(studioStore.getState().activeView).toBe("chats");
    expect(studioStore.getState().previewTarget?.fileId).toBe("board-1");
    expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull();
    expect(document.activeElement).toBe(canvas);
  });

  it("asks for a job by keyboard, about the whole board, in the chat beside it", async () => {
    const { user, box, calls, asked } = await readyToAsk(
      {},
      {
        ...besideChat,
        draftsByChat: { "chat-1": "Half a thought" },
      },
    );
    expect((await box()).getAttribute("aria-label")).toBe("What should happen with this board?");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("option", { selected: true }).textContent).toContain("Challenge it");
    await user.keyboard("{Enter}");
    expect(await asked()).toMatchObject({
      chatId: "chat-1",
      prompt: "Challenge it",
      board: { itemIds: [], job: "challenge" },
    });
    expect(calls("createStudioChat")).toEqual([]);
    expect(studioStore.getState().draftsByChat["chat-1"]).toBe("Half a thought");
  });

  it("offers slides, a sheet or a page behind Turn it into…, and Escape goes back", async () => {
    const { user, box, asked } = await readyToAsk();
    await box();
    await user.click(screen.getByRole("option", { name: /Turn it into/ }));
    expect(screen.getAllByRole("option").map(({ textContent }) => textContent)).toEqual([
      "SlidesA new private deck",
      "A sheetA new private spreadsheet",
      "A written pageA new private doc",
    ]);
    await user.keyboard("{Escape}");
    expect(screen.getAllByRole("option")).toHaveLength(6);
    await user.keyboard("{Enter}{ArrowDown}{Enter}");
    expect(await asked()).toMatchObject({
      prompt: "Turn it into a sheet",
      board: { job: "sheet" },
    });
  });

  it("starts a second one at once in a new chat, or lets it wait in this one", async () => {
    const state = { ...besideChat, activeRuns: [workingRun("chat-1")] };
    const first = await readyToAsk({}, state);
    await first.user.type(await first.box(), "And this?{Enter}");
    expect((await first.asked()).chatId).not.toBe("chat-1");
    cleanup();
    const second = await readyToAsk({}, state);
    await second.box();
    await second.user.click(screen.getByRole("button", { name: "When: now, in a new thread" }));
    await second.user.click(
      await screen.findByRole("menuitemradio", { name: "Next in this thread" }),
    );
    await fieldHasFocus();
    await second.user.keyboard("And this?{Enter}");
    expect((await second.asked()).chatId).toBe("chat-1");
  });

  it("gives another agent a chat of its own", async () => {
    const { user, box, asked } = await readyToAsk({}, besideChat);
    await box();
    await user.click(screen.getByRole("button", { name: "Agent: Claude Code" }));
    await user.click(await screen.findByRole("menuitemradio", { name: /Codex/ }));
    await fieldHasFocus();
    await user.keyboard("Look at this{Enter}");
    const { chatId, target } = await asked();
    expect(chatId).not.toBe("chat-1");
    expect(target).toMatchObject({ provider: "codex", model: "codex-model" });
  });

  it("says how to set an agent up when none is", async () => {
    const { user, canvas } = await readyToAsk(
      {},
      { capabilities: [agentCapability("claude-code", "signed_out")] },
    );
    await user.click(screen.getByRole("button", { name: "Ask an agent" }));
    const box = screen.getByRole("dialog", { name: "Ask an agent" });
    expect(document.activeElement).toBe(box);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull();
    expect(document.activeElement).toBe(canvas);
    await user.click(screen.getByRole("button", { name: "Ask an agent" }));
    const again = screen.getByRole("dialog", { name: "Ask an agent" });
    expect(within(again).queryByRole("combobox")).toBeNull();
    expect(within(again).getByRole("button", { name: "Sign in to Claude" })).toBeTruthy();
    await user.click(within(again).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull();
  });

  it("keeps the words and leaves no empty chat when it is refused", async () => {
    const message = "Connect this tool in Studio before sending a message.";
    const startStudioRun = async () => ({ ok: false, error: "invalid_state", message }) as const;
    const { user, box, calls } = await readyToAsk({ studio: { startStudioRun } });
    const field = await box();
    await user.type(field, "Why?{Enter}");
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(field).toHaveProperty("value", "Why?");
    expect(calls("deleteStudioChat")).toHaveLength(1);
    expect(studioStore.getState().selectedChatId).toBeNull();
  });

  it("asks once, however fast the second click or Enter comes", async () => {
    const { box, calls, asked } = await readyToAsk();
    const field = await box();
    const option = screen.getByRole("option", { name: /Challenge it/ });
    act(() => {
      option.click();
      option.click();
      fireEvent.keyDown(field, { key: "Enter" });
    });
    await asked();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ask an agent" })).toBeNull());
    expect(calls("startStudioRun")).toHaveLength(1);
  });

  it("asks nothing once the app is in another workspace", async () => {
    const { user, box, calls } = await readyToAsk();
    await user.type(await box(), "Why?");
    act(() => studioStore.setState({ scope: { ...scope, workspaceId: "w-other" } }));
    await user.keyboard("{Enter}");
    expect((await screen.findByRole("alert")).textContent).toContain("nothing was asked");
    expect([...calls("createStudioChat"), ...calls("startStudioRun")]).toEqual([]);
  });

  it("is not on an earlier version", async () => {
    await readyToAsk();
    act(() => {
      const { previewState } = studioStore.getState();
      if (previewState.status !== "ready" || previewState.payload.kind !== "whiteboard") return;
      const payload = { ...previewState.payload, isLatest: false };
      const target = { fileId: "board-1", versionNumber: 1 };
      studioStore.setState({
        previewTarget: target,
        previewState: { status: "ready", payload: { ...payload, versionNumber: 1 } },
      });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Ask an agent" })).toBeNull());
  });
});

/** The board after a deck was asked for, and what shows once it is made. */
const askForDeck = async (
  whileWaiting: string,
  isSavedLate = false,
  status: StudioBoardRun["status"] = "completed",
) => {
  let runs: ReadonlyArray<StudioBoardRun> = [];
  const run = { ...workingRun("chat-1"), runId: "run-asked" };
  const { user, box, asked, canvas, library } = await readyToAsk(
    {
      studio: {
        listStudioBoardRuns: async () => ({ ok: true, data: runs }),
        startStudioRun: async () => ({ ok: true, data: { run, replayed: false } }),
      },
    },
    besideChat,
  );
  library.add("deck-1", { title: "Deck" });
  await box();
  await user.keyboard("{ArrowUp}{Enter}{Enter}");
  await asked();
  await waitFor(() => expect(document.activeElement).toBe(canvas));
  if (whileWaiting !== "") await user.keyboard(whileWaiting);
  const ended = agentRun({
    runId: run.runId,
    chatId: "chat-1",
    status,
    asked: { words: "Turn it into slides", job: "slides" },
    summary: { added: {}, moved: {}, changed: {}, deleted: {}, renamed: false },
  });
  const made = [{ fileId: "deck-1", name: "Deck.slides.json" }];
  runs = [isSavedLate ? ended : { ...ended, made }];
  act(() => studioStore.setState({ activeRuns: [workingRun("elsewhere")] }));
  if (isSavedLate) {
    await screen.findByText(/finished and changed nothing on the board/);
    runs = [{ ...ended, made }];
    const { file } = library.stored("deck-1");
    act(() => studioStore.setState({ libraryFiles: [{ ...file, sourceChatId: "chat-1" }] }));
  }
  return user;
};
const shownFile = () => studioStore.getState().previewTarget?.fileId;

describe("several agents on the open whiteboard", () => {
  it("counts who works and who waits, and Stop all asks for this board alone", async () => {
    const { user, zeke } = await openWith(
      agentRun({ runId: "4", isActive: true, status: "queued" }),
      agentRun({ runId: "3", isActive: true, provider: "codex", status: "waiting_approval" }),
      agentRun({ runId: "2", isActive: true }),
      agentRun({ runId: "1", isActive: true }),
    );
    const said = within(await screen.findByTestId("studio-board-runs")).getAllByRole("status");
    expect(said.map(({ textContent }) => textContent)).toEqual([
      "3 agents are working for you · 1 waiting",
      "Codex needs your permission in its thread to go on.",
    ]);
    expect(screen.getByRole("button", { name: "Show Codex’s thread" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Stop all" }));
    const stops = zeke.studioCalls.filter(({ name }) => name === "stopStudioBoardRuns");
    expect(stops.map(({ args }) => args[0])).toEqual([{ fileId: "board-1", expectedScope: scope }]);
  });

  it("tells those that ended apart, and keeps them one by one or all at once", async () => {
    const nothing = { added: {}, moved: {}, changed: {}, deleted: {}, renamed: false };
    const asked = { words: "Sort by theme", job: "sort" } as const;
    const problem = "You've reached your usage limit";
    const { user, settled } = await openWith(
      agentRun({ runId: "5", summary: nothing, asked: { words: "Is it  right?", job: null } }),
      agentRun({ runId: "4", status: "failed", problem, asked }),
      agentRun({ runId: "3", status: "cancelled", summary: nothing, asked }),
      agentRun({ runId: "2", wasRefused: true, provider: "codex" }),
      agentRun({ runId: "1" }),
    );
    const did = "added 3 groups and moved 10 stickies";
    const rows = within(await screen.findByTestId("studio-board-runs")).getAllByRole("group");
    expect(
      rows.map((row) => [
        row.getAttribute("aria-label"),
        within(row).getByRole("status").textContent,
      ]),
    ).toEqual([
      [
        "Claude Code 4, Is it right?",
        "Claude Code 4 finished and changed nothing on the board. Its answer is in the thread.",
      ],
      [
        "Claude Code 3, Sort by theme",
        `Claude Code 3 could not finish. ${problem}. Before that it ${did}.`,
      ],
      ["Claude Code 2, Sort by theme", "Claude Code 2 was stopped. Nothing on the board changed."],
      ["Codex", `Codex ${did}. You did not allow something it asked for.`],
      ["Claude Code", `Claude Code ${did}.`],
    ]);
    await user.click(within(rows[2]!).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.getAllByRole("group", { name: /^C/ })).toHaveLength(4));
    // The others keep their names.
    expect(screen.getByRole("group", { name: "Claude Code 3, Sort by theme" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep all" }));
    await waitFor(() => expect(screen.queryByTestId("studio-board-runs")).toBeNull());
    expect(settled()).toMatchObject(
      ["3", "5", "4", "2", "1"].map((runId) => ({ runId, action: "keep" })),
    );
  });

  it("opens what it made when the person waited for it", async () => {
    await askForDeck("");
    await waitFor(() => expect(shownFile()).toBe("deck-1"));
  });

  it("offers and opens a file that is saved only after the run ended", async () => {
    await askForDeck("", true);
    await waitFor(() => expect(shownFile()).toBe("deck-1"));
    cleanup();
    studioStore.getState().actions.resetForTests();
    await askForDeck("v", true);
    const row = await screen.findByRole("group", { name: "Claude Code, Turn it into slides" });
    await within(row).findByText("Claude Code made “Deck”.");
    expect(within(row).getByRole("button", { name: "Open" })).toBeTruthy();
    expect(shownFile()).toBe("board-1");
  });

  it("never opens by itself what an agent left unfinished, and says that it did not finish", async () => {
    for (const [status, said] of [
      ["failed", "Claude Code could not finish."],
      ["cancelled", "Claude Code was stopped."],
    ] as const) {
      await askForDeck("", false, status);
      const row = await screen.findByRole("group", { name: "Claude Code, Turn it into slides" });
      expect(within(row).getByRole("status").textContent).toBe(
        `${said} Nothing on the board changed. What it made is unfinished: “Deck”.`,
      );
      expect(within(row).getByRole("button", { name: "Open" })).toBeTruthy();
      expect(shownFile()).toBe("board-1");
      cleanup();
      studioStore.getState().actions.resetForTests();
    }
  });

  it("only offers what it made when the person went on with the board", async () => {
    const user = await askForDeck("v");
    const row = await screen.findByRole("group", { name: "Claude Code, Turn it into slides" });
    expect(within(row).getByRole("status").textContent).toBe("Claude Code made “Deck”.");
    expect(shownFile()).toBe("board-1");
    await user.click(within(row).getByRole("button", { name: "Open" }));
    await waitFor(() => expect(shownFile()).toBe("deck-1"));
  });
});

const message = (messageId: string, content: string, board?: StudioBoardAsk) => ({
  messageId,
  chatId: "chat-1",
  runId: null,
  role: "user" as const,
  content,
  attachments: [],
  finalized: true,
  ...(board === undefined ? {} : { board }),
  createdAt: now,
  updatedAt: now,
});

describe("a question from a whiteboard in the chat", () => {
  it("shows the person's words, and the board they asked about", async () => {
    const { user } = await readyToAsk();
    const ask = { fileId: "board-1", title: "Plan", itemIds: ["a", "b"], about: "2 stickies" };
    act(() =>
      studioStore.setState({
        ...besideChat,
        previewTarget: null,
        chatPages: {
          "chat-1": {
            chat: chatSummary("chat-1").chat,
            messages: [
              message("1", "Sort by theme", { ...ask, job: "sort" }),
              message("2", "But keep Mondays apart", {
                ...ask,
                itemIds: [],
                about: "",
                job: "sort",
              }),
              message("3", "Hello"),
            ],
            runs: [],
            approvals: [],
            activities: {},
            handoffReceipts: {},
            scope,
            chatId: "chat-1",
            chatRevision: 1,
          },
        },
      }),
    );
    cleanup();
    render(<StudioPage />);
    const lines = screen.getAllByRole("button", { name: "Plan" }).map((link) => link.closest("p"));
    expect(lines.map((line) => line?.textContent)).toEqual([
      "On Plan · 2 stickies",
      "On Plan · Sort by theme",
    ]);
    await user.click(screen.getAllByRole("button", { name: "Plan" })[0]!);
    expect(studioStore.getState().previewTarget?.fileId).toBe("board-1");
  });
});
