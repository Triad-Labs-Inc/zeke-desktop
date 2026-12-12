import { describe, expect, it } from "vitest";
import type { DocComment, DocCommentList, DocCommentReply } from "../src/lib/wire.ts";
import {
  commentsOfflineCopy,
  createDocCommentsController,
  type DocCommentAccess,
  type DocCommentServices,
} from "../src/state/docCommentsController.ts";
import type { DocCommentResult } from "../src/state/docServices.ts";
import {
  commentOf,
  firstCommentId,
  listOf,
  replyOf,
  secondCommentId,
  thirdCommentId,
} from "./docCommentSamples.ts";
import { settle } from "./fakes.ts";

const docId = "2f6c1d5e-8a3b-4c7d-9e0f-1a2b3c4d5e6f";
const otherDocId = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";

const noop = () => undefined;

/** A promise the test resolves when it chooses. */
const deferred = <A>() => {
  let resolve: (value: A) => void = noop;
  const promise = new Promise<A>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};

const editor: DocCommentAccess = { canComment: true, viewsOnly: false, offline: false };
const viewer: DocCommentAccess = { canComment: false, viewsOnly: true, offline: false };
/** Not known yet, or only the docs list's word for it: it reads as view until the doc says. */
const unknown: DocCommentAccess = { canComment: false, viewsOnly: false, offline: false };

type WriteAnswer = DocCommentResult<DocComment> | DocCommentResult<DocCommentReply>;

const setup = () => {
  const lists: Array<ReturnType<typeof deferred<DocCommentResult<DocCommentList>>>> = [];
  const writes: Array<{
    readonly kind: string;
    readonly args: ReadonlyArray<unknown>;
    readonly answer: { readonly resolve: (value: WriteAnswer) => void };
  }> = [];
  const commentsChanged = new Set<(docId: string) => void>();
  /** A comment write: answered with a comment, or a failure. */
  const commentWrite =
    (kind: string) =>
    (...args: ReadonlyArray<unknown>): Promise<DocCommentResult<DocComment>> => {
      const answer = deferred<DocCommentResult<DocComment>>();
      writes.push({
        kind,
        args,
        answer: {
          resolve: (value) => {
            if (!value.ok) answer.resolve(value);
            else if (value.value["_tag"] === "DocComment")
              answer.resolve({ ok: true, value: value.value });
            else throw new Error("A comment write answers with a comment.");
          },
        },
      });
      return answer.promise;
    };
  const services: DocCommentServices = {
    listDocComments: () => {
      const answer = deferred<DocCommentResult<DocCommentList>>();
      lists.push(answer);
      return answer.promise;
    },
    createDocComment: commentWrite("create"),
    replyToDocComment: (...args: ReadonlyArray<unknown>) => {
      const answer = deferred<DocCommentResult<DocCommentReply>>();
      writes.push({
        kind: "reply",
        args,
        answer: {
          resolve: (value) => {
            if (!value.ok) answer.resolve(value);
            else if (value.value["_tag"] === "DocCommentReply") {
              answer.resolve({ ok: true, value: value.value });
            } else throw new Error("A reply answers with a reply.");
          },
        },
      });
      return answer.promise;
    },
    setDocCommentResolved: commentWrite("resolve"),
    onDocCommentsChanged: (listener) => {
      commentsChanged.add(listener);
      return () => {
        commentsChanged.delete(listener);
      };
    },
  };
  const highlights: Array<{ readonly openIds: Array<string>; readonly activeId: string | null }> =
    [];
  const scrolls: Array<string> = [];
  const comments = createDocCommentsController({
    docId,
    services,
    onHighlights: (openIds, activeId) => highlights.push({ openIds: [...openIds], activeId }),
    onScrollTo: (commentId) => scrolls.push(commentId),
  });
  return {
    comments,
    lists,
    writes,
    highlights,
    scrolls,
    /** The room said these comments changed. */
    commentsChanged: (changedDocId = docId) => {
      for (const listener of commentsChanged) listener(changedDocId);
    },
    listeners: () => commentsChanged.size,
    /** Answers the latest list asked. */
    answerList: async (...list: ReadonlyArray<DocComment>) => {
      lists.at(-1)?.resolve({ ok: true, value: listOf(...list) });
      await settle();
    },
  };
};

const resolvedAt = "2026-12-12T11:00:00.000Z";
const open = commentOf(firstCommentId);
const second = commentOf(secondCommentId);
const resolved = commentOf(thirdCommentId, {
  resolvedAt,
  resolvedByUserId: "ada",
  resolvedByName: "Ada",
});

/** Started, for an editor, with `list` loaded. */
const loaded = async (...list: ReadonlyArray<DocComment>) => {
  const context = setup();
  context.comments.setAccess(editor);
  context.comments.start();
  await context.answerList(...list);
  return context;
};

describe("a doc's comments", () => {
  it("loads them for whoever may comment, and draws the open ones", async () => {
    const context = setup();
    context.comments.start();
    expect(context.lists).toHaveLength(0);
    context.comments.setAccess(editor);
    expect(context.lists).toHaveLength(1);
    expect(context.comments.view()).toMatchObject({ enabled: true, loading: true });
    await context.answerList(open, resolved);
    expect(context.comments.view()).toMatchObject({
      loading: false,
      error: null,
      openCount: 1,
      resolvedCount: 1,
    });
    expect(context.highlights.at(-1)).toEqual({ openIds: [firstCommentId], activeId: null });
  });

  it("never asks for a viewer's comments, nor hears that they changed", async () => {
    const context = setup();
    context.comments.start();
    context.comments.setAccess(viewer);
    context.commentsChanged();
    context.comments.openSheet();
    context.comments.selectFromDoc(firstCommentId);
    context.comments.focusComment(firstCommentId);
    await settle();
    expect(context.lists).toHaveLength(0);
    expect(context.comments.view()).toMatchObject({
      enabled: false,
      sheetOpen: false,
      comments: [],
      openCount: 0,
    });
    expect(context.highlights).toEqual([]);
    expect(
      await context.comments.createComment({
        body: "Friday?",
        quote: "",
        anchor: null,
        mentionedUserIds: [],
      }),
    ).toBe("You can't comment on this doc any more.");
    expect(context.writes).toEqual([]);
  });

  it("drops everything at once when the role drops to view, and never brings it back", async () => {
    const context = await loaded(open, second);
    context.comments.selectFromDoc(firstCommentId);
    expect(context.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: firstCommentId,
    });
    context.commentsChanged();
    expect(context.lists).toHaveLength(2);

    context.comments.setAccess(viewer);
    expect(context.comments.view()).toMatchObject({
      enabled: false,
      sheetOpen: false,
      activeCommentId: null,
      comments: [],
    });
    expect(context.highlights.at(-1)).toEqual({ openIds: [], activeId: null });
    // The load still out lands after: nothing shows.
    await context.answerList(open, second);
    expect(context.comments.view().comments).toEqual([]);

    // The role comes back: the comments load again, the sheet stays shut.
    context.comments.setAccess(editor);
    expect(context.lists).toHaveLength(3);
    await context.answerList(open);
    expect(context.comments.view()).toMatchObject({ sheetOpen: false, activeCommentId: null });
  });

  it("reads them again when this doc's comments change, one load at a time", async () => {
    const context = await loaded(open);
    context.commentsChanged(otherDocId);
    expect(context.lists).toHaveLength(1);
    context.commentsChanged();
    context.commentsChanged();
    context.commentsChanged();
    expect(context.lists).toHaveLength(2);
    await context.answerList(open, second);
    // The notices heard while it was out ask for one more, after it.
    expect(context.lists).toHaveLength(3);
    await context.answerList(open, second, resolved);
    expect(context.comments.view().openCount).toBe(2);
    expect(context.lists).toHaveLength(3);
  });

  it("shows a comment made here at once, and not a list read before it", async () => {
    const context = await loaded(open);
    context.commentsChanged();
    const created = context.comments.createComment({
      body: "And the docs workspace?",
      quote: "Two design partners",
      anchor: { start: "AQID", end: "BAUG" },
      mentionedUserIds: ["brams"],
    });
    expect(context.writes[0]?.args).toEqual([
      docId,
      {
        body: "And the docs workspace?",
        quote: "Two design partners",
        anchor: { start: "AQID", end: "BAUG" },
        mentionedUserIds: ["brams"],
      },
    ]);
    context.writes[0]?.answer.resolve({ ok: true, value: second });
    expect(await created).toBeNull();
    expect(context.comments.view().comments.map((comment) => comment.id)).toEqual([
      firstCommentId,
      secondCommentId,
    ]);
    expect(context.highlights.at(-1)?.openIds).toEqual([firstCommentId, secondCommentId]);
    // The list asked before the comment was made is stale: it is asked again.
    await context.answerList(open);
    expect(context.comments.view().comments).toHaveLength(2);
    expect(context.lists).toHaveLength(3);
  });

  it("adds a reply, and resolves and reopens a comment", async () => {
    const context = await loaded(open);
    const replied = context.comments.replyToComment(firstCommentId, {
      body: "Yes, Friday.",
      mentionedUserIds: [],
    });
    context.writes[0]?.answer.resolve({ ok: true, value: replyOf() });
    expect(await replied).toBeNull();
    expect(context.comments.view().comments[0]?.replies).toHaveLength(1);

    const resolving = context.comments.setResolved(firstCommentId, true);
    expect(context.writes[1]?.args).toEqual([docId, firstCommentId, true]);
    context.writes[1]?.answer.resolve({
      ok: true,
      value: { ...open, resolvedAt, resolvedByUserId: "ada", resolvedByName: "Ada" },
    });
    expect(await resolving).toBeNull();
    expect(context.comments.view()).toMatchObject({ openCount: 0, resolvedCount: 1 });
    expect(context.highlights.at(-1)?.openIds).toEqual([]);

    const reopening = context.comments.setResolved(firstCommentId, false);
    context.writes[2]?.answer.resolve({ ok: true, value: open });
    expect(await reopening).toBeNull();
    expect(context.comments.view().openCount).toBe(1);
  });

  it("keeps a reply that arrived while a resolve was out", async () => {
    const context = await loaded(open);
    const resolving = context.comments.setResolved(firstCommentId, true);
    // Someone replies meanwhile: the room's notice reads the list with that reply.
    context.commentsChanged();
    const withReply = { ...open, replies: [replyOf()] };
    await context.answerList(withReply);
    expect(context.comments.view().comments[0]?.replies).toHaveLength(1);

    // The resolve's answer was made before the reply, and lands after it.
    context.writes[0]?.answer.resolve({
      ok: true,
      value: { ...open, resolvedAt, resolvedByUserId: "ada", resolvedByName: "Ada" },
    });
    expect(await resolving).toBeNull();
    expect(context.comments.view().comments[0]).toMatchObject({
      resolvedAt,
      resolvedByUserId: "ada",
      resolvedByName: "Ada",
      replies: [replyOf()],
    });
    expect(context.comments.view()).toMatchObject({ openCount: 0, resolvedCount: 1 });
  });

  it("says why an action failed, and changes nothing", async () => {
    const context = await loaded(open);
    const resolving = context.comments.setResolved(firstCommentId, true);
    context.writes[0]?.answer.resolve({ ok: false, problem: "That comment isn't there any more." });
    expect(await resolving).toBe("That comment isn't there any more.");
    expect(context.comments.view().openCount).toBe(1);
  });

  it("sends nothing while the doc is offline, and reads the list again once it is back", async () => {
    const context = await loaded(open);
    context.comments.setAccess({ ...editor, offline: true });
    expect(context.comments.view().offline).toBe(true);
    expect(
      await context.comments.replyToComment(firstCommentId, { body: "Yes.", mentionedUserIds: [] }),
    ).toBe(commentsOfflineCopy);
    expect(context.writes).toEqual([]);
    // What was loaded stays readable offline.
    expect(context.comments.view().comments).toHaveLength(1);
    context.comments.setAccess(editor);
    expect(context.lists).toHaveLength(2);
  });

  it("drops an action's answer once the role dropped to view meanwhile", async () => {
    const context = await loaded(open);
    const resolving = context.comments.setResolved(firstCommentId, true);
    context.comments.setAccess(viewer);
    context.writes[0]?.answer.resolve({ ok: true, value: { ...open, resolvedAt } });
    expect(await resolving).toBe("You can't comment on this doc any more.");
    expect(context.comments.view().comments).toEqual([]);
  });

  it("drops a list that answers after the person moved, and shows a failure calmly", async () => {
    const context = setup();
    context.comments.setAccess(editor);
    context.comments.start();
    context.lists[0]?.resolve({ ok: false, problem: "Not here.", moved: true });
    await settle();
    expect(context.comments.view()).toMatchObject({ loading: true, error: null });

    context.commentsChanged();
    context.lists[1]?.resolve({ ok: false, problem: "Zeke couldn't reach the server." });
    await settle();
    expect(context.comments.view()).toMatchObject({
      loading: false,
      error: "Zeke couldn't reach the server.",
    });
  });

  it("stops hearing and drops what it held when the screen leaves", async () => {
    const context = setup();
    context.comments.setAccess(editor);
    const stop = context.comments.start();
    expect(context.listeners()).toBe(1);
    stop();
    expect(context.listeners()).toBe(0);
    await context.answerList(open);
    expect(context.comments.view()).toMatchObject({ enabled: false, comments: [] });
  });

  it("opens the sheet on a tapped comment, selects from the list, and shows one in the doc", async () => {
    const context = await loaded(open, second, resolved);
    context.comments.selectFromDoc(thirdCommentId);
    // Resolved: it has no text marked in the doc to tap.
    expect(context.comments.view().sheetOpen).toBe(false);

    context.comments.setFilter("resolved");
    context.comments.selectFromDoc(firstCommentId);
    expect(context.comments.view()).toMatchObject({
      sheetOpen: true,
      filter: "open",
      activeCommentId: firstCommentId,
      focusRequest: 1,
    });
    expect(context.highlights.at(-1)?.activeId).toBe(firstCommentId);

    context.comments.selectFromList(secondCommentId);
    expect(context.comments.view().activeCommentId).toBe(secondCommentId);

    context.comments.showInDoc(secondCommentId);
    expect(context.comments.view()).toMatchObject({
      sheetOpen: false,
      activeCommentId: secondCommentId,
    });
    expect(context.scrolls).toEqual([secondCommentId]);
    expect(context.highlights.at(-1)?.activeId).toBe(secondCommentId);

    context.comments.openSheet();
    context.comments.closeSheet();
    expect(context.comments.view()).toMatchObject({ sheetOpen: false, activeCommentId: null });
    expect(context.highlights.at(-1)?.activeId).toBeNull();
  });

  it("shows Open again once nothing is resolved", async () => {
    const context = await loaded(open);
    context.comments.setFilter("resolved");
    expect(context.comments.view().filter).toBe("open");
  });

  it("opens a comment asked for from outside once the comments load (an Inbox tap)", async () => {
    const context = setup();
    context.comments.start();
    context.comments.setAccess(unknown);
    context.comments.focusComment(thirdCommentId);
    expect(context.comments.view().sheetOpen).toBe(false);
    context.comments.setAccess(editor);
    await context.answerList(open, resolved);
    expect(context.comments.view()).toMatchObject({
      sheetOpen: true,
      filter: "resolved",
      activeCommentId: thirdCommentId,
    });
    // Resolved: no text to scroll to.
    expect(context.scrolls).toEqual([]);

    const again = await loaded(open);
    again.comments.focusComment(firstCommentId);
    expect(again.comments.view()).toMatchObject({ sheetOpen: true, filter: "open" });
    expect(again.scrolls).toEqual([firstCommentId]);
  });

  it("opens the same comment again on a second tap after the sheet was closed", async () => {
    const context = await loaded(open);
    context.comments.focusComment(firstCommentId);
    context.comments.closeSheet();
    expect(context.comments.view()).toMatchObject({ sheetOpen: false, activeCommentId: null });
    context.comments.focusComment(firstCommentId);
    expect(context.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: firstCommentId,
    });
    expect(context.scrolls).toEqual([firstCommentId, firstCommentId]);
  });

  it("keeps a comment asked for while only the phone's stale list says view, and opens it once the doc says comment", async () => {
    const context = setup();
    context.comments.start();
    // The docs list on the phone says view; the doc's session has said nothing yet.
    context.comments.setAccess(unknown);
    context.comments.focusComment(firstCommentId);
    context.comments.setAccess({ ...unknown, offline: true });
    context.comments.setAccess(unknown);
    expect(context.lists).toHaveLength(0);
    // The doc's session says comment: the comment asked for opens.
    context.comments.setAccess(editor);
    await context.answerList(open);
    expect(context.comments.view()).toMatchObject({
      sheetOpen: true,
      activeCommentId: firstCommentId,
    });
    expect(context.scrolls).toEqual([firstCommentId]);
  });

  it("drops a comment asked for quietly when the server says the person may not comment", async () => {
    const context = setup();
    context.comments.start();
    // The phone's stale role says comment; the server says view.
    context.comments.setAccess(editor);
    context.comments.focusComment(firstCommentId);
    context.lists.at(-1)?.resolve({
      ok: false,
      problem: "You can't comment on this doc any more.",
      notAllowed: true,
    });
    await settle();
    expect(context.comments.view()).toMatchObject({
      sheetOpen: false,
      activeCommentId: null,
    });
    expect(context.scrolls).toEqual([]);

    // A later list that does answer opens nothing: the request is gone.
    context.commentsChanged();
    await context.answerList(open);
    expect(context.comments.view().sheetOpen).toBe(false);
  });

  it("still opens the sheet with why when the comments could not be read for another reason", async () => {
    const context = setup();
    context.comments.start();
    context.comments.setAccess(editor);
    context.comments.focusComment(firstCommentId);
    context.lists.at(-1)?.resolve({ ok: false, problem: "You're offline." });
    await settle();
    expect(context.comments.view()).toMatchObject({
      sheetOpen: true,
      error: "You're offline.",
    });
  });

  it("never opens a comment asked for once the person turns out to be a viewer", async () => {
    const context = setup();
    context.comments.start();
    context.comments.focusComment(firstCommentId);
    context.comments.setAccess(viewer);
    context.comments.setAccess(editor);
    await context.answerList(open);
    expect(context.comments.view().sheetOpen).toBe(false);
  });
});
