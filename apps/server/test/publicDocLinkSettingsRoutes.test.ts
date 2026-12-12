import { assert, describe, it } from "@effect/vitest";
import {
  DocDetails,
  docPublicLinkPath,
  InvalidWorkspaceRequest,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  WorkspaceActionNotAllowed,
  WorkspaceList,
  WorkspaceNotFound,
  WorkspacePublicDocLinks,
  workspacePublicDocLinkPath,
  workspacePublicDocLinksPath,
  workspacesPath,
} from "@zeke/shared";
import { publicDocPath } from "@zeke/shared/docRules";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { createDoc, get, remove, send, shared, user } from "./testDocRoutes.ts";
import { bearer, bodyText, expectJson, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * The workspace's public doc links in Settings, through the routes, against
 * the real local Postgres with real sessions (see `testRoutes.ts`): Ada
 * owns the workspace, Grace is an admin, Linus a member, Mary a guest and
 * Eve outside it. Linus owns two docs: "Plan", shared with Ada as an
 * editor, and "Diary", Private. Grace has neither.
 */

const linusDocs = (team: Team) =>
  Effect.gen(function* () {
    const plan = yield* createDoc(team, team.linus, { title: "Plan" });
    const diary = yield* createDoc(team, team.linus, { title: "Diary" });
    yield* shared(team, team.linus, plan.id, user(team.ada), "edit");
    team.recordedRooms.told.splice(0);
    return { planId: plan.id, diaryId: diary.id };
  });

const turnOn = (team: Team, session: TestSession, docId: string) =>
  Effect.gen(function* () {
    const details = yield* expectJson(
      yield* send(team, session, "POST", docPublicLinkPath(team.workspaceId, docId), {
        enabled: true,
      }),
      200,
      DocDetails,
    );
    const url = details.publicLink?.url;
    if (url === undefined) {
      throw new Error("The doc has no public link.");
    }
    return new URL(url).pathname.slice("/p/".length);
  });

const listOf = (team: Team, session: TestSession) =>
  get(team, session, workspacePublicDocLinksPath(team.workspaceId));

const setSwitch = (team: Team, session: TestSession, body: unknown) =>
  send(team, session, "PATCH", workspacePublicDocLinksPath(team.workspaceId), body);

const revoke = (team: Team, session: TestSession, docId: string) =>
  remove(team, session, workspacePublicDocLinkPath(team.workspaceId, docId));

/** The status of the public page of `token`, fetched with no session. */
const pageStatus = (team: Team, token: string) =>
  Effect.map(team.fetch(publicDocPath(token), {}), (response) => response.status);

/** What the routes told the workspace's room since the last call. */
const takeTold = (team: Team): Array<RoomCommand> =>
  team.recordedRooms.told.splice(0).map((entry) => entry.command);

const docsChangedTo = (told: ReadonlyArray<RoomCommand>) =>
  told.flatMap((command) => (command.kind === "DocsChanged" ? command.userIds : [])).toSorted();

const inboxChangedTo = (told: ReadonlyArray<RoomCommand>) =>
  told.flatMap((command) => (command.kind === "InboxChanged" ? [command.userId] : [])).toSorted();

describe("the workspace's public doc links, through the routes", () => {
  it.live(
    "are for owners and admins only, and list titles, never addresses or text",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { planId, diaryId } = yield* linusDocs(team);
          const planToken = yield* turnOn(team, team.ada, planId);
          const diaryToken = yield* turnOn(team, team.linus, diaryId);

          for (const runner of [team.ada, team.grace]) {
            const answer = yield* listOf(team, runner);
            const text = yield* bodyText(answer.clone());
            assert.notInclude(text, planToken);
            assert.notInclude(text, diaryToken);
            assert.notInclude(text, "/p/");
            const listed = yield* expectJson(answer, 200, WorkspacePublicDocLinks);
            assert.isTrue(listed.enabled);
            assert.deepStrictEqual(
              listed.links.map((link) => [link.docId, link.title, link.enabledByName]),
              [
                [diaryId, "Diary", "Linus"],
                [planId, "Plan", "Ada"],
              ],
            );
          }

          for (const refused of [team.linus, team.mary]) {
            yield* expectJson(yield* listOf(team, refused), 403, WorkspaceActionNotAllowed);
            yield* expectJson(
              yield* setSwitch(team, refused, { enabled: false }),
              403,
              WorkspaceActionNotAllowed,
            );
            yield* expectJson(yield* revoke(team, refused, planId), 403, WorkspaceActionNotAllowed);
          }
          yield* expectJson(yield* listOf(team, team.eve), 404, WorkspaceNotFound);
          yield* expectJson(
            yield* setSwitch(team, team.eve, { enabled: false }),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(yield* revoke(team, team.eve, planId), 404, WorkspaceNotFound);
          yield* expectJson(
            yield* setSwitch(team, team.ada, { enabled: "no" }),
            400,
            InvalidWorkspaceRequest,
          );
          // A body-less DELETE must still say it is JSON.
          yield* expectJson(
            yield* team.fetch(workspacePublicDocLinkPath(team.workspaceId, planId), {
              method: "DELETE",
              headers: bearer(team.grace.token),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          // Nothing above turned a link off.
          assert.strictEqual(yield* pageStatus(team, planToken), 200);
          assert.strictEqual(yield* pageStatus(team, diaryToken), 200);
        }),
      ),
    timeout,
  );

  it.live(
    "lets an admin turn off a link on a doc they cannot read, with one answer for every doc without one",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { planId, diaryId } = yield* linusDocs(team);
          const planToken = yield* turnOn(team, team.ada, planId);
          const diaryToken = yield* turnOn(team, team.linus, diaryId);
          takeTold(team);

          const afterPlan = yield* expectJson(
            yield* revoke(team, team.grace, planId),
            200,
            WorkspacePublicDocLinks,
          );
          assert.deepStrictEqual(
            afterPlan.links.map((link) => link.docId),
            [diaryId],
          );
          assert.strictEqual(yield* pageStatus(team, planToken), 404);
          const toldPlan = takeTold(team);
          assert.deepStrictEqual(
            docsChangedTo(toldPlan),
            [team.ada.user.id, team.linus.user.id].toSorted(),
          );
          // Ada turned Linus's link on, so his Inbox loses its item.
          assert.deepStrictEqual(inboxChangedTo(toldPlan), [team.linus.user.id]);

          const afterDiary = yield* expectJson(
            yield* revoke(team, team.grace, diaryId),
            200,
            WorkspacePublicDocLinks,
          );
          assert.deepStrictEqual(afterDiary, {
            _tag: "WorkspacePublicDocLinks",
            enabled: true,
            links: [],
          });
          assert.strictEqual(yield* pageStatus(team, diaryToken), 404);
          const toldDiary = takeTold(team);
          assert.deepStrictEqual(docsChangedTo(toldDiary), [team.linus.user.id]);
          assert.deepStrictEqual(inboxChangedTo(toldDiary), []);

          // A Private doc with no link, a shared one, no doc and no uuid:
          // the same body, byte for byte.
          const bodies = new Set<string>();
          for (const docId of [diaryId, planId, crypto.randomUUID(), "not-a-doc"]) {
            const answer = yield* revoke(team, team.grace, docId);
            bodies.add(yield* bodyText(answer.clone()));
            yield* expectJson(answer, 404, PublicDocLinkNotFound);
          }
          assert.strictEqual(bodies.size, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "turned off, closes every public page at once and refuses new links; on again, old addresses stay closed",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { planId, diaryId } = yield* linusDocs(team);
          const planToken = yield* turnOn(team, team.ada, planId);
          const diaryToken = yield* turnOn(team, team.linus, diaryId);
          takeTold(team);

          const off = yield* expectJson(
            yield* setSwitch(team, team.grace, { enabled: false }),
            200,
            WorkspacePublicDocLinks,
          );
          assert.deepStrictEqual(off, {
            _tag: "WorkspacePublicDocLinks",
            enabled: false,
            links: [],
          });
          for (const token of [planToken, diaryToken]) {
            assert.strictEqual(yield* pageStatus(team, token), 404);
          }
          const told = takeTold(team);
          assert.isTrue(
            told.some((command) => command.kind === "NotesRefreshed" && command.membersChanged),
          );
          assert.deepStrictEqual(
            [...new Set(docsChangedTo(told))],
            [team.ada.user.id, team.linus.user.id].toSorted(),
          );
          assert.deepStrictEqual(inboxChangedTo(told), [team.linus.user.id]);

          const list = yield* expectJson(
            yield* team.fetch(workspacesPath, { headers: bearer(team.linus.token) }),
            200,
            WorkspaceList,
          );
          assert.isFalse(
            list.workspaces.find((one) => one.id === team.workspaceId)?.publicDocLinksEnabled,
          );

          for (const editor of [team.linus, team.ada]) {
            const refused = yield* expectJson(
              yield* send(team, editor, "POST", docPublicLinkPath(team.workspaceId, planId), {
                enabled: true,
              }),
              403,
              PublicDocLinksDisabled,
            );
            assert.strictEqual(refused.message, "Public links are turned off for this workspace.");
          }

          // Off again changes nothing and tells nobody.
          yield* expectJson(
            yield* setSwitch(team, team.ada, { enabled: false }),
            200,
            WorkspacePublicDocLinks,
          );
          assert.deepStrictEqual(takeTold(team), []);

          const on = yield* expectJson(
            yield* setSwitch(team, team.ada, { enabled: true }),
            200,
            WorkspacePublicDocLinks,
          );
          assert.deepStrictEqual(on, { _tag: "WorkspacePublicDocLinks", enabled: true, links: [] });
          for (const token of [planToken, diaryToken]) {
            assert.strictEqual(yield* pageStatus(team, token), 404);
          }
          const fresh = yield* turnOn(team, team.linus, planId);
          assert.notStrictEqual(fresh, planToken);
          assert.strictEqual(yield* pageStatus(team, fresh), 200);
        }),
      ),
    timeout,
  );
});
