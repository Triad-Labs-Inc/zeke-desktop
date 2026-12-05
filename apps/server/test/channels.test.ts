import { assert, describe, it } from "@effect/vitest";
import {
  DocumentAnswer,
  Channel,
  ChannelList,
  PublicChannelList,
  ChannelMemberList,
  channelMemberPath,
  channelDocumentsPath,
  channelMembersPath,
  ChannelNameTaken,
  ChannelNotFound,
  channelPath,
  InvalidWorkspaceRequest,
  joinChannelPath,
  leaveChannelPath,
  MemberNotFound,
  NotSignedIn,
  publicChannelsPath,
  SignInUnavailable,
  Workspace,
  WorkspaceActionNotAllowed,
  workspaceChannelsPath,
  workspaceMemberPath,
  WorkspaceNotFound,
  workspacesPath,
  WorkspacesUnavailable,
} from "@zeke/shared";
import { Effect } from "effect";
import { Auth } from "../src/Auth.ts";
import {
  fakeSignedInAuth,
  makeSignInServer,
  makeTestFetch,
  type TestSession,
} from "./testBetterAuth.ts";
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
 * The channel routes against the real local Postgres, with real Better Auth
 * sessions (see `testRoutes.ts`). The team: Ada owns it, Grace is an admin,
 * Linus a member, Mary a guest, and Eve is outside it.
 */

/** A request to every route that names one channel, with valid bodies. */
const everyChannelRoute = (
  workspaceId: string,
  channelId: string,
  targetUserId: string,
  headers: Record<string, string>,
): ReadonlyArray<readonly [string, RequestInit]> => {
  const withJson = { ...headers, "content-type": "application/json" };
  return [
    [
      channelPath(workspaceId, channelId),
      { method: "PATCH", headers: withJson, body: JSON.stringify({ name: "renamed" }) },
    ],
    [joinChannelPath(workspaceId, channelId), { method: "POST", headers: withJson }],
    [leaveChannelPath(workspaceId, channelId), { method: "POST", headers: withJson }],
    [channelMembersPath(workspaceId, channelId), { headers }],
    [
      channelMembersPath(workspaceId, channelId),
      { method: "POST", headers: withJson, body: JSON.stringify({ userId: targetUserId }) },
    ],
    [
      channelMemberPath(workspaceId, channelId, targetUserId),
      { method: "DELETE", headers: withJson },
    ],
  ];
};

/** A request to every channel route, the ones that name no channel included. */
const everyRoute = (
  workspaceId: string,
  channelId: string,
  targetUserId: string,
  headers: Record<string, string>,
): ReadonlyArray<readonly [string, RequestInit]> => [
  [workspaceChannelsPath(workspaceId), { headers }],
  [
    workspaceChannelsPath(workspaceId),
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "new-channel", visibility: "public" }),
    },
  ],
  [publicChannelsPath(workspaceId), { headers }],
  ...everyChannelRoute(workspaceId, channelId, targetUserId, headers),
];

/** `POST /api/workspaces/<team>/channels` as `session`, answering the new channel. */
const createChannel = (
  team: Team,
  session: TestSession,
  name: string,
  visibility: "public" | "private",
) =>
  Effect.gen(function* () {
    const response = yield* team.fetch(
      workspaceChannelsPath(team.workspaceId),
      jsonRequest("POST", session.token, { name, visibility }),
    );
    return yield* expectJson(response, 200, Channel);
  });

/** The names in a channel list answer. */
const channelNames = (response: Response) =>
  Effect.map(expectJson(response, 200, ChannelList), (list) =>
    list.channels.map((channel) => channel.name),
  );

/** The names in a channel member list answer. */
const memberNames = (response: Response) =>
  Effect.map(expectJson(response, 200, ChannelMemberList), (list) =>
    list.members.map((member) => member.name),
  );

describe("the channel routes", () => {
  it.live(
    "shares channel docs, rejects stale saves and keeps earlier versions",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const channel = yield* createChannel(team, team.linus, "docs", "public");
          const path = channelDocumentsPath(team.workspaceId, channel.id);
          const send = (session: TestSession, request: unknown) =>
            team.fetch(path, jsonRequest("POST", session.token, request));
          const call = (request: unknown) =>
            send(team.linus, request).pipe(
              Effect.flatMap((response) => expectJson(response, 200, DocumentAnswer)),
            );
          const documentId = crypto.randomUUID();
          const save = { kind: "Save", documentId, base: null, title: "Launch", body: "First" };
          yield* expectJson(yield* send(team.grace, save), 403, WorkspaceActionNotAllowed);
          yield* expectJson(yield* send(team.mary, { kind: "List" }), 404, ChannelNotFound);
          yield* expectJson(
            yield* send(team.linus, { ...save, title: " " }),
            400,
            InvalidWorkspaceRequest,
          );
          assert.strictEqual((yield* call(save)).kind, "Document");
          const retry = yield* call(save);
          assert.isTrue(retry.kind === "Document" && retry.version === 1);
          const edits = yield* Effect.forEach(
            ["One", "Two"],
            (body) => call({ ...save, base: 1, body }),
            { concurrency: 2 },
          );
          assert.deepStrictEqual(edits.map((edit) => edit.kind).toSorted(), [
            "Conflict",
            "Document",
          ]);
          const original = yield* call({ kind: "Read", documentId, version: 1 });
          assert.isTrue(
            original.kind === "Document" && original.body === "First" && original.latest === 2,
          );
          const restored = yield* call({ ...save, base: 2 });
          assert.isTrue(restored.kind === "Document" && restored.version === 3);
          const list = yield* call({ kind: "List" });
          assert.isTrue(
            list.kind === "Documents" && list.items.length === 1 && list.items[0]?.version === 3,
          );
        }),
      ),
    timeout,
  );
  it.live(
    "create, list, browse, join, rename, add, remove and leave",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const general = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
            headers: bearer(team.linus.token),
          });
          assert.deepStrictEqual(yield* channelNames(general), ["general"]);

          const design = yield* createChannel(team, team.linus, "design", "public");
          assert.deepStrictEqual(
            { ...design, id: "" },
            {
              _tag: "Channel",
              id: "",
              name: "design",
              visibility: "public",
              isGeneral: false,
              isInChannel: true,
              isCreator: true,
              memberCount: 1,
              slack: null,
              messageRetention: { own: null, keep: "forever" },
            },
          );

          const browsed = yield* team.fetch(publicChannelsPath(team.workspaceId), {
            headers: bearer(team.grace.token),
          });
          const browsedList = yield* expectJson(browsed, 200, PublicChannelList);
          assert.deepStrictEqual(
            browsedList.channels.map((channel) => [channel.name, channel.isInChannel]),
            [
              ["general", true],
              ["design", false],
            ],
          );

          const joined = yield* team.fetch(joinChannelPath(team.workspaceId, design.id), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
          assert.deepStrictEqual(yield* channelNames(joined), ["general", "design"]);

          const renamed = yield* team.fetch(
            channelPath(team.workspaceId, design.id),
            jsonRequest("PATCH", team.linus.token, { name: "design-team" }),
          );
          assert.strictEqual((yield* expectJson(renamed, 200, Channel)).name, "design-team");

          const added = yield* team.fetch(
            channelMembersPath(team.workspaceId, design.id),
            jsonRequest("POST", team.grace.token, { userId: team.mary.user.id }),
          );
          assert.deepStrictEqual(yield* memberNames(added), ["Linus", "Grace", "Mary"]);
          const marys = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
            headers: bearer(team.mary.token),
          });
          assert.deepStrictEqual(yield* channelNames(marys), ["design-team"]);

          const listed = yield* team.fetch(channelMembersPath(team.workspaceId, design.id), {
            headers: bearer(team.ada.token),
          });
          const listedMembers = yield* expectJson(listed, 200, ChannelMemberList);
          assert.deepStrictEqual(
            listedMembers.members.map((member) => [member.userId, member.role]),
            [
              [team.linus.user.id, "member"],
              [team.grace.user.id, "admin"],
              [team.mary.user.id, "guest"],
            ],
          );

          const removed = yield* team.fetch(
            channelMemberPath(team.workspaceId, design.id, team.mary.user.id),
            { method: "DELETE", headers: jsonHeaders(team.linus.token) },
          );
          assert.deepStrictEqual(yield* memberNames(removed), ["Linus", "Grace"]);
          const again = yield* team.fetch(
            channelMemberPath(team.workspaceId, design.id, team.mary.user.id),
            { method: "DELETE", headers: jsonHeaders(team.linus.token) },
          );
          yield* expectJson(again, 404, MemberNotFound);
          const outsider = yield* team.fetch(
            channelMembersPath(team.workspaceId, design.id),
            jsonRequest("POST", team.grace.token, { userId: team.eve.user.id }),
          );
          yield* expectJson(outsider, 404, MemberNotFound);

          const left = yield* team.fetch(leaveChannelPath(team.workspaceId, design.id), {
            method: "POST",
            headers: jsonHeaders(team.grace.token),
          });
          assert.deepStrictEqual(yield* channelNames(left), ["general"]);
        }),
      ),
    timeout,
  );

  it.live(
    "keep guests to the channels they were added to, and general to everyone",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const news = yield* createChannel(team, team.linus, "news", "public");
          const generalId = (yield* expectJson(
            yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            ChannelList,
          )).channels[0]?.id;
          assert.isDefined(generalId);

          // A guest creates nothing, browses nothing, and sees no channel she is not in.
          yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(team.workspaceId),
              jsonRequest("POST", team.mary.token, { name: "mine", visibility: "public" }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );
          yield* expectJson(
            yield* team.fetch(publicChannelsPath(team.workspaceId), {
              headers: bearer(team.mary.token),
            }),
            403,
            WorkspaceActionNotAllowed,
          );
          for (const channelId of [news.id, generalId ?? ""]) {
            yield* expectJson(
              yield* team.fetch(joinChannelPath(team.workspaceId, channelId), {
                method: "POST",
                headers: jsonHeaders(team.mary.token),
              }),
              404,
              ChannelNotFound,
            );
          }
          // A member adds no guest; an owner or admin in the channel does.
          yield* expectJson(
            yield* team.fetch(
              channelMembersPath(team.workspaceId, news.id),
              jsonRequest("POST", team.linus.token, { userId: team.mary.user.id }),
            ),
            403,
            WorkspaceActionNotAllowed,
          );

          // Nobody leaves or renames general.
          for (const session of [team.ada, team.linus]) {
            yield* expectJson(
              yield* team.fetch(leaveChannelPath(team.workspaceId, generalId ?? ""), {
                method: "POST",
                headers: jsonHeaders(session.token),
              }),
              403,
              WorkspaceActionNotAllowed,
            );
            yield* expectJson(
              yield* team.fetch(
                channelPath(team.workspaceId, generalId ?? ""),
                jsonRequest("PATCH", session.token, { name: "everyone" }),
              ),
              403,
              WorkspaceActionNotAllowed,
            );
          }

          // A member removed from the workspace loses it, channels and all.
          yield* team.fetch(workspaceMemberPath(team.workspaceId, team.linus.user.id), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          yield* expectJson(
            yield* team.fetch(channelMembersPath(team.workspaceId, news.id), {
              headers: bearer(team.linus.token),
            }),
            404,
            WorkspaceNotFound,
          );
          const newsMembers = yield* team.fetch(channelMembersPath(team.workspaceId, news.id), {
            headers: bearer(team.ada.token),
          });
          assert.deepStrictEqual(yield* memberNames(newsMembers), []);
        }),
      ),
    timeout,
  );

  it.live(
    "answer 409 for a name in use and 400 for a name of the wrong shape",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          yield* createChannel(team, team.linus, "secret", "private");
          const design = yield* createChannel(team, team.linus, "design", "public");
          for (const name of ["secret", "general"]) {
            yield* expectJson(
              yield* team.fetch(
                workspaceChannelsPath(team.workspaceId),
                jsonRequest("POST", team.ada.token, { name, visibility: "public" }),
              ),
              409,
              ChannelNameTaken,
            );
          }
          yield* expectJson(
            yield* team.fetch(
              channelPath(team.workspaceId, design.id),
              jsonRequest("PATCH", team.linus.token, { name: "secret" }),
            ),
            409,
            ChannelNameTaken,
          );

          for (const name of ["Design", "design team", "", "x".repeat(81), "-design", 42]) {
            yield* expectJson(
              yield* team.fetch(
                workspaceChannelsPath(team.workspaceId),
                jsonRequest("POST", team.linus.token, { name, visibility: "public" }),
              ),
              400,
              InvalidWorkspaceRequest,
            );
            yield* expectJson(
              yield* team.fetch(
                channelPath(team.workspaceId, design.id),
                jsonRequest("PATCH", team.linus.token, { name }),
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }
          for (const body of [{ name: "ok" }, { name: "ok", visibility: "secret" }]) {
            yield* expectJson(
              yield* team.fetch(
                workspaceChannelsPath(team.workspaceId),
                jsonRequest("POST", team.linus.token, body),
              ),
              400,
              InvalidWorkspaceRequest,
            );
          }
          // The longest name is fine.
          yield* createChannel(team, team.linus, "x".repeat(80), "public");
        }),
      ),
    timeout,
  );
});

describe("the order of the checks", () => {
  it.live(
    "answers a non-member 404 WorkspaceNotFound on every channel route, whatever the body",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const design = yield* createChannel(team, team.linus, "design", "public");
          const first = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
            headers: bearer(team.eve.token),
          });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, WorkspaceNotFound);

          for (const [path, init] of everyRoute(
            team.workspaceId,
            design.id,
            team.linus.user.id,
            bearer(team.eve.token),
          )) {
            const response = yield* team.fetch(path, init);
            assert.strictEqual(response.status, 404, `${init.method ?? "GET"} ${path}`);
            assert.strictEqual(yield* bodyText(response), notFoundBody, path);
          }
          const invalid = yield* team.fetch(
            channelPath(team.workspaceId, design.id),
            jsonRequest("PATCH", team.eve.token, { name: "NOT VALID" }),
          );
          assert.strictEqual(yield* bodyText(invalid), notFoundBody);
        }),
      ),
    timeout,
  );

  it.live(
    "answers a channel the person cannot see with one 404, before the body, owners and admins included",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const secret = yield* createChannel(team, team.linus, "secret", "private");
          const news = yield* createChannel(team, team.linus, "news", "public");
          const elsewhere = yield* team.fetch(
            workspacesPath,
            jsonRequest("POST", team.eve.token, { name: "Eve's" }),
          );
          const evesWorkspace = yield* expectJson(elsewhere, 200, Workspace);
          const evesChannel = yield* expectJson(
            yield* team.fetch(
              workspaceChannelsPath(evesWorkspace.id),
              jsonRequest("POST", team.eve.token, { name: "eves", visibility: "public" }),
            ),
            200,
            Channel,
          );

          const first = yield* team.fetch(channelMembersPath(team.workspaceId, secret.id), {
            headers: bearer(team.ada.token),
          });
          const notFoundBody = yield* bodyText(first.clone());
          yield* expectJson(first, 404, ChannelNotFound);

          const invisible: ReadonlyArray<readonly [TestSession, string]> = [
            [team.ada, secret.id],
            [team.grace, secret.id],
            [team.mary, secret.id],
            [team.mary, news.id],
            [team.ada, crypto.randomUUID()],
            [team.ada, "not-a-uuid"],
            [team.ada, evesChannel.id],
          ];
          for (const [session, channelId] of invisible) {
            for (const [path, init] of everyChannelRoute(
              team.workspaceId,
              channelId,
              team.linus.user.id,
              bearer(session.token),
            )) {
              const response = yield* team.fetch(path, init);
              assert.strictEqual(response.status, 404, `${init.method ?? "GET"} ${path}`);
              assert.strictEqual(yield* bodyText(response), notFoundBody, path);
            }
            // The channel check comes before the body.
            const invalid = yield* team.fetch(
              channelPath(team.workspaceId, channelId),
              jsonRequest("PATCH", session.token, { nonsense: true }),
            );
            assert.strictEqual(yield* bodyText(invalid), notFoundBody);
          }
        }),
      ),
    timeout,
  );
});

describe("the changing channel routes", () => {
  it.live(
    "need the JSON content type, with a bearer token or a cookie",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const design = yield* createChannel(team, team.linus, "design", "public");
          for (const headers of [bearer(team.linus.token), { cookie: team.linus.cookie }]) {
            const formHeaders = { ...headers, "content-type": "application/x-www-form-urlencoded" };
            const refusedRoutes: ReadonlyArray<readonly [string, RequestInit]> = [
              [
                workspaceChannelsPath(team.workspaceId),
                { method: "POST", headers: formHeaders, body: "name=x&visibility=public" },
              ],
              [
                channelPath(team.workspaceId, design.id),
                { method: "PATCH", headers: formHeaders, body: "name=x" },
              ],
              [
                joinChannelPath(team.workspaceId, design.id),
                { method: "POST", headers: formHeaders, body: "" },
              ],
              [
                leaveChannelPath(team.workspaceId, design.id),
                { method: "POST", headers: formHeaders, body: "" },
              ],
              [
                channelMembersPath(team.workspaceId, design.id),
                { method: "POST", headers: formHeaders, body: "userId=x" },
              ],
              [
                channelMemberPath(team.workspaceId, design.id, team.grace.user.id),
                { method: "DELETE", headers },
              ],
            ];
            for (const [path, init] of refusedRoutes) {
              const response = yield* team.fetch(path, init);
              yield* expectJson(response, 400, InvalidWorkspaceRequest);
            }
          }
          // Nothing changed.
          const channels = yield* team.fetch(workspaceChannelsPath(team.workspaceId), {
            headers: bearer(team.linus.token),
          });
          assert.deepStrictEqual(yield* channelNames(channels), ["general", "design"]);
        }),
      ),
    timeout,
  );
});

describe("the channel routes on a server without a database", () => {
  it.effect("answer 503: SignInUnavailable first, then WorkspacesUnavailable", () =>
    Effect.gen(function* () {
      const routes = everyRoute(crypto.randomUUID(), crypto.randomUUID(), "user-2", {});
      for (const [path, init] of routes) {
        const response = yield* makeTestFetch(Auth.unavailable)(path, init);
        yield* expectJson(response, 503, SignInUnavailable);
        const signedIn = yield* makeTestFetch(fakeSignedInAuth)(path, init);
        yield* expectJson(signedIn, 503, WorkspacesUnavailable);
      }
    }),
  );

  it.live(
    "answer 401 without credentials",
    () =>
      Effect.gen(function* () {
        const { fetch } = yield* makeSignInServer;
        const routes = everyRoute(crypto.randomUUID(), crypto.randomUUID(), "user-2", {});
        for (const [path, init] of routes) {
          yield* expectJson(yield* fetch(path, init), 401, NotSignedIn);
        }
      }),
    timeout,
  );
});

describe("paths and methods the channel routes do not serve", () => {
  it.effect("answer 404, signed in or not", () =>
    Effect.gen(function* () {
      const id = crypto.randomUUID();
      const channelId = crypto.randomUUID();
      const unserved: ReadonlyArray<readonly [string, string]> = [
        ["DELETE", workspaceChannelsPath(id)],
        ["PATCH", workspaceChannelsPath(id)],
        ["POST", publicChannelsPath(id)],
        ["GET", `${publicChannelsPath(id)}/${channelId}`],
        ["GET", channelPath(id, channelId)],
        ["DELETE", channelPath(id, channelId)],
        ["POST", channelPath(id, channelId)],
        ["GET", joinChannelPath(id, channelId)],
        ["POST", `${joinChannelPath(id, channelId)}/now`],
        ["GET", leaveChannelPath(id, channelId)],
        ["DELETE", channelMembersPath(id, channelId)],
        ["GET", channelMemberPath(id, channelId, "user-2")],
        ["POST", channelMemberPath(id, channelId, "user-2")],
        ["DELETE", `${channelMemberPath(id, channelId, "user-2")}/extra`],
        ["GET", `${channelPath(id, channelId)}/other`],
        ["GET", `${workspaceChannelsPath(id)}/`],
        ["GET", `${workspaceChannelsPath(id)}//members`],
      ];
      for (const auth of [fakeSignedInAuth, Auth.unavailable]) {
        const fetch = makeTestFetch(auth);
        for (const [method, path] of unserved) {
          const response = yield* fetch(path, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          assert.strictEqual(response.status, 404, `${method} ${path}`);
        }
      }
    }),
  );
});
