import { assert, describe, it } from "@effect/vitest";
import {
  isFinalDeleteRefusal,
  slackModeratorDeleteRefusals,
} from "@zeke/shared/workspacePermissions";
import {
  deleteDialogWords,
  deleteProblemLine,
  offersEdit,
} from "../src/renderer/lib/messageDeletes.ts";

/** The window's words and rules of deleting (`lib/messageDeletes.ts`), run directly. */

describe("deleteDialogWords", () => {
  it("asks about the person's own message plainly", () => {
    assert.deepStrictEqual(deleteDialogWords("own", "Ada Lovelace"), {
      title: "Delete this message?",
      description: "It is removed for everyone and cannot be brought back.",
    });
  });

  it("names someone else's author, as shown, and says they are not told", () => {
    assert.deepStrictEqual(deleteDialogWords("moderator", "Maya"), {
      title: "Delete Maya's message?",
      description: "It is removed for everyone and cannot be brought back. Maya is not told.",
    });
    assert.strictEqual(deleteDialogWords("moderator", "James").title, "Delete James's message?");
  });

  it("asks plainly about a deleted account's message, with nobody to tell", () => {
    assert.deepStrictEqual(deleteDialogWords("moderator", null), {
      title: "Delete this message?",
      description: "It is removed for everyone and cannot be brought back.",
    });
  });
});

describe("a moderator's delete in a channel synced with Slack", () => {
  it("says it goes in Slack too, only for someone else's message", () => {
    assert.deepStrictEqual(deleteDialogWords("moderator", "Maya", true), {
      title: "Delete Maya's message?",
      description:
        "It is removed for everyone and cannot be brought back. It will be deleted in Slack too. Maya is not told.",
    });
    assert.strictEqual(
      deleteDialogWords("own", "Ada Lovelace", true).description,
      "It is removed for everyone and cannot be brought back.",
    );
  });

  it("offers Try again unless Slack or Zeke would refuse it again as it is", () => {
    assert.isTrue(isFinalDeleteRefusal(slackModeratorDeleteRefusals.refused));
    assert.isTrue(isFinalDeleteRefusal(slackModeratorDeleteRefusals.botRefused));
    assert.isTrue(isFinalDeleteRefusal(slackModeratorDeleteRefusals.noAccount));
    assert.isTrue(isFinalDeleteRefusal(slackModeratorDeleteRefusals.lost));
    assert.isFalse(isFinalDeleteRefusal(slackModeratorDeleteRefusals.unreachable));
    assert.isFalse(isFinalDeleteRefusal(slackModeratorDeleteRefusals.onItsWay));
    assert.isFalse(isFinalDeleteRefusal(null));
  });
});

describe("offersEdit", () => {
  it("offers Edit on the person's own message with no delete of it out or failed", () => {
    const own = { id: "m-1", canEdit: true };
    assert.isTrue(offersEdit(own, new Set()));
    assert.isFalse(offersEdit(own, new Set(["m-1"])));
    assert.isFalse(offersEdit({ id: "m-2", canEdit: false }, new Set()));
  });
});

describe("deleteProblemLine", () => {
  it("says why, after Not deleted", () => {
    assert.strictEqual(deleteProblemLine("offline"), "Not deleted. You are offline.");
    assert.strictEqual(deleteProblemLine(null), "Not deleted. Zeke could not delete it.");
  });
});
