import {
  ChannelNotFound,
  InvalidWorkspaceRequest,
  MessageNotFound,
  NotSignedIn,
  SlackAccountNeeded,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
} from "@zeke/shared";
import {
  slackAccountNeededRefusal,
  slackBotPostOffRefusal,
  slackPostedAsYouRefusal,
} from "@zeke/shared/workspacePermissions";
import { describe, expect, it } from "vitest";
import {
  cancelDelete,
  deletesForView,
  finishDelete,
  hasDeleteOut,
  isDeleteAsked,
  keepDeletesOf,
  noDeletes,
  retryDelete,
  startDelete,
  startWaitingDelete,
  withoutMessagesGone,
} from "../src/main/messages/messageDeletes.ts";
import {
  classifyMessageChangeFailure,
  editsForView,
  finishEdit,
  noEdits,
  startEdit,
} from "../src/main/messages/messageEdits.ts";
import { ServerUnreachable } from "../src/main/ServerApi.ts";

/**
 * The rules of deleting a saved message (`messageDeletes.ts`): one request
 * per message, never beside an edit's, a delete superseding the edits
 * waiting, Try again and Cancel, and what each failure means.
 */

const general = { accountId: "ada", workspaceId: "engine", channelId: "general" };
const plans = { accountId: "ada", workspaceId: "engine", channelId: "plans" };
const sent = { key: general, messageId: "m1" };

describe("startDelete", () => {
  it("sends at once with no edit out, and shows the delete deleting", () => {
    const [request, { deletes }] = startDelete(noDeletes, noEdits, general, "m1");
    expect(request).toEqual(sent);
    expect(deletesForView(deletes, general)).toEqual([
      { messageId: "m1", status: "deleting", problem: null },
    ]);
    expect(hasDeleteOut(deletes, general)).toBe(true);
    expect(hasDeleteOut(deletes, plans)).toBe(false);
    expect(isDeleteAsked(deletes, general, "m1")).toBe(true);
    expect(isDeleteAsked(deletes, general, "m2")).toBe(false);
    // Asked again while on its way: nothing more.
    const [again] = startDelete(deletes, noEdits, general, "m1");
    expect(again).toBeUndefined();
  });

  it("waits behind an edit out, dropping the newer text waiting, then goes when it answers", () => {
    const [, first] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, edits] = startEdit(first, general, "m1", "Two", "e2");
    const [request, waiting] = startDelete(noDeletes, edits, general, "m1");
    expect(request).toBeUndefined();
    expect(hasDeleteOut(waiting.deletes, general)).toBe(false);
    expect(editsForView(waiting.edits, general)).toEqual([
      { messageId: "m1", text: "One", status: "saving", problem: null },
    ]);
    // Nothing goes while the edit is out.
    expect(startWaitingDelete(waiting.deletes, waiting.edits, general, "m1")[0]).toBeUndefined();
    const [next, answered] = finishEdit(
      waiting.edits,
      { key: general, messageId: "m1", text: "One", editId: "e1" },
      { kind: "failed", problem: "offline" },
      "e2",
    );
    expect(next).toBeUndefined();
    const [going, after] = startWaitingDelete(waiting.deletes, answered, general, "m1");
    expect(going).toEqual(sent);
    // The failed edit goes with it: the delete supersedes it.
    expect(editsForView(after.edits, general)).toEqual([]);
    expect(hasDeleteOut(after.deletes, general)).toBe(true);
  });

  it("supersedes a failed edit at once", () => {
    const [, out] = startEdit(noEdits, general, "m1", "One", "e1");
    const [, failedEdit] = finishEdit(
      out,
      { key: general, messageId: "m1", text: "One", editId: "e1" },
      { kind: "failed", problem: "offline" },
      "e2",
    );
    const [request, { edits }] = startDelete(noDeletes, failedEdit, general, "m1");
    expect(request).toEqual(sent);
    expect(editsForView(edits, general)).toEqual([]);
  });
});

describe("finishDelete, Try again and Cancel", () => {
  it("ends when done, shows a failure, and sends a failed one again", () => {
    const [, { deletes }] = startDelete(noDeletes, noEdits, general, "m1");
    expect(deletesForView(finishDelete(deletes, sent, { kind: "done" }), general)).toEqual([]);
    const failed = finishDelete(deletes, sent, { kind: "failed", problem: "offline" });
    expect(deletesForView(failed, general)).toEqual([
      { messageId: "m1", status: "failed", problem: "offline" },
    ]);
    // An answer for a delete no longer out changes nothing.
    expect(finishDelete(failed, sent, { kind: "done" })).toBe(failed);
    const [request, retried] = retryDelete(failed, noEdits, general, "m1");
    expect(request).toEqual(sent);
    expect(deletesForView(retried.deletes, general)[0]?.status).toBe("deleting");
    // Try again on one not failed does nothing.
    expect(retryDelete(deletes, noEdits, general, "m1")[0]).toBeUndefined();
  });

  it("cancels a failed delete, or one waiting behind an edit, never one out", () => {
    const [, { deletes }] = startDelete(noDeletes, noEdits, general, "m1");
    expect(cancelDelete(deletes, general, "m1")).toBe(deletes);
    const failed = finishDelete(deletes, sent, { kind: "failed", problem: "not-done" });
    expect(deletesForView(cancelDelete(failed, general, "m1"), general)).toEqual([]);
    const [, edits] = startEdit(noEdits, general, "m2", "Edit", "e3");
    const [, waiting] = startDelete(noDeletes, edits, general, "m2");
    expect(deletesForView(cancelDelete(waiting.deletes, general, "m2"), general)).toEqual([]);
  });
});

describe("messages gone and accounts gone", () => {
  it("end the deletes and edits of a message gone with nothing out, and an account's", () => {
    const [, { deletes }] = startDelete(noDeletes, noEdits, general, "m1");
    const failed = finishDelete(deletes, sent, { kind: "failed", problem: "offline" });
    const [, out] = startDelete(failed, noEdits, plans, "m3");
    const gone = withoutMessagesGone(
      { deletes: out.deletes, edits: noEdits },
      general,
      new Set(["m1"]),
    );
    expect(deletesForView(gone.deletes, general)).toEqual([]);
    expect(deletesForView(gone.deletes, plans)).toHaveLength(1);
    // A request out ends with its answer.
    const kept = withoutMessagesGone(
      { deletes: out.deletes, edits: noEdits },
      plans,
      new Set(["m3"]),
    );
    expect(kept.deletes).toBe(out.deletes);
    expect(keepDeletesOf(out.deletes, new Set(["ada"]))).toBe(out.deletes);
    expect(keepDeletesOf(out.deletes, new Set()).size).toBe(0);
  });
});

describe("classifyMessageChangeFailure, for a delete", () => {
  it("says what each failure means", () => {
    expect(classifyMessageChangeFailure(new ServerUnreachable({ reason: "network" }))).toEqual({
      kind: "failed",
      problem: "offline",
    });
    expect(classifyMessageChangeFailure(new ServerUnreachable({ reason: "unavailable" }))).toEqual({
      kind: "failed",
      problem: "offline",
    });
    expect(
      classifyMessageChangeFailure(new ServerUnreachable({ reason: "unexpected-answer" })),
    ).toEqual({
      kind: "failed",
      problem: "not-done",
    });
    expect(classifyMessageChangeFailure(new NotSignedIn({ message: "No." }))).toEqual({
      kind: "sign-in",
    });
    expect(classifyMessageChangeFailure(new MessageNotFound({ message: "No." }))).toEqual({
      kind: "gone",
    });
    // Without the server's sentence (`notAllowed`), and with it.
    expect(classifyMessageChangeFailure(new WorkspaceActionNotAllowed({ message: "" }))).toEqual({
      kind: "failed",
      problem: "not-allowed",
    });
    expect(
      classifyMessageChangeFailure(
        new WorkspaceActionNotAllowed({ message: slackBotPostOffRefusal }),
      ),
    ).toEqual({ kind: "failed", problem: "not-allowed", refusal: slackBotPostOffRefusal });
    // Any other sentence keeps the window's own words, as before.
    expect(classifyMessageChangeFailure(new WorkspaceActionNotAllowed({ message: "No." }))).toEqual(
      {
        kind: "failed",
        problem: "not-allowed",
      },
    );
    expect(classifyMessageChangeFailure(new SlackAccountNeeded({ message: "Another." }))).toEqual({
      kind: "failed",
      problem: "slack-account",
    });
    // The usual Slack refusal says its own words; posted as you is the server's.
    expect(
      classifyMessageChangeFailure(new SlackAccountNeeded({ message: slackAccountNeededRefusal })),
    ).toEqual({ kind: "failed", problem: "slack-account" });
    expect(
      classifyMessageChangeFailure(new SlackAccountNeeded({ message: slackPostedAsYouRefusal })),
    ).toEqual({ kind: "failed", problem: "slack-account", refusal: slackPostedAsYouRefusal });
    expect(classifyMessageChangeFailure(new InvalidWorkspaceRequest({ message: "No." }))).toEqual({
      kind: "failed",
      problem: "not-done",
    });
    expect(classifyMessageChangeFailure(new ChannelNotFound({ message: "No." }))).toEqual({
      kind: "place-gone",
    });
    expect(classifyMessageChangeFailure(new WorkspaceNotFound({ message: "No." }))).toEqual({
      kind: "place-gone",
    });
  });
});
