import { assert, describe, it } from "@effect/vitest";
import { Option, Predicate, Schema } from "effect";
import {
  channelDraftPath,
  isEmptyDraftText,
  LiveMessageDraftChanged,
  messageMaxLength,
  readLiveNotice,
  SaveMessageDraftRequest,
  SaveMessageDraftResult,
  SendMessageRequest,
  workspaceDraftPath,
  workspaceDraftsPath,
  writeLiveNotice,
} from "../src/index.ts";
import { maxMentionedPeople } from "../src/mentionTokens.ts";

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const draftId = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";

const saves = (body: unknown) =>
  Option.isSome(Schema.decodeUnknownOption(SaveMessageDraftRequest)(body));

describe("the draft contract", () => {
  it("lists and deletes under the workspace, and saves under the channel", () => {
    const workspace = `/api/workspaces/${workspaceId}`;
    assert.strictEqual(workspaceDraftsPath(workspaceId), `${workspace}/drafts`);
    assert.strictEqual(workspaceDraftPath(workspaceId, draftId), `${workspace}/drafts/${draftId}`);
    assert.strictEqual(
      channelDraftPath(workspaceId, channelId, draftId),
      `${workspace}/channels/${channelId}/drafts/${draftId}`,
    );
  });

  it("takes a text as long as a message, an empty one too, and no more people than a message", () => {
    const person = { userId: "u1", name: "Ada" };
    assert.isTrue(saves({ text: "x".repeat(messageMaxLength) }));
    assert.isFalse(saves({ text: "x".repeat(messageMaxLength + 1) }));
    assert.isTrue(saves({ text: "" }));
    assert.isTrue(isEmptyDraftText(" \n"));
    assert.isFalse(isEmptyDraftText(" a"));
    assert.isFalse(saves({ text: "no\u0000" }));
    assert.isFalse(saves({ text: "x", parentMessageId: "a thread" }));
    assert.isTrue(
      saves({ text: "x", picked: Array.from({ length: maxMentionedPeople }, () => person) }),
    );
    assert.isFalse(
      saves({ text: "x", picked: Array.from({ length: maxMentionedPeople + 1 }, () => person) }),
    );
    for (const name of ["", "no\u0000", "\ud800", "x".repeat(501)]) {
      assert.isFalse(saves({ text: "x", picked: [{ ...person, name }] }));
    }
  });

  it("names a draft by a uuid in a send, which needs none", () => {
    const message = { clientMessageId: channelId, text: "hello" };
    const send = Schema.decodeUnknownSync(SendMessageRequest);
    assert.isUndefined(send(message).draftId);
    assert.strictEqual(send({ ...message, draftId }).draftId, draftId);
    assert.throws(() => send({ ...message, draftId: "the last one" }));
  });

  it("tells a kept draft from one that is over", () => {
    const read = Schema.decodeUnknownSync(SaveMessageDraftResult);
    const saved = { _tag: "MessageDraftSaved", draftId, updatedAt: "2026-12-01T10:00:00.000Z" };
    assert.isTrue(Predicate.isTagged(read(saved), "MessageDraftSaved"));
    const ended = read({ _tag: "MessageDraftEnded", draftId });
    assert.isTrue(Predicate.isTagged(ended, "MessageDraftEnded"));
  });

  it("writes a notice that reads back the same and holds no text", () => {
    const notice = Schema.decodeUnknownSync(LiveMessageDraftChanged)({
      _tag: "MessageDraftChanged",
      draftId,
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
    assert.deepStrictEqual(readLiveNotice(writeLiveNotice(notice)), notice);
    const ended = { _tag: "MessageDraftChanged" as const, draftId, updatedAt: null };
    assert.deepStrictEqual(readLiveNotice(writeLiveNotice(ended)), ended);
  });
});
