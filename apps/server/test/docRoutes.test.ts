import { assert, describe, it } from "@effect/vitest";
import {
  Channel,
  ChannelMemberList,
  channelMembersPath,
  conversationsPath,
  Doc,
  DocActionNotAllowed,
  DocDeleted,
  DocDetails,
  DocFolder,
  DocFolderDeleted,
  DocFolderNotFound,
  docFolderPath,
  docFolderPlacePath,
  DocList,
  DocNotFound,
  docPath,
  type DocShareTarget,
  docSharePath,
  docUnsharePath,
  InvalidWorkspaceRequest,
  NotSignedIn,
  OpenedConversation,
  Workspace,
  workspaceChannelsPath,
  workspaceDocFoldersPath,
  workspaceDocsPath,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  workspacesPath,
} from "@zeke/shared";
import { docTitleMaxLength } from "@zeke/shared/docRules";
import { Effect } from "effect";
import type { RoomCommand } from "../src/live/roomProtocol.ts";
import type { TestSession } from "./testBetterAuth.ts";
import {
  bearer,
  bodyText,
  expectJson,
  jsonHeaders,
  jsonRequest,
  type Team,
  timeout,
  withTeam,
} from "./testRoutes.ts";

/**
 * The doc and doc folder routes against the real local Postgres with real
 * sessions (see `testRoutes.ts`): Ada owns the team, Grace is an admin,
 * Linus a member, Mary a guest (in no channel), Eve outside it.
 */

const send = (team: Team, session: TestSession, method: string, path: string, body?: unknown) =>
  team.fetch(path, jsonRequest(method, session.token, body));

const get = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

const remove = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { method: "DELETE", headers: jsonHeaders(session.token) });

const createDoc = (team: Team, session: TestSession, body: unknown = {}) =>
  Effect.flatMap(send(team, session, "POST", workspaceDocsPath(team.workspaceId), body), (answer) =>
    expectJson(answer, 200, Doc),
  );

const createFolder = (team: Team, session: TestSession, name: string) =>
  Effect.flatMap(
    send(team, session, "POST", workspaceDocFoldersPath(team.workspaceId), { name }),
    (answer) => expectJson(answer, 200, DocFolder),
  );

const listOf = (team: Team, session: TestSession) =>
  Effect.flatMap(get(team, session, workspaceDocsPath(team.workspaceId)), (answer) =>
    expectJson(answer, 200, DocList),
  );

const detailsOf = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, docPath(team.workspaceId, docId)), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

const share = (
  team: Team,
  session: TestSession,
  docId: string,
  target: DocShareTarget,
  role: "view" | "comment" | "edit",
) => send(team, session, "POST", docSharePath(team.workspaceId, docId), { target, role });

const shared = (
  team: Team,
  session: TestSession,
  docId: string,
  target: DocShareTarget,
  role: "view" | "comment" | "edit",
) =>
  Effect.flatMap(share(team, session, docId, target, role), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

const unshared = (team: Team, session: TestSession, docId: string, target: DocShareTarget) =>
  Effect.flatMap(
    send(team, session, "POST", docUnsharePath(team.workspaceId, docId), { target }),
    (answer) => expectJson(answer, 200, DocDetails),
  );

const user = (session: TestSession): DocShareTarget => ({ kind: "user", userId: session.user.id });

const channel = (channelId: string): DocShareTarget => ({ kind: "channel", channelId });

const createChannel = (team: Team, session: TestSession, name: string, visibility: string) =>
  Effect.flatMap(
    send(team, session, "POST", workspaceChannelsPath(team.workspaceId), { name, visibility }),
    (answer) => expectJson(answer, 200, Channel),
  );

const addToChannel = (team: Team, session: TestSession, channelId: string, userId: string) =>
  Effect.flatMap(
    send(team, session, "POST", channelMembersPath(team.workspaceId, channelId), { userId }),
    (answer) => expectJson(answer, 200, ChannelMemberList),
  );

type DocsChangedCommand = Extract<RoomCommand, { readonly kind: "DocsChanged" }>;

/**
 * Who each `DocsChanged` the routes told since the last call named, sorted,
 * emptied; and that every command told was one.
 */
const docsTold = (team: Team) => {
  const told = team.recordedRooms.told.splice(0);
  for (const entry of told) {
    assert.strictEqual(entry.workspaceId, team.workspaceId);
  }
  return told
    .map((entry) => entry.command)
    .filter((command): command is DocsChangedCommand => command.kind === "DocsChanged")
    .map((command) => [...command.userIds].toSorted());
};

const sorted = (...sessions: ReadonlyArray<TestSession>) =>
  sessions.map((session) => session.user.id).toSorted();

describe("the doc routes", () => {
  it.live(
    "create, list, read, rename and move a Private doc, telling only its owner",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          team.recordedRooms.told.splice(0);
          const untitled = yield* createDoc(team, team.linus);
          assert.strictEqual(untitled.title, "");
          assert.isTrue(untitled.isOwner);
          assert.isFalse(untitled.isShared);
          assert.strictEqual(untitled.role, "edit");
          assert.strictEqual(untitled.folderId, null);
          assert.strictEqual(untitled.ownerId, team.linus.user.id);
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);

          const folder = yield* createFolder(team, team.linus, "  Fernhill  ");
          assert.strictEqual(folder.name, "Fernhill");
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);

          const plan = yield* createDoc(team, team.linus, {
            title: "  Fernhill launch plan  ",
            folderId: folder.id,
          });
          assert.strictEqual(plan.title, "Fernhill launch plan");
          assert.strictEqual(plan.folderId, folder.id);
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);

          const list = yield* listOf(team, team.linus);
          assert.deepStrictEqual(
            list.docs.map((doc) => doc.id),
            [plan.id, untitled.id],
          );
          assert.deepStrictEqual(
            list.folders.map((each) => each.id),
            [folder.id],
          );
          // Nobody else sees the doc or the folder, the workspace's owner included.
          const adaList = yield* listOf(team, team.ada);
          assert.deepStrictEqual(adaList.docs, []);
          assert.deepStrictEqual(adaList.folders, []);

          const details = yield* detailsOf(team, team.linus, plan.id);
          assert.strictEqual(details.ownerName, "Linus");
          assert.deepStrictEqual(details.entries, []);
          assert.strictEqual(details.folderId, folder.id);

          const renamed = yield* expectJson(
            yield* send(team, team.linus, "PATCH", docPath(team.workspaceId, plan.id), {
              title: "Kestrel Freight notes",
            }),
            200,
            Doc,
          );
          assert.strictEqual(renamed.title, "Kestrel Freight notes");
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);

          const movedOut = yield* expectJson(
            yield* send(team, team.linus, "PUT", docFolderPlacePath(team.workspaceId, plan.id), {
              folderId: null,
            }),
            200,
            Doc,
          );
          assert.strictEqual(movedOut.folderId, null);
          const movedIn = yield* expectJson(
            yield* send(
              team,
              team.linus,
              "PUT",
              docFolderPlacePath(team.workspaceId, untitled.id),
              { folderId: folder.id },
            ),
            200,
            Doc,
          );
          assert.strictEqual(movedIn.folderId, folder.id);
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus), sorted(team.linus)]);

          // A title over the limit, or a body of the wrong shape, is refused.
          const tooLong = yield* send(
            team,
            team.linus,
            "PATCH",
            docPath(team.workspaceId, plan.id),
            {
              title: "a".repeat(docTitleMaxLength + 1),
            },
          );
          yield* expectJson(tooLong, 400, InvalidWorkspaceRequest);
          yield* expectJson(
            yield* send(team, team.linus, "POST", workspaceDocsPath(team.workspaceId), {
              title: 7,
            }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.deepStrictEqual(docsTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "share with people and channels, change roles, and go back to Private keeping the folder",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const folder = yield* createFolder(team, team.linus, "Fernhill");
          const doc = yield* createDoc(team, team.linus, {
            title: "Fernhill roadmap",
            folderId: folder.id,
          });
          team.recordedRooms.told.splice(0);

          const withGrace = yield* shared(team, team.linus, doc.id, user(team.grace), "view");
          assert.isTrue(withGrace.isShared);
          assert.deepStrictEqual(
            withGrace.entries.map((entry) => [entry.kind, entry.name, entry.role]),
            [["user", "Grace", "view"]],
          );
          assert.deepStrictEqual(docsTold(team), [sorted(team.grace, team.linus)]);

          const graceSees = yield* detailsOf(team, team.grace, doc.id);
          assert.strictEqual(graceSees.role, "view");
          assert.isFalse(graceSees.isOwner);
          // The folder is the owner's alone.
          assert.strictEqual(graceSees.folderId, null);
          assert.deepStrictEqual(
            (yield* listOf(team, team.grace)).docs.map((each) => each.id),
            [doc.id],
          );

          for (const role of ["comment", "edit"] as const) {
            const changed = yield* shared(team, team.linus, doc.id, user(team.grace), role);
            assert.deepStrictEqual(
              changed.entries.map((entry) => entry.role),
              [role],
            );
            assert.strictEqual((yield* detailsOf(team, team.grace, doc.id)).role, role);
          }
          assert.deepStrictEqual(docsTold(team), [
            sorted(team.grace, team.linus),
            sorted(team.grace, team.linus),
          ]);

          // An editor renames it, and everyone who has it hears.
          yield* expectJson(
            yield* send(team, team.grace, "PATCH", docPath(team.workspaceId, doc.id), {
              title: "Fernhill roadmap, v2",
            }),
            200,
            Doc,
          );
          assert.deepStrictEqual(docsTold(team), [sorted(team.grace, team.linus)]);

          // A channel: everyone in it has the doc, a guest included.
          const freight = yield* createChannel(team, team.ada, "kestrel-freight", "public");
          yield* addToChannel(team, team.ada, freight.id, team.linus.user.id);
          yield* addToChannel(team, team.ada, freight.id, team.mary.user.id);
          team.recordedRooms.told.splice(0);
          const withChannel = yield* shared(
            team,
            team.linus,
            doc.id,
            channel(freight.id),
            "comment",
          );
          assert.deepStrictEqual(withChannel.sharedChannelIds, [freight.id]);
          assert.deepStrictEqual(docsTold(team), [
            sorted(team.ada, team.grace, team.linus, team.mary),
          ]);
          const marySees = yield* detailsOf(team, team.mary, doc.id);
          assert.strictEqual(marySees.role, "comment");
          assert.deepStrictEqual(marySees.sharedChannelIds, [freight.id]);
          // Ada is in the channel too; Grace's own entry is higher than it.
          assert.strictEqual((yield* detailsOf(team, team.ada, doc.id)).role, "comment");
          assert.strictEqual((yield* detailsOf(team, team.grace, doc.id)).role, "edit");

          // Removing the channel tells whoever lost the doc, too.
          yield* unshared(team, team.linus, doc.id, channel(freight.id));
          assert.deepStrictEqual(docsTold(team), [
            sorted(team.ada, team.grace, team.linus, team.mary),
          ]);
          yield* expectJson(
            yield* get(team, team.mary, docPath(team.workspaceId, doc.id)),
            404,
            DocNotFound,
          );

          const privateAgain = yield* unshared(team, team.linus, doc.id, user(team.grace));
          assert.isFalse(privateAgain.isShared);
          assert.deepStrictEqual(privateAgain.entries, []);
          assert.strictEqual(privateAgain.folderId, folder.id);
          assert.deepStrictEqual(docsTold(team), [sorted(team.grace, team.linus)]);
          yield* expectJson(
            yield* get(team, team.grace, docPath(team.workspaceId, doc.id)),
            404,
            DocNotFound,
          );
          // An entry that is not there changes nothing, and tells only the owner.
          yield* unshared(team, team.linus, doc.id, user(team.grace));
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse a role that may not rename, move or share the doc",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Fernhill budget" });
          const folder = yield* createFolder(team, team.linus, "Fernhill");
          yield* shared(team, team.linus, doc.id, user(team.grace), "view");
          yield* shared(team, team.linus, doc.id, user(team.ada), "comment");
          team.recordedRooms.told.splice(0);

          const rename = (session: TestSession) =>
            send(team, session, "PATCH", docPath(team.workspaceId, doc.id), { title: "Mine" });
          const move = (session: TestSession) =>
            send(team, session, "PUT", docFolderPlacePath(team.workspaceId, doc.id), {
              folderId: null,
            });
          const unshare = (session: TestSession) =>
            send(team, session, "POST", docUnsharePath(team.workspaceId, doc.id), {
              target: user(team.ada),
            });
          for (const session of [team.grace, team.ada]) {
            yield* expectJson(yield* rename(session), 403, DocActionNotAllowed);
            yield* expectJson(yield* move(session), 403, DocActionNotAllowed);
            yield* expectJson(
              yield* share(team, session, doc.id, user(team.linus), "edit"),
              403,
              DocActionNotAllowed,
            );
            yield* expectJson(yield* unshare(session), 403, DocActionNotAllowed);
          }

          // An editor renames, but only the owner moves it or changes who has it.
          yield* shared(team, team.linus, doc.id, user(team.grace), "edit");
          team.recordedRooms.told.splice(0);
          yield* expectJson(yield* rename(team.grace), 200, Doc);
          yield* expectJson(yield* move(team.grace), 403, DocActionNotAllowed);
          yield* expectJson(
            yield* send(team, team.grace, "PUT", docFolderPlacePath(team.workspaceId, doc.id), {
              folderId: folder.id,
            }),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(
            yield* share(team, team.grace, doc.id, user(team.ada), "edit"),
            403,
            DocActionNotAllowed,
          );
          yield* expectJson(yield* unshare(team.grace), 403, DocActionNotAllowed);
          assert.deepStrictEqual(docsTold(team), [sorted(team.ada, team.grace, team.linus)]);
        }),
      ),
    timeout,
  );

  it.live(
    "delete a doc for its owner, and a Shared doc for an admin, but nobody else",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          // The owner deletes their own Private doc.
          const own = yield* createDoc(team, team.linus, { title: "Scratch" });
          team.recordedRooms.told.splice(0);
          const deleted = yield* expectJson(
            yield* remove(team, team.linus, docPath(team.workspaceId, own.id)),
            200,
            DocDeleted,
          );
          assert.strictEqual(deleted.id, own.id);
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);
          yield* expectJson(
            yield* get(team, team.linus, docPath(team.workspaceId, own.id)),
            404,
            DocNotFound,
          );

          // A Private doc of someone else does not exist for owners and admins.
          const hidden = yield* createDoc(team, team.linus, { title: "Fernhill diary" });
          for (const session of [team.grace, team.ada]) {
            yield* expectJson(
              yield* remove(team, session, docPath(team.workspaceId, hidden.id)),
              404,
              DocNotFound,
            );
          }

          // An admin deletes a Shared doc they were never on, and everyone hears.
          const sharedDoc = yield* createDoc(team, team.linus, { title: "Kestrel Freight rota" });
          yield* shared(team, team.linus, sharedDoc.id, user(team.ada), "view");
          team.recordedRooms.told.splice(0);
          yield* expectJson(
            yield* remove(team, team.grace, docPath(team.workspaceId, sharedDoc.id)),
            200,
            DocDeleted,
          );
          assert.deepStrictEqual(docsTold(team), [sorted(team.ada, team.grace, team.linus)]);

          // An editor who neither owns it nor runs the workspace may not.
          const gracesDoc = yield* createDoc(team, team.grace, { title: "Fernhill hiring" });
          yield* shared(team, team.grace, gracesDoc.id, user(team.linus), "edit");
          team.recordedRooms.told.splice(0);
          yield* expectJson(
            yield* remove(team, team.linus, docPath(team.workspaceId, gracesDoc.id)),
            403,
            WorkspaceActionNotAllowed,
          );
          // Without the JSON content type, nothing is deleted.
          yield* expectJson(
            yield* team.fetch(docPath(team.workspaceId, gracesDoc.id), {
              method: "DELETE",
              headers: bearer(team.grace.token),
            }),
            400,
            InvalidWorkspaceRequest,
          );
          yield* detailsOf(team, team.grace, gracesDoc.id);
          assert.deepStrictEqual(docsTold(team), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answer the same 404 for a Private doc of someone else, whatever the body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Fernhill diary" });
          team.recordedRooms.told.splice(0);
          const path = docPath(team.workspaceId, doc.id);
          const missing = docPath(team.workspaceId, "00000000-0000-4000-8000-00000000d0c5");
          const notUuid = docPath(team.workspaceId, "not-a-doc");
          const answers: Array<string> = [];
          for (const session of [team.ada, team.grace, team.mary]) {
            for (const answer of [
              yield* get(team, session, path),
              yield* get(team, session, missing),
              yield* get(team, session, notUuid),
              yield* team.fetch(path, {
                method: "PATCH",
                headers: jsonHeaders(session.token),
                body: "not json",
              }),
              yield* send(team, session, "PUT", docFolderPlacePath(team.workspaceId, doc.id), {
                wrong: true,
              }),
              yield* send(team, session, "POST", docSharePath(team.workspaceId, doc.id), {}),
              yield* share(team, session, doc.id, user(session), "edit"),
              yield* send(team, session, "POST", docUnsharePath(team.workspaceId, doc.id), {
                target: user(session),
              }),
            ]) {
              assert.strictEqual(answer.status, 404);
              assert.strictEqual(answer.headers.get("cache-control"), "no-store");
              answers.push(yield* bodyText(answer));
            }
          }
          assert.strictEqual(new Set(answers).size, 1);
          assert.strictEqual(
            answers[0],
            yield* bodyText(
              yield* get(team, team.ada, docPath(team.workspaceId, "not-a-doc-either")),
            ),
          );
          yield* expectJson(yield* get(team, team.ada, path), 404, DocNotFound);
          assert.deepStrictEqual(team.recordedRooms.told, []);
        }),
      ),
    timeout,
  );

  it.live(
    "refuse people outside the workspace, and docs of another workspace",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const doc = yield* createDoc(team, team.linus, { title: "Fernhill plan" });
          yield* expectJson(
            yield* team.fetch(workspaceDocsPath(team.workspaceId)),
            401,
            NotSignedIn,
          );
          yield* expectJson(yield* team.fetch(docPath(team.workspaceId, doc.id)), 401, NotSignedIn);
          for (const answer of [
            yield* get(team, team.eve, workspaceDocsPath(team.workspaceId)),
            yield* get(team, team.eve, docPath(team.workspaceId, doc.id)),
            yield* send(team, team.eve, "POST", workspaceDocsPath(team.workspaceId), {}),
            yield* send(team, team.eve, "POST", workspaceDocFoldersPath(team.workspaceId), {
              name: "Kestrel",
            }),
            yield* remove(team, team.eve, docPath(team.workspaceId, doc.id)),
          ]) {
            yield* expectJson(answer, 404, WorkspaceNotFound);
          }

          // Eve's own workspace, with a doc of hers.
          const kestrel = yield* expectJson(
            yield* send(team, team.eve, "POST", workspacesPath, { name: "Kestrel Freight" }),
            200,
            Workspace,
          );
          const evesDoc = yield* expectJson(
            yield* send(team, team.eve, "POST", workspaceDocsPath(kestrel.id), {
              title: "Kestrel Freight manifest",
            }),
            200,
            Doc,
          );
          // Each doc is not found through the other workspace.
          yield* expectJson(
            yield* get(team, team.linus, docPath(team.workspaceId, evesDoc.id)),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* get(team, team.eve, docPath(kestrel.id, doc.id)),
            404,
            DocNotFound,
          );
          yield* expectJson(
            yield* remove(team, team.eve, docPath(kestrel.id, doc.id)),
            404,
            DocNotFound,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "share with a guest only through a shared channel, and never with a conversation or a hidden channel",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const marysDoc = yield* createDoc(team, team.mary, { title: "Fernhill questions" });
          const linusDoc = yield* createDoc(team, team.linus, { title: "Fernhill answers" });
          yield* expectJson(
            yield* share(team, team.mary, marysDoc.id, user(team.linus), "view"),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* share(team, team.linus, linusDoc.id, user(team.mary), "view"),
            400,
            InvalidWorkspaceRequest,
          );

          const freight = yield* createChannel(team, team.ada, "kestrel-freight", "private");
          yield* addToChannel(team, team.ada, freight.id, team.linus.user.id);
          yield* addToChannel(team, team.ada, freight.id, team.mary.user.id);
          yield* shared(team, team.mary, marysDoc.id, user(team.linus), "comment");
          yield* shared(team, team.linus, linusDoc.id, user(team.mary), "view");
          assert.strictEqual((yield* detailsOf(team, team.linus, marysDoc.id)).role, "comment");
          assert.strictEqual((yield* detailsOf(team, team.mary, linusDoc.id)).role, "view");

          // Never yourself, someone outside the workspace, or a body of the wrong shape.
          yield* expectJson(
            yield* share(team, team.linus, linusDoc.id, user(team.linus), "view"),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* share(team, team.linus, linusDoc.id, user(team.eve), "view"),
            400,
            InvalidWorkspaceRequest,
          );
          yield* expectJson(
            yield* send(team, team.linus, "POST", docSharePath(team.workspaceId, linusDoc.id), {
              target: user(team.grace),
              role: "owner",
            }),
            400,
            InvalidWorkspaceRequest,
          );

          // A conversation, a private channel Linus is not in, and an id
          // that names no channel are all the same refusal.
          const opened = yield* expectJson(
            yield* send(team, team.linus, "POST", conversationsPath(team.workspaceId), {
              userIds: [team.grace.user.id],
            }),
            200,
            OpenedConversation,
          );
          const hiddenChannel = yield* createChannel(team, team.ada, "fernhill-board", "private");
          for (const channelId of [opened.conversation.id, hiddenChannel.id, "not-a-channel"]) {
            yield* expectJson(
              yield* share(team, team.linus, linusDoc.id, channel(channelId), "view"),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // A channel Linus is in is fine.
          const withFreight = yield* shared(
            team,
            team.linus,
            linusDoc.id,
            channel(freight.id),
            "edit",
          );
          assert.deepStrictEqual(withFreight.sharedChannelIds, [freight.id]);
        }),
      ),
    timeout,
  );
});

describe("the doc folder routes", () => {
  it.live(
    "create, rename and delete a person's own folders, keeping their docs",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const folder = yield* createFolder(team, team.linus, "Fernhill");
          const inside = yield* createDoc(team, team.linus, {
            title: "Fernhill notes",
            folderId: folder.id,
          });
          const alsoInside = yield* createDoc(team, team.linus, {
            title: "Fernhill minutes",
            folderId: folder.id,
          });
          team.recordedRooms.told.splice(0);

          for (const name of ["", "   ", "a".repeat(101)]) {
            yield* expectJson(
              yield* send(team, team.linus, "POST", workspaceDocFoldersPath(team.workspaceId), {
                name,
              }),
              400,
              InvalidWorkspaceRequest,
            );
          }

          const renamed = yield* expectJson(
            yield* send(team, team.linus, "PATCH", docFolderPath(team.workspaceId, folder.id), {
              name: "Kestrel Freight",
            }),
            200,
            DocFolder,
          );
          assert.strictEqual(renamed.name, "Kestrel Freight");
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);

          // Someone else's folder does not exist, for owners and admins too.
          for (const session of [team.grace, team.ada]) {
            yield* expectJson(
              yield* send(team, session, "PATCH", docFolderPath(team.workspaceId, folder.id), {
                name: "Theirs",
              }),
              404,
              DocFolderNotFound,
            );
            yield* expectJson(
              yield* remove(team, session, docFolderPath(team.workspaceId, folder.id)),
              404,
              DocFolderNotFound,
            );
            const theirs = yield* createDoc(team, session, { title: "Theirs" });
            yield* expectJson(
              yield* send(team, session, "PUT", docFolderPlacePath(team.workspaceId, theirs.id), {
                folderId: folder.id,
              }),
              404,
              DocFolderNotFound,
            );
            yield* expectJson(
              yield* send(team, session, "POST", workspaceDocsPath(team.workspaceId), {
                folderId: folder.id,
              }),
              404,
              DocFolderNotFound,
            );
            assert.deepStrictEqual((yield* listOf(team, session)).folders, []);
          }
          yield* expectJson(
            yield* remove(team, team.linus, docFolderPath(team.workspaceId, "not-a-folder")),
            404,
            DocFolderNotFound,
          );
          team.recordedRooms.told.splice(0);

          // An uppercase id in the path still answers the lowercase id the list holds.
          const deleted = yield* expectJson(
            yield* remove(
              team,
              team.linus,
              docFolderPath(team.workspaceId, folder.id.toUpperCase()),
            ),
            200,
            DocFolderDeleted,
          );
          assert.strictEqual(deleted.id, folder.id);
          assert.deepStrictEqual(deleted.movedDocIds, [inside.id, alsoInside.id].toSorted());
          assert.deepStrictEqual(docsTold(team), [sorted(team.linus)]);
          const list = yield* listOf(team, team.linus);
          assert.deepStrictEqual(list.folders, []);
          assert.deepStrictEqual(
            list.docs.map((doc) => doc.id).toSorted(),
            [inside.id, alsoInside.id].toSorted(),
          );
          for (const doc of list.docs) {
            assert.strictEqual(doc.folderId, null);
          }
        }),
      ),
    timeout,
  );
});
