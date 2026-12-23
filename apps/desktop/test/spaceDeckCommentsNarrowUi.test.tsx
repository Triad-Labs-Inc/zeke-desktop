// @vitest-environment jsdom
import { keepCommentDraftsOf } from "../src/renderer/lib/commentDrafts.ts";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installEditorShims } from "./docsFixtures.tsx";
import { installDialogShims } from "./fakeZeke.tsx";
import {
  commentDraftBox,
  commentKey,
  commentPin,
  commentPins,
  commentsButton,
  deckHeader,
  launchCommentedDeck,
  openCommentedDeck,
  selectCommentedShape,
  shapeCommentId,
  slidesStage,
  textCommentId,
} from "./spaceDeckCommentFixtures.tsx";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * A Space deck's comments (#453) in a narrow window (#455, board F31a):
 * the header's Comments button folds with the rest of the header; under
 * 1,180 px the comments are a 280 px drawer over the slide, an editor's
 * and a commenter's alike, closed with ✕ or Escape; a commenter keeps
 * their one-line bar, under 760 px too; Comment on slide is in the
 * filmstrip's menus; and pins stay on their objects.
 */

installDialogShims();
installEditorShims();

// jsdom has no font loading; Electron's window always does.
Object.defineProperty(document, "fonts", {
  configurable: true,
  value: Object.assign(new EventTarget(), { ready: Promise.resolve(), check: () => true }),
});

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const headerButtons = (main: HTMLElement) =>
  within(deckHeader(main))
    .getAllByRole("button")
    .map((each) => each.getAttribute("aria-label") ?? each.textContent);

const openCount = async (main: HTMLElement, label: string) =>
  waitFor(() => expect(commentsButton(main).getAttribute("aria-label")).toBe(label));

/** The drawer's frame over the slide's right side, and the panel in it. */
const drawerOf = (panel: HTMLElement) => {
  const frame = panel.parentElement!;
  expect(frame.className).toContain("absolute inset-y-0 right-0 z-10");
  expect(frame.className).toContain("shadow-lg");
  expect(panel.className).toContain("w-[280px]");
  expect(panel.className).not.toContain("w-[296px]");
  return frame;
};

const pinPlaces = () =>
  commentPins().map((pin) => [pin.dataset["commentId"], pin.style.left, pin.style.top]);

const filmstrip = (main: HTMLElement) => within(main).getByTestId("slides-filmstrip");

describe("The header's Comments button in a narrow window", () => {
  it.each([900, 740])(
    "at %i px stays one compact button between the folded faces and Share, History in ⋯",
    async (width) => {
      stubWindowWidth(width);
      launchCommentedDeck("edit");
      const { user, main } = await openCommentedDeck();
      await openCount(main, "Comments, 3 open");
      const button = commentsButton(main);
      expect(button.className).toContain("h-[30px]");
      expect(button.className).toContain("min-w-[30px]");
      expect(button.className).toContain("shrink-0");
      expect(button.className).toContain("whitespace-nowrap");
      expect(button.textContent).toBe("3");

      const order = headerButtons(main);
      expect(order).not.toContain("History");
      expect(order.indexOf("Share")).toBe(order.indexOf("Comments, 3 open") + 1);
      expect(order.indexOf("Present")).toBeGreaterThan(order.indexOf("Share"));
      await user.click(within(deckHeader(main)).getByRole("button", { name: "More" }));
      expect(await screen.findByRole("menuitem", { name: "History" })).toBeTruthy();
    },
    20_000,
  );

  it("keeps a commenter's order: Comments, then Take a private copy, then Present", async () => {
    stubWindowWidth(900);
    launchCommentedDeck("comment");
    const { main } = await openCommentedDeck();
    await openCount(main, "Comments, 3 open");
    const order = headerButtons(main);
    expect(order.indexOf("Take a private copy")).toBe(order.indexOf("Comments, 3 open") + 1);
    expect(order.indexOf("Present")).toBeGreaterThan(order.indexOf("Take a private copy"));
    expect(commentsButton(main).className).toContain("h-[30px]");
  }, 20_000);

  it("keeps its wide size in a wide window", async () => {
    stubWindowWidth(1_400);
    launchCommentedDeck("edit");
    const { main } = await openCommentedDeck();
    await openCount(main, "Comments, 3 open");
    expect(commentsButton(main).className).toContain("h-8");
    expect(commentsButton(main).className).not.toContain("h-[30px]");
    expect(headerButtons(main)).toContain("History");
  }, 20_000);
});

describe("The comments under 1,180 px", () => {
  it("open for an editor as a 280 px drawer over the slide, closed with ✕ or Escape", async () => {
    stubWindowWidth(900);
    launchCommentedDeck("edit");
    const { user, main } = await openCommentedDeck();
    await openCount(main, "Comments, 3 open");
    // The slide keeps the window's width: no side column, the filmstrip under it.
    expect(within(main).queryByRole("tablist", { name: "Format panel" })).toBeNull();
    expect(filmstrip(main)).toBeTruthy();

    await user.click(commentsButton(main));
    const panel = screen.getByRole("complementary", { name: "Comments" });
    drawerOf(panel);
    const tabs = within(panel).getByRole("tablist", { name: "Format panel" });
    expect(
      within(tabs).getByRole("tab", { name: "Comments 3" }).getAttribute("aria-selected"),
    ).toBe("true");
    await user.click(within(panel).getByRole("button", { name: "Close Format" }));
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(commentsButton(main).getAttribute("aria-pressed")).toBe("false");

    await user.click(commentsButton(main));
    within(screen.getByRole("complementary", { name: "Comments" }))
      .getByRole("tab", { name: "Comments 3" })
      .focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
  }, 20_000);

  it.each([900, 740])(
    "for a commenter at %i px start shut, then open as a 280 px drawer, closed with ✕ or Escape",
    async (width) => {
      stubWindowWidth(width);
      launchCommentedDeck("comment");
      const { user, main } = await openCommentedDeck();
      await openCount(main, "Comments, 3 open");
      // Over the slide they would hide it: shut until asked for, as Format's drawer is.
      expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
      expect(commentsButton(main).getAttribute("aria-pressed")).toBe("false");

      await user.click(commentsButton(main));
      const panel = screen.getByRole("complementary", { name: "Comments" });
      drawerOf(panel);
      expect(within(panel).getByRole("heading", { name: "Comments 3" })).toBeTruthy();
      expect(within(main).queryByRole("tab", { name: "Format" })).toBeNull();
      await user.click(within(panel).getByRole("button", { name: "Close comments" }));
      expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();

      await user.click(commentsButton(main));
      within(screen.getByRole("complementary", { name: "Comments" }))
        .getByRole("button", { name: "Close comments" })
        .focus();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    },
    20_000,
  );

  it("open for an editor under 760 px as the comments alone, in the drawer", async () => {
    stubWindowWidth(740);
    launchCommentedDeck("edit");
    const { user, main } = await openCommentedDeck();
    await openCount(main, "Comments, 3 open");
    expect(within(main).getByTestId("slides-narrow-bar")).toBeTruthy();
    await user.click(commentsButton(main));
    const panel = screen.getByRole("complementary", { name: "Comments" });
    drawerOf(panel);
    expect(within(panel).getByRole("heading", { name: "Comments 3" })).toBeTruthy();
    expect(within(main).queryByRole("tablist", { name: "Format panel" })).toBeNull();
  }, 20_000);

  it("stay open at first for a commenter in a wide window, beside the slide", async () => {
    stubWindowWidth(1_400);
    launchCommentedDeck("comment");
    await openCommentedDeck();
    const panel = await screen.findByRole("complementary", { name: "Comments" });
    expect(panel.className).toContain("w-[296px]");
    expect(panel.parentElement!.className).not.toContain("absolute");
  }, 20_000);

  it("fold away as a new comment's box opens, so the drawer never covers it", async () => {
    stubWindowWidth(900);
    launchCommentedDeck("edit");
    const { user, main } = await openCommentedDeck();
    await waitFor(() => expect(commentPins()).toHaveLength(2));
    await user.click(commentsButton(main));
    expect(screen.getByRole("complementary", { name: "Comments" })).toBeTruthy();
    selectCommentedShape();
    commentKey(slidesStage());
    expect(within(commentDraftBox()!).getByText("On the shape")).toBeTruthy();
    expect(screen.queryByRole("complementary", { name: "Comments" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Format" })).toBeNull();
  }, 20_000);
});

describe("A commenter's line in a narrow window", () => {
  it.each([900, 740])(
    "at %i px stays one line that fits: chip, the words cut short, Comment and the zoom",
    async (width) => {
      stubWindowWidth(width);
      launchCommentedDeck("comment");
      const { main } = await openCommentedDeck();
      const bar = within(main).getByTestId("slides-role-bar");
      expect(within(main).queryByTestId("slides-narrow-bar")).toBeNull();
      expect(bar.className).toContain("h-11");
      expect(bar.className).toContain("shrink-0");
      expect(bar.textContent).toContain("Can comment");
      const words = within(bar).getByText("Select an object or some text, then Comment.");
      expect(words.className).toContain("min-w-0");
      expect(words.className).toContain("truncate");
      const comment = within(bar).getByRole("button", { name: "Comment" });
      expect(comment.parentElement!.className).toContain("shrink-0");
      expect(within(main).queryByRole("toolbar", { name: "Edit" })).toBeNull();
    },
    20_000,
  );
});

describe("Comment on slide in the filmstrip", () => {
  it("is in an editor's thumbnail menu at 900 px, and starts a comment on that slide", async () => {
    stubWindowWidth(900);
    launchCommentedDeck("edit");
    const { user, main } = await openCommentedDeck();
    await waitFor(() => expect(commentPins()).toHaveLength(2));
    expect(within(main).queryByRole("navigation", { name: "Slides" })).toBe(filmstrip(main));
    await user.click(within(filmstrip(main)).getByRole("button", { name: "More for slide 2" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "New slide after",
      "Duplicate⌘D",
      "Change layout",
      "Comment on slide",
      "Delete slide⌫",
    ]);
    await user.click(within(menu).getByRole("menuitem", { name: "Comment on slide" }));
    await waitFor(() => expect(commentDraftBox()).toBeTruthy());
    expect(within(commentDraftBox()!).getByText("On Slide 2")).toBeTruthy();
    expect(
      within(filmstrip(main))
        .getByRole("button", { name: "Slide 2: Plan" })
        .getAttribute("aria-current"),
    ).toBe("true");
  }, 20_000);

  it.each([900, 740])(
    "is a commenter's only item at %i px, also from a right-click",
    async (width) => {
      stubWindowWidth(width);
      launchCommentedDeck("comment");
      const { user, main } = await openCommentedDeck();
      await user.pointer({
        keys: "[MouseRight]",
        target: within(filmstrip(main)).getByRole("button", { name: "Slide 2: Plan" }),
      });
      const menu = await screen.findByRole("menu");
      expect(
        within(menu)
          .getAllByRole("menuitem")
          .map((item) => item.textContent),
      ).toEqual(["Comment on slide"]);
      await user.click(within(menu).getByRole("menuitem", { name: "Comment on slide" }));
      await waitFor(() => expect(commentDraftBox()).toBeTruthy());
      expect(within(commentDraftBox()!).getByText("On Slide 2")).toBeTruthy();
    },
    20_000,
  );

  it("has no menu for a viewer", async () => {
    stubWindowWidth(900);
    launchCommentedDeck("view");
    const { main } = await openCommentedDeck();
    expect(within(filmstrip(main)).queryByRole("button", { name: /^More for slide/ })).toBeNull();
  }, 20_000);
});

describe("Pins in a narrow window", () => {
  it("stay on their objects as the drawer opens and as the filmstrip gives way to the rail", async () => {
    const width = stubWindowWidth(900);
    launchCommentedDeck("edit");
    const { user, main } = await openCommentedDeck();
    await waitFor(() => expect(commentPins()).toHaveLength(2));
    expect(commentPins().every((pin) => slidesStage().contains(pin))).toBe(true);
    const before = pinPlaces();
    expect(before.map(([id]) => id)).toEqual([shapeCommentId, textCommentId]);

    // The drawer lies over the slide: the slide, and its pins, stay where they were.
    await user.click(commentPin(2));
    const panel = screen.getByRole("complementary", { name: "Comments" });
    drawerOf(panel);
    expect(commentPin(2).getAttribute("aria-pressed")).toBe("true");
    expect(pinPlaces()).toEqual(before);
    await user.click(within(panel).getByRole("button", { name: "Close Format" }));
    expect(pinPlaces()).toEqual(before);

    width.resize(1_400);
    expect(within(main).queryByTestId("slides-filmstrip")).toBeNull();
    expect(within(main).getByRole("navigation", { name: "Slides" })).toBeTruthy();
    expect(pinPlaces().map(([id]) => id)).toEqual([shapeCommentId, textCommentId]);
    expect(commentPins().every((pin) => slidesStage().contains(pin))).toBe(true);

    width.resize(900);
    expect(filmstrip(main)).toBeTruthy();
    expect(pinPlaces()).toEqual(before);
  }, 20_000);
});
