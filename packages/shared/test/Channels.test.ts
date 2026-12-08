import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  AddChannelMemberRequest,
  Channel,
  channelArchivePath,
  channelDescriptionPath,
  ChannelList,
  channelDescriptionMaxLength,
  ChannelMemberList,
  channelMemberPath,
  channelMembersPath,
  ChannelName,
  channelNameMaxLength,
  channelNamePattern,
  ChannelNameTaken,
  ChannelNotFound,
  channelPath,
  CreateChannelRequest,
  isChannelName,
  joinChannelPath,
  leaveChannelPath,
  normalizeChannelDescription,
  PublicChannelList,
  publicChannelsPath,
  RenameChannelRequest,
  SetChannelArchivedRequest,
  SetChannelDescriptionRequest,
  workspaceChannelsPath,
} from "../src/index.ts";

const fails = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect);
    assert.isTrue(Exit.isFailure(exit));
  });

const workspaceId = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const channelId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const validNames = [
  "general",
  "a",
  "0",
  "design-team",
  "q4_plans",
  "2027",
  "a-_-b",
  "x".repeat(80),
];

const invalidNames = [
  "",
  "Design",
  "design team",
  " design",
  "design ",
  "-design",
  "_design",
  "x".repeat(81),
  "café",
  "design\n",
  "a\u0000b",
  "#design",
  "design.team",
];

describe("ChannelName", () => {
  const decode = Schema.decodeUnknownEffect(ChannelName);

  it.effect("accepts lowercase letters, digits, - and _, starting with a letter or digit", () =>
    Effect.gen(function* () {
      for (const name of validNames) {
        assert.strictEqual(yield* decode(name), name);
      }
    }),
  );

  it.effect("refuses anything else, without trimming or lowercasing", () =>
    Effect.gen(function* () {
      for (const name of invalidNames) {
        yield* fails(decode(name));
      }
      yield* fails(decode(42));
    }),
  );

  it("agrees with isChannelName, which the window uses", () => {
    assert.strictEqual(channelNameMaxLength, 80);
    for (const name of validNames) {
      assert.isTrue(isChannelName(name), name);
    }
    for (const name of invalidNames) {
      assert.isFalse(isChannelName(name), name);
    }
    // The pattern alone leaves the length to the separate check.
    assert.isTrue(channelNamePattern.test("x".repeat(81)));
  });
});

describe("the channel request bodies", () => {
  it.effect("decode valid bodies and refuse invalid ones", () =>
    Effect.gen(function* () {
      const create = Schema.decodeUnknownEffect(CreateChannelRequest);
      assert.deepStrictEqual(yield* create({ name: "design", visibility: "private" }), {
        name: "design",
        visibility: "private",
      });
      yield* fails(create({ name: "design" }));
      yield* fails(create({ name: "design", visibility: "secret" }));
      yield* fails(create({ name: "Design", visibility: "public" }));

      const rename = Schema.decodeUnknownEffect(RenameChannelRequest);
      assert.deepStrictEqual(yield* rename({ name: "design-2" }), { name: "design-2" });
      yield* fails(rename({ name: "" }));

      const add = Schema.decodeUnknownEffect(AddChannelMemberRequest);
      assert.deepStrictEqual(yield* add({ userId: "u1" }), { userId: "u1" });
      yield* fails(add({ userId: "" }));
      yield* fails(add({}));
    }),
  );
});

describe("a channel's description", () => {
  it.effect("is optional on create, trimmed, and at most the limit after trimming", () =>
    Effect.gen(function* () {
      const create = Schema.decodeUnknownEffect(CreateChannelRequest);
      assert.notProperty(yield* create({ name: "design", visibility: "public" }), "description");
      assert.deepStrictEqual(
        yield* create({ name: "design", visibility: "public", description: "  Specs  " }),
        { name: "design", visibility: "public", description: "Specs" },
      );
      assert.strictEqual(
        (yield* create({ name: "design", visibility: "public", description: null })).description,
        null,
      );
      const longest = "x".repeat(channelDescriptionMaxLength);
      assert.strictEqual(
        (yield* create({ name: "design", visibility: "public", description: ` ${longest} ` }))
          .description,
        longest,
      );
      yield* fails(create({ name: "design", visibility: "public", description: `${longest}x` }));
      yield* fails(create({ name: "design", visibility: "public", description: 42 }));
    }),
  );

  it.effect("is set alone, trimmed, null for none, and never holds a NUL", () =>
    Effect.gen(function* () {
      const set = Schema.decodeUnknownEffect(SetChannelDescriptionRequest);
      assert.deepStrictEqual(yield* set({ description: "  Specs  " }), { description: "Specs" });
      assert.deepStrictEqual(yield* set({ description: null }), { description: null });
      assert.deepStrictEqual(yield* set({ description: "   " }), { description: "" });
      yield* fails(set({ description: "x".repeat(channelDescriptionMaxLength + 1) }));
      yield* fails(set({ description: "a\u0000b" }));
      yield* fails(set({}));
      yield* fails(set({ description: 42 }));
      yield* fails(
        Schema.decodeUnknownEffect(CreateChannelRequest)({
          name: "design",
          visibility: "public",
          description: "a\u0000b",
        }),
      );
    }),
  );

  it.effect("archiving takes one boolean", () =>
    Effect.gen(function* () {
      const set = Schema.decodeUnknownEffect(SetChannelArchivedRequest);
      assert.deepStrictEqual(yield* set({ archived: true }), { archived: true });
      assert.deepStrictEqual(yield* set({ archived: false }), { archived: false });
      yield* fails(set({ archived: "yes" }));
      yield* fails(set({}));
    }),
  );

  it("is saved trimmed, and blank as none", () => {
    assert.strictEqual(normalizeChannelDescription(undefined), null);
    assert.strictEqual(normalizeChannelDescription(null), null);
    assert.strictEqual(normalizeChannelDescription("   "), null);
    assert.strictEqual(normalizeChannelDescription(" Specs and reviews "), "Specs and reviews");
  });

  it.effect(
    "and the other new channel fields read back, and an older server's answer still reads",
    () =>
      Effect.gen(function* () {
        const decode = Schema.decodeUnknownEffect(Channel);
        const encoded = {
          _tag: "Channel",
          id: channelId,
          name: "design",
          visibility: "public",
          isGeneral: false,
          isInChannel: false,
          isCreator: false,
          memberCount: 2,
          description: "Specs",
          archivedAt: "2026-11-30T09:00:00.000Z",
          createdAt: "2026-11-01T09:00:00.000Z",
          createdByName: null,
        } as const;
        const decoded = yield* decode(encoded);
        assert.strictEqual(decoded.description, "Specs");
        assert.strictEqual(decoded.createdByName, null);
        assert.deepStrictEqual(yield* Schema.encodeEffect(Channel)(decoded), encoded);
        const {
          description: _description,
          archivedAt: _archivedAt,
          createdAt: _createdAt,
          createdByName: _createdByName,
          ...older
        } = encoded;
        const fromOlder = yield* decode(older);
        assert.notProperty(fromOlder, "archivedAt");
        assert.notProperty(fromOlder, "description");
      }),
  );
});

describe("the channel paths", () => {
  it("name the routes under one workspace", () => {
    const base = `/api/workspaces/${workspaceId}`;
    assert.strictEqual(workspaceChannelsPath(workspaceId), `${base}/channels`);
    assert.strictEqual(publicChannelsPath(workspaceId), `${base}/public-channels`);
    assert.strictEqual(channelPath(workspaceId, channelId), `${base}/channels/${channelId}`);
    assert.strictEqual(
      joinChannelPath(workspaceId, channelId),
      `${base}/channels/${channelId}/join`,
    );
    assert.strictEqual(
      leaveChannelPath(workspaceId, channelId),
      `${base}/channels/${channelId}/leave`,
    );
    assert.strictEqual(
      channelMembersPath(workspaceId, channelId),
      `${base}/channels/${channelId}/members`,
    );
    assert.strictEqual(
      channelMemberPath(workspaceId, channelId, "user1"),
      `${base}/channels/${channelId}/members/user1`,
    );
    assert.strictEqual(
      channelDescriptionPath(workspaceId, channelId),
      `${base}/channels/${channelId}/description`,
    );
    assert.strictEqual(
      channelArchivePath(workspaceId, channelId),
      `${base}/channels/${channelId}/archive`,
    );
  });

  it("percent-encode every value into its own segment", () => {
    assert.strictEqual(publicChannelsPath("a/b"), "/api/workspaces/a%2Fb/public-channels");
    assert.strictEqual(channelPath("a/b", "../c"), "/api/workspaces/a%2Fb/channels/..%2Fc");
    assert.strictEqual(
      channelMemberPath("a", "b?c", "user 1/2"),
      "/api/workspaces/a/channels/b%3Fc/members/user%201%2F2",
    );
  });
});

describe("ChannelList and ChannelMemberList", () => {
  it.effect("decode the encoded form and encode it back unchanged", () =>
    Effect.gen(function* () {
      const channels = {
        _tag: "ChannelList",
        channels: [
          {
            _tag: "Channel",
            id: channelId,
            name: "general",
            visibility: "public",
            isGeneral: true,
            isInChannel: true,
            isCreator: false,
            memberCount: 3,
          },
        ],
        conversations: [
          {
            _tag: "Conversation",
            id: channelId.replace("9a8b", "1a2b"),
            people: [
              { userId: "u1", name: "Ada", image: null, isInWorkspace: true },
              {
                userId: "u2",
                name: "Linus",
                image: "https://example.com/l.png",
                isInWorkspace: false,
              },
            ],
            lastEntryAt: "2026-11-27T10:00:00.000Z",
            isNotes: false,
          },
          { _tag: "Conversation", id: channelId, people: [], lastEntryAt: null, isNotes: true },
        ],
        unlistedConversationIds: [channelId],
      } as const;
      const list = yield* Schema.decodeEffect(ChannelList)(channels);
      assert.strictEqual(list.channels[0]?.visibility, "public");
      assert.isFalse(list.conversations[0]?.people[1]?.isInWorkspace);
      assert.deepStrictEqual(yield* Schema.encodeEffect(ChannelList)(list), channels);

      // Browsing has its own Schema, which holds no conversations.
      const browsed = { _tag: "PublicChannelList", channels: channels.channels } as const;
      const decodedBrowse = yield* Schema.decodeEffect(PublicChannelList)(browsed);
      assert.deepStrictEqual(yield* Schema.encodeEffect(PublicChannelList)(decodedBrowse), browsed);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(PublicChannelList)(channels))),
      );

      const members = {
        _tag: "ChannelMemberList",
        members: [
          {
            _tag: "ChannelMember",
            userId: "u1",
            name: "Ada",
            email: "ada@example.com",
            image: null,
            role: "guest",
            joinedAt: "2026-11-01T10:00:00.000Z",
          },
        ],
      } as const;
      const memberList = yield* Schema.decodeEffect(ChannelMemberList)(members);
      assert.strictEqual(memberList.members[0]?.role, "guest");
      assert.deepStrictEqual(yield* Schema.encodeEffect(ChannelMemberList)(memberList), members);
    }),
  );
});

/** A channel of the list with `slack` as its Slack side, encoded. */
const channelWithSlack = (slack: object) => ({
  _tag: "Channel",
  id: channelId,
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  slack,
});

describe("a channel's Slack side", () => {
  it.effect(
    "decodes with and without botPosts, and an older server's slack without it reads as no",
    () =>
      Effect.gen(function* () {
        const decode = Schema.decodeUnknownEffect(Channel);
        for (const botPosts of [true, false]) {
          const decoded = yield* decode(
            channelWithSlack({ channelName: "general", synced: true, botPosts }),
          );
          assert.strictEqual(decoded.slack?.botPosts, botPosts);
        }
        const older = yield* decode(channelWithSlack({ channelName: "general", synced: true }));
        assert.notProperty(older.slack ?? {}, "botPosts");
        // A key the app does not know is dropped, never a failure.
        const newer = yield* decode(channelWithSlack({ channelName: "general", somethingNew: 1 }));
        assert.notProperty(newer.slack ?? {}, "somethingNew");
        yield* fails(decode(channelWithSlack({ channelName: "general", botPosts: "yes" })));
      }),
  );
});

describe("the channel error bodies", () => {
  it.effect("encode as their tag and message", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(ChannelNotFound)(new ChannelNotFound({ message: "No." })),
        { _tag: "ChannelNotFound", message: "No." },
      );
      assert.deepStrictEqual(
        yield* Schema.encodeEffect(ChannelNameTaken)(new ChannelNameTaken({ message: "Taken." })),
        { _tag: "ChannelNameTaken", message: "Taken." },
      );
    }),
  );
});
