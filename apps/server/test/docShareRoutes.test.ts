import { assert, describe, it } from "@effect/vitest";
import {
  conversationsPath,
  DocActionNotAllowed,
  DocDeleted,
  DocDetails,
  docMakePrivatePath,
  DocNotFound,
  docPath,
  MessagePage,
  messagesBeforePath,
  messagesByPositionPath,
  OpenedConversation,
  WorkspaceNotFound,
} from "@zeke/shared";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  addToChannel,
  channel,
  createChannel,
  createDoc,
  detailsOf,
  get,
  remove,
  send,
  shared,
  user,
} from "./testDocRoutes.ts";
import { expectJson, timeout, withTeam, type Team } from "./testRoutes.ts";

/**
 * The share menu's routes against the real local Postgres with real
 * sessions (see `testRoutes.ts`): Ada owns the team, Grace is an admin,
 * Linus a member, Mary a guest (in no channel), Eve outside it. A new
 * share posts a doc card; a changed role does not.
 */

type DocsChangedCommand = Extract<RoomCommand, { readonly kind: "DocsChanged" }>;

const docsTold = (team: Team) =>
  team.recordedRooms.told
    .splice(0)
    .map((entry) => entry.command)
    .filter((command): command is DocsChangedCommand => command.kind === "DocsChanged")
    .map((command) => [...command.userIds].toSorted());

/** What the room was told of each message since the last call: a card never counts as unread. */
const messagesTold = (team: Team) =>
  team.recordedRooms.told.splice(0).flatMap((entry) => {
    const command = entry.command;
    if (command.kind === "ChannelMessage") {
      return [{ channelId: command.channelId, sent: command.sent }];
    }
    if (command.kind === "NotesRefreshed" && command.thenMessage !== null) {
      return [{ channelId: command.thenMessage.channelId, sent: command.thenMessage.sent }];
    }
    return [];
  });

const sorted = (...sessions: ReadonlyArray<TestSession>) =>
  sessions.map((session) => session.user.id).toSorted();

/** The one-to-one of `session` with `other`, opened (it exists once a card was posted). */
const dmOf = (team: Team, session: TestSession, other: TestSession) =>
  Effect.map(
    Effect.flatMap(
      send(team, session, "POST", conversationsPath(team.workspaceId), {
        userIds: [other.user.id],
      }),
      (answer) => expectJson(answer, 200, OpenedConversation),
    ),
    (opened) => opened.conversation.id,
  );

const pageByPosition = (team: Team, session: TestSession, channelId: string) =>
  Effect.flatMap(
    get(team, session, messagesByPositionPath(team.workspaceId, channelId)),
    (answer) => expectJson(answer, 200, MessagePage),
  );

const makePrivate = (team: Team, session: TestSession, docId: string) =>
  send(team, session, "POST", docMakePrivatePath(team.workspaceId, docId), {});

describe("sharing posts a doc card", () => {
  it.live(
    "in the one-to-one with a person, once, not again when their role changes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "January board update" });
          team.recordedRooms.told.splice(0);
          yield* shared(team, team.linus, doc.id, user(team.grace), "view");
          const cardTold = messagesTold(team);
          yield* shared(team, team.linus, doc.id, user(team.grace), "edit");
          const dm = yield* dmOf(team, team.linus, team.grace);
          // The card opened the one-to-one: its first entry, which never counts as unread.
          assert.deepStrictEqual(cardTold, [
            { channelId: dm, sent: null },
            { channelId: dm, sent: null },
          ]);
          const page = yield* pageByPosition(team, team.grace, dm);
          assert.strictEqual(page.messages.length, 1);
          const card = page.messages[0];
          assert.strictEqual(card?.author?.userId, team.linus.user.id);
          assert.isNull(card?.event);
          assert.deepStrictEqual(card?.docShared, {
            docId: doc.id,
            title: "January board update",
            role: "view",
          });
          assert.strictEqual(card?.text, "Shared a doc: January board update");
          // An app that reads by sequence gets only the plain line.
          const bySequence = yield* expectJson(
            yield* get(team, team.grace, messagesBeforePath(team.workspaceId, dm)),
            200,
            MessagePage,
          );
          assert.isUndefined(bySequence.messages[0]?.docShared);
          assert.isNull(bySequence.messages[0]?.event);
          assert.strictEqual(bySequence.messages[0]?.text, "Shared a doc: January board update");
        }),
      ),
    timeout,
  );

  it.live(
    "in a channel, once, beside a person's share with another role",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const launch = yield* createChannel(team, team.linus, "launch", "public");
          yield* addToChannel(team, team.linus, launch.id, team.ada.user.id);
          const doc = yield* createDoc(team, team.linus, { title: "Plan" });
          yield* shared(team, team.linus, doc.id, user(team.grace), "edit");
          team.recordedRooms.told.splice(0);
          yield* shared(team, team.linus, doc.id, channel(launch.id), "view");
          // The card tells the room the channel advanced, never that it counts as unread.
          assert.deepStrictEqual(messagesTold(team), [{ channelId: launch.id, sent: null }]);
          const both = yield* shared(team, team.linus, doc.id, channel(launch.id), "comment");
          assert.deepStrictEqual(
            both.entries.map((entry) => [entry.kind, entry.name, entry.role]),
            [
              ["user", "Grace", "edit"],
              ["channel", "launch", "comment"],
            ],
          );
          const page = yield* pageByPosition(team, team.ada, launch.id);
          const cards = page.messages.filter((message) => message.docShared !== undefined);
          assert.deepStrictEqual(
            cards.map((message) => message.docShared),
            [{ docId: doc.id, title: "Plan", role: "view" }],
          );
          assert.strictEqual((yield* detailsOf(team, team.ada, doc.id)).role, "comment");
          assert.strictEqual((yield* detailsOf(team, team.grace, doc.id)).role, "edit");
        }),
      ),
    timeout,
  );

  it.live(
    "lets a guest in the channel edit when the channel can",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const ops = yield* createChannel(team, team.ada, "ops", "private");
          yield* addToChannel(team, team.ada, ops.id, team.mary.user.id);
          const doc = yield* createDoc(team, team.ada, { title: "Runbook" });
          yield* shared(team, team.ada, doc.id, channel(ops.id), "edit");
          const marySees = yield* detailsOf(team, team.mary, doc.id);
          assert.strictEqual(marySees.role, "edit");
        }),
      ),
    timeout,
  );
});

describe("moving a doc back to Private", () => {
  it.live(
    "removes every entry at once and tells everyone who had it",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const launch = yield* createChannel(team, team.linus, "launch", "public");
          yield* addToChannel(team, team.linus, launch.id, team.ada.user.id);
          const doc = yield* createDoc(team, team.linus, { title: "Plan" });
          yield* shared(team, team.linus, doc.id, user(team.grace), "edit");
          yield* shared(team, team.linus, doc.id, channel(launch.id), "view");
          // Grace may edit it, but only its owner changes who has it.
          yield* expectJson(yield* makePrivate(team, team.grace, doc.id), 403, DocActionNotAllowed);
          yield* expectJson(yield* makePrivate(team, team.eve, doc.id), 404, WorkspaceNotFound);
          team.recordedRooms.told.splice(0);
          const privateAgain = yield* expectJson(
            yield* makePrivate(team, team.linus, doc.id),
            200,
            DocDetails,
          );
          assert.isFalse(privateAgain.isShared);
          assert.deepStrictEqual(privateAgain.entries, []);
          assert.deepStrictEqual(docsTold(team), [sorted(team.ada, team.grace, team.linus)]);
          for (const session of [team.grace, team.ada]) {
            yield* expectJson(
              yield* get(team, session, docPath(team.workspaceId, doc.id)),
              404,
              DocNotFound,
            );
          }
        }),
      ),
    timeout,
  );
});

describe("an admin of the workspace", () => {
  it.live(
    "deletes a Shared doc they are not on, and never reaches a Private one",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const secret = yield* createDoc(team, team.linus, { title: "Private notes" });
          yield* expectJson(
            yield* get(team, team.grace, docPath(team.workspaceId, secret.id)),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* remove(team, team.grace, docPath(team.workspaceId, secret.id)),
            404,
            DocNotFound,
          );
          const sharedDoc = yield* createDoc(team, team.linus, { title: "Plan" });
          yield* shared(team, team.linus, sharedDoc.id, user(team.ada), "view");
          yield* expectJson(
            yield* remove(team, team.grace, docPath(team.workspaceId, sharedDoc.id)),
            200,
            DocDeleted,
          );
        }),
      ),
    timeout,
  );
});
