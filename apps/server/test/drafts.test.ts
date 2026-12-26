import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  channelDraftPath,
  channelMessagesPath,
  ChannelNotFound,
  InvalidWorkspaceRequest,
  MessageDraftEnded,
  MessageDraftSaved,
  MessageDraftsList,
  messageMaxLength,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceDraftPath,
  workspaceDraftsPath,
  WorkspaceNotFound,
  workspaceSearchPath,
} from "@zeke/shared";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { ageEndedMessageDraftsForTests, messageDraftRowsForTests } from "@zeke/db/testing";
import { DateTime, Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import { MessageDrafts } from "../src/MessageDrafts.ts";
import { generalOf, send } from "./pushTestKit.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  onDatabase,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * The draft routes and a send that ends one, against the real local
 * Postgres with real sessions (see `testRoutes.ts`): Ada owns the team,
 * Linus is a member, Mary a guest in no channel, Eve outside it. The orders
 * of arrival are in `packages/db/test/messageDrafts.test.ts`.
 */

/** The longest `length` characters are in JSON: six bytes each. */
const long = (length: number) => "\\u4e2d".repeat(length);

const save = (
  team: Team,
  session: TestSession,
  channelId: string,
  draftId: string,
  body: unknown,
) =>
  team.fetch(
    channelDraftPath(team.workspaceId, channelId, draftId),
    jsonRequest("PUT", session.token, body),
  );

const remove = (team: Team, session: TestSession, draftId: string) =>
  team.fetch(workspaceDraftPath(team.workspaceId, draftId), {
    method: "DELETE",
    headers: jsonHeaders(session.token),
  });

const drafts = (team: Team, session: TestSession) =>
  Effect.flatMap(
    team.fetch(workspaceDraftsPath(team.workspaceId), { headers: bearer(session.token) }),
    (response) => expectJson(response, 200, MessageDraftsList),
  ).pipe(Effect.map((list) => list.drafts));

const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

const sendDraft = (
  team: Team,
  session: TestSession,
  channelId: string,
  body: Record<string, unknown>,
) =>
  team.fetch(
    channelMessagesPath(team.workspaceId, channelId),
    jsonRequest("POST", session.token, { clientMessageId: crypto.randomUUID(), ...body }),
  );

describe("the draft routes", () => {
  it.live(
    "save, list, send and delete one person's drafts, telling only their own connections",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const parentMessageId = yield* send(team, team.linus, general, "a thread");
          const draftId = crypto.randomUUID();
          const replyId = crypto.randomUUID();
          const picked = [{ userId: team.linus.user.id, name: "Linus" }];
          takeTold(team);

          // An id in upper case is the same draft, answered in lower case.
          const saved = yield* expectJson(
            yield* save(team, team.ada, general, draftId.toUpperCase(), {
              text: "secret words for @Linus",
              picked,
            }),
            200,
            MessageDraftSaved,
          );
          assert.strictEqual(saved.draftId, draftId);
          const told = takeTold(team);
          assert.deepStrictEqual(told, [
            {
              kind: "MessageDraftChanged",
              userId: team.ada.user.id,
              draftId,
              updatedAt: DateTime.formatIso(saved.updatedAt),
            },
          ]);

          yield* expectJson(
            yield* save(team, team.ada, general, replyId, { text: "a reply", parentMessageId }),
            200,
            MessageDraftSaved,
          );
          const listed = yield* drafts(team, team.ada);
          assert.deepStrictEqual(
            listed.map((draft) => [draft.id, draft.text, draft.parentMessageId, draft.picked]),
            [
              [replyId, "a reply", parentMessageId, []],
              [draftId, "secret words for @Linus", null, picked],
            ],
          );
          assert.strictEqual(listed[1]?.channelName, "general");
          assert.deepStrictEqual(listed[1]?.updatedAt, saved.updatedAt);
          assert.lengthOf(yield* drafts(team, team.linus), 0);

          // Not even its writer finds one by searching.
          const found = yield* team.fetch(
            workspaceSearchPath(team.workspaceId, { q: "secret words" }),
            { headers: bearer(team.ada.token) },
          );
          assert.strictEqual(found.status, 200);
          assert.notInclude(yield* bodyText(found), "secret words for");

          takeTold(team);
          const sent = yield* sendDraft(team, team.ada, general, { text: "sent", draftId });
          assert.strictEqual(sent.status, 200);
          assert.deepStrictEqual(
            takeTold(team).filter((command) => command.kind === "MessageDraftChanged"),
            [
              {
                kind: "MessageDraftChanged",
                userId: team.ada.user.id,
                draftId,
                updatedAt: null,
              },
            ],
          );
          yield* expectJson(
            yield* save(team, team.ada, general, draftId, { text: "too late" }),
            200,
            MessageDraftEnded,
          );
          assert.deepStrictEqual(
            (yield* drafts(team, team.ada)).map((draft) => draft.id),
            [replyId],
          );

          // Emptied, a draft is gone as if deleted.
          const emptied = yield* expectJson(
            yield* save(team, team.ada, general, replyId, { text: " \n", parentMessageId }),
            200,
            MessageDraftEnded,
          );
          assert.strictEqual(emptied.draftId, replyId);
          const last = crypto.randomUUID();
          yield* save(team, team.ada, general, last, { text: "never mind" });
          yield* expectJson(yield* remove(team, team.linus, last), 200, MessageDraftEnded);
          assert.lengthOf(yield* drafts(team, team.ada), 1);
          yield* expectJson(yield* remove(team, team.ada, last), 200, MessageDraftEnded);
          assert.lengthOf(yield* drafts(team, team.ada), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "keep nothing under an id they could not answer with, and tell nobody of another box's draft",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const parentMessageId = yield* send(team, team.linus, general, "a thread");
          takeTold(team);
          // Shaped as a uuid, which Postgres takes, but of no version there is.
          const odd = "11111111-1111-0111-1111-111111111111";
          for (const refused of [
            save(team, team.ada, general, odd, { text: "hello" }),
            remove(team, team.ada, odd),
          ]) {
            yield* expectJson(yield* refused, 400, InvalidWorkspaceRequest);
          }
          assert.lengthOf(yield* drafts(team, team.ada), 0);

          const draftId = crypto.randomUUID();
          yield* save(team, team.ada, general, draftId, { text: "in the channel" });
          takeTold(team);
          for (const text of ["in the thread", ""]) {
            yield* expectJson(
              yield* save(team, team.ada, general, draftId, { text, parentMessageId }),
              400,
              InvalidWorkspaceRequest,
            );
          }
          const reply = { text: "a reply", parentMessageId, draftId };
          assert.strictEqual((yield* sendDraft(team, team.ada, general, reply)).status, 200);
          assert.lengthOf(
            takeTold(team).filter((command) => command.kind === "MessageDraftChanged"),
            0,
          );
          assert.lengthOf(yield* drafts(team, team.ada), 1);
        }),
      ),
    timeout,
  );

  it.live(
    "sweep in as many batches as it takes",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          for (let count = 0; count < 5; count += 1) {
            yield* remove(team, team.ada, crypto.randomUUID());
          }
          yield* onDatabase(team.database, ageEndedMessageDraftsForTests(team.workspaceId, 400));
          yield* MessageDrafts.fromDatabase(team.database, {
            onlyWorkspaceIds: [team.workspaceId],
            limit: 2,
          }).sweep;
          const left = yield* onDatabase(team.database, messageDraftRowsForTests(team.workspaceId));
          assert.lengthOf(left, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse who may not write there, and malformed requests, without telling anyone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* generalOf(team);
          const open = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, { name: "open", visibility: "public" }),
            ),
            200,
            Channel,
          );
          takeTold(team);
          const draftId = crypto.randomUUID();
          const text = { text: "hello" };
          yield* expectJson(
            yield* save(team, team.linus, open.id, draftId, text),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* save(team, team.mary, general, draftId, text),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* save(team, team.eve, general, draftId, text),
            404,
            WorkspaceNotFound,
          );
          const eve = yield* team.fetch(workspaceDraftsPath(team.workspaceId), {
            headers: bearer(team.eve.token),
          });
          yield* expectJson(eve, 404, WorkspaceNotFound);
          for (const refused of [
            save(team, team.ada, general, "mine", text),
            save(team, team.ada, general, draftId, {}),
            save(team, team.ada, general, draftId, { text: "x".repeat(messageMaxLength + 1) }),
            team.fetch(channelDraftPath(team.workspaceId, general, draftId), {
              method: "PUT",
              headers: bearer(team.ada.token),
              body: JSON.stringify(text),
            }),
            remove(team, team.ada, "mine"),
            team.fetch(workspaceDraftPath(team.workspaceId, draftId), {
              method: "DELETE",
              headers: bearer(team.ada.token),
            }),
            sendDraft(team, team.ada, general, { text: "hello", draftId: "mine" }),
          ]) {
            yield* expectJson(yield* refused, 400, InvalidWorkspaceRequest);
          }
          assert.deepStrictEqual(takeTold(team), []);
          assert.lengthOf(yield* drafts(team, team.ada), 0);

          // The longest there is of each.
          const person = `{"userId":"${long(500)}","name":"${long(500)}","slack":true}`;
          const picked = Array.from({ length: maxMentionedPeople }, () => person).join(",");
          const longest = yield* team.fetch(channelDraftPath(team.workspaceId, general, draftId), {
            method: "PUT",
            headers: jsonHeaders(team.ada.token),
            body: `{"text":"${long(messageMaxLength)}","picked":[${picked}]}`,
          });
          yield* expectJson(longest, 200, MessageDraftSaved);
        }),
      ),
    timeout,
  );
});
