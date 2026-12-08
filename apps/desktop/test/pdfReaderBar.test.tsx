// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PdfReader } from "../src/renderer/components/pdf-reader.tsx";
import type { MessageFileValues, MessagePlace } from "../src/renderer/lib/messageFiles.ts";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import { type PdfDocument, pdfWork } from "../src/renderer/lib/pdf.ts";
import { pdfColumnTop, pdfPageGap } from "../src/renderer/lib/pdfReader.ts";
import {
  createMessageFilesStore,
  type MessageFileActions,
  MessageFileActionsContext,
  MessageFilesStoreContext,
  type PdfReaderRequest,
} from "../src/renderer/lib/useMessageFiles.ts";
import { installDialogShims } from "./fakeZeke.tsx";

/**
 * The PDF reader's top bar and stage (`pdf-reader.tsx`, `pdf-toolbar.tsx`)
 * on their own: the PDF pill and the sandbox line, the page switcher and
 * its keys, the zoom, Save, ✕, and the warm paper stage that follows the
 * app's theme.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const place: MessagePlace = {
  accountId: "a-ada",
  workspaceId: "w-engine",
  channelId: "c-general",
  placeName: "#general",
  threadId: null,
};

const notes: MessageFileValues = {
  id: "f-1",
  name: "notes.pdf",
  size: 412_000,
  kind: null,
  width: null,
  height: null,
  hasPreview: false,
  media: { kind: "pdf", durationMillis: null, pages: 3 },
};

const sentAt = new Date(new Date().setHours(10, 12, 0, 0)).toISOString();

/** A PDF of `pageCount` letter pages, drawn at once, in place of pdf.js. */
const fakeDocument = (pageCount: number): PdfDocument => ({
  pageCount,
  pageSize: () => Promise.resolve({ width: 816, height: 1056 }),
  draw: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
  drawText: () => ({ done: Promise.resolve("drawn"), cancel: () => undefined }),
  release: () => undefined,
  close: () => Promise.resolve(),
});

/** The reader over a PDF of `pageCount` pages, as the provider mounts it, unmounted once it closed. */
async function renderReader(pageCount = 3) {
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.spyOn(pdfWork, "open").mockReturnValue({
    document: Promise.resolve(fakeDocument(pageCount)),
    cancel: () => undefined,
  });
  const actions: MessageFileActions = {
    download: vi.fn<MessageFileActions["download"]>(() => Promise.resolve()),
    showInFinder: () => Promise.resolve(),
    retry: () => Promise.resolve(),
    playFailed: () => Promise.resolve(),
    downloadSlackFile: () => Promise.resolve(),
    showSlackFileInFinder: () => Promise.resolve(),
    openLarge: () => undefined,
    openPdf: () => undefined,
    readPdf: () => Promise.resolve({ status: "ok", bytes: new Uint8Array([37, 80]) }),
    copyImageAt: () => Promise.resolve(false),
    pdfOpenFailed: () => Promise.resolve(),
  };
  const opener = document.createElement("button");
  opener.textContent = "Open notes.pdf";
  document.body.append(opener);
  opener.focus();
  const request: PdfReaderRequest = {
    place,
    messageId: "m-1",
    file: notes,
    authorName: "Grace Hopper",
    sentAt,
    opener,
  };
  function Harness() {
    const [open, setOpen] = useState(true);
    return open ? (
      <PdfReader request={request} gone={false} onClose={() => setOpen(false)} />
    ) : null;
  }
  render(
    <MessageFileActionsContext value={actions}>
      <MessageFilesStoreContext value={createMessageFilesStore()}>
        <Harness />
      </MessageFilesStoreContext>
    </MessageFileActionsContext>,
  );
  const reader = screen.getByRole("dialog", { name: "notes.pdf" });
  await within(reader).findByText(`Page 1 of ${pageCount.toLocaleString("en-US")}`);
  return { reader, actions, opener };
}

const stageOf = (reader: HTMLElement) => reader.querySelector<HTMLElement>("[data-pdf-stage]")!;

/** Where page `number` (from 1) starts in a column of letter pages at 100%. */
const pageTop = (number: number) => pdfColumnTop + (number - 1) * (1056 + pdfPageGap);

describe("the PDF reader's bar and stage", () => {
  it("names the PDF with its pill and says it renders sandboxed, here", async () => {
    const { reader } = await renderReader();
    const bar = reader.querySelector("header")!;
    expect(within(bar).getByText("PDF")).toBeTruthy();
    expect(
      within(bar).getByText(
        `Grace Hopper in #general · today at ${formatTime(sentAt)} · Sandboxed local render`,
      ),
    ).toBeTruthy();
    expect(within(bar).getByText("1 / 3")).toBeTruthy();
    expect(within(bar).getByRole("group", { name: "Zoom" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Fit width" })).toBeTruthy();
  });

  it("follows the app's theme, its white pages on the warm paper stage", async () => {
    const { reader } = await renderReader();
    expect(reader.classList.contains("dark")).toBe(false);
    expect(reader.querySelector("header")!.classList.contains("bg-card")).toBe(true);
    expect(stageOf(reader).classList.contains("bg-pdf-stage")).toBe(true);
    expect(stageOf(reader).classList.contains("bg-reader-stage")).toBe(false);
    const page = within(reader).getByRole("group", { name: "Page 1" });
    expect(page.classList.contains("bg-white")).toBe(true);
  });

  it("saves the PDF, and closes on ✕ with the focus back on the tile", async () => {
    const user = userEvent.setup();
    const { reader, actions, opener } = await renderReader();
    await user.click(within(reader).getByRole("button", { name: "Save" }));
    expect(actions.download).toHaveBeenCalledWith({
      accountId: "a-ada",
      workspaceId: "w-engine",
      channelId: "c-general",
      messageId: "m-1",
      fileId: "f-1",
    });
    await user.click(within(reader).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe("the PDF reader's page switcher", () => {
  it("shows the page before or after at the top of the stage, and stops at the ends", async () => {
    const user = userEvent.setup();
    const { reader } = await renderReader(3);
    const previous = within(reader).getByRole("button", { name: "Previous page" });
    const next = within(reader).getByRole("button", { name: "Next page" });
    expect(previous.getAttribute("aria-disabled")).toBe("true");
    await user.click(next);
    expect(within(reader).getByText("Page 2 of 3")).toBeTruthy();
    expect(within(reader).getByText("2 / 3")).toBeTruthy();
    expect(stageOf(reader).scrollTop).toBe(pageTop(2));
    expect(previous.getAttribute("aria-disabled")).toBeNull();
    await user.click(next);
    expect(within(reader).getByText("Page 3 of 3")).toBeTruthy();
    expect(next.getAttribute("aria-disabled")).toBe("true");
    await user.click(previous);
    await user.click(previous);
    expect(within(reader).getByText("Page 1 of 3")).toBeTruthy();
    expect(stageOf(reader).scrollTop).toBe(0);
  });

  it("steps with Page Up and Page Down, and with the arrows outside a button", async () => {
    const user = userEvent.setup();
    const { reader } = await renderReader(3);
    await user.keyboard("{PageDown}");
    expect(within(reader).getByText("Page 2 of 3")).toBeTruthy();
    await user.keyboard("{PageDown}{PageDown}");
    // The last page stays the last.
    expect(within(reader).getByText("Page 3 of 3")).toBeTruthy();
    await user.keyboard("{PageUp}");
    expect(within(reader).getByText("Page 2 of 3")).toBeTruthy();
    await user.keyboard("{ArrowLeft}");
    expect(within(reader).getByText("Page 1 of 3")).toBeTruthy();
    await user.keyboard("{ArrowLeft}");
    expect(within(reader).getByText("Page 1 of 3")).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(within(reader).getByText("Page 2 of 3")).toBeTruthy();
    // On a button of the bar, the arrows are the button's.
    within(reader).getByRole("button", { name: "Zoom in" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(within(reader).getByText("Page 2 of 3")).toBeTruthy();
  });

  it("steps through a hundred thousand pages, mounting only those near the page shown", async () => {
    const user = userEvent.setup();
    const { reader } = await renderReader(100_000);
    await user.keyboard("{PageDown}");
    expect(within(reader).getByText("Page 2 of 100,000")).toBeTruthy();
    expect(within(reader).getByText("2 / 100,000")).toBeTruthy();
    expect(within(reader).getByRole("group", { name: "Page 2" })).toBeTruthy();
    expect(reader.querySelectorAll("[data-pdf-page]").length).toBeLessThan(6);
  });
});
