import {
  Channel,
  ChannelMemberList,
  channelMembersPath,
  Doc,
  DocDetails,
  DocFolder,
  DocList,
  docPath,
  type DocShareTarget,
  docSharePath,
  docUnsharePath,
  workspaceChannelsPath,
  workspaceDocFoldersPath,
  workspaceDocsPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, jsonRequest, type Team } from "./testRoutes.ts";

/** Requests the doc route tests (`docRoutes.test.ts`, `docLiveRoutes.test.ts`) share. */

export const send = (
  team: Team,
  session: TestSession,
  method: string,
  path: string,
  body?: unknown,
) => team.fetch(path, jsonRequest(method, session.token, body));

export const get = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { headers: bearer(session.token) });

export const remove = (team: Team, session: TestSession, path: string) =>
  team.fetch(path, { method: "DELETE", headers: jsonHeaders(session.token) });

export const createDoc = (team: Team, session: TestSession, body: unknown = {}) =>
  Effect.flatMap(send(team, session, "POST", workspaceDocsPath(team.workspaceId), body), (answer) =>
    expectJson(answer, 200, Doc),
  );

export const createFolder = (team: Team, session: TestSession, name: string) =>
  Effect.flatMap(
    send(team, session, "POST", workspaceDocFoldersPath(team.workspaceId), { name }),
    (answer) => expectJson(answer, 200, DocFolder),
  );

export const listOf = (team: Team, session: TestSession) =>
  Effect.flatMap(get(team, session, workspaceDocsPath(team.workspaceId)), (answer) =>
    expectJson(answer, 200, DocList),
  );

export const detailsOf = (team: Team, session: TestSession, docId: string) =>
  Effect.flatMap(get(team, session, docPath(team.workspaceId, docId)), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

export const share = (
  team: Team,
  session: TestSession,
  docId: string,
  target: DocShareTarget,
  role: "view" | "comment" | "edit",
) => send(team, session, "POST", docSharePath(team.workspaceId, docId), { target, role });

export const shared = (
  team: Team,
  session: TestSession,
  docId: string,
  target: DocShareTarget,
  role: "view" | "comment" | "edit",
) =>
  Effect.flatMap(share(team, session, docId, target, role), (answer) =>
    expectJson(answer, 200, DocDetails),
  );

export const unshared = (team: Team, session: TestSession, docId: string, target: DocShareTarget) =>
  Effect.flatMap(
    send(team, session, "POST", docUnsharePath(team.workspaceId, docId), { target }),
    (answer) => expectJson(answer, 200, DocDetails),
  );

export const user = (session: TestSession): DocShareTarget => ({
  kind: "user",
  userId: session.user.id,
});

export const channel = (channelId: string): DocShareTarget => ({ kind: "channel", channelId });

export const createChannel = (team: Team, session: TestSession, name: string, visibility: string) =>
  Effect.flatMap(
    send(team, session, "POST", workspaceChannelsPath(team.workspaceId), { name, visibility }),
    (answer) => expectJson(answer, 200, Channel),
  );

export const addToChannel = (team: Team, session: TestSession, channelId: string, userId: string) =>
  Effect.flatMap(
    send(team, session, "POST", channelMembersPath(team.workspaceId, channelId), { userId }),
    (answer) => expectJson(answer, 200, ChannelMemberList),
  );
