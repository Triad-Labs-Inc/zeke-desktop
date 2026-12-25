// @vitest-environment jsdom
import type { StudioLibraryFile } from "@zeke/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import type { StudioPublishRequest } from "../src/studioPublishIpc.ts";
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

const open = async (first: string, isLatest = true) => {
  let text = first;
  let version = 1;
  const latest = () => ({ ...file, latestVersionId: `v${version}` });
  const published: Array<StudioPublishRequest> = [];
  stubZeke({
    spaces: adaSpaces([fakeSpaceSummary("s-ops", "Operations")]),
    studioHandlers: {
      listStudioLibraryFiles: async () => ({ ok: true, data: [latest()] }),
      readStudioLibraryFilePreview: async () => {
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
            contentSha256: `sha-${version}`,
          },
        };
      },
    },
    studioPublishHandlers: {
      publishStudioDocument: (request) => {
        published.push(request);
        // As Main: any content but the latest is refused, and the rest never answers here.
        return request.contentSha256 === `sha-${version}`
          ? new Promise(() => {})
          : Promise.resolve({ status: "failed", reason: "changed", message: "It changed." });
      },
    },
  });
  act(() => {
    studioStore.setState({ scope, enabled: true, snapshotLoaded: true, libraryFiles: [file] });
  });
  render(<StudioPreviewPane />);
  await act(async () => {
    await studioStore.getState().actions.openFilePreview(file.fileId, null);
  });
  /** The agent saves the file: its new version arrives with the library's list. */
  const change = async (next: string) => {
    text = next;
    version += 1;
    await act(async () => {
      await studioStore.getState().actions.refreshLibraryFiles();
    });
  };
  const pane = await screen.findByTestId("studio-markdown-doc");
  return { pane, change, published, user: userEvent.setup() };
};

const report =
  "# Content plan\n\n## Week 1\n\nFix the **claims**.\n\n| A | B |\n|---|---|\n| 1 | 2 |";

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
    await waitFor(() => expect(pane.querySelector("h2")?.textContent).toBe("Week 2"));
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
    await waitFor(() => expect(pane.querySelector("h2")?.textContent).toBe("Week 2"));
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
