import {
  archivedChannelRefusal,
  ChannelArchived,
  ChannelNotFound,
  ConversationPersonGone,
  InvalidWorkspaceRequest,
  MessageNotFound,
  NotSignedIn,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { describe, expect, it } from "vitest";
import {
  cancelEdit,
  classifyEditFailure,
  editsForView,
  finishEdit,
  hasEditOut,
  keepEditsOf,
  noEdits,
  retryEdit,
  startEdit,
} from "../src/main/messages/messageEdits.ts";
import { ServerUnreachable } from "../src/main/ServerApi.ts";

/**
 * The rules of editing a saved message (`messageEdits.ts`): one request
 * out per message, the newest text waiting behind it and going whatever
 * the first's answer, Try again and Cancel, and what each failure means.
 */

const general = { accountId: "ada", workspaceId: "engine", channelId: "general" };
const plans = { accountId: "ada", workspaceId: "engine", channelId: "plans" };
const sentOne = { key: general, messageId: "m1", text: "One", editId: "e1" };

describe("startEdit", () => {
  it("sends at once when nothing is out, and shows the edit saving", () => {
    const [request, edits] = startEdit(noEdits, general, "m1", "New", "e-new");
    expect(request).toEqual({ key: general, messageId: "m1", text: "New", editId: "e-new" });
    expect(editsForView(edits, general)).toEqual([
      { messageId: "m1", text: "New", status: "saving", problem: null },
    ]);
    expect(hasEditOut(edits, general)).toBe(true);
    expect(hasEditOut(edits, plans)).toBe(false);
    expect(editsForView(edits, plans)).toEqual([]);
  });

  it("keeps a newer text waiting behind the request out, shown at once", () => {
    const [, first] = startEdit(noEdits, general, "m1", "One", "e1");
    const [request, edits] = startEdit(first, general, "m1", "Two", "e-two");
    expect(request).toBeUndefined();
    expect(editsForView(edits, general)).toEqual([
      { messageId: "m1", text: "Two", status: "saving", problem: null },
    ]);
  });
});

describe("finishEdit", () => {
  it("ends a saved edit with nothing waiting", () => {
    const [, edits] = startEdit(noEdits, general, "m1", "One", "e1");
    const [next, after] = finishEdit(edits, sentOne, { kind: "saved" }, "e2");
    expect(next).toBeUndefined();
    expect(editsForView(after, general)).toEqual([]);
  });

  it("sends the newer text waiting, whether the first was saved or failed", () => {
    const [, first] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, waiting] = startEdit(first, general, "m1", "Two", "e-two");
    for (const outcome of [
      { kind: "saved" } as const,
      { kind: "failed", problem: "offline" } as const,
    ]) {
      const [next, after] = finishEdit(waiting, sentOne, outcome, "e2");
      // The newer text is a new request, with an id of its own.
      expect(next).toEqual({ key: general, messageId: "m1", text: "Two", editId: "e2" });
      expect(editsForView(after, general)).toEqual([
        { messageId: "m1", text: "Two", status: "saving", problem: null },
      ]);
    }
  });

  it("shows a failure, with nothing out, for Try again", () => {
    const [, edits] = startEdit(noEdits, general, "m1", "One", "e1");
    const [next, failed] = finishEdit(edits, sentOne, { kind: "failed", problem: "offline" }, "e2");
    expect(next).toBeUndefined();
    expect(editsForView(failed, general)).toEqual([
      { messageId: "m1", text: "One", status: "failed", problem: "offline" },
    ]);
    expect(hasEditOut(failed, general)).toBe(false);
    // The same request again, with its id.
    const [again, saving] = retryEdit(failed, general, "m1");
    expect(again).toEqual(sentOne);
    expect(editsForView(saving, general)[0]?.status).toBe("saving");
    // Try again does nothing for an edit that is not failed.
    expect(retryEdit(saving, general, "m1")[0]).toBeUndefined();
    // A new text saved over a failed edit is a new request, with a new id.
    const [newer] = startEdit(failed, general, "m1", "Newer", "e3");
    expect(newer).toEqual({ key: general, messageId: "m1", text: "Newer", editId: "e3" });
  });

  it("ends an edit whose message is gone, the text waiting too", () => {
    const [, first] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, waiting] = startEdit(first, general, "m1", "Two", "e-two");
    const [next, after] = finishEdit(waiting, sentOne, { kind: "gone" }, "e2");
    expect(next).toBeUndefined();
    expect(after.size).toBe(0);
  });

  it("changes nothing for an answer to a request no longer out", () => {
    const [, edits] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, failed] = finishEdit(edits, sentOne, { kind: "failed", problem: "offline" }, "e2");
    const cancelled = cancelEdit(failed, general, "m1");
    expect(finishEdit(cancelled, sentOne, { kind: "saved" }, "e2")).toEqual([undefined, cancelled]);
  });
});

describe("cancelEdit", () => {
  it("drops a failed edit", () => {
    const [, edits] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, failed] = finishEdit(edits, sentOne, { kind: "failed", problem: "not-done" }, "e2");
    expect(cancelEdit(failed, general, "m1").size).toBe(0);
  });

  it("drops only the newer text waiting behind a request out", () => {
    const [, first] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, waiting] = startEdit(first, general, "m1", "Two", "e-two");
    const cancelled = cancelEdit(waiting, general, "m1");
    expect(editsForView(cancelled, general)).toEqual([
      { messageId: "m1", text: "One", status: "saving", problem: null },
    ]);
    // Its answer then ends it, with nothing more sent.
    const [next, after] = finishEdit(cancelled, sentOne, { kind: "saved" }, "e2");
    expect(next).toBeUndefined();
    expect(after.size).toBe(0);
    // A request out alone is left as it is.
    expect(cancelEdit(first, general, "m1")).toBe(first);
  });
});

describe("keepEditsOf", () => {
  it("drops the edits of accounts that left, and keeps the very same edits otherwise", () => {
    const [, edits] = startEdit(noEdits, general, "m1", "One", "e1");
    expect(keepEditsOf(edits, new Set(["ada"]))).toBe(edits);
    expect(keepEditsOf(edits, new Set()).size).toBe(0);
  });
});

describe("classifyEditFailure", () => {
  it("says what each failure means", () => {
    expect(classifyEditFailure(new ServerUnreachable({ reason: "network" }))).toEqual({
      kind: "failed",
      problem: "offline",
    });
    expect(classifyEditFailure(new ServerUnreachable({ reason: "unavailable" }))).toEqual({
      kind: "failed",
      problem: "offline",
    });
    expect(classifyEditFailure(new ServerUnreachable({ reason: "unexpected-answer" }))).toEqual({
      kind: "failed",
      problem: "not-done",
    });
    expect(classifyEditFailure(new NotSignedIn({ message: "" }))).toEqual({ kind: "sign-in" });
    expect(classifyEditFailure(new MessageNotFound({ message: "" }))).toEqual({ kind: "gone" });
    expect(classifyEditFailure(new WorkspaceActionNotAllowed({ message: "" }))).toEqual({
      kind: "failed",
      problem: "not-allowed",
    });
    expect(classifyEditFailure(new ChannelArchived({ message: "" }))).toEqual({
      kind: "failed",
      problem: "not-allowed",
      refusal: archivedChannelRefusal,
    });
    expect(classifyEditFailure(new ConversationPersonGone({ message: "" }))).toEqual({
      kind: "failed",
      problem: "person-left",
    });
    expect(classifyEditFailure(new InvalidWorkspaceRequest({ message: "" }))).toEqual({
      kind: "failed",
      problem: "invalid",
    });
    expect(classifyEditFailure(new ChannelNotFound({ message: "" }))).toEqual({
      kind: "place-gone",
    });
  });
});
