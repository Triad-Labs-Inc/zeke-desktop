import { docCommentBodyMaxLength } from "@zeke/shared/docRules";
import { describe, expect, it } from "vitest";
import {
  bodySegments,
  commentBodyProblem,
  commentCounts,
  commentsButtonLabel,
  commentsShown,
  commentTimeLabel,
  commentTooLongCopy,
  emptyCommentText,
  insertMention,
  mentionCandidates,
  mentionedIdsIn,
  mentionedNamesOf,
  mentionQueryAt,
  isImageComment,
  openBlockCommentsOf,
  openCommentIdsOf,
  pickMention,
  repliesLabel,
} from "../src/lib/docCommentsModel.ts";
import { commentOf, firstCommentId, secondCommentId, thirdCommentId } from "./docCommentSamples.ts";

const resolvedAt = "2026-12-12T11:00:00.000Z";
const comments = [
  commentOf(firstCommentId),
  commentOf(secondCommentId, { resolvedAt, resolvedByUserId: "ada", resolvedByName: "Ada" }),
  commentOf(thirdCommentId),
];

const people = [
  { userId: "ada", name: "Ada Lovelace", isYou: true, accessEnded: false },
  { userId: "brams", name: "Bram Stoker", isYou: false, accessEnded: false },
  { userId: "cleo", name: "Cleo Park", isYou: false, accessEnded: false },
  { userId: "gone", name: "Brenda Guest", isYou: false, accessEnded: true },
];

describe("a doc's comments on the phone", () => {
  it("splits the comments into open and resolved, and names the open ones' ids", () => {
    expect(commentCounts(comments)).toEqual({ open: 2, resolved: 1 });
    expect(commentsShown(comments, "open").map((comment) => comment.id)).toEqual([
      firstCommentId,
      thirdCommentId,
    ]);
    expect(commentsShown(comments, "resolved").map((comment) => comment.id)).toEqual([
      secondCommentId,
    ]);
    expect([...openCommentIdsOf(comments)]).toEqual([firstCommentId, thirdCommentId]);
    // No open comment: the same empty set each time, so the page is told nothing new.
    expect(openCommentIdsOf([])).toBe(openCommentIdsOf([comments[1]!]));
  });

  it("finds the `@` being typed only at a word's start, up to the caret", () => {
    expect(mentionQueryAt("Ask @Br", 7)).toEqual({ start: 4, query: "Br" });
    expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQueryAt("ada@acme", 8)).toBeNull();
    expect(mentionQueryAt("Ask @Bram Stoker", 16)).toBeNull();
    expect(mentionQueryAt(`@${"b".repeat(41)}`, 42)).toBeNull();
  });

  it("offers everyone active but the person, by name", () => {
    expect(mentionCandidates(people, "")).toEqual([
      { userId: "brams", name: "Bram Stoker" },
      { userId: "cleo", name: "Cleo Park" },
    ]);
    expect(mentionCandidates(people, "br")).toEqual([{ userId: "brams", name: "Bram Stoker" }]);
  });

  it("writes a picked name into the text and mentions them while their name stays", () => {
    const typed = { text: "Ask @Br about it", picks: [] };
    const mention = mentionQueryAt(typed.text, 7)!;
    expect(insertMention(typed.text, mention, 7, "Bram Stoker")).toEqual({
      text: "Ask @Bram Stoker  about it",
      caret: 17,
    });
    const picked = pickMention(typed, mention, 7, { userId: "brams", name: "Bram Stoker" });
    expect(picked.value.picks).toEqual([{ userId: "brams", name: "Bram Stoker" }]);
    expect(mentionedIdsIn(picked.value.text, picked.value.picks)).toEqual(["brams"]);
    expect(mentionedIdsIn("Ask about it", picked.value.picks)).toEqual([]);
    expect(mentionedIdsIn(emptyCommentText.text, emptyCommentText.picks)).toEqual([]);
  });

  it("draws the names a comment mentions, longest first", () => {
    const names = mentionedNamesOf(["brams", "nobody"], people);
    expect(names).toEqual(["Bram Stoker"]);
    expect(bodySegments("@Bram Stoker, is @Bram free?", ["Bram", "Bram Stoker"])).toEqual([
      { text: "@Bram Stoker", mention: true },
      { text: ", is ", mention: false },
      { text: "@Bram", mention: true },
      { text: " free?", mention: false },
    ]);
    expect(bodySegments("No one", [])).toEqual([{ text: "No one", mention: false }]);
  });

  it("sends a comment only with text, and no longer than the server keeps", () => {
    expect(commentBodyProblem("   ")).toBe("empty");
    expect(commentBodyProblem(" Friday? ")).toBeNull();
    expect(commentBodyProblem("é".repeat(docCommentBodyMaxLength))).toBeNull();
    expect(commentBodyProblem("é".repeat(docCommentBodyMaxLength + 1))).toBe("tooLong");
    expect(commentTooLongCopy).toBe("Comments can be up to 4,000 characters.");
  });

  it("says when a comment was written, how many replies it has, and how many are open", () => {
    const now = Date.parse("2026-12-12T10:00:00.000Z");
    expect(commentTimeLabel("2026-12-12T09:59:40.000Z", now)).toBe("Just now");
    expect(commentTimeLabel("2026-12-12T09:55:00.000Z", now)).toBe("5m ago");
    expect(commentTimeLabel("2026-12-12T07:00:00.000Z", now)).toBe("3h ago");
    expect(commentTimeLabel("2026-11-20T07:00:00.000Z", now)).toBe("Nov 20");
    expect(commentTimeLabel("not a time", now)).toBe("");
    expect([repliesLabel(1), repliesLabel(2)]).toEqual(["1 reply", "2 replies"]);
    expect([0, 1, 3].map(commentsButtonLabel)).toEqual([
      "Comments",
      "Comments, 1 open",
      "Comments, 3 open",
    ]);
  });
});

describe("comments on whole images", () => {
  it("groups the open ones by block, in the order they were made, leaving text and resolved ones out", () => {
    const onImage = [
      commentOf(firstCommentId, { targetBlockId: "img-1" }),
      commentOf(secondCommentId, { targetBlockId: "img-2", resolvedAt }),
      commentOf(thirdCommentId, { targetBlockId: "img-1" }),
      commentOf("0d4a5f6b-7e8c-4d9e-9fa0-2b3c4d5e6f70"),
    ];
    expect([...openBlockCommentsOf(onImage)]).toEqual([
      ["img-1", [firstCommentId, thirdCommentId]],
    ]);
    expect(openBlockCommentsOf(comments).size).toBe(0);
    expect(onImage.map(isImageComment)).toEqual([true, true, true, false]);
  });
});
