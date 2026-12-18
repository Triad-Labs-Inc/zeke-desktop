import {
  applyDeckCommentAnchorToYDoc,
  deckCommentAnchorFor,
  writeDeckToYDoc,
} from "@zeke/doc-format/deckEditing";
import {
  defaultStudioSlideTheme,
  type StudioSlidesDeck,
  studioSlideHeight,
  studioSlidesSchemaVersion,
  studioSlideWidth,
} from "@zeke/shared/studioSlides";
import { newStudioSlideShape, newStudioSlideTextBox } from "@zeke/shared/studioSlidesObjects";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import * as Y from "yjs";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  docsNav,
  engineDocs,
  oneAccount,
  openDocsSidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { commentUuid, fakeComment, fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, stubZeke } from "./fakeZeke.tsx";

/**
 * A Space deck with comments on its slides (#453), for the narrow-window and
 * dark-theme checks of #455: a shape and some text commented on slide 1,
 * a text box on slide 2, and a resolved thread.
 */

const q1 = "60000000-0000-4000-8000-000000000001";
const deckId = "d-q4";

const textBox = (id: string, text: string, y: number) => ({
  ...newStudioSlideTextBox(id),
  y,
  paragraphs: [{ runs: [{ text }] }],
});

const deck: StudioSlidesDeck = {
  schemaVersion: studioSlidesSchemaVersion,
  width: studioSlideWidth,
  height: studioSlideHeight,
  theme: { ...defaultStudioSlideTheme },
  slides: [
    {
      id: "slide-a",
      title: "Numbers",
      elements: [
        textBox("el-text", "Revenue grew fast", 400),
        { ...newStudioSlideShape("el-shape", "rect", defaultStudioSlideTheme), y: 20 },
      ],
    },
    { id: "slide-b", title: "Plan", elements: [textBox("el-plan", "Next quarter", 200)] },
  ],
};

export const shapeCommentId = commentUuid(101);
export const textCommentId = commentUuid(102);
const planId = commentUuid(103);
const doneId = commentUuid(105);

const comments = [
  fakeComment(textCommentId, deckId, { quote: "grew", body: "Is this year on year?" }),
  fakeComment(shapeCommentId, deckId, {
    authorId: adaAccount.id,
    authorName: "Ada Lovelace",
    body: "Make it bigger",
  }),
  fakeComment(planId, deckId, { body: "Which quarter?" }),
  fakeComment(doneId, deckId, {
    body: "Fixed the colour",
    resolvedAt: "2026-12-11T11:00:00.000Z",
    resolvedByUserId: "u-grace",
    resolvedByName: "Grace Hopper",
  }),
];

/** The deck as the room has it, each comment anchored where it stands. */
const snapshot = (() => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, deck);
  const anchors: ReadonlyArray<readonly [string, Parameters<typeof deckCommentAnchorFor>[1]]> = [
    [textCommentId, { slideId: "slide-a", elementId: "el-text", from: 8, to: 12 }],
    [shapeCommentId, { slideId: "slide-a", elementId: "el-shape" }],
    [planId, { slideId: "slide-b", elementId: "el-plan" }],
    [doneId, { slideId: "slide-a", elementId: "el-shape" }],
  ];
  for (const [commentId, target] of anchors) {
    const found = deckCommentAnchorFor(ydoc, target);
    if (found === null || applyDeckCommentAnchorToYDoc(ydoc, found, commentId) === null) {
      throw new Error("The anchor was refused.");
    }
  }
  return Y.encodeStateAsUpdate(ydoc);
})();

/** Opens the app on a Space deck with comments, as `role`. */
export const launchCommentedDeck = (role: DocEncoded["role"] = "edit") => {
  const q4 = fakeDoc(deckId, "Q4 business review", {
    kind: "slides",
    spaceId: q1,
    isShared: true,
    role,
  });
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([q4]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { role, memberCount: 2 })]),
    spaceHomes: { [q1]: fakeSpaceDetails(q1, "Q1 planning", { role }) },
    openDocSnapshot: (id) => (id === deckId ? snapshot : undefined),
    openState: (base) => ({ ...base, role, canEdit: role === "edit", synced: true }),
    comments,
  });
  render(<App />);
  return zeke;
};

/** Goes to the deck through the Docs sidebar (shown over the page in a narrow window). */
export const openCommentedDeck = async () => {
  const user = userEvent.setup();
  await openDocsSidebar(user);
  const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
  await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
  const home = await screen.findByRole("main", { name: "Q1 planning" });
  await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
  const main = await screen.findByRole("main", { name: "Q4 business review" });
  await within(main).findByRole("region", { name: "Q4 business review slides editor" });
  return { user, main };
};

export const deckHeader = (main: HTMLElement) => {
  const found = main.querySelector("header");
  if (found === null) throw new Error("No header");
  return found;
};
export const commentsButton = (main: HTMLElement) =>
  within(deckHeader(main)).getByRole("button", { name: /^Comments/ });
export const commentPins = () => screen.queryAllByTestId("slides-comment-pin");
export const commentPin = (n: number) => screen.getByRole("button", { name: `Comment ${n}` });
export const commentUnderlines = () => screen.queryAllByTestId("slides-comment-underline");
export const slidesStage = () => screen.getByTestId("slides-stage");
export const commentDraftBox = () => screen.queryByRole("region", { name: "New comment" });
/** ⌥⌘M, which starts a comment on what is selected. */
export const commentKey = (target: Element) =>
  fireEvent.keyDown(target, { key: "µ", code: "KeyM", altKey: true, metaKey: true });
/** Selects slide 1's shape from the keyboard: the text box, then the shape. */
export const selectCommentedShape = () => {
  slidesStage().focus();
  fireEvent.keyDown(slidesStage(), { key: "Tab" });
  fireEvent.keyDown(slidesStage(), { key: "Tab" });
};
