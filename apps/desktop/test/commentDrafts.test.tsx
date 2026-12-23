// @vitest-environment jsdom
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commentDraftsOf,
  keepCommentDraftsOf,
  keptCommentDraftCount,
  sendCommentDraft,
} from "../src/renderer/lib/commentDrafts.ts";
import { docsNav, installEditorShims } from "./docsFixtures.tsx";
import { installDialogShims } from "./fakeZeke.tsx";
import {
  commentDraftBox,
  commentKey,
  commentsButton,
  launchCommentedDeck,
  openCommentedDeck,
  selectCommentedShape,
  shapeCommentId,
} from "./spaceDeckCommentFixtures.tsx";

/** What someone wrote in a comment and did not send: how long it is kept, and for whom. */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  keepCommentDraftsOf([]);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const written = (text: string) => ({ value: { text, picks: [] } });
const docOf = (accountId: string, docId = "d") =>
  commentDraftsOf({ accountId, workspaceId: "w", docId });

const cardOf = (id: string) => document.querySelector<HTMLElement>(`[data-comment-card="${id}"]`)!;

const openBox = () => {
  selectCommentedShape();
  commentKey(screen.getByTestId("slides-stage"));
  return within(commentDraftBox()!).getByRole<HTMLTextAreaElement>("combobox");
};

describe("unsent comments", () => {
  it("are kept by doc and thread once something is written, and forgotten when emptied", () => {
    const { newComment, replyTo } = docOf("ada");
    for (let n = 0; n < 100; n += 1) replyTo(`c${n}`).get();
    expect(keptCommentDraftCount()).toBe(0);
    const heard = vi.fn<() => void>();
    const stop = replyTo("c1").subscribe(heard);
    replyTo("c1").change(written("Half"));
    newComment.change(written("New"));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(docOf("ada").replyTo("c1").get().value.text).toBe("Half");
    expect(docOf("ada", "other").replyTo("c1").get().value.text).toBe("");
    replyTo("c1").change(written(""));
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    newComment.change(written(""));
    expect(heard).toHaveBeenCalledTimes(2);
    expect(keptCommentDraftCount()).toBe(0);
  });

  it("go with their account, whatever its send answers later", async () => {
    const [ada, grace] = [docOf("ada"), docOf("grace")];
    ada.newComment.change(written("Mine"));
    ada.boardPlace.set({ place: { x: 1, y: 1 }, quote: "" });
    grace.newComment.change(written("Someone else's"));
    const answer = Promise.withResolvers<string | null>();
    const sent = sendCommentDraft(ada.newComment, () => answer.promise);
    keepCommentDraftsOf(["grace"]);
    expect(ada.newComment.get().value.text).toBe("");
    expect(ada.boardPlace.get()).toBeNull();
    answer.resolve("You're offline.");
    expect(await sent).toBe(false);
    expect(keptCommentDraftCount()).toBe(1);
    expect(grace.newComment.get().value.text).toBe("Someone else's");
  });

  it("are there again in a deck that was closed meanwhile", async () => {
    launchCommentedDeck();
    const { user, main } = await openCommentedDeck();
    const openThread = async (page: HTMLElement) => {
      await user.click(commentsButton(page));
      await vi.waitFor(() => expect(cardOf(shapeCommentId)).toBeTruthy());
      await user.click(cardOf(shapeCommentId));
      return screen.getByRole<HTMLTextAreaElement>("combobox", { name: "Reply" });
    };
    await user.type(await openThread(main), "Half a reply");
    await user.type(openBox(), "Half a comment");
    const spaces = within(docsNav()).getByRole("list", { name: "Spaces" });
    await user.click(within(spaces).getByRole("button", { name: /^Q1 planning/ }));
    const home = await screen.findByRole("main", { name: "Q1 planning" });
    await user.click(within(home).getByRole("button", { name: /Q4 business review/ }));
    const again = await screen.findByRole("main", { name: "Q4 business review" });
    await within(again).findByRole("region", { name: "Q4 business review slides editor" });
    expect((await openThread(again)).value).toBe("Half a reply");
    expect(openBox().value).toBe("Half a comment");
  }, 20_000);
});
