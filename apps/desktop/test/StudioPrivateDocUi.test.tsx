// @vitest-environment jsdom
import { collectDocImageIdsFromYjsUpdate } from "@zeke/doc-format";
import { docUpdateReadingAs } from "@zeke/doc-format/docMerge";
import type {
  StudioDocumentAssetRef,
  StudioDocumentEnvelope,
  StudioDocumentPatchRequest,
  StudioLibraryFile,
  StudioLibraryFileVersion,
} from "@zeke/shared";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { mergePrivateDocUpdate } from "../src/main/studio/studioDocYjs.ts";
import { StudioFilesView } from "../src/renderer/components/studio/studio-files-view.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  afterStudioSaves,
  saveBeforeWorkspaceSwitch,
  waitForClosingSave,
  pendingDocSaveCountForTests,
  resetPendingDocSavesForTests,
  selectWorkspaceAfterStudioSaves,
  signOutAfterStudioSaves,
} from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import {
  base64ToBytes,
  bytesToBase64,
  studioDocSaveOps,
} from "../src/renderer/lib/studioDocEditing.ts";
import type { StudioLibraryFileDocPreviewPayload, StudioZekeApi } from "../src/studioIpc.ts";
import type { StudioPublishRequest } from "../src/studioPublishIpc.ts";
import { installEditorShims } from "./docsFixtures.tsx";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * A private prose doc in Studio (#441): New doc starts one on this
 * computer, it opens in the same editor as a Space doc with nothing of a
 * shared doc's (comments, carets, Share, link previews), its title, words
 * and images save into Studio's library as versions, it opens again as it
 * was saved, an older version shows read-only and restores, Publish saves
 * the last edit first, and none of it touches the network.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  resetPendingDocSavesForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope = { accountId: "ada-id", workspaceId: "w-engine" } as const;

/** A PNG's signature and `IHDR`, `width` by `height`. */
const pngOf = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
};

/** The text of a doc's state, as the editor's fragment holds it. */
const docTextOf = (state: Uint8Array) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  return ydoc.getXmlFragment("default").toJSON();
};

/** A brand-new doc's state, as main starts one: one empty paragraph. */
const emptyPrivateDocUpdate = () => {
  const ydoc = new Y.Doc();
  ydoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
  return Y.encodeStateAsUpdate(ydoc);
};

interface StoredVersion {
  readonly version: StudioLibraryFileVersion;
  readonly document: StudioDocumentEnvelope;
}

/**
 * Studio's library as main keeps it, in memory: docs and their versions,
 * and the images imported for them, read back as `data:` addresses.
 */
const fakeLibrary = () => {
  const files = new Map<string, StudioLibraryFile>();
  const versions = new Map<string, Array<StoredVersion>>();
  const images = new Map<string, string>();
  const patches: Array<StudioDocumentPatchRequest> = [];
  let ids = 0;
  const now = "2026-12-18T12:00:00.000Z";

  const fileOf = (fileId: string, title: string, latest: StudioLibraryFileVersion) => {
    const file: StudioLibraryFile = {
      fileId,
      sourceChatId: null,
      projectId: null,
      sourceChatTitle: null,
      origin: "generated",
      relativePath: `${title}.doc.json`,
      storagePath: `library/${fileId}/current/${title}.doc.json`,
      originalPath: null,
      displayName: `${title}.doc.json`,
      mimeType: "application/json",
      sizeBytes: 512,
      latestVersionId: latest.versionId,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    files.set(fileId, file);
    return file;
  };

  const addVersion = (fileId: string, document: StudioDocumentEnvelope) => {
    const held = versions.get(fileId) ?? [];
    const versionNumber = held.length + 1;
    const version: StudioLibraryFileVersion = {
      versionId: `${fileId}-v${versionNumber}`,
      fileId,
      versionNumber,
      runId: null,
      snapshotPath: `library/${fileId}/versions/${versionNumber}`,
      sha256: `sha-${versionNumber}`,
      sizeBytes: 512,
      pinned: false,
      createdAt: now,
    };
    held.push({ version, document });
    versions.set(fileId, held);
    return { version, file: fileOf(fileId, document.title, version) };
  };

  const preview = (fileId: string, versionNumber?: number): StudioLibraryFileDocPreviewPayload => {
    const held = versions.get(fileId)!;
    const shown = versionNumber === undefined ? held[held.length - 1]! : held[versionNumber - 1]!;
    const body = studioDocBodyOf(shown.document.body)!;
    const resolvedAssets: Record<string, { dataUrl: string; mimeType: string }> = {};
    for (const asset of shown.document.assets) {
      const dataUrl = images.get(asset.libraryFileId);
      if (dataUrl !== undefined) {
        resolvedAssets[asset.assetId] = { dataUrl, mimeType: asset.mimeType ?? "image/png" };
      }
    }
    const file = files.get(fileId)!;
    return {
      kind: "doc",
      fileId,
      versionId: shown.version.versionId,
      versionNumber: shown.version.versionNumber,
      isLatest: shown === held[held.length - 1],
      displayName: file.displayName,
      relativePath: file.relativePath,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      bytes: new Uint8Array(0),
      file,
      version: shown.version,
      title: shown.document.title,
      body,
      assets: shown.document.assets,
      resolvedAssets,
    };
  };

  const handlers: Partial<StudioZekeApi> = {
    listStudioLibraryFiles: async () => ({ ok: true, data: [...files.values()] }),
    listStudioLibraryFileVersions: async ({ fileId }) => ({
      ok: true,
      data: (versions.get(fileId) ?? []).map((held) => held.version).toReversed(),
    }),
    createStudioDocument: async (request) => {
      ids += 1;
      const fileId = `doc-${ids}`;
      const { file, version } = addVersion(fileId, {
        schemaVersion: 1,
        kind: "doc",
        docId: fileId,
        title: request.title,
        elements: [],
        assets: [],
        charts: [],
        metadata: {},
        body: { snapshot: bytesToBase64(emptyPrivateDocUpdate()), formatVersion: 1 },
      });
      return { ok: true, data: { file, version, document: versions.get(fileId)![0]!.document } };
    },
    patchStudioDocument: async (request) => {
      patches.push(request);
      const held = versions.get(request.fileId)!;
      const latest = held[held.length - 1]!;
      const isMerge = request.ops.some((op) => op.op === "merge_body");
      if (!isMerge && request.expectedBaseVersionNumber !== latest.version.versionNumber) {
        return {
          ok: false,
          error: "version_conflict",
          message: "The document changed.",
          latestVersion: {
            versionId: latest.version.versionId,
            versionNumber: latest.version.versionNumber,
          },
        };
      }
      let next = latest.document;
      for (const op of request.ops) {
        if (op.op === "set_title") next = { ...next, title: op.title };
        if (op.op === "upsert_asset") {
          const others = next.assets.filter(({ assetId }) => assetId !== op.asset.assetId);
          next = { ...next, assets: [...others, op.asset] };
        }
        if (op.op === "replace_body") next = { ...next, body: op.body };
        if (op.op === "merge_body") {
          const merged = mergePrivateDocUpdate(
            base64ToBytes(studioDocBodyOf(next.body)!.snapshot),
            base64ToBytes(studioDocBodyOf(op.body)!.snapshot),
          );
          next = { ...next, body: { snapshot: bytesToBase64(merged!), formatVersion: 3 } };
        }
      }
      const { file, version } = addVersion(request.fileId, next);
      return {
        ok: true,
        data: {
          file,
          version,
          document: next,
          previousVersionNumber: latest.version.versionNumber,
        },
      };
    },
    readStudioLibraryFilePreview: async ({ fileId, versionNumber }) => ({
      ok: true,
      data: preview(fileId, versionNumber),
    }),
    restoreStudioLibraryFileVersion: async ({ fileId, versionNumber }) => {
      const held = versions.get(fileId)!;
      const { file, version } = addVersion(fileId, held[versionNumber - 1]!.document);
      return { ok: true, data: { file, version, preservedExternalEditVersion: null } };
    },
    importStudioDocImage: async ({ bytes }) => {
      ids += 1;
      const libraryFileId = `img-${ids}`;
      images.set(libraryFileId, `data:image/png;base64,${bytesToBase64(bytes)}`);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return {
        ok: true,
        data: {
          libraryFileId,
          mimeType: "image/png",
          width: view.getUint32(16),
          height: view.getUint32(20),
        },
      };
    },
  };

  const latestOf = (fileId: string) => {
    const held = versions.get(fileId)!;
    return held[held.length - 1]!;
  };
  const latestText = (fileId: string) =>
    docTextOf(base64ToBytes(studioDocBodyOf(latestOf(fileId).document.body)!.snapshot));
  return { handlers, patches, versions, latestOf, latestText };
};

/** Someone else's edit of the saved doc: `change` made on a copy of it, saved as a new version. */
const saveElsewhere = async (
  library: ReturnType<typeof fakeLibrary>,
  change: (paragraphs: Y.XmlFragment) => void,
  title?: string,
) => {
  const theirs = new Y.Doc();
  const saved = library.latestOf("doc-1").document;
  Y.applyUpdate(theirs, base64ToBytes(studioDocBodyOf(saved.body)!.snapshot));
  theirs.transact(() => change(theirs.getXmlFragment("default")));
  await library.handlers.patchStudioDocument!({
    fileId: "doc-1",
    ops: studioDocSaveOps({
      title: title ?? saved.title,
      savedTitle: saved.title,
      newAssets: [],
      snapshot: Y.encodeStateAsUpdate(theirs),
    }),
    expectedScope: scope,
  });
};

/** Adds a paragraph above all others. */
const addAbove = (words: string) => (fragment: Y.XmlFragment) => {
  const text = new Y.XmlText();
  text.insert(0, words);
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [text]);
  fragment.insert(0, [paragraph]);
};

const stateIn = ({ body }: StudioDocumentEnvelope) =>
  base64ToBytes(studioDocBodyOf(body)!.snapshot);

/** The app hears of the version just saved, as from main's notice of it. */
const hearOfIt = () =>
  act(async () => {
    await studioStore.getState().actions.refreshLivePreview("doc-1");
  });

const leaveWindow = () =>
  act(async () => {
    window.dispatchEvent(new Event("blur"));
  });

const saveWord = () => screen.getByTestId("studio-doc-save-word").textContent;

/** Every way a page could reach the network, each recording what was asked. */
const spyOnNetwork = () => {
  const calls: Array<string> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: unknown) => {
      calls.push(`fetch ${String(input)}`);
      return Promise.reject(new Error("No network in a private doc"));
    }),
  );
  vi.stubGlobal(
    "XMLHttpRequest",
    vi.fn(function XMLHttpRequest() {
      calls.push("XMLHttpRequest");
    }),
  );
  vi.stubGlobal(
    "WebSocket",
    vi.fn(function WebSocket(url: unknown) {
      calls.push(`WebSocket ${String(url)}`);
    }),
  );
  return calls;
};

const launch = (
  options: {
    readonly publish?: (request: StudioPublishRequest) => void;
    readonly strict?: boolean;
  } = {},
) => {
  const library = fakeLibrary();
  const zeke = stubZeke({
    spaces: adaSpaces([fakeSpaceSummary("s-ops", "Operations")]),
    studioHandlers: library.handlers,
    studioPublishHandlers: {
      publishStudioDocument: (request) => {
        options.publish?.(request);
        return new Promise(() => {});
      },
    },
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
    <div className="flex">
      <StudioFilesView />
      <StudioPreviewPane />
    </div>
  );
  render(options.strict === true ? <StrictMode>{panes}</StrictMode> : panes);
  return { library, zeke, user: userEvent.setup() };
};

const editorBody = async () =>
  waitFor(() => {
    const body = screen.getByTestId("studio-doc-editor").querySelector<HTMLElement>(".ProseMirror");
    if (body === null) throw new Error("The doc's body did not render.");
    return body;
  });

/** New doc, then a title and a line typed into it, saved. */
const writeNewDoc = async (
  user: ReturnType<typeof userEvent.setup>,
  library: ReturnType<typeof fakeLibrary>,
) => {
  await user.click(screen.getByRole("button", { name: "New doc" }));
  const title = await screen.findByRole("textbox", { name: "Title" });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(title).toHaveProperty("value", "Untitled");
  await user.clear(title);
  await user.type(title, "Launch plan");
  const body = await editorBody();
  await user.click(body);
  await user.keyboard("Ship it on Monday");
  // Leaving the window saves at once rather than after the pause.
  await act(async () => {
    window.dispatchEvent(new Event("blur"));
  });
  await waitFor(() => expect(library.latestText("doc-1")).toContain("Ship it on Monday"));
  await waitFor(() => expect(screen.getByTestId("studio-doc-save-word").textContent).toBe("Saved"));
  return body;
};

const dropImage = async (bytes: Uint8Array) => {
  const file = new File([bytes.slice()], "chart.png", { type: "image/png" });
  const editor = screen.getByTestId("studio-doc-editor");
  const canvas = editor.querySelector("article")!.parentElement!;
  fireEvent.drop(canvas, {
    dataTransfer: { types: ["Files"], files: [file], dropEffect: "copy" },
  });
  return waitFor(() => {
    const image = editor.querySelector<HTMLImageElement>(".ProseMirror img");
    if (image === null || !image.src.startsWith("data:image/png;base64,")) {
      throw new Error("The image is not drawn yet.");
    }
    return image;
  });
};

describe("A private doc in Studio", () => {
  it("starts with New doc, saves its title and words, and keeps an image as a library file", async () => {
    const { library, zeke, user } = launch();
    const body = await writeNewDoc(user, library);
    expect(library.latestOf("doc-1").document.title).toBe("Launch plan");
    expect(zeke.studioCalls.filter((call) => call.name === "createStudioDocument")).toEqual([
      {
        name: "createStudioDocument",
        args: [{ kind: "doc", title: "Untitled", expectedScope: scope }],
      },
    ]);
    expect(body.getAttribute("contenteditable")).toBe("true");

    const image = await dropImage(pngOf(64, 48));
    expect(image.src.startsWith("data:")).toBe(true);
    const imported = zeke.studioCalls.filter((call) => call.name === "importStudioDocImage");
    expect(imported).toHaveLength(1);
    expect(imported[0]!.args[0]).toMatchObject({ name: "chart.png", expectedScope: scope });

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestOf("doc-1").document.assets).toHaveLength(1));
    const latest = library.latestOf("doc-1").document;
    const asset = latest.assets[0]!;
    expect(asset.libraryFileId).toMatch(/^img-/);
    const snapshot = base64ToBytes(studioDocBodyOf(latest.body)!.snapshot);
    expect(collectDocImageIdsFromYjsUpdate(snapshot)).toContain(asset.assetId);
    // The save that declared it sent the image, then the body that shows it.
    const declaring = library.patches.find((patch) =>
      patch.ops.some((op) => op.op === "upsert_asset"),
    )!;
    expect(declaring.ops.map((op) => op.op)).toEqual(["upsert_asset", "merge_body"]);
  }, 20_000);

  it("saves what was just typed, then downloads that, from the preview or the file's row", async () => {
    const { library, zeke, user } = launch();
    const body = await writeNewDoc(user, library);
    const textAtDownload: Array<string> = [];
    Object.assign(library.handlers, {
      saveStudioDocumentExport: async () => {
        textAtDownload.push(library.latestText("doc-1"));
        return { ok: true, data: { saved: true, fileName: "Launch plan.docx" } };
      },
    });
    const preview = screen.getByRole("complementary", { name: /^Preview of/ });
    await user.click(within(preview).getByRole("button", { name: "File options" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).not.toContain(
      "Save a copy",
    );
    await user.keyboard("{Escape}");
    await user.click(body);
    await user.keyboard("One more. ");
    await user.click(within(preview).getByRole("button", { name: "Download" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Word/ }));
    await waitFor(() => expect(textAtDownload).toHaveLength(1));
    expect(textAtDownload[0]).toContain("One more.");

    await user.click(body);
    await user.keyboard("And another. ");
    await user.click(screen.getByRole("button", { name: "Actions for Launch plan" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Markdown/ }));
    await waitFor(() => expect(textAtDownload).toHaveLength(2));
    expect(textAtDownload[1]).toContain("And another.");
    expect(
      zeke.studioCalls
        .filter((call) => call.name === "saveStudioDocumentExport")
        .map((call) => call.args[0]),
    ).toEqual(["docx", "md"].map((format) => ({ fileId: "doc-1", format, expectedScope: scope })));
  }, 20_000);

  it("never downloads an older version when the last save fails, even once the doc is closed", async () => {
    const { library, zeke, user } = launch();
    const body = await writeNewDoc(user, library);
    const pending: Array<() => void> = [];
    const failSave = () => pending.splice(0).forEach((fail) => fail());
    const { patchStudioDocument } = library.handlers;
    Object.assign(library.handlers, {
      patchStudioDocument: () =>
        new Promise((resolve) => {
          pending.push(() =>
            resolve({ ok: false, error: "storage_error", message: "The disk is full." }),
          );
        }),
    });
    const downloads = () =>
      zeke.studioCalls.filter((call) => call.name === "saveStudioDocumentExport");
    await user.click(body);
    await user.keyboard("Not saved. ");
    await user.click(screen.getByRole("button", { name: "Actions for Launch plan" }));
    await user.click(await screen.findByRole("menuitem", { name: /^PDF/ }));
    await user.click(screen.getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    // The one it waits for fails, then the closing one, which starts after it.
    await act(async () => failSave());
    await act(async () => failSave());
    await waitFor(() =>
      expect(studioStore.getState().actionError).toBe(
        "Your last changes to this file aren't saved, so it wasn't downloaded.",
      ),
    );
    expect(downloads()).toEqual([]);

    // Another file's save that fails is no reason to keep this one back.
    Object.assign(library.handlers, { patchStudioDocument });
    const stop = saveBeforeWorkspaceSwitch("another-file", () => Promise.resolve(false));
    waitForClosingSave("another-file", Promise.resolve(false));
    await studioStore.getState().actions.saveDocumentExport("doc-1", "pdf");
    stop();
    expect(downloads()).toHaveLength(1);

    // Nor are unsaved changes a reason to keep back an earlier version the person picked.
    const stopUnsaved = saveBeforeWorkspaceSwitch("doc-1", () => Promise.resolve(false));
    await studioStore.getState().actions.saveDocumentExport("doc-1", "pdf", 1);
    stopUnsaved();
    expect(downloads()).toHaveLength(2);
  }, 20_000);

  it("opens again as it was saved, with its image", async () => {
    const { library, user } = launch();
    await writeNewDoc(user, library);
    await dropImage(pngOf(32, 32));
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestOf("doc-1").document.assets).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    const saves = library.patches.length;

    await user.click(await screen.findByRole("button", { name: "Launch plan" }));
    const body = await editorBody();
    expect(body.textContent).toContain("Ship it on Monday");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveProperty("value", "Launch plan");
    const image = await waitFor(() => {
      const found = body.querySelector<HTMLImageElement>("img");
      if (found === null) throw new Error("No image yet.");
      return found;
    });
    expect(image.src.startsWith("data:image/png;base64,")).toBe(true);
    // Opening it is not an edit.
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(library.patches).toHaveLength(saves);
  }, 20_000);

  it("shows a payload that is not the latest read-only, with no restore or revision chrome", async () => {
    const { library, user } = launch();
    await writeNewDoc(user, library);
    const before = library.versions.get("doc-1")!.length;
    const body = await editorBody();
    await user.click(body);
    await user.keyboard(" and Tuesday");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("and Tuesday"));
    await waitFor(() => expect(library.versions.get("doc-1")!.length).toBe(before + 1));

    await act(async () => {
      await studioStore.getState().actions.openFilePreview("doc-1", before);
    });
    const older = await editorBody();
    expect(older.getAttribute("contenteditable")).toBe("false");
    expect(older.textContent).toContain("Ship it on Monday");
    expect(older.textContent).not.toContain("and Tuesday");
    // Read-only: no title box and no Publish for an older version.
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Publish to a Space" })).toBeNull();
    await user.click(older);
    await user.keyboard("No edits");
    expect(older.textContent).not.toContain("No edits");

    // No restore button or revision number: earlier states are silent checkpoints.
    expect(screen.queryByRole("button", { name: /^Restore v/ })).toBeNull();
    expect(screen.queryByText(/Read-only version/)).toBeNull();
  }, 20_000);

  it("has nothing of a shared doc: no comments, carets, Share or link previews", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const editor = screen.getByTestId("studio-doc-editor");
    expect(within(editor).queryByRole("button", { name: /comment/i })).toBeNull();
    expect(editor.querySelector("[data-comment-id], .comment-highlight")).toBeNull();
    expect(editor.querySelector(".collaboration-carets__caret, [data-remote-cursor]")).toBeNull();
    expect(within(editor).queryByRole("button", { name: "Share" })).toBeNull();
    expect(within(editor).queryByText(/public link/i)).toBeNull();
    expect(screen.getByText("Only you").closest("p")?.textContent).toContain("Studio·Only you");

    // A pasted link stays a link: there is nobody to ask for its preview.
    const pasted = "https://example.com/launch";
    await user.click(body);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) => (type === "text/plain" ? pasted : ""),
        files: [],
        items: [],
        types: ["text/plain"],
      },
    });
    act(() => {
      body.dispatchEvent(event);
    });
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("example.com/launch"));
    expect(editor.querySelector("[data-link-preview]")).toBeNull();
  }, 20_000);

  it("saves the last edit before Publish to a Space opens", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" before publishing");
    // Publish right away, before the pause after typing would have saved it.
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    await screen.findByRole("dialog");
    expect(library.latestText("doc-1")).toContain("before publishing");
  }, 20_000);

  it("saves its edits together with a version saved elsewhere, and shows both", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await saveElsewhere(library, addAbove("Their line"), "Theirs");
    const before = library.latestOf("doc-1").version.versionNumber;
    await user.click(body);
    await user.keyboard(" mine");
    await leaveWindow();
    await waitFor(() => expect(saveWord()).toBe("Saved"));
    expect(library.latestText("doc-1")).toContain("Their line");
    expect(library.latestText("doc-1")).toContain("Ship it on Monday mine");
    // One version holds both sides, and their title stays.
    expect(library.latestOf("doc-1").version.versionNumber).toBe(before + 1);
    expect(library.latestOf("doc-1").document.title).toBe("Theirs");
    expect(body.isConnected).toBe(true);
    expect(body.textContent).toBe("Their lineShip it on Monday mine");
    expect(screen.getByRole("textbox", { name: "Title" })).toHaveProperty("value", "Theirs");
    expect(screen.queryByRole("alert")).toBeNull();
    // Hearing of that version later changes and saves nothing more.
    const saves = library.patches.length;
    await hearOfIt();
    await leaveWindow();
    expect(library.patches).toHaveLength(saves);
  }, 20_000);

  it("is waited for once it has closed, before the app quits or moves to another workspace", async () => {
    const { library, zeke, user } = launch();
    const body = await writeNewDoc(user, library);
    const patch = window.zeke.patchStudioDocument.bind(window.zeke);
    const arrive = Promise.withResolvers<void>();
    vi.spyOn(window.zeke, "patchStudioDocument").mockImplementation(async (request) => {
      await arrive.promise;
      return patch(request);
    });
    await user.click(body);
    await user.keyboard(" at the very end");
    act(() => studioStore.getState().actions.closeFilePreview());
    expect(screen.queryByTestId("studio-doc-editor")).toBeNull();
    const asked = zeke.askToSaveStudioEdits();
    expect(asked).not.toBeNull();
    const switched = afterStudioSaves(async () => library.latestText("doc-1"));
    arrive.resolve();
    await asked;
    expect(await switched).toContain("at the very end");
    await waitFor(() => expect(zeke.askToSaveStudioEdits()).toBeNull());
  }, 20_000);

  it("saves an edit held for its workspace on top of what was saved there meanwhile", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" held");
    act(() => {
      studioStore.getState().actions.setScope({ accountId: "ada-id", workspaceId: "w-other" });
    });
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    await saveElsewhere(library, addAbove("Their line"), "Theirs");
    act(() => studioStore.getState().actions.setScope(scope));
    await waitFor(() => expect(library.latestText("doc-1")).toContain("Ship it on Monday held"));
    expect(library.latestText("doc-1")).toContain("Their line");
    expect(library.latestOf("doc-1").document.title).toBe("Theirs");
    expect(pendingDocSaveCountForTests()).toBe(0);
    expect(studioStore.getState().actionError).toBeNull();
  }, 20_000);

  it("takes an edit still held from a doc that closed into its next save", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" held");
    const patch = vi.spyOn(window.zeke, "patchStudioDocument");
    patch.mockResolvedValue({
      ok: false,
      error: "scope_mismatch",
      message: "Another workspace is active.",
    });
    act(() => studioStore.getState().actions.closeFilePreview());
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    patch.mockRestore();
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("doc-1");
    });
    const again = await editorBody();
    expect(again.textContent).toBe("Ship it on Monday");
    await user.click(again);
    await user.keyboard("!");
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).toContain(" held"));
    expect(library.latestText("doc-1")).toContain("!");
    expect(again.textContent).toContain(" held");
    expect(pendingDocSaveCountForTests()).toBe(0);
  }, 20_000);

  it("shows a picture that came with an edit held from a doc that closed", async () => {
    const { library, user } = launch();
    await writeNewDoc(user, library);
    const patch = vi.spyOn(window.zeke, "patchStudioDocument");
    patch.mockResolvedValue({
      ok: false,
      error: "scope_mismatch",
      message: "Another workspace is active.",
    });
    const { src } = await dropImage(pngOf(8, 8));
    act(() => studioStore.getState().actions.closeFilePreview());
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    patch.mockRestore();
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("doc-1");
    });
    const again = await editorBody();
    expect(again.querySelector("img")).toBeNull();
    await user.click(again);
    await user.keyboard("!");
    await leaveWindow();
    await waitFor(() => expect(library.latestOf("doc-1").document.assets).toHaveLength(1));
    await waitFor(() => expect(again.querySelector("img")?.src).toBe(src));
  }, 20_000);

  it("keeps an edit it took over from a doc that closed when its own save is refused", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" held");
    const patch = vi.spyOn(window.zeke, "patchStudioDocument");
    patch.mockResolvedValue({
      ok: false,
      error: "scope_mismatch",
      message: "Another workspace is active.",
    });
    act(() => studioStore.getState().actions.closeFilePreview());
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("doc-1");
    });
    const again = await editorBody();
    await user.click(again);
    await user.keyboard(" too much");
    patch.mockResolvedValue({
      ok: false,
      error: "limit_exceeded",
      message: "The doc is too large.",
    });
    act(() => studioStore.getState().actions.closeFilePreview());
    // Its own words are lost, and it says so; those it took over are not.
    await waitFor(() =>
      expect(studioStore.getState().actionError).toBe(
        "Your last changes to “Launch plan” could not be saved.",
      ),
    );
    expect(pendingDocSaveCountForTests()).toBe(1);
    patch.mockRestore();
    act(() => {
      studioStore.getState().actions.setScope({ accountId: "ada-id", workspaceId: "w-other" });
    });
    act(() => studioStore.getState().actions.setScope(scope));
    await waitFor(() => expect(library.latestText("doc-1")).toContain("Monday held"));
    expect(library.latestText("doc-1")).not.toContain("too much");
    expect(pendingDocSaveCountForTests()).toBe(0);
  }, 20_000);

  it("holds the edits of a doc that closed and of the same doc opened again", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const patch = vi.spyOn(window.zeke, "patchStudioDocument");
    const refuse = Promise.withResolvers<void>();
    patch.mockImplementation(async () => {
      await refuse.promise;
      return { ok: false, error: "scope_mismatch", message: "Another workspace is active." };
    });
    await user.click(body);
    await user.keyboard(" closed");
    act(() => studioStore.getState().actions.closeFilePreview());
    await act(async () => {
      await studioStore.getState().actions.openFilePreview("doc-1");
    });
    const again = await editorBody();
    await user.click(again);
    await user.keyboard(" reopened");
    // The app moves to another workspace while both are on their way.
    act(() => {
      studioStore.getState().actions.setScope({ accountId: "ada-id", workspaceId: "w-other" });
    });
    await act(async () => {
      refuse.resolve();
    });
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    patch.mockRestore();
    act(() => studioStore.getState().actions.setScope(scope));
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(0));
    expect(library.latestText("doc-1")).toContain(" closed");
    expect(library.latestText("doc-1")).toContain(" reopened");
    expect(studioStore.getState().actionError).toBeNull();
  }, 20_000);

  it("keeps the words on screen when a save fails, and sends them with the next one", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const patch = vi.spyOn(window.zeke, "patchStudioDocument");
    patch.mockResolvedValueOnce({
      ok: false,
      error: "storage_error",
      message: "The disk is full.",
    });
    await user.click(body);
    await user.keyboard(" first");
    await leaveWindow();
    expect((await screen.findByRole("alert")).textContent).toContain("The disk is full.");
    expect(saveWord()).toBe("Not saved");
    await saveElsewhere(library, addAbove("Their line"));
    await hearOfIt();
    expect(body.textContent).toBe("Their lineShip it on Monday first");
    await user.keyboard(" second");
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).toContain("first second"));
    expect(library.latestText("doc-1")).toContain("Their line");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  }, 20_000);

  it("says so when the last save of a doc that closed failed", async () => {
    const { library, user } = launch({ strict: true });
    const body = await writeNewDoc(user, library);
    vi.spyOn(window.zeke, "patchStudioDocument").mockResolvedValue({
      ok: false,
      error: "storage_error",
      message: "The disk is full.",
    });
    await user.click(body);
    await user.keyboard(" never saved");
    act(() => studioStore.getState().actions.closeFilePreview());
    await waitFor(() =>
      expect(studioStore.getState().actionError).toBe(
        "Your last changes to “Launch plan” could not be saved.",
      ),
    );
  }, 20_000);

  it("adds an image to the doc's own workspace, even when the app has moved on", async () => {
    const { library, zeke, user } = launch();
    await writeNewDoc(user, library);
    act(() => {
      // The app moved on, and the pane has not closed the doc yet.
      studioStore.setState({ scope: { accountId: "ada-id", workspaceId: "w-other" } });
    });
    await dropImage(pngOf(8, 8));
    const imported = zeke.studioCalls.filter((call) => call.name === "importStudioDocImage");
    expect(imported.map((call) => call.args[0])).toMatchObject([{ expectedScope: scope }]);
  }, 20_000);

  it("saves the last edit in its own workspace before the app moves to another", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" before the switch");
    const saves = library.patches.length;
    const otherScope = { accountId: "ada-id", workspaceId: "w-other" } as const;
    const savedWhenSwitched: Array<string> = [];
    const zeke = window.zeke;
    const selectWorkspace = zeke.selectWorkspace.bind(zeke);
    zeke.selectWorkspace = (accountId, workspaceId) => {
      savedWhenSwitched.push(JSON.stringify(library.latestText("doc-1")));
      studioStore.getState().actions.setScope(otherScope);
      return selectWorkspace(accountId, workspaceId);
    };
    // Switch right away, before the pause after typing would have saved it.
    await act(async () => {
      await selectWorkspaceAfterStudioSaves(otherScope.accountId, otherScope.workspaceId);
    });
    expect(savedWhenSwitched).toHaveLength(1);
    expect(savedWhenSwitched[0]).toContain("before the switch");
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(library.patches[saves]).toMatchObject({ fileId: "doc-1", expectedScope: scope });
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    expect(library.patches.slice(saves)).toHaveLength(1);
  }, 20_000);

  it("saves the last edit in its own workspace before switching accounts", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" before the account switch");
    const saves = library.patches.length;
    const savedWhenSwitched: Array<string> = [];
    const zeke = window.zeke;
    const selectAccount = zeke.selectAccount.bind(zeke);
    zeke.selectAccount = (accountId) => {
      savedWhenSwitched.push(JSON.stringify(library.latestText("doc-1")));
      return selectAccount(accountId);
    };
    // Switch right away, before the pause after typing would have saved it.
    await act(async () => {
      await afterStudioSaves(() => window.zeke.selectAccount("grace-id"));
    });
    expect(savedWhenSwitched).toHaveLength(1);
    expect(savedWhenSwitched[0]).toContain("before the account switch");
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(library.patches[saves]).toMatchObject({ fileId: "doc-1", expectedScope: scope });
  }, 20_000);

  it("keeps an edit when the workspace moves without warning, and saves it on return", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" kept across the switch");
    const saves = library.patches.length;
    const otherScope = { accountId: "ada-id", workspaceId: "w-other" } as const;
    // Main moves the app (a notification's click), before the pause after typing.
    act(() => {
      studioStore.getState().actions.setScope(otherScope);
    });
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    expect(library.patches.slice(saves)).toHaveLength(0);
    expect(library.latestText("doc-1")).not.toContain("kept across the switch");

    act(() => {
      studioStore.getState().actions.setScope(scope);
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("kept across the switch"));
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(library.patches[saves]).toMatchObject({ fileId: "doc-1", expectedScope: scope });
    expect(pendingDocSaveCountForTests()).toBe(0);
  }, 20_000);

  it("keeps saving under StrictMode, which runs the editor's effects twice", async () => {
    const { library, user } = launch({ strict: true });
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" and still saving");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("and still saving"));
  }, 20_000);

  it("keeps an edit when no workspace is active for a moment, and saves it on return", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" kept while signed out");
    const saves = library.patches.length;
    act(() => {
      studioStore.getState().actions.setScope(null);
    });
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));
    expect(library.patches.slice(saves)).toHaveLength(0);

    act(() => {
      studioStore.getState().actions.setScope(scope);
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("kept while signed out"));
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(pendingDocSaveCountForTests()).toBe(0);
  }, 20_000);

  it("does not hold again a save that arrived after the workspace moved", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" saved as it moved");
    const saves = library.patches.length;
    const otherScope = { accountId: "ada-id", workspaceId: "w-other" } as const;
    const zeke = window.zeke;
    const patch = zeke.patchStudioDocument.bind(zeke);
    vi.spyOn(zeke, "patchStudioDocument").mockImplementation(async (request) => {
      const answer = await patch(request);
      // Main saved it, then the app moved before the answer came back.
      studioStore.getState().actions.setScope(otherScope);
      return answer;
    });
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    expect(library.latestText("doc-1")).toContain("saved as it moved");
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(pendingDocSaveCountForTests()).toBe(0);
    expect(studioStore.getState().fileVersionsById["doc-1"]).toBeUndefined();

    act(() => {
      studioStore.getState().actions.setScope(scope);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(library.patches.slice(saves)).toHaveLength(1);
  }, 20_000);

  it("does not hold a refused save when a newer one is already queued behind it", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const saves = library.patches.length;
    const zeke = window.zeke;
    const patch = zeke.patchStudioDocument.bind(zeke);
    let refuseFirst: (() => void) | undefined;
    vi.spyOn(zeke, "patchStudioDocument").mockImplementation(async (request, ...rest) => {
      if (refuseFirst === undefined) {
        // The app moved away and back while this save was on its way.
        await new Promise<void>((resolve) => {
          refuseFirst = resolve;
        });
        return { ok: false, error: "scope_mismatch", message: "Another workspace is active." };
      }
      return patch(request, ...rest);
    });
    await user.click(body);
    await user.keyboard(" first");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(refuseFirst).toBeDefined());
    await user.keyboard(" second");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      refuseFirst?.();
    });

    await waitFor(() => expect(library.latestText("doc-1")).toContain("first second"));
    await waitFor(() =>
      expect(screen.getByTestId("studio-doc-save-word").textContent).toBe("Saved"),
    );
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(pendingDocSaveCountForTests()).toBe(0);
    expect(screen.queryByText("The document changed.")).toBeNull();
  }, 20_000);

  it("retries a refused save in its own chain once its workspace is active again, with no false conflict", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const saves = library.patches.length;
    const before = library.latestOf("doc-1").version.versionNumber;
    const zeke = window.zeke;
    const patch = zeke.patchStudioDocument.bind(zeke);
    let refused = false;
    vi.spyOn(zeke, "patchStudioDocument").mockImplementation(async (request, ...rest) => {
      if (!refused) {
        // The app moved away and back while this save was on its way.
        refused = true;
        return { ok: false, error: "scope_mismatch", message: "Another workspace is active." };
      }
      return patch(request, ...rest);
    });
    await user.click(body);
    await user.keyboard(" retried");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("retried"));
    await waitFor(() =>
      expect(screen.getByTestId("studio-doc-save-word").textContent).toBe("Saved"),
    );
    expect(library.patches.slice(saves)).toHaveLength(1);
    expect(library.patches[saves]!.expectedBaseVersionNumber).toBe(before);
    expect(pendingDocSaveCountForTests()).toBe(0);

    // The preview of its own saved version is not taken for an outside edit.
    await act(async () => {
      await studioStore.getState().actions.refreshLivePreview("doc-1");
    });
    expect(screen.queryByTestId("docs-conflict-banner")).toBeNull();

    await user.click(body);
    await user.keyboard(" and after");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("retried and after"));
    expect(library.patches.at(-1)!.expectedBaseVersionNumber).toBe(before + 1);
    expect(screen.queryByTestId("docs-conflict-banner")).toBeNull();
    expect(screen.queryByText("The document changed.")).toBeNull();
  }, 20_000);

  it("drops an account's held edits when it signs out", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    await user.click(body);
    await user.keyboard(" never saved");
    const saves = library.patches.length;
    act(() => {
      studioStore.getState().actions.setScope({ accountId: "grace-id", workspaceId: "w-grace" });
    });
    await waitFor(() => expect(pendingDocSaveCountForTests()).toBe(1));

    await act(async () => {
      await signOutAfterStudioSaves(scope.accountId);
    });
    expect(pendingDocSaveCountForTests()).toBe(0);
    act(() => {
      studioStore.getState().actions.setScope(scope);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(library.patches.slice(saves)).toHaveLength(0);
    expect(library.latestText("doc-1")).not.toContain("never saved");
  }, 20_000);

  it("opens another file put in the doc's place, when nothing here is unsaved, and builds on it", async () => {
    const { library, user } = launch();
    await writeNewDoc(user, library);
    const before = library.latestOf("doc-1").version.versionNumber;
    // Another writer gives it a new title, words and an image.
    const imported = await library.handlers.importStudioDocImage!({
      name: "theirs.png",
      bytes: pngOf(20, 10),
      expectedScope: scope,
    });
    if (!imported.ok) throw new Error("The image was not imported.");
    const asset: StudioDocumentAssetRef = {
      assetId: "a-theirs",
      libraryFileId: imported.data.libraryFileId,
      mimeType: "image/png",
    };
    const theirs = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    const image = new Y.XmlElement("docImage");
    theirs.transact(() => {
      theirs.getXmlFragment("default").insert(0, [paragraph, image]);
      paragraph.insert(0, [text]);
      text.insert(0, "Their rewrite");
      image.setAttribute("imageId", asset.assetId);
    });
    await library.handlers.patchStudioDocument!({
      fileId: "doc-1",
      expectedBaseVersionNumber: before,
      ops: [
        { op: "set_title", title: "Theirs" },
        { op: "upsert_asset", asset },
        {
          op: "replace_body",
          body: { snapshot: bytesToBase64(Y.encodeStateAsUpdate(theirs)), formatVersion: 3 },
        },
      ],
      expectedScope: scope,
    });
    await act(async () => {
      await studioStore.getState().actions.refreshLivePreview("doc-1");
    });

    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveProperty("value", "Theirs"),
    );
    const body = await editorBody();
    await waitFor(() => expect(body.textContent).toContain("Their rewrite"));
    expect(body.textContent).not.toContain("Ship it on Monday");
    await waitFor(() => {
      const shown = body.querySelector<HTMLImageElement>("img");
      expect(shown?.src.startsWith("data:image/png;base64,")).toBe(true);
    });
    expect(screen.queryByTestId("docs-conflict-banner")).toBeNull();

    await user.click(body);
    await user.keyboard(" and mine");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestText("doc-1")).toContain("and mine"));
    expect(library.patches.at(-1)!.expectedBaseVersionNumber).toBe(before + 1);
    expect(library.latestText("doc-1")).toContain("Their rewrite");
    expect(library.latestOf("doc-1").document.title).toBe("Theirs");
    expect(screen.queryByTestId("docs-conflict-banner")).toBeNull();
  }, 20_000);

  it("merges a version saved elsewhere into the open doc: the caret and the undo history stay", async () => {
    for (const strict of [false, true]) {
      const { library, user } = launch({ strict });
      const body = await writeNewDoc(user, library);
      await user.click(body);
      await user.keyboard(" mine");
      const saves = library.patches.length;
      // The caret stands before "mine", which is not saved yet.
      const text = body.querySelector("p")!.firstChild!;
      act(() => {
        document.getSelection()!.collapse(text, "Ship it on Monday ".length);
        document.dispatchEvent(new Event("selectionchange"));
      });
      await saveElsewhere(library, addAbove("Their line"), "Theirs");
      await hearOfIt();
      await waitFor(() => expect(body.textContent).toBe("Their lineShip it on Monday mine"));
      expect(body.isConnected).toBe(true);
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveProperty("value", "Theirs");
      expect(screen.queryByRole("alert")).toBeNull();
      const selection = document.getSelection()!;
      expect(selection.anchorNode?.textContent).toBe("Ship it on Monday mine");
      expect(selection.anchorOffset).toBe("Ship it on Monday ".length);

      // Both are saved as one version, then nothing more is.
      await leaveWindow();
      await waitFor(() => expect(library.latestText("doc-1")).toContain("Monday mine"));
      expect(library.latestText("doc-1")).toContain("Their line");
      expect(library.patches).toHaveLength(saves + 2);

      // Undo takes back the person's own words only.
      await user.keyboard("{Control>}z{/Control}");
      await waitFor(() => expect(body.textContent).not.toContain("mine"));
      expect(body.textContent).toContain("Their line");
      cleanup();
      studioStore.getState().actions.resetForTests();
      resetPendingDocSavesForTests();
    }
  }, 40_000);

  it("saves nothing back when a version saved elsewhere meets no edit here", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const saves = library.patches.length;
    await saveElsewhere(library, addAbove("Their line"));
    await hearOfIt();
    await waitFor(() => expect(body.textContent).toBe("Their lineShip it on Monday"));
    await leaveWindow();
    expect(saveWord()).toBe("Saved");
    expect(library.patches).toHaveLength(saves + 1);
  }, 20_000);

  it("keeps a title being typed when another is saved elsewhere", async () => {
    const { library, user } = launch();
    await writeNewDoc(user, library);
    const title = screen.getByRole("textbox", { name: "Title" });
    await user.click(title);
    await user.keyboard(" for May");
    await saveElsewhere(library, addAbove("Their line"), "Theirs");
    await hearOfIt();
    expect(title).toHaveProperty("value", "Launch plan for May");
    await leaveWindow();
    await waitFor(() =>
      expect(library.latestOf("doc-1").document.title).toBe("Launch plan for May"),
    );
    expect(library.latestText("doc-1")).toContain("Their line");
  }, 20_000);

  it("keeps words typed while a save is on its way and another version lands before it", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const patch = window.zeke.patchStudioDocument.bind(window.zeke);
    const arrive = Promise.withResolvers<void>();
    vi.spyOn(window.zeke, "patchStudioDocument").mockImplementationOnce(async (request) => {
      await arrive.promise;
      return patch(request);
    });
    await user.click(body);
    await user.keyboard(" first");
    await leaveWindow();
    // The paragraph being written in goes, as an agent's change could do.
    await saveElsewhere(library, (fragment) => {
      fragment.delete(0, 1);
      addAbove("Their line")(fragment);
    });
    await user.keyboard(" second");
    await act(async () => {
      arrive.resolve();
    });
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).toContain("second"));
    await waitFor(() => expect(saveWord()).toBe("Saved"));
    const saved = library.latestText("doc-1");
    expect(saved).toContain("Their line");
    expect(saved.match(/first/g)).toHaveLength(1);
    expect(saved.match(/second/g)).toHaveLength(1);
    // In the order they were typed, though they were rescued one after the other.
    expect(saved).toContain(" first second");
    expect(saved).not.toContain("Ship it on Monday");
    // The caret went along: what is typed next follows them.
    await user.keyboard(" third");
    expect(body.textContent).toContain(" first second third");
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).toContain(" first second third"));
    expect(body.textContent).toContain("first");
    expect(body.textContent).toContain("second");
  }, 20_000);

  it("goes back with a restore, and keeps what was not saved yet", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const earlier = base64ToBytes(
      studioDocBodyOf(library.latestOf("doc-1").document.body)!.snapshot,
    );
    await user.click(body);
    await user.keyboard(" or Tuesday");
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).toContain("or Tuesday"));
    await user.keyboard(" unsaved");
    const { document } = library.latestOf("doc-1");
    const current = base64ToBytes(studioDocBodyOf(document.body)!.snapshot);
    await library.handlers.patchStudioDocument!({
      fileId: "doc-1",
      ops: studioDocSaveOps({
        title: document.title,
        savedTitle: document.title,
        newAssets: [],
        snapshot: docUpdateReadingAs(current, earlier),
      }),
      expectedScope: scope,
    });
    await hearOfIt();
    await waitFor(() => expect(body.textContent).toBe("Ship it on Monday unsaved"));
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).toContain("Monday unsaved"));
    expect(library.latestText("doc-1")).not.toContain("Tuesday");
  }, 20_000);

  it("ends the undo history at a restore, so undo never puts words in twice", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const earlier = library.latestOf("doc-1").document;
    await user.click(body);
    await user.keyboard("{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}");
    await leaveWindow();
    await waitFor(() => expect(library.latestText("doc-1")).not.toContain("Monday"));
    const { document } = library.latestOf("doc-1");
    await library.handlers.patchStudioDocument!({
      fileId: "doc-1",
      ops: studioDocSaveOps({
        title: document.title,
        savedTitle: document.title,
        newAssets: [],
        snapshot: docUpdateReadingAs(stateIn(document), stateIn(earlier)),
      }),
      expectedScope: scope,
    });
    await hearOfIt();
    await waitFor(() => expect(body.textContent).toBe("Ship it on Monday"));
    await user.keyboard("{Control>}z{/Control}");
    expect(body.textContent).toBe("Ship it on Monday");
    // What is typed from here on can be undone as ever.
    await user.keyboard("!");
    await user.keyboard("{Control>}z{/Control}");
    expect(body.textContent).toBe("Ship it on Monday");
  }, 20_000);

  it("shows a picture that came with a version its own save was merged with", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const imported = await library.handlers.importStudioDocImage!({
      name: "theirs.png",
      bytes: pngOf(20, 10),
      expectedScope: scope,
    });
    if (!imported.ok) throw new Error("The image was not imported.");
    const { libraryFileId } = imported.data;
    await library.handlers.patchStudioDocument!({
      fileId: "doc-1",
      expectedBaseVersionNumber: library.latestOf("doc-1").version.versionNumber,
      ops: [
        {
          op: "upsert_asset",
          asset: { assetId: "a-theirs", libraryFileId, mimeType: "image/png" },
        },
      ],
      expectedScope: scope,
    });
    await saveElsewhere(library, (fragment) => {
      const image = new Y.XmlElement("docImage");
      image.setAttribute("imageId", "a-theirs");
      fragment.push([image]);
    });
    await user.click(body);
    await user.keyboard(" mine");
    await leaveWindow();
    await waitFor(() =>
      expect(body.querySelector("img")?.src.startsWith("data:image/png;base64,")).toBe(true),
    );
  }, 20_000);

  it("shows the other file when a picture's id names another one since", async () => {
    const { library, user } = launch();
    const body = await writeNewDoc(user, library);
    const pictures: Array<string> = [];
    const bindTo = async (width: number) => {
      const imported = await library.handlers.importStudioDocImage!({
        name: "picture.png",
        bytes: pngOf(width, 10),
        expectedScope: scope,
      });
      if (!imported.ok) throw new Error("The image was not imported.");
      pictures.push(`data:image/png;base64,${bytesToBase64(pngOf(width, 10))}`);
      await bindToFile(imported.data.libraryFileId);
    };
    const bindToFile = async (libraryFileId: string) => {
      await library.handlers.patchStudioDocument!({
        fileId: "doc-1",
        expectedBaseVersionNumber: library.latestOf("doc-1").version.versionNumber,
        ops: [{ op: "upsert_asset", asset: { assetId: "a", libraryFileId } }],
        expectedScope: scope,
      });
    };
    await bindTo(20);
    await saveElsewhere(library, (fragment) => {
      const image = new Y.XmlElement("docImage");
      image.setAttribute("imageId", "a");
      fragment.push([image]);
    });
    await hearOfIt();
    await waitFor(() => expect(body.querySelector("img")?.src).toBe(pictures[0]));
    // Its own save is what tells it, as when one overtakes the notice of a restore.
    await bindTo(30);
    await user.click(body);
    await user.keyboard(" mine");
    await leaveWindow();
    await waitFor(() => expect(body.querySelector("img")?.src).toBe(pictures[1]));
    // A file that is gone: no picture, never the other file's.
    await bindToFile("img-gone");
    await hearOfIt();
    await waitFor(() => expect(body.querySelector("img")?.src).not.toBe(pictures[1]));
  }, 20_000);

  it("finds a private doc by search and opens it in the editor", async () => {
    const { library, user } = launch();
    await writeNewDoc(user, library);
    await user.click(screen.getByRole("button", { name: "Close preview" }));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-editor")).toBeNull());
    studioStore.setState({
      fileSearchQuery: "Monday",
      fileSearchResults: [
        {
          fileId: "doc-1",
          sourceChatId: null,
          sourceChatTitle: null,
          relativePath: "Launch plan.doc.json",
          displayName: "Launch plan.doc.json",
          snippet: "Ship it on Monday",
        },
      ],
    });
    const list = await screen.findByRole("list", { name: "Private files list" });
    await user.click(within(list).getByRole("button", { name: "Launch plan" }));
    expect((await editorBody()).textContent).toContain("Ship it on Monday");
  }, 20_000);

  it("never reaches the network while it is made, edited, given an image, saved and opened again", async () => {
    const network = spyOnNetwork();
    const { library, user } = launch();
    await writeNewDoc(user, library);
    await dropImage(pngOf(16, 16));
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await waitFor(() => expect(library.latestOf("doc-1").document.assets).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Close preview" }));
    await user.click(await screen.findByRole("button", { name: "Launch plan" }));
    await editorBody();

    expect(network).toEqual([]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(globalThis.XMLHttpRequest).not.toHaveBeenCalled();
    expect(globalThis.WebSocket).not.toHaveBeenCalled();
  }, 30_000);
});

describe("A private doc's save", () => {
  it("sends the title only when it changed, then new images, then the body", () => {
    const asset: StudioDocumentAssetRef = {
      assetId: "a-1",
      libraryFileId: "f-1",
      mimeType: "image/png",
    };
    const snapshot = emptyPrivateDocUpdate();
    expect(
      studioDocSaveOps({ title: "Plan", savedTitle: "Plan", newAssets: [], snapshot }).map(
        (op) => op.op,
      ),
    ).toEqual(["merge_body"]);
    const ops = studioDocSaveOps({
      title: "  New   plan ",
      savedTitle: "Plan",
      newAssets: [asset],
      snapshot,
    });
    expect(ops[0]).toEqual({ op: "set_title", title: "New plan" });
    expect(ops[1]).toEqual({ op: "upsert_asset", asset });
    expect(ops.map((op) => op.op)).toEqual(["set_title", "upsert_asset", "merge_body"]);
    // An emptied title keeps the saved one.
    expect(
      studioDocSaveOps({ title: "  ", savedTitle: "Plan", newAssets: [], snapshot })[0]!.op,
    ).toBe("merge_body");
    const body = ops[2]!;
    expect(body.op === "merge_body" && studioDocBodyOf(body.body)).not.toBeNull();
  });
});
