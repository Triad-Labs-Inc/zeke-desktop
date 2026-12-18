// @vitest-environment jsdom
import type { StudioSlidesDeck } from "@zeke/shared/studioSlides";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioSlidesEditor } from "../src/renderer/components/studio/studio-slides-editor.tsx";
import type { SlidesOutput } from "../src/renderer/lib/slidesOutput.ts";
import {
  createStudioSlidesSession,
  type StudioSlidesSave,
} from "../src/renderer/lib/studioSlidesSession.ts";
import type { SlidesPresenterZekeApi } from "../src/slidesPresenterIpc.ts";
import { fakePresenterApi, fakeSlidesOutput } from "./fakeSlidesOutput.ts";
import { installDialogShims } from "./fakeZeke.tsx";
import {
  makeViewerDeckV1,
  migrateV1Deck,
  refuseSlidesImages,
  savedAnswer,
} from "./studioSlidesFixtures.ts";

installDialogShims();

afterEach(() => {
  cleanup();
});

const deck: StudioSlidesDeck = migrateV1Deck(makeViewerDeckV1("chart-q4-rev"));
const slideIds = deck.slides.map((slide) => slide.id);

const makeSession = () => {
  const save = vi.fn<StudioSlidesSave>(async () => savedAnswer(2, [], "ver-2"));
  const session = createStudioSlidesSession({
    assets: [],
    deck,
    versionId: "ver-1",
    versionNumber: 1,
    canEdit: true,
    save,
    requestLatest: () => undefined,
    importImage: refuseSlidesImages,
    saveDelayMs: 0,
  });
  return { session, save };
};

const renderEditor = (
  session: ReturnType<typeof makeSession>["session"],
  output: SlidesOutput = fakeSlidesOutput(),
  onClose = vi.fn<() => void>(),
) => {
  const view = render(
    <StudioSlidesEditor
      session={session}
      title="Q4 Review"
      subtitle="Studio · Only you"
      charts={[]}
      resolvedAssets={{}}
      output={output}
      busy={false}
      onClose={onClose}
    />,
  );
  return { ...view, onClose };
};

const editorRegion = () => screen.getByRole("region", { name: "Q4 Review slides editor" });

const railButtons = () =>
  within(screen.getByRole("navigation", { name: "Slides" })).getAllByRole("button", {
    name: /^Slide \d+:/,
  });

const currentSlideNumber = () =>
  railButtons().findIndex((button) => button.getAttribute("aria-current") === "true") + 1;

const overlay = () => screen.getByTestId("slides-present-overlay");

/** The slide the presentation shows, as its top line says: "Slide 2 of 5 · Title". */
const presentedLine = () => overlay().textContent ?? "";

const press = (key: string) => {
  fireEvent.keyDown(window, { key });
};

const openPresentOptions = () => {
  fireEvent.click(screen.getByRole("button", { name: "Present options" }));
};

describe("presenting in the window", () => {
  it("moves with the keys and a click, and Escape returns to the slide it ended on", () => {
    const { session, save } = makeSession();
    const { onClose } = renderEditor(session);
    fireEvent.click(railButtons()[1]!);

    // ⌘↵ presents from the current slide.
    fireEvent.keyDown(editorRegion(), { key: "Enter", metaKey: true });
    expect(presentedLine()).toContain("Slide 2 of 5");

    const steps: ReadonlyArray<readonly [string, number]> = [
      ["ArrowRight", 3],
      ["ArrowDown", 4],
      [" ", 5],
      ["ArrowRight", 5],
      ["ArrowLeft", 4],
      ["ArrowUp", 3],
      ["PageUp", 2],
      ["Backspace", 1],
      ["ArrowLeft", 1],
      ["PageDown", 2],
      ["Enter", 3],
      ["Home", 1],
      ["End", 5],
    ];
    const shown = steps.map(([key]) => {
      press(key);
      return /Slide (\d+) of 5/.exec(presentedLine())?.[1];
    });
    expect(shown).toEqual(steps.map(([, expected]) => String(expected)));
    press("Home");
    fireEvent.click(screen.getByTestId("slides-present-stage"));
    expect(presentedLine()).toContain("Slide 2 of 5");
    // A key held with ⌘ is not slide navigation.
    fireEvent.keyDown(window, { key: "ArrowRight", metaKey: true });
    expect(presentedLine()).toContain("Slide 2 of 5");

    // Escape ends the presentation, never the deck.
    press("Escape");
    expect(screen.queryByTestId("slides-present-overlay")).toBeNull();
    expect(currentSlideNumber()).toBe(2);
    expect(onClose).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    // ⇧⌘↵ presents from the start.
    fireEvent.keyDown(editorRegion(), { key: "Enter", metaKey: true, shiftKey: true });
    expect(presentedLine()).toContain("Slide 1 of 5");
    press("Escape");
    expect(currentSlideNumber()).toBe(1);
  });

  it("offers to present from the current slide or the start, and no presenter view on one display", () => {
    const { session } = makeSession();
    renderEditor(session);
    fireEvent.click(railButtons()[2]!);
    openPresentOptions();
    expect(screen.queryByRole("menuitemcheckbox", { name: /Presenter view/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Present from slide 3" }));
    expect(presentedLine()).toContain("Slide 3 of 5");
    press("Escape");

    openPresentOptions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Present from the start" }));
    expect(presentedLine()).toContain("Slide 1 of 5");
    press("Escape");
  });
});

describe("from the keyboard alone", () => {
  it("opens the Present and ⋯ menus and chooses in them with the keys", async () => {
    const user = userEvent.setup();
    const exportDeck = vi.fn<SlidesOutput["exportDeck"]>(async () => ({
      ok: true,
      fileName: "Q4 Review.pptx",
      folderName: "Downloads",
      show: () => undefined,
    }));
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ exportDeck }));

    screen.getByRole("button", { name: "More" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(exportDeck).toHaveBeenCalledWith("pptx"));
    expect(await screen.findByText("Q4 Review.pptx saved")).toBeTruthy();

    screen.getByRole("button", { name: "Present options" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(presentedLine()).toContain("Slide 1 of 5");
    await user.keyboard("{ArrowRight}{Escape}");
    expect(currentSlideNumber()).toBe(2);
  });
});

describe("presenter view", () => {
  it("opens on the second display instead of the window, and returns to the slide it ended on", async () => {
    const presenter = fakePresenterApi({ offered: true });
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));
    fireEvent.click(railButtons()[1]!);

    openPresentOptions();
    const option = await screen.findByRole("menuitemcheckbox", { name: /Presenter view/ });
    expect(option.getAttribute("aria-checked")).toBe("true");
    expect(option.textContent).toContain(
      "Notes and the next slide on this screen, slides on the other",
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    expect(screen.queryByTestId("slides-present-overlay")).toBeNull();
    expect(presenter.started).toHaveLength(1);
    expect(presenter.started[0]).toMatchObject({ title: "Q4 Review", startIndex: 1 });
    expect(presenter.started[0]?.deck.slides[0]?.notes).toBe("Speaker note for slide one.");

    act(() => presenter.end({ slideId: slideIds[3]!, index: 3 }));
    expect(currentSlideNumber()).toBe(4);
  });

  it("presents in the window with presenter view off or once the second display is gone", async () => {
    const presenter = fakePresenterApi({ offered: true });
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));

    openPresentOptions();
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Presenter view/ }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    expect(presentedLine()).toContain("Slide 1 of 5");
    press("Escape");

    act(() => presenter.setOffered(false));
    openPresentOptions();
    expect(screen.queryByRole("menuitemcheckbox", { name: /Presenter view/ })).toBeNull();
    expect(presenter.started).toHaveLength(0);
  });

  it("ends when the deck closes and stops listening", async () => {
    const presenter = fakePresenterApi({ offered: true });
    const { session } = makeSession();
    const { unmount } = renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));
    // The editor learns there is a second display.
    await act(async () => undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    expect(presenter.started).toHaveLength(1);
    unmount();
    expect(presenter.endedIds).toEqual([1]);
    expect(presenter.listenerCount()).toBe(0);
  });
});

describe("a new version while presenting", () => {
  /** Another writer's version: a slide added at the front and slide 2 renamed. */
  const newer: StudioSlidesDeck = {
    ...deck,
    slides: [
      { ...deck.slides[0]!, id: "slide-agent", title: "Agenda" },
      ...deck.slides.map((slide, index) =>
        index === 1 ? { ...slide, title: "Renamed by the agent" } : slide,
      ),
    ],
  };

  it("keeps presenting the version it started with and shows the new one when it ends", () => {
    const { session, save } = makeSession();
    renderEditor(session);
    fireEvent.click(railButtons()[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    expect(presentedLine()).toContain("Slide 2 of 5 · Product Visual");

    act(() => {
      session.receiveVersion({ deck: newer, assets: [], versionId: "ver-2", versionNumber: 2 });
    });
    expect(presentedLine()).toContain("Slide 2 of 5 · Product Visual");
    press("ArrowRight");
    expect(presentedLine()).toContain("Slide 3 of 5 · Regional Metrics");

    press("Escape");
    expect(railButtons()).toHaveLength(6);
    // The same slide, now one place later.
    expect(currentSlideNumber()).toBe(4);
    expect(save).not.toHaveBeenCalled();
  });

  it("sends presenter view the version it started with and returns to the slide in the new one", async () => {
    const presenter = fakePresenterApi({ offered: true });
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));
    await act(async () => undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    act(() => {
      session.receiveVersion({ deck: newer, assets: [], versionId: "ver-2", versionNumber: 2 });
    });
    expect(presenter.started[0]?.deck.slides.map((slide) => slide.id)).toEqual(slideIds);

    act(() => presenter.end({ slideId: slideIds[1]!, index: 1 }));
    expect(currentSlideNumber()).toBe(3);
    // A slide the new version no longer has: its place, within the deck.
    act(() => presenter.end({ slideId: "slide-gone", index: 40 }));
    expect(currentSlideNumber()).toBe(3);
  });
});

describe("starting presenter view twice", () => {
  it("starts it once for a double click or a held ⌘↵, and hears only its own end", async () => {
    const presenter = fakePresenterApi({ offered: true });
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));
    await act(async () => undefined);

    await act(async () => {
      const present = screen.getByRole("button", { name: "Present" });
      fireEvent.click(present);
      fireEvent.click(present);
      fireEvent.keyDown(editorRegion(), { key: "Enter", metaKey: true });
      fireEvent.keyDown(editorRegion(), { key: "Enter", metaKey: true, repeat: true });
    });
    expect(presenter.started).toHaveLength(1);

    // An older presentation's end moves nothing.
    act(() => presenter.end({ slideId: slideIds[2]!, index: 2 }, 99));
    expect(currentSlideNumber()).toBe(1);
    act(() => presenter.end({ slideId: slideIds[2]!, index: 2 }));
    expect(currentSlideNumber()).toBe(3);

    // Once it has ended, Present starts a new one.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    expect(presenter.started).toHaveLength(2);
  });
});

describe("the version an export takes", () => {
  it("is the one that holds every saved change, or the one on screen", async () => {
    const { session, save } = makeSession();
    expect(await session.whenSavedVersion()).toBe(1);

    session.apply([{ type: "set_notes", slideId: slideIds[0]!, notes: "New notes" }]);
    expect(await session.whenSavedVersion()).toBe(2);
    expect(save).toHaveBeenCalledTimes(1);

    // Another writer's newer version, with nothing left to save, is the one on screen.
    act(() => {
      session.receiveVersion({ deck, assets: [], versionId: "ver-3", versionNumber: 3 });
    });
    expect(await session.whenSavedVersion()).toBe(3);

    save.mockResolvedValueOnce({ ok: false, conflict: false, message: "Disk full." });
    session.apply([{ type: "set_notes", slideId: slideIds[0]!, notes: "Again" }]);
    expect(await session.whenSavedVersion()).toBeNull();
  });
});

describe("presenter view's answer coming late", () => {
  it("ends only its own presentation when the deck closed before the answer", async () => {
    const presenter = fakePresenterApi({ offered: true, holdStarts: true });
    const { session } = makeSession();
    const { unmount } = renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    unmount();
    await act(async () => {
      presenter.answerStart();
    });
    expect(presenter.endedIds).toEqual([1]);
  });

  it("is not left presenting when its presentation ended before the answer", async () => {
    const presenter = fakePresenterApi({ offered: true, holdStarts: true });
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ presenter: presenter.api }));
    await act(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    // Its window closed at once, before the answer reached the editor.
    act(() => presenter.end({ slideId: slideIds[3]!, index: 3 }, 1));
    await act(async () => {
      presenter.answerStart();
    });
    expect(currentSlideNumber()).toBe(4);

    // Present works again.
    fireEvent.click(screen.getByRole("button", { name: "Present" }));
    expect(presenter.started).toHaveLength(2);
  });
});

describe("the version an export takes, when another writer saves meanwhile", () => {
  it("is the one the person's save made, not the one that arrived during it", async () => {
    let arrive: (() => void) | undefined;
    const save = vi.fn<StudioSlidesSave>(async () => {
      // Another writer's version reaches the host while the save is under way.
      arrive?.();
      return savedAnswer(2, [], "ver-2");
    });
    const session = createStudioSlidesSession({
      assets: [],
      deck,
      versionId: "ver-1",
      versionNumber: 1,
      canEdit: true,
      save,
      requestLatest: () => undefined,
      importImage: refuseSlidesImages,
      saveDelayMs: 0,
    });
    arrive = () => {
      session.receiveVersion({ deck, assets: [], versionId: "ver-3", versionNumber: 3 });
    };
    session.apply([{ type: "set_notes", slideId: slideIds[0]!, notes: "Mine" }]);
    expect(await session.whenSavedVersion()).toBe(2);
  });
});

describe("presenter view's start failing outright", () => {
  it("presents on this screen and leaves Present working", async () => {
    const presenter = fakePresenterApi({ offered: true });
    const failing: SlidesPresenterZekeApi = {
      ...presenter.api,
      startPresenterView: () => Promise.reject(new Error("The main process went away.")),
    };
    const { session } = makeSession();
    renderEditor(session, fakeSlidesOutput({ presenter: failing }));
    await act(async () => undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    expect(presentedLine()).toContain("Slide 1 of 5");
    press("Escape");
    expect(
      await screen.findByText("Presenter view could not open. Presenting on this screen."),
    ).toBeTruthy();

    // Not stuck starting: Present presents again.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Present" }));
    });
    expect(presentedLine()).toContain("Slide 1 of 5");
    press("Escape");
  });
});
