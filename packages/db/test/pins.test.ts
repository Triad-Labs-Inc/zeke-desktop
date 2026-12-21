import { assert, describe, it } from "@effect/vitest";
import { maxPinnedMessagesPerChannel } from "@zeke/shared/pinRules";
import { sql } from "drizzle-orm";
import { Effect, Predicate } from "effect";
import { drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  findChannelAccess,
  findWorkspaceMember,
  listChannelsOf,
  listConversationDirectory,
  listMessagesBefore,
  listPinnedMessages,
  pinMessage,
  removeChannelMember,
  searchWorkspace,
  sendMessage,
  setChannelMessageRetention,
  startConversation,
  unpinMessage,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  ageMessagesForTests,
  insertMessagesForTests,
  setChannelArchivedForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Pinned messages against the real local Postgres: who may pin and unpin
 * where, who sees pins, the limit, what drops out (deleted, past "Keep
 * messages"), the `pinned` state on a page and in search, and the counts
 * in the channel lists.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const admin = yield* add("Admin", "admin");
  const guest = yield* add("Guest", "guest");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const send = (userId: string, channelId: string, text: string) =>
    Effect.map(
      Effect.flatMap(accessOf(userId, channelId), (access) =>
        sendMessage(access, { clientMessageId: crypto.randomUUID(), text, reply: null }),
      ),
      (sent) => sent.message.id,
    );
  const pin = (userId: string, channelId: string, messageId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) => pinMessage(access, messageId));
  const unpin = (userId: string, channelId: string, messageId: string) =>
    Effect.flatMap(accessOf(userId, channelId), (access) => unpinMessage(access, messageId));
  const list = (userId: string, channelId: string, limit = 50) =>
    Effect.flatMap(accessOf(userId, channelId), (access) => listPinnedMessages(access, { limit }));
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    admin,
    guest,
    generalId,
    memberOf,
    accessOf,
    send,
    pin,
    unpin,
    list,
  };
});

describe("pins", () => {
  it.live(
    "pins a message once, lists it newest first with who pinned it, and unpins it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const first = yield* team.send(team.ada, team.generalId, "first");
          const second = yield* team.send(team.linus, team.generalId, "second");

          const pinned = yield* team.pin(team.ada, team.generalId, first);
          assert.isTrue(pinned.pinned);
          assert.strictEqual(pinned.pinnedCount, 1);
          assert.strictEqual(pinned.pin?.pinnedByUserId, team.ada);
          assert.strictEqual(pinned.pin?.pinnedByName, "Ada");
          assert.isNotNull(pinned.change);

          // Pinning again changes nothing and stamps nothing.
          const again = yield* team.pin(team.linus, team.generalId, first);
          assert.strictEqual(again.change, null);
          assert.strictEqual(again.pinnedCount, 1);
          assert.strictEqual(again.pin?.pinnedByUserId, team.ada);

          yield* team.pin(team.linus, team.generalId, second);
          const page = yield* team.list(team.owner, team.generalId);
          assert.strictEqual(page.totalCount, 2);
          assert.deepStrictEqual(
            page.items.map((item) => [item.message.id, item.pin.pinnedByName]),
            [
              [second, "Linus"],
              [first, "Ada"],
            ],
          );
          assert.strictEqual(page.items[1]?.message.text, "first");

          // A page shows each message's pin, and the channel list its count.
          const general = yield* team.accessOf(team.owner, team.generalId);
          const messagesPage = yield* listMessagesBefore(general, {
            before: undefined,
            limit: 10,
            by: "position",
          });
          const firstRow = messagesPage.messages.find((message) => message.id === first);
          assert.strictEqual(firstRow?.pinned?.pinnedByUserId, team.ada);
          const channelsOf = yield* listChannelsOf(yield* team.memberOf(team.owner));
          assert.strictEqual(
            channelsOf.find((channel) => channel.id === team.generalId)?.pinnedCount,
            2,
          );

          const unpinned = yield* team.unpin(team.linus, team.generalId, first);
          assert.isFalse(unpinned.pinned);
          assert.strictEqual(unpinned.pinnedCount, 1);
          assert.isNotNull(unpinned.change);
          const noop = yield* team.unpin(team.linus, team.generalId, first);
          assert.strictEqual(noop.change, null);
          assert.strictEqual((yield* team.list(team.owner, team.generalId)).totalCount, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "lets people in a conversation and guests in a channel pin; a viewer reads but may not pin",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // A conversation of Ada and Linus.
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          const inPair = yield* team.send(team.linus, pair.conversation.id, "dm");
          assert.isTrue((yield* team.pin(team.ada, pair.conversation.id, inPair)).pinned);
          // The admin is not in it, and cannot even see it.
          const adminSees = yield* Effect.flip(team.accessOf(team.admin, pair.conversation.id));
          assert.isTrue(Predicate.isTagged(adminSees, "NoChannelAccess"));
          const directory = yield* listConversationDirectory(yield* team.memberOf(team.ada));
          assert.strictEqual(
            directory.listed.find((item) => item.id === pair.conversation.id)?.pinnedCount,
            1,
          );

          // A public channel Ada and the guest are in; Linus only views it.
          const eng = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "eng",
            visibility: "public",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, eng.id), team.guest);
          yield* addChannelMember(yield* team.accessOf(team.owner, eng.id), team.ada);
          const fromGuest = yield* team.send(team.guest, eng.id, "guest says");
          assert.isTrue((yield* team.pin(team.guest, eng.id, fromGuest)).pinned);
          assert.isFalse((yield* team.unpin(team.guest, eng.id, fromGuest)).pinned);
          yield* team.pin(team.ada, eng.id, fromGuest);

          const viewerPin = yield* Effect.flip(team.pin(team.linus, eng.id, fromGuest));
          assert.isTrue(Predicate.isTagged(viewerPin, "WorkspaceRoleNotAllowed"));
          const viewerUnpin = yield* Effect.flip(team.unpin(team.linus, eng.id, fromGuest));
          assert.isTrue(Predicate.isTagged(viewerUnpin, "WorkspaceRoleNotAllowed"));
          assert.strictEqual((yield* team.list(team.linus, eng.id)).totalCount, 1);

          // An admin who only views it may unpin there, never pin.
          const adminPin = yield* Effect.flip(team.pin(team.admin, eng.id, fromGuest));
          assert.isTrue(Predicate.isTagged(adminPin, "WorkspaceRoleNotAllowed"));
          assert.isFalse((yield* team.unpin(team.admin, eng.id, fromGuest)).pinned);
        }),
      ),
    timeout,
  );

  it.live(
    "keeps an archived channel's pins readable and refuses every pin or unpin there",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const old = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "old",
            visibility: "public",
          });
          const message = yield* team.send(team.ada, old.id, "keep");
          yield* team.pin(team.ada, old.id, message);
          const other = yield* team.send(team.ada, old.id, "other");
          yield* setChannelArchivedForTests({
            workspaceId: team.workspaceId,
            channelId: old.id,
            archivedAt: new Date(),
          });
          const pin = yield* Effect.flip(team.pin(team.ada, old.id, other));
          assert.isTrue(Predicate.isTagged(pin, "ChannelArchived"));
          const unpin = yield* Effect.flip(team.unpin(team.ada, old.id, message));
          assert.isTrue(Predicate.isTagged(unpin, "ChannelArchived"));
          const adminUnpin = yield* Effect.flip(team.unpin(team.admin, old.id, message));
          assert.isTrue(Predicate.isTagged(adminUnpin, "ChannelArchived"));
          assert.strictEqual((yield* team.list(team.linus, old.id)).totalCount, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses history lines and unknown or other channels' messages, and stops at the limit",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const notAnId = yield* Effect.flip(team.pin(team.ada, team.generalId, "nope"));
          assert.isTrue(Predicate.isTagged(notAnId, "PinMessageNotFound"));
          const eng = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "eng",
            visibility: "public",
          });
          const elsewhere = yield* team.send(team.ada, eng.id, "elsewhere");
          const wrongChannel = yield* Effect.flip(team.pin(team.ada, team.generalId, elsewhere));
          assert.isTrue(Predicate.isTagged(wrongChannel, "PinMessageNotFound"));

          // A history line (Add people) is no message to pin.
          const pair = yield* startConversation(yield* team.memberOf(team.ada), [team.linus]);
          yield* team.send(team.ada, pair.conversation.id, "hi");
          const drizzle = drizzleOf(yield* Database);
          const [line] = yield* drizzle
            .execute<{ readonly id: string }>(
              sql`insert into messages (workspace_id, channel_id, sequence, client_message_id,
                  text, kind, event, position)
                select workspace_id, channel_id, max(sequence) + 1, gen_random_uuid(), '',
                  'people-added', '{"addedUserIds":[],"sharedHistory":false}'::jsonb,
                  max(position) + 2
                from messages where channel_id = ${pair.conversation.id}::uuid
                group by workspace_id, channel_id
                returning id`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
          const historyLine = yield* Effect.flip(
            team.pin(team.ada, pair.conversation.id, line?.id ?? ""),
          );
          assert.isTrue(Predicate.isTagged(historyLine, "PinEntryNotPinnable"));

          // The limit counts shown pins only.
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: eng.id,
            authorUserId: team.ada,
            count: maxPinnedMessagesPerChannel + 1,
          });
          const ids = (yield* drizzle
            .execute<{ readonly id: string }>(
              sql`select id from messages where channel_id = ${eng.id}::uuid
                and id <> ${elsewhere}::uuid order by sequence`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError))).map((row) => row.id);
          yield* drizzle
            .execute(
              sql`insert into pinned_messages (workspace_id, channel_id, message_id, pinned_by_user_id)
                select ${team.workspaceId}::uuid, ${eng.id}::uuid, id, ${team.ada}
                from unnest(${sql.raw(
                  `array[${ids
                    .slice(0, maxPinnedMessagesPerChannel)
                    .map((id) => `'${id}'::uuid`)
                    .join(",")}]`,
                )}) as id`,
            )
            .pipe(Effect.mapError(toDatabaseError));
          const over = yield* Effect.flip(team.pin(team.ada, eng.id, ids.at(-1) ?? ""));
          assert.isTrue(Predicate.isTagged(over, "PinLimitExceeded"));
          // Deleting one pinned message frees its place.
          yield* deleteMessage(yield* team.accessOf(team.ada, eng.id), { messageId: ids[0] ?? "" });
          assert.isTrue((yield* team.pin(team.ada, eng.id, ids.at(-1) ?? "")).pinned);
        }),
      ),
    timeout * 3,
  );

  it.live(
    "leaves out deleted messages and those past Keep messages, everywhere",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const old = yield* team.send(team.ada, team.generalId, "old news");
          const gone = yield* team.send(team.ada, team.generalId, "gone soon");
          const kept = yield* team.send(team.ada, team.generalId, "kept");
          for (const id of [old, gone, kept]) {
            yield* team.pin(team.ada, team.generalId, id);
          }
          yield* deleteMessage(yield* team.accessOf(team.ada, team.generalId), { messageId: gone });
          yield* ageMessagesForTests({ days: 40, messageIds: [old] });
          yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, team.generalId),
            "30d",
          );
          const page = yield* team.list(team.linus, team.generalId);
          assert.deepStrictEqual(
            page.items.map((item) => item.message.id),
            [kept],
          );
          assert.strictEqual(page.totalCount, 1);
          const channelsOf = yield* listChannelsOf(yield* team.memberOf(team.linus));
          assert.strictEqual(
            channelsOf.find((channel) => channel.id === team.generalId)?.pinnedCount,
            1,
          );
          const expired = yield* Effect.flip(team.pin(team.ada, team.generalId, old));
          assert.isTrue(Predicate.isTagged(expired, "PinMessageNotFound"));
          const search = yield* searchWorkspace(yield* team.memberOf(team.linus), {
            tab: "messages",
            text: "",
            channelId: team.generalId,
            pinned: true,
            hasFile: false,
            hasLink: false,
            fileType: "all",
            sort: "newest",
            limit: 10,
          });
          assert.deepStrictEqual(
            search.hits.map((hit) => (hit.kind === "message" ? hit.messageId : "")),
            [kept],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "pages pins with a cursor",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const ids: Array<string> = [];
          for (const text of ["a", "b", "c"]) {
            const id = yield* team.send(team.ada, team.generalId, text);
            yield* team.pin(team.ada, team.generalId, id);
            ids.push(id);
          }
          const access = yield* team.accessOf(team.linus, team.generalId);
          const first = yield* listPinnedMessages(access, { limit: 2 });
          assert.strictEqual(first.items.length, 2);
          assert.isNotNull(first.nextCursor);
          const second = yield* listPinnedMessages(access, {
            limit: 2,
            cursor: first.nextCursor ?? undefined,
          });
          assert.deepStrictEqual(
            [...first.items, ...second.items].map((item) => item.message.id),
            ids.toReversed(),
          );
          assert.strictEqual(second.nextCursor, null);
        }),
      ),
    timeout,
  );
});

describe("search is:pinned", () => {
  it.live(
    "finds pinned messages with or without words, across the workspace or in a channel, only where the person may read",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const general = yield* team.send(team.ada, team.generalId, "deploy notes");
          yield* team.send(team.ada, team.generalId, "deploy later");
          yield* team.pin(team.ada, team.generalId, general);
          const secret = yield* createChannel(yield* team.memberOf(team.ada), {
            name: "secret",
            visibility: "private",
          });
          const hidden = yield* team.send(team.ada, secret.id, "deploy secret");
          yield* team.pin(team.ada, secret.id, hidden);
          const search = (userId: string, text: string, channelId?: string) =>
            Effect.flatMap(team.memberOf(userId), (member) =>
              searchWorkspace(member, {
                tab: "messages",
                text,
                channelId,
                pinned: true,
                hasFile: false,
                hasLink: false,
                fileType: "all",
                sort: "newest",
                limit: 10,
              }),
            );
          const idsOf = (results: Effect.Success<ReturnType<typeof search>>) =>
            results.hits.map((hit) => (hit.kind === "message" ? hit.messageId : ""));
          assert.deepStrictEqual(idsOf(yield* search(team.ada, "")), [hidden, general]);
          assert.deepStrictEqual(idsOf(yield* search(team.linus, "")), [general]);
          assert.deepStrictEqual(idsOf(yield* search(team.linus, "deploy")), [general]);
          assert.deepStrictEqual(idsOf(yield* search(team.linus, "", team.generalId)), [general]);
          // Taken out of the private channel, Ada no longer finds its pin.
          yield* addChannelMember(yield* team.accessOf(team.ada, secret.id), team.linus);
          assert.deepStrictEqual(idsOf(yield* search(team.linus, "")), [hidden, general]);
          yield* removeChannelMember(yield* team.accessOf(team.ada, secret.id), team.linus);
          assert.deepStrictEqual(idsOf(yield* search(team.linus, "")), [general]);
          // Without the filter, a hit says whether it is pinned.
          const all = yield* searchWorkspace(yield* team.memberOf(team.linus), {
            tab: "messages",
            text: "deploy",
            hasFile: false,
            hasLink: false,
            fileType: "all",
            sort: "newest",
            limit: 10,
          });
          assert.deepStrictEqual(
            all.hits.map((hit) => (hit.kind === "message" ? hit.isPinned : null)),
            [false, true],
          );
        }),
      ),
    timeout,
  );
});
