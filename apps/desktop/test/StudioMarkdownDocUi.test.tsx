// @vitest-environment jsdom
import { markdownToDoc } from "@zeke/doc-format/markdown";
import type { StudioLibraryFile } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenDocContext } from "../src/renderer/components/doc-message-card.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type {
  StudioAnswer,
  StudioEditMarkdownFileRequest,
  StudioEditMarkdownFileResult,
} from "../src/studioIpc.ts";
import type { StudioPublishedCopy, StudioPublishRequest } from "../src/studioPublishIpc.ts";
import { installEditorShims } from "./docsFixtures.tsx";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * An agent's Markdown file in the preview pane: it reads as a Zeke doc,
 * nobody can type in it, and Publish to a Space starts with its title.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const scope = { accountId: "ada-id", workspaceId: "w-engine" } as const;
const now = "2026-12-18T12:00:00.000Z";

const file: StudioLibraryFile = {
  fileId: "file-plan",
  sourceChatId: null,
  projectId: null,
  sourceChatTitle: null,
  origin: "generated",
  relativePath: "content-plan.md",
  storagePath: "library/file-plan/current/content-plan.md",
  originalPath: null,
  displayName: "content-plan.md",
  mimeType: "text/markdown",
  sizeBytes: 512,
  latestVersionId: "v1",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const doc: StudioLibraryFile = {
  ...file,
  fileId: "file-doc",
  relativePath: "Content-plan.doc.json",
  displayName: "Content-plan.doc.json",
  mimeType: "application/vnd.zeke.doc+json",
};
const { update } = markdownToDoc("Fix the claims.")!;
const docBody = { snapshot: Buffer.from(update).toString("base64"), formatVersion: 3 };

const openDoc = vi.fn<(docId: string) => void>();
const publishedCopy: StudioPublishedCopy = {
  requestId: "r",
  spaceId: "s-ops",
  spaceName: "Operations",
  docId: "d-copy",
  title: "Content plan",
  publishedAt: now,
};

const open = async (
  first: string,
  isLatest = true,
  edit: () => Promise<StudioAnswer<StudioEditMarkdownFileResult>> = () => new Promise(() => {}),
  copies: ReadonlyArray<StudioPublishedCopy> = [],
) => {
  let text = first;
  let version = 1;
  /** Moves with every edit, also one on disk that makes no new version. */
  let content = 1;
  /** Holds or breaks the next reads of the file. */
  let beforeRead: (() => Promise<void>) | null = null;
  const latest = () => ({ ...file, latestVersionId: `v${version}` });
  const published: Array<StudioPublishRequest> = [];
  const edits: Array<StudioEditMarkdownFileRequest> = [];
  stubZeke({
    spaces: adaSpaces([fakeSpaceSummary("s-ops", "Operations")]),
    studioHandlers: {
      listStudioLibraryFiles: async () => ({ ok: true, data: [latest()] }),
      editStudioMarkdownFile: (request) => {
        edits.push(request);
        return edit();
      },
      readStudioLibraryFilePreview: async ({ fileId }) => {
        await beforeRead?.();
        if (fileId === doc.fileId) {
          return {
            ok: true,
            data: {
              fileId,
              versionId: "v1",
              versionNumber: 1,
              isLatest: true,
              displayName: doc.displayName,
              relativePath: doc.relativePath,
              mimeType: doc.mimeType,
              sizeBytes: 512,
              bytes: new Uint8Array(),
              kind: "doc",
              title: "Content plan",
              body: docBody,
              file: doc,
              version: null,
              assets: [],
              resolvedAssets: {},
            },
          };
        }
        const bytes = new TextEncoder().encode(text);
        return {
          ok: true,
          data: {
            fileId: file.fileId,
            versionId: `v${version}`,
            versionNumber: version,
            isLatest,
            displayName: file.displayName,
            relativePath: file.relativePath,
            mimeType: file.mimeType,
            sizeBytes: bytes.byteLength,
            bytes,
            contentSha256: `sha-${content}`,
          },
        };
      },
    },
    studioPublishHandlers: {
      listStudioPublishedCopies: async () => copies,
      publishStudioDocument: (request) => {
        published.push(request);
        // As Main: any content but the latest is refused, and the rest never answers here.
        return request.contentSha256 === `sha-${content}`
          ? new Promise(() => {})
          : Promise.resolve({ status: "failed", reason: "changed", message: "It changed." });
      },
    },
  });
  act(() => {
    studioStore.setState({ scope, enabled: true, snapshotLoaded: true, libraryFiles: [file] });
  });
  render(
    <OpenDocContext value={openDoc}>
      <StudioPreviewPane />
    </OpenDocContext>,
  );
  await act(async () => {
    await studioStore.getState().actions.openFilePreview(file.fileId, null);
  });
  /** The file changes on disk, and nothing tells the window. */
  const editOnDisk = (next: string) => {
    text = next;
    content += 1;
  };
  const onRead = (wait: () => Promise<void>) => {
    beforeRead = wait;
  };
  /** The agent saves the file: its new version arrives with the library's list. */
  const change = async (next: string) => {
    editOnDisk(next);
    version += 1;
    await act(async () => {
      await studioStore.getState().actions.refreshLibraryFiles();
    });
  };
  const pane = await screen.findByTestId("studio-markdown-doc");
  return { pane, change, editOnDisk, onRead, published, edits, user: userEvent.setup() };
};

const report =
  "# Content plan\n\n## Week 1\n\nFix the **claims**.\n\n| A | B |\n|---|---|\n| 1 | 2 |";

/** Publishes from a dialog whose file has changed on disk since it opened. */
const publishAfterEdit = async (
  { pane, editOnDisk, user }: Awaited<ReturnType<typeof open>>,
  next: string,
) => {
  await user.click(within(pane).getByRole("button", { name: "Publish to a Space" }));
  await screen.findByRole("dialog");
  editOnDisk(next);
  await user.click(screen.getByRole("button", { name: "Publish to Operations" }));
  await screen.findByRole("alert");
};
const backButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Back" });

describe("A Markdown file in Studio", () => {
  it("reads as a Zeke doc that nobody can type in", async () => {
    const { pane, change } = await open(report);
    expect(within(pane).getByRole("heading", { level: 1 }).textContent).toBe("Content plan");
    const body = pane.querySelector(".ProseMirror")!;
    expect(body.getAttribute("contenteditable")).toBe("false");
    expect(body.querySelector("h2")?.textContent).toBe("Week 1");
    expect(body.querySelector("strong")?.textContent).toBe("claims");
    expect(body.querySelectorAll("td")).toHaveLength(2);

    // The agent changes the file: the doc follows.
    await change(report.replace("Week 1", "Week 2"));
    await waitFor(() => expect(pane.querySelector(".ProseMirror h2")?.textContent).toBe("Week 2"));
  });

  it("keeps the actions of a file, and is offered as nothing else", async () => {
    await open(report);
    const preview = screen.getByRole("complementary", { name: /^Preview of/ });
    for (const name of ["Edit", "Publish to a Space", "File options"]) {
      expect(within(preview).getByRole("button", { name })).toBeTruthy();
    }
    expect(within(preview).queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("says where it was published, and opens the copy from there or from the menu", async () => {
    const { user } = await open(report, true, undefined, [publishedCopy]);
    await user.click(await screen.findByRole("button", { name: /^Published to Operations/ }));
    await user.click(screen.getByRole("button", { name: "File options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open the copy in Operations" }));
    expect(openDoc.mock.calls).toEqual([["d-copy"], ["d-copy"]]);
  });

  it("publishes under its title, and says what the copy will not hold", async () => {
    const { pane, published, user } = await open(`${report}\n\n![Chart](./chart.png)`);
    await user.click(within(pane).getByRole("button", { name: "Publish to a Space" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("textbox", { name: "Name in the Space" })).toHaveProperty(
      "value",
      "Content plan",
    );
    expect(dialog.textContent).toContain("Pictures aren't copied");
    expect(dialog.textContent).not.toContain("become plain text");
    await user.click(within(dialog).getByRole("button", { name: "Publish to Operations" }));
    expect(published).toMatchObject([
      {
        fileId: "file-plan",
        spaceId: "s-ops",
        title: "Content plan",
        expectedScope: scope,
        contentSha256: "sha-1",
      },
    ]);
  });

  it("keeps a publish going while the agent saves the file again", async () => {
    const { pane, change, user } = await open(report);
    await user.click(within(pane).getByRole("button", { name: "Publish to a Space" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Publish to Operations" }));
    await change(report.replace("Week 1", "Week 2"));
    await waitFor(() => expect(pane.querySelector(".ProseMirror h2")?.textContent).toBe("Week 2"));
    expect(screen.getByRole("dialog").textContent).toContain("Publishing to Operations");
  });

  it("has the person look again when the file changed after the dialog opened", async () => {
    const { pane, change, published, user } = await open(report);
    await user.click(within(pane).getByRole("button", { name: "Publish to a Space" }));
    await screen.findByRole("dialog");
    await change(`# New plan\n\n![Chart](./chart.png)`);
    await waitFor(() => expect(pane.textContent).toContain("New plan"));
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Publish to Operations" }));
    // It says so, and offers no way to send it unseen.
    expect((await screen.findByRole("alert")).textContent).toBe("It changed.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("dialog").textContent).toContain("Pictures aren't copied");
    await user.click(screen.getByRole("button", { name: "Publish to Operations" }));
    expect(published).toMatchObject([
      { title: "Content plan", contentSha256: "sha-1" },
      { title: "New plan", contentSha256: "sha-2" },
    ]);
  });

  it("shows an edit on disk that made no new version, and publishes it the second time", async () => {
    const opened = await open(report);
    await publishAfterEdit(opened, "# New plan");
    await waitFor(() => expect(backButton().disabled).toBe(false));
    await opened.user.click(backButton());
    expect(screen.getByRole("textbox", { name: "Name in the Space" })).toHaveProperty(
      "value",
      "New plan",
    );
    await opened.user.click(screen.getByRole("button", { name: "Publish to Operations" }));
    expect(screen.getByRole("dialog").textContent).toContain("Publishing to Operations");
    expect(opened.published).toMatchObject([
      { contentSha256: "sha-1" },
      { title: "New plan", contentSha256: "sha-2" },
    ]);
  });

  it("holds Back until the newest content is shown, also when a save replaces the read", async () => {
    const opened = await open(report);
    const reads: Array<() => void> = [];
    opened.onRead(() => new Promise((resolve) => reads.push(resolve)));
    await publishAfterEdit(opened, "# New plan");
    expect(screen.getByRole("status").textContent).toBe("Loading the new version…");
    expect(backButton().disabled).toBe(true);
    // The agent's save arrives: its own read replaces the one the dialog asked for.
    await opened.change("# Newest plan");
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!());
    expect(backButton().disabled).toBe(true);
    await act(async () => reads[1]!());
    await waitFor(() => expect(backButton().disabled).toBe(false));
    expect(screen.getByRole("status").textContent).toBe("");
    await opened.user.click(backButton());
    await opened.user.click(screen.getByRole("button", { name: "Publish to Operations" }));
    expect(opened.published.at(-1)).toMatchObject({
      title: "Newest plan",
      contentSha256: "sha-3",
    });
  });

  it("lets the person go back when the new content can't be read, still sending nothing unseen", async () => {
    const opened = await open(report);
    let reads = 0;
    opened.onRead(() => {
      reads += 1;
      return Promise.reject(new Error("Unreadable."));
    });
    await publishAfterEdit(opened, "# New plan");
    await waitFor(() => expect(backButton().disabled).toBe(false));
    expect(reads).toBe(1);
    await opened.user.click(backButton());
    const name = screen.getByRole("textbox", { name: "Name in the Space" });
    expect(name).toHaveProperty("value", "Content plan");
    await opened.user.type(name, " v2");
    // Readable again: refused once more, then the new content is taken, and the typed name stays.
    opened.onRead(() => Promise.resolve());
    await opened.user.click(screen.getByRole("button", { name: "Publish to Operations" }));
    await screen.findByRole("alert");
    expect(opened.published.map((request) => request.contentSha256)).toEqual(["sha-1", "sha-1"]);
    await waitFor(() => expect(backButton().disabled).toBe(false));
    await opened.user.click(backButton());
    await opened.user.click(screen.getByRole("button", { name: "Publish to Operations" }));
    expect(opened.published.at(-1)).toMatchObject({
      title: "Content plan v2",
      contentSha256: "sha-2",
    });
  });

  it("does nothing more when closed while the new content loads", async () => {
    const opened = await open(report);
    const errors = vi.spyOn(console, "error");
    const reads: Array<() => void> = [];
    opened.onRead(() => new Promise((resolve) => reads.push(resolve)));
    await publishAfterEdit(opened, "# New plan");
    // The dialog has its own close button too: the footer's comes first.
    await opened.user.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => reads[0]!());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opened.published).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
    // Opened again, it starts from the new content.
    await opened.user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    await opened.user.click(await screen.findByRole("button", { name: "Publish to Operations" }));
    expect(opened.published.at(-1)).toMatchObject({ title: "New plan", contentSha256: "sha-2" });
  });

  it("names a file without a title after itself, and offers no Publish for an older version", async () => {
    const { pane } = await open("Just words", false);
    expect(within(pane).getByRole("heading", { level: 1 }).textContent).toBe("content-plan");
    expect(screen.queryByRole("button", { name: "Publish to a Space" })).toBeNull();
  });

  it("still shows a file too long for a doc, as text", async () => {
    const { pane } = await open(`# Long\n\n${"word ".repeat(100_001)}`);
    expect(pane.querySelector(".ProseMirror")).toBeNull();
    expect(pane.textContent).toContain("Long");
  });
});

const answering =
  (
    outcome: StudioEditMarkdownFileResult["outcome"],
    notes: ReadonlyArray<string> = [],
  ): (() => Promise<StudioAnswer<StudioEditMarkdownFileResult>>) =>
  async () => ({ ok: true, data: { file: doc, outcome, notes } });
const pressEdit = ({ user }: Awaited<ReturnType<typeof open>>) =>
  user.click(screen.getByRole("button", { name: "Edit" }));

describe("Edit on a Markdown file", () => {
  it("opens a doc with the words shown, the caret in its text, and says no more", async () => {
    const opened = await open(report, true, answering("made"));
    await pressEdit(opened);
    const editor = await screen.findByTestId("studio-doc-editor");
    const body = editor.querySelector<HTMLElement>(".ProseMirror")!;
    expect(body.textContent).toContain("Fix the claims.");
    await waitFor(() => expect(document.activeElement).toBe(body));
    expect(opened.edits).toEqual([
      { fileId: "file-plan", contentSha256: "sha-1", expectedScope: scope },
    ]);
    expect(screen.queryByTestId("file-preview-disclosure")).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it.each([
    ["made", ["Pictures aren't copied."], ["Not all of the file", "Pictures aren't copied."]],
    ["opened", ["Pictures aren't copied."], ["the doc you made from this file before"]],
    ["made-again", ["Pictures aren't copied."], ["this is a new doc", "still in your files"]],
  ] as const)("says it when the doc was %s", async (outcome, notes, words) => {
    await pressEdit(await open(report, true, answering(outcome, notes)));
    const note = await screen.findByTestId("file-preview-disclosure");
    for (const each of words) expect(note.textContent).toContain(each);
    await userEvent.click(within(note).getByRole("button", { name: "Dismiss note" }));
    expect(screen.queryByTestId("file-preview-disclosure")).toBeNull();
  });

  it("names the thread it is open beside", async () => {
    const opened = await open(report);
    act(() => studioStore.setState({ activeView: "chats", selectedChatId: "chat-1" }));
    await pressEdit(opened);
    expect(opened.edits).toMatchObject([{ chatId: "chat-1" }]);
    // One press at a time.
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Edit" }).disabled).toBe(true);
  });

  it("stays on the file when refused, shows it as it is now, and can be pressed again", async () => {
    const refused = { ok: false, error: "invalid_state", message: "This file changed." } as const;
    const answer = vi.fn<() => Promise<StudioAnswer<StudioEditMarkdownFileResult>>>();
    answer.mockResolvedValueOnce(refused).mockRejectedValueOnce(new Error("Gone"));
    const opened = await open(report, true, answer);
    opened.editOnDisk("# Content plan\n\n## Week 2");
    await pressEdit(opened);
    await waitFor(() =>
      expect(opened.pane.querySelector(".ProseMirror h2")?.textContent).toBe("Week 2"),
    );
    expect(studioStore.getState().actionError).toBe("This file changed.");
    await pressEdit(opened);
    await waitFor(() => expect(studioStore.getState().actionError).toContain("Try again"));
    expect(opened.edits.map(({ contentSha256 }) => contentSha256)).toEqual(["sha-1", "sha-2"]);
    expect(screen.getByTestId("studio-markdown-doc")).toBeTruthy();
  });

  it("opens nothing over a file the person went to meanwhile", async () => {
    const { promise, resolve } =
      Promise.withResolvers<StudioAnswer<StudioEditMarkdownFileResult>>();
    const opened = await open(report, true, () => promise);
    await pressEdit(opened);
    act(() => studioStore.getState().actions.closeFilePreview());
    await act(async () => resolve({ ok: true, data: { file: doc, outcome: "made", notes: [] } }));
    const state = studioStore.getState();
    expect(state.previewTarget).toBeNull();
    expect(state.busyAction).toBe(false);
    expect(state.libraryFiles.map(({ fileId }) => fileId)).toContain("file-doc");
  });

  it("is not offered for an older version", async () => {
    await open(report, false);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});
