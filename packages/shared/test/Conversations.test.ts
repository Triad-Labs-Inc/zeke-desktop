import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  AddConversationPeopleRequest,
  ConversationCandidateList,
  conversationCandidatesPath,
  conversationPeoplePath,
  conversationsPath,
  findConversationPath,
  FoundConversation,
  hideConversationPath,
  OpenedConversation,
  StartConversationRequest,
} from "../src/index.ts";

const workspaceId = "3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

describe("the conversation paths", () => {
  it("live under the workspace, with each id in its own segment", () => {
    const base = `/api/workspaces/${workspaceId}`;
    assert.strictEqual(conversationsPath(workspaceId), `${base}/conversations`);
    assert.strictEqual(findConversationPath(workspaceId), `${base}/conversations/find`);
    assert.strictEqual(
      conversationPeoplePath(workspaceId, channelId),
      `${base}/conversations/${channelId}/people`,
    );
    assert.strictEqual(
      hideConversationPath(workspaceId, channelId),
      `${base}/conversations/${channelId}/hide`,
    );
    assert.strictEqual(conversationCandidatesPath(workspaceId), `${base}/conversation-candidates`);
    assert.strictEqual(
      conversationPeoplePath(workspaceId, "a/b"),
      `${base}/conversations/a%2Fb/people`,
    );
  });
});

/** `count` different user ids. */
const ids = (count: number) => Array.from({ length: count }, (_, index) => `u${index}`);

const decodes = <A>(schema: Schema.Decoder<A>, value: unknown) =>
  Effect.exit(Schema.decodeUnknownEffect(schema)(value)).pipe(Effect.map(Exit.isSuccess));

describe("the conversation requests", () => {
  it.effect("take zero to eight other people to start, each once", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* decodes(StartConversationRequest, { userIds: [] }));
      assert.isTrue(yield* decodes(StartConversationRequest, { userIds: ids(8) }));
      assert.isFalse(yield* decodes(StartConversationRequest, { userIds: ids(9) }));
      assert.isFalse(yield* decodes(StartConversationRequest, { userIds: ["u1", "u1"] }));
      assert.isFalse(yield* decodes(StartConversationRequest, { userIds: [""] }));
      assert.isFalse(yield* decodes(StartConversationRequest, {}));
    }),
  );

  it.effect("take one to eight people and a history choice to add people", () =>
    Effect.gen(function* () {
      assert.isTrue(
        yield* decodes(AddConversationPeopleRequest, { userIds: ["u1"], history: "shared" }),
      );
      assert.isTrue(
        yield* decodes(AddConversationPeopleRequest, { userIds: ["u1"], history: "none" }),
      );
      assert.isFalse(
        yield* decodes(AddConversationPeopleRequest, { userIds: [], history: "none" }),
      );
      assert.isFalse(
        yield* decodes(AddConversationPeopleRequest, { userIds: ["u1"], history: "some" }),
      );
      assert.isFalse(yield* decodes(AddConversationPeopleRequest, { userIds: ["u1"] }));
    }),
  );
});

describe("the conversation answers", () => {
  it.effect("decode the encoded form and encode it back unchanged", () =>
    Effect.gen(function* () {
      const conversation = {
        _tag: "Conversation",
        id: channelId,
        people: [{ userId: "u1", name: "Ada", image: null, isInWorkspace: true }],
        lastEntryAt: null,
        isNotes: true,
      } as const;
      const opened = { _tag: "OpenedConversation", conversation, created: true } as const;
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(OpenedConversation)(
          yield* Schema.decodeEffect(OpenedConversation)(opened),
        ),
        opened,
      );
      for (const found of [
        { _tag: "FoundConversation", conversation },
        { _tag: "FoundConversation", conversation: null },
      ] as const) {
        assert.deepStrictEqual(
          yield* Schema.encodeEffect(FoundConversation)(
            yield* Schema.decodeEffect(FoundConversation)(found),
          ),
          found,
        );
      }
      const candidates = {
        _tag: "ConversationCandidateList",
        people: [
          {
            _tag: "ConversationCandidate",
            userId: "u2",
            name: "Linus",
            email: "linus@example.com",
            image: null,
            role: "guest",
          },
        ],
      } as const;
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(ConversationCandidateList)(
          yield* Schema.decodeEffect(ConversationCandidateList)(candidates),
        ),
        candidates,
      );
    }),
  );
});
