// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { StudioDocumentKind } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilePreviewShell } from "../src/renderer/components/file-preview/file-preview-shell.tsx";
import type {
  FilePreviewActions,
  FilePreviewSource,
} from "../src/renderer/components/file-preview/file-preview-types.ts";
import { FilePreviewHeader } from "../src/renderer/components/file-preview/file-preview-header.tsx";
import { downloadChoicesOf, type DownloadFormat } from "../src/downloadFormats.ts";
import { installDialogShims } from "./fakeZeke.tsx";

/** The one row above a file, whatever its kind: nothing it could do before is lost in the ⋯ menu. */

installDialogShims();
afterEach(cleanup);

const makeActions = () => ({
  onOpenExternal: vi.fn<() => Promise<void>>(async () => {}),
  onReveal: vi.fn<() => Promise<void>>(async () => {}),
  onSaveCopy: vi.fn<() => Promise<void>>(async () => {}),
  onStartNewChat: vi.fn<() => Promise<void>>(async () => {}),
  onOpenSourceChat: vi.fn<(chatId: string) => void>(),
  onClose: vi.fn<() => void>(),
});

const openFile = (
  name: string,
  { actions, ...more }: Partial<FilePreviewSource> & { readonly actions?: FilePreviewActions } = {},
  busy = false,
) => {
  const source: FilePreviewSource = {
    id: name,
    displayName: name,
    subtitlePath: name,
    mimeType: "application/octet-stream",
    sizeBytes: 2048,
    sourceChat: { status: "active", chatId: "chat-1", title: "Plan" },
    // Every file has the header while it loads; what it shows is not what is tested here.
    loaded: { status: "loading" },
    ...more,
  };
  const given = makeActions();
  render(<FilePreviewShell source={source} actions={actions ?? given} busy={busy} />);
  return { user: userEvent.setup(), actions: given };
};
const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "File options" }));
  return (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
};
const buttons = () =>
  within(screen.getByRole("complementary"))
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

describe("The header of a file", () => {
  it.each([
    ["app.ts", false],
    ["photo.png", true],
    ["report.pdf", true],
    ["deck.pptx", true],
    ["letter.docx", false],
    ["notes.txt", false],
    ["archive.zip", false],
  ])("has all that %s can do in one menu", async (name, sizes) => {
    const { user, actions } = openFile(name);
    expect(buttons()).toEqual([
      ...(sizes ? ["Zoom out", "Zoom in"] : []),
      "File options",
      "Close preview",
    ]);
    expect(screen.getByText("2 KB")).toBeTruthy();
    expect(screen.getByText("Only you")).toBeTruthy();
    const items = {
      "Open in app": actions.onOpenExternal,
      "Show in Finder": actions.onReveal,
      "Save a copy": actions.onSaveCopy,
      "New thread with this file": actions.onStartNewChat,
      "Open the thread that made it": actions.onOpenSourceChat,
    };
    for (const [label, run] of Object.entries(items)) {
      expect(await openMenu(user)).toEqual(Object.keys(items));
      await user.click(screen.getByRole("menuitem", { name: label }));
      expect(run).toHaveBeenCalledTimes(1);
    }
    expect(actions.onOpenSourceChat).toHaveBeenCalledWith("chat-1");
  });

  it.each(["budget.xlsx", "budget.csv"])("keeps Edit as Studio Sheet for %s", async (name) => {
    const onEditAsSheet = vi.fn<() => Promise<void>>(async () => {});
    const { user } = openFile(name, { actions: { ...makeActions(), onEditAsSheet } });
    await user.click(screen.getByRole("button", { name: "Edit as Studio Sheet" }));
    expect(onEditAsSheet).toHaveBeenCalledTimes(1);
    expect(await openMenu(user)).toHaveLength(5);
  });

  it.each([
    ["Plan.doc.json", "doc", "doc"],
    ["Q3.slides.json", "slides", "deck"],
    ["Budget.sheets.json", "sheets", "sheet"],
    ["Ideas.board.json", "whiteboard", "whiteboard"],
  ] as const)("shows Download for %s, and never its file", async (path, kind, noun) => {
    const { onStartNewChat, onOpenSourceChat, onClose } = makeActions();
    const run = vi.fn<(format: DownloadFormat) => void>();
    const download = { kind: kind satisfies StudioDocumentKind, run };
    const { user } = openFile("Plan", {
      subtitlePath: path,
      actions: { onStartNewChat, onOpenSourceChat, onClose, download },
    });
    expect(screen.getByRole("complementary").textContent).not.toContain(".json");
    expect(screen.getByText("Studio")).toBeTruthy();
    expect(await openMenu(user)).toEqual([
      `New thread with this ${noun}`,
      "Open the thread that made it",
    ]);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Download" }));
    await user.click((await screen.findAllByRole("menuitem"))[0]!);
    expect(run).toHaveBeenCalledWith(downloadChoicesOf[kind][0].format);
  });

  it("stays for a file that is gone, with the way to its thread", async () => {
    const { user } = openFile("gone.pdf", {
      loaded: { status: "error", message: "This file is no longer here." },
      sourceChat: { status: "deleted", title: "Plan" },
    });
    expect(screen.getByText("This file is no longer here.")).toBeTruthy();
    await openMenu(user);
    const last = screen.getByRole("menuitem", { name: "The thread that made it was deleted" });
    expect(last.getAttribute("aria-disabled")).toBe("true");
  });

  it("goes by the keyboard, gives the focus back, and Escape closes the menu before the file", async () => {
    const { user, actions } = openFile("report.pdf");
    const trigger = screen.getByRole("button", { name: "File options" });
    trigger.focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(actions.onClose).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(actions.onReveal).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(actions.onClose).toHaveBeenCalledTimes(1);
  });

  it("holds what changes something while another action runs", async () => {
    const { user } = openFile("report.pdf", {}, true);
    await openMenu(user);
    for (const item of screen.getAllByRole("menuitem").slice(0, 4)) {
      expect(item.getAttribute("aria-disabled")).toBe("true");
    }
  });

  it("is drawn once, by a viewer with a title and buttons of its own, with what to say under it", () => {
    render(
      <FilePreviewShell
        source={{
          id: "plan",
          displayName: "content-plan.md",
          subtitlePath: "drafts/content-plan.md",
          mimeType: "text/markdown",
          sizeBytes: 12,
          loaded: {
            status: "ready",
            bytes: new Uint8Array(),
            sizeBytes: 12,
            mimeType: "text/markdown",
          },
        }}
        actions={makeActions()}
        notice="Changed on disk."
        disclosure={{ title: "Not all came along", warnings: ["Pictures"] }}
        customViewer={
          <FilePreviewHeader title="Content plan" buttons={<button type="button">Edit</button>} />
        }
      />,
    );
    expect(screen.getAllByRole("button", { name: "File options" })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Content plan" })).toBeTruthy();
    expect(screen.getByText("content-plan.md")).toBeTruthy();
    expect(buttons().slice(0, 2)).toEqual(["Edit", "File options"]);
    expect(screen.getByText("Changed on disk.")).toBeTruthy();
    expect(screen.getByText("Not all came along")).toBeTruthy();
  });
});
