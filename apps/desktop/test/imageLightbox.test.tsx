// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MessageFilesViewEncoded } from "@zeke/shared";
import { messageFileUrl } from "@zeke/shared/messageFileUrls";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageViewer } from "../src/renderer/components/image-viewer.tsx";
import { avatarTint } from "../src/renderer/lib/avatarTint.ts";
import type { MessageFileValues, MessagePlace } from "../src/renderer/lib/messageFiles.ts";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import { copiedFeedbackFor } from "../src/renderer/lib/useCopyFeedback.ts";
import {
  createMessageFilesStore,
  type LargeViewRequest,
  type MessageFileActions,
  MessageFileActionsContext,
  MessageFilesStoreContext,
} from "../src/renderer/lib/useMessageFiles.ts";
import { installDialogShims, noMessageFilesView } from "./fakeZeke.tsx";

/**
 * The large view of a message's pictures (`image-viewer.tsx`) on its own:
 * its charcoal theater, its top bar (avatar, line, zoom, Copy image,
 * Save), its arrows and its filmstrip.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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

const photo = (id: string, name: string): MessageFileValues => ({
  id,
  name,
  size: 120_000,
  kind: "jpeg",
  width: 1200,
  height: 800,
  hasPreview: true,
});

const images = [
  photo("f-1", "one.jpg"),
  photo("f-2", "two.jpg"),
  photo("f-3", "three.jpg"),
  photo("f-4", "four.jpg"),
];

const sentAt = new Date(new Date().setHours(10, 12, 0, 0)).toISOString();

const fileAt = (fileId: string) => ({
  accountId: place.accountId,
  workspaceId: place.workspaceId,
  channelId: place.channelId,
  messageId: "m-1",
  fileId,
});

/** The viewer over `images` at `index`, as the provider mounts it, unmounted once it closed. */
function renderViewer(
  options: {
    index?: number;
    actions?: Partial<MessageFileActions>;
    view?: Partial<MessageFilesViewEncoded>;
  } = {},
) {
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  const store = createMessageFilesStore();
  store.setView({ ...noMessageFilesView, ...options.view });
  const actions: MessageFileActions = {
    download: vi.fn<MessageFileActions["download"]>(() => Promise.resolve()),
    showInFinder: vi.fn<MessageFileActions["showInFinder"]>(() => Promise.resolve()),
    retry: vi.fn<MessageFileActions["retry"]>(() => Promise.resolve()),
    playFailed: () => Promise.resolve(),
    downloadSlackFile: () => Promise.resolve(),
    showSlackFileInFinder: () => Promise.resolve(),
    openLarge: () => undefined,
    openPdf: () => undefined,
    readPdf: () => Promise.resolve({ status: "unavailable" }),
    copyImageAt: vi.fn<MessageFileActions["copyImageAt"]>(() => Promise.resolve(true)),
    pdfOpenFailed: () => Promise.resolve(),
    ...options.actions,
  };
  const opener = document.createElement("button");
  opener.textContent = "Open two.jpg";
  document.body.append(opener);
  opener.focus();
  const request: LargeViewRequest = {
    place,
    messageId: "m-1",
    images,
    index: options.index ?? 1,
    authorId: "u-grace",
    authorName: "Grace Hopper",
    sentAt,
    opener,
  };
  function Harness() {
    const [open, setOpen] = useState(true);
    return open ? (
      <ImageViewer request={request} gone={false} onClose={() => setOpen(false)} />
    ) : null;
  }
  render(
    <MessageFileActionsContext value={actions}>
      <MessageFilesStoreContext value={store}>
        <Harness />
      </MessageFilesStoreContext>
    </MessageFileActionsContext>,
  );
  return { actions, store, opener };
}

const viewerNamed = (name: string) => screen.getByRole("dialog", { name });
const largeOf = (viewer: HTMLElement, name: string) =>
  within(viewer).getByRole<HTMLImageElement>("img", { name });

describe("the large view's theater and top bar", () => {
  it("sits on the charcoal stage, dark in both themes, with the author's avatar and the picture's details", () => {
    renderViewer();
    const viewer = viewerNamed("two.jpg");
    expect(viewer.classList.contains("dark")).toBe(true);
    expect(viewer.classList.contains("bg-reader-stage")).toBe(true);
    const header = viewer.querySelector("header")!;
    expect(header.hasAttribute("data-lightbox-chrome")).toBe(true);
    // The author's initial on their own tint, as every avatar of them.
    const initial = within(header).getByText("G");
    expect(initial.classList.contains(avatarTint("u-grace"))).toBe(true);
    expect(
      within(header).getByText(
        `Grace Hopper in #general · today at ${formatTime(sentAt)} · 1200 × 800 · 120 KB`,
      ),
    ).toBeTruthy();
  });

  it("closes on Escape and on its close button, the focus back on the picture pressed", async () => {
    const user = userEvent.setup();
    const { opener } = renderViewer();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    cleanup();

    renderViewer();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays open on a press on its bars, and closes on a press on the stage around the picture", async () => {
    const user = userEvent.setup();
    renderViewer();
    const viewer = viewerNamed("two.jpg");
    await user.click(within(viewer).getByText("2 of 4 images in message"));
    await user.click(viewer.querySelector("header")!);
    expect(viewerNamed("two.jpg")).toBeTruthy();
    await user.click(viewer.querySelector<HTMLElement>("[data-lightbox-stage]")!);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("saves the picture shown through the quarantined download, and says how it goes", async () => {
    const user = userEvent.setup();
    const { actions, store } = renderViewer();
    const viewer = viewerNamed("two.jpg");
    await user.click(within(viewer).getByRole("button", { name: "Save" }));
    expect(actions.download).toHaveBeenCalledWith(fileAt("f-2"));
    const downloadIs = (status: "downloading" | "done" | "failed", received = 0) =>
      act(() =>
        store.setView({
          ...noMessageFilesView,
          downloads: [{ accountId: "a-ada", fileId: "f-2", status, received, size: 1000 }],
        }),
      );
    downloadIs("downloading", 400);
    expect(within(viewer).getByRole("button", { name: "Saving… 40%" })).toBeTruthy();
    downloadIs("failed");
    expect(within(viewer).getByText("Save failed.")).toBeTruthy();
    expect(within(viewer).getByRole("button", { name: "Try again" })).toBeTruthy();
    downloadIs("done");
    await user.click(within(viewer).getByRole("button", { name: "Show in Finder" }));
    expect(actions.showInFinder).toHaveBeenCalledWith("a-ada", "f-2");
  });
});

describe("the large view's gallery", () => {
  it("moves with its arrows and the arrow keys, counting the pictures over the filmstrip", async () => {
    const user = userEvent.setup();
    renderViewer();
    expect(screen.getByText("2 of 4 images in message")).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(viewerNamed("three.jpg")).toBeTruthy();
    expect(screen.getByText("3 of 4 images in message")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Previous picture" }));
    await user.click(screen.getByRole("button", { name: "Previous picture" }));
    expect(viewerNamed("one.jpg")).toBeTruthy();
    await user.keyboard("{ArrowLeft}");
    expect(viewerNamed("four.jpg")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Next picture" }));
    expect(viewerNamed("one.jpg")).toBeTruthy();
  });

  it("shows each picture's tile in the filmstrip, marks the one shown, and jumps to one pressed", async () => {
    const user = userEvent.setup();
    renderViewer();
    const strip = screen.getByRole("list", { name: "Images in message" });
    expect(strip.closest("[data-lightbox-chrome]")).not.toBeNull();
    const thumbs = within(strip).getAllByRole("button");
    expect(thumbs.map((thumb) => thumb.getAttribute("aria-label"))).toEqual([
      "Show one.jpg",
      "Show two.jpg",
      "Show three.jpg",
      "Show four.jpg",
    ]);
    expect(thumbs[0]!.querySelector("img")!.getAttribute("src")).toBe(
      messageFileUrl(fileAt("f-1"), "preview"),
    );
    expect(thumbs[1]!.getAttribute("aria-current")).toBe("true");
    await user.click(within(strip).getByRole("button", { name: "Show four.jpg" }));
    expect(viewerNamed("four.jpg")).toBeTruthy();
    expect(screen.getByText("4 of 4 images in message")).toBeTruthy();
    expect(
      within(strip).getByRole("button", { name: "Show four.jpg" }).getAttribute("aria-current"),
    ).toBe("true");
    expect(thumbs[1]!.getAttribute("aria-current")).toBeNull();
  });

  it("dims a picture no longer available in the filmstrip, and its arrows skip it", async () => {
    const user = userEvent.setup();
    renderViewer({ view: { unavailable: [{ accountId: "a-ada", fileId: "f-3" }] } });
    const thumb = screen.getByRole("button", { name: "Show three.jpg" });
    expect(thumb.getAttribute("aria-disabled")).toBe("true");
    expect(thumb.querySelector("img")).toBeNull();
    await user.click(thumb);
    expect(viewerNamed("two.jpg")).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(viewerNamed("four.jpg")).toBeTruthy();
  });
});

describe("the large view's zoom", () => {
  it("waits for the whole picture, then zooms with −, + and the keys, and scrolls once larger", async () => {
    const user = userEvent.setup();
    renderViewer();
    const viewer = viewerNamed("two.jpg");
    const zoomIn = within(viewer).getByRole("button", { name: "Zoom in" });
    const zoomOut = within(viewer).getByRole("button", { name: "Zoom out" });
    expect(within(viewer).getByText("100%")).toBeTruthy();
    expect(zoomIn.getAttribute("aria-disabled")).toBe("true");
    fireEvent.load(largeOf(viewer, "two.jpg"));
    expect(zoomIn.getAttribute("aria-disabled")).toBeNull();
    // At 100% the picture is fitted by CSS alone.
    expect(largeOf(viewer, "two.jpg").style.width).toBe("");

    await user.click(zoomIn);
    expect(within(viewer).getByText("110%")).toBeTruthy();
    // jsdom's stage has no size: its own 1200 wide, zoomed.
    expect(largeOf(viewer, "two.jpg").style.width).toBe("1320px");
    expect(largeOf(viewer, "two.jpg").parentElement!.className).toContain("overflow-auto");
    await user.keyboard("{Meta>}={/Meta}");
    expect(within(viewer).getByText("125%")).toBeTruthy();
    await user.keyboard("{Control>}-{/Control}");
    expect(within(viewer).getByText("110%")).toBeTruthy();
    await user.click(zoomOut);
    await user.click(zoomOut);
    expect(within(viewer).getByText("90%")).toBeTruthy();
    expect(largeOf(viewer, "two.jpg").style.width).toBe("1080px");
    await user.keyboard("{Meta>}0{/Meta}");
    expect(within(viewer).getByText("100%")).toBeTruthy();
    expect(largeOf(viewer, "two.jpg").style.width).toBe("");
  });

  it("opens the next picture at 100%, its zoom off until it loads", async () => {
    const user = userEvent.setup();
    renderViewer();
    fireEvent.load(largeOf(viewerNamed("two.jpg"), "two.jpg"));
    await user.keyboard("{Meta>}={/Meta}{Meta>}={/Meta}");
    expect(screen.getByText("125%")).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    const viewer = viewerNamed("three.jpg");
    expect(within(viewer).getByText("100%")).toBeTruthy();
    expect(
      within(viewer).getByRole("button", { name: "Zoom in" }).getAttribute("aria-disabled"),
    ).toBe("true");
    await user.keyboard("{ArrowLeft}");
    expect(within(viewerNamed("two.jpg")).getByText("100%")).toBeTruthy();
  });

  it("keeps the zoom off for a picture that failed to load", () => {
    renderViewer();
    const viewer = viewerNamed("two.jpg");
    fireEvent.load(largeOf(viewer, "two.jpg"));
    fireEvent.error(largeOf(viewer, "two.jpg"));
    expect(within(viewer).getByText("This picture could not be loaded.")).toBeTruthy();
    expect(
      within(viewer).getByRole("button", { name: "Zoom in" }).getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      within(viewer).getByRole("button", { name: "Copy image" }).getAttribute("aria-disabled"),
    ).toBe("true");
  });
});

/** The large picture laid out at 100, 50, 600 by 400, as a browser would. */
const placeOnScreen = (image: HTMLElement) =>
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect({
      x: 100,
      y: 50,
      width: 600,
      height: 400,
    }),
  );

describe("the large view's Copy image", () => {
  it("copies the picture under the middle of its part on screen, and says Copied for a moment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { actions } = renderViewer();
    const viewer = viewerNamed("two.jpg");
    const copy = within(viewer).getByRole("button", { name: "Copy image" });
    expect(copy.getAttribute("aria-disabled")).toBe("true");
    const large = largeOf(viewer, "two.jpg");
    fireEvent.load(large);
    placeOnScreen(large);
    await user.click(copy);
    expect(actions.copyImageAt).toHaveBeenCalledWith(400, 250);
    expect(await within(viewer).findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(within(viewer).getByText("Image copied.")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(copiedFeedbackFor));
    expect(within(viewer).getByRole("button", { name: "Copy image" })).toBeTruthy();
  });

  it("says so, calmly and without throwing, when the copy failed or was refused", async () => {
    const failure = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    const answers = [
      () => Promise.resolve(false),
      () => Promise.reject(new Error("gone")),
      () => Promise.resolve(true),
    ];
    renderViewer({ actions: { copyImageAt: () => answers.shift()!() } });
    const viewer = viewerNamed("two.jpg");
    const large = largeOf(viewer, "two.jpg");
    fireEvent.load(large);
    placeOnScreen(large);
    await user.click(within(viewer).getByRole("button", { name: "Copy image" }));
    expect(await within(viewer).findByText("Couldn't copy the image.")).toBeTruthy();
    await user.click(within(viewer).getByRole("button", { name: "Copy image" }));
    expect(await within(viewer).findByText("Couldn't copy the image.")).toBeTruthy();
    expect(failure).toHaveBeenCalledTimes(2);
    await user.click(within(viewer).getByRole("button", { name: "Copy image" }));
    expect(await within(viewer).findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(within(viewer).queryByText("Couldn't copy the image.")).toBeNull();
  });

  it("copies nothing of a picture with no part on screen", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();
    const { actions } = renderViewer();
    const viewer = viewerNamed("two.jpg");
    fireEvent.load(largeOf(viewer, "two.jpg"));
    // jsdom lays nothing out: the picture has no box.
    await user.click(within(viewer).getByRole("button", { name: "Copy image" }));
    expect(await within(viewer).findByText("Couldn't copy the image.")).toBeTruthy();
    expect(actions.copyImageAt).not.toHaveBeenCalled();
  });

  it("falls back to a placeholder when a filmstrip thumbnail fails and retries when attempt grows", () => {
    const { store } = renderViewer();
    const viewer = viewerNamed("two.jpg");
    const thumbButton = within(viewer).getByRole("button", { name: "Show one.jpg" });
    const previewUrl = messageFileUrl(fileAt("f-1"), "preview");
    const firstImg = thumbButton.querySelector("img")!;
    expect(firstImg.getAttribute("src")).toBe(previewUrl);
    fireEvent.error(firstImg);
    expect(thumbButton.querySelector("img")).toBeNull();
    act(() =>
      store.setView({
        ...noMessageFilesView,
        attempts: [{ accountId: place.accountId, fileId: "f-1", attempt: 1 }],
      }),
    );
    const retriedImg = thumbButton.querySelector("img")!;
    expect(retriedImg.getAttribute("src")).toBe(`${previewUrl}?attempt=1`);
  });
});
