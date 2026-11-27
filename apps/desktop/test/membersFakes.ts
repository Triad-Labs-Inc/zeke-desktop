import {
  canChangeMemberRole,
  canCreateInvite,
  canLeaveWorkspace,
  canManageInvites,
  canRemoveMember,
  canSetGuestAccessEnd,
  ChangeMemberRequest,
  CreateInviteRequest,
  type GrantableRole,
  InviteCodeRequest,
  isSingleUseInvite,
  type JoinView,
  type MembersView,
} from "@zeke/shared";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { Join, JoinListener } from "../src/main/members/Join.ts";
import { Clipboard, CopyFailed, Members, MembersListener } from "../src/main/members/Members.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import {
  type FakeServer,
  type FakeWorkspace,
  isActiveMember,
  requestUrl,
  scheme,
  serverAddress,
  settle,
  type TestUser,
  type TestWorld,
} from "./accountsFakes.ts";
import { workspacesLayer, type WorkspacesWorld } from "./workspacesFakes.ts";

/**
 * The member and invite routes on the fake server (`accountsFakes.ts`), with
 * the real server's rules from `workspacePermissions.ts`, and stand-ins for
 * the members' and join's window and the clipboard.
 */

/** An invite link on the fake server. */
export interface FakeInvite {
  readonly id: string;
  readonly workspaceId: string;
  readonly code: string;
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: string | null;
  readonly createdBy: TestUser;
  revoked: boolean;
  used: boolean;
}

/** The origin of the fake server's invite links. */
export const inviteOrigin = "https://zeke.test";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const notFound = (tag: string) => json(404, { _tag: tag, message: "Not found." });
const notAllowed = () => json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
const badRequest = () => json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });

const createdAt = "2026-11-27T12:00:00.000Z";
const expiresAt = "2099-12-04T12:00:00.000Z";

const decodeBody = <A>(schema: Schema.Decoder<A>, body: string | undefined) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(body ?? "");

const isInFuture = (date: DateTime.Utc) => DateTime.toEpochMillis(date) > Date.now();

const memberOf = (workspace: FakeWorkspace, userId: string) => {
  const person = workspace.people.get(userId);
  const role = workspace.roles.get(userId);
  return person === undefined || role === undefined
    ? undefined
    : {
        _tag: "Member",
        userId,
        name: person.name,
        email: person.email,
        image: null,
        role,
        accessEndsAt: workspace.accessEndsAt.get(userId) ?? null,
        joinedAt: createdAt,
      };
};

const removePerson = (workspace: FakeWorkspace, userId: string) => {
  workspace.roles.delete(userId);
  workspace.people.delete(userId);
  workspace.accessEndsAt.delete(userId);
};

const memberList = (workspace: FakeWorkspace) => ({
  _tag: "MemberList",
  members: [...workspace.roles.keys()].map((userId) => memberOf(workspace, userId)),
});

/**
 * Adds the member and invite routes to `server`. Returns the invites it
 * keeps, and `addInvite` to make one as if someone created it elsewhere.
 */
export const installMemberRoutes = (server: FakeServer) => {
  const invites: Array<FakeInvite> = [];

  const addInvite = (
    workspaceId: string,
    createdBy: TestUser,
    role: GrantableRole,
    guestAccessEndsAt: string | null = null,
  ) => {
    const invite: FakeInvite = {
      id: `10000000-0000-4000-8000-${String(invites.length + 1).padStart(12, "0")}`,
      workspaceId,
      code: `invite-code-${invites.length + 1}`,
      role,
      guestAccessEndsAt,
      createdBy,
      revoked: false,
      used: false,
    };
    invites.push(invite);
    return invite;
  };

  const isLive = (invite: FakeInvite) => !invite.revoked && !invite.used;

  const inviteOf = (invite: FakeInvite) => ({
    _tag: "Invite",
    id: invite.id,
    role: invite.role,
    createdAt,
    expiresAt,
    guestAccessEndsAt: invite.guestAccessEndsAt,
    createdByName: invite.createdBy.name,
  });

  const inviteList = (workspaceId: string) => ({
    _tag: "InviteList",
    invites: invites
      .filter((invite) => invite.workspaceId === workspaceId && isLive(invite))
      .toReversed()
      .map(inviteOf),
  });

  const workspaceRoute = (
    method: string,
    workspace: FakeWorkspace,
    actor: TestUser,
    rest: string,
    body: string | undefined,
    saysJson: boolean,
  ): Response => {
    const actorRole = workspace.roles.get(actor.id) ?? "guest";
    const person = { userId: actor.id, role: actorRole };

    if (rest === "/members" && method === "GET") {
      return json(200, memberList(workspace));
    }
    const memberMatch = /^\/members\/([^/]+)$/.exec(rest);
    if (memberMatch !== null) {
      const targetId = decodeURIComponent(memberMatch[1] ?? "");
      if (method === "PATCH") {
        const request = saysJson ? decodeBody(ChangeMemberRequest, body) : Option.none();
        if (Option.isNone(request)) return badRequest();
        const targetRole = workspace.roles.get(targetId);
        if (targetRole === undefined) return notFound("MemberNotFound");
        const target = { userId: targetId, role: targetRole };
        const { role, accessEndsAt } = request.value;
        if (role !== undefined) {
          if (!canChangeMemberRole({ actor: person, target, newRole: role })) return notAllowed();
          workspace.roles.set(targetId, role);
          if (role !== "guest") workspace.accessEndsAt.delete(targetId);
        } else {
          if (!canSetGuestAccessEnd({ actor: person, target })) return notAllowed();
          if (accessEndsAt == null) {
            workspace.accessEndsAt.delete(targetId);
          } else {
            if (!isInFuture(accessEndsAt)) return badRequest();
            workspace.accessEndsAt.set(targetId, DateTime.formatIso(accessEndsAt));
          }
        }
        return json(200, memberOf(workspace, targetId));
      }
      if (method === "DELETE") {
        if (!saysJson) return badRequest();
        const targetRole = workspace.roles.get(targetId);
        if (targetRole === undefined) return notFound("MemberNotFound");
        if (!canRemoveMember({ actor: person, target: { userId: targetId, role: targetRole } })) {
          return notAllowed();
        }
        removePerson(workspace, targetId);
        return json(200, memberList(workspace));
      }
    }
    if (rest === "/leave" && method === "POST") {
      if (!saysJson) return badRequest();
      if (!canLeaveWorkspace(actorRole)) return notAllowed();
      removePerson(workspace, actor.id);
      return json(200, {
        _tag: "WorkspaceList",
        workspaces: server.workspaces
          .filter((candidate) => isActiveMember(candidate, actor.id))
          .map((candidate) => ({
            _tag: "Workspace",
            id: candidate.id,
            name: candidate.name,
            role: candidate.roles.get(actor.id),
          })),
      });
    }
    if (rest === "/invites" && method === "GET") {
      if (!canManageInvites(actorRole)) return notAllowed();
      return json(200, inviteList(workspace.id));
    }
    if (rest === "/invites" && method === "POST") {
      const request = saysJson ? decodeBody(CreateInviteRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      const { role, guestAccessEndsAt } = request.value;
      if (!canCreateInvite(actorRole, role)) return notAllowed();
      if (guestAccessEndsAt != null && !isInFuture(guestAccessEndsAt)) return badRequest();
      const invite = addInvite(
        workspace.id,
        actor,
        role,
        guestAccessEndsAt == null ? null : DateTime.formatIso(guestAccessEndsAt),
      );
      return json(200, {
        ...inviteOf(invite),
        _tag: "CreatedInvite",
        link: `${inviteOrigin}/invite#${invite.code}`,
      });
    }
    const inviteMatch = /^\/invites\/([^/]+)$/.exec(rest);
    if (inviteMatch !== null && method === "DELETE") {
      if (!saysJson) return badRequest();
      if (!canManageInvites(actorRole)) return notAllowed();
      const invite = invites.find(
        (candidate) =>
          candidate.id === inviteMatch[1] &&
          candidate.workspaceId === workspace.id &&
          isLive(candidate),
      );
      if (invite === undefined) return notFound("InviteNotFound");
      invite.revoked = true;
      return json(200, inviteList(workspace.id));
    }
    return new Response("Not found", { status: 404 });
  };

  const liveInvite = (body: string | undefined) => {
    const request = decodeBody(InviteCodeRequest, body);
    return Option.isNone(request)
      ? undefined
      : invites.find((invite) => invite.code === request.value.code && isLive(invite));
  };

  const inviteRoute = (pathname: string, user: TestUser | undefined, body: string | undefined) => {
    if (pathname === "/api/invites/preview") {
      const invite = liveInvite(body);
      const workspace = server.workspaces.find((candidate) => candidate.id === invite?.workspaceId);
      if (invite === undefined || workspace === undefined) return notFound("InviteNotFound");
      return json(200, { _tag: "InvitePreview", workspaceName: workspace.name, role: invite.role });
    }
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const invite = liveInvite(body);
    const workspace = server.workspaces.find((candidate) => candidate.id === invite?.workspaceId);
    if (invite === undefined || workspace === undefined) return notFound("InviteNotFound");
    const alreadyMember = isActiveMember(workspace, user.id);
    if (!alreadyMember) {
      workspace.roles.set(user.id, invite.role);
      workspace.people.set(user.id, user);
      if (invite.guestAccessEndsAt !== null) {
        workspace.accessEndsAt.set(user.id, invite.guestAccessEndsAt);
      }
      if (isSingleUseInvite(invite.role)) invite.used = true;
    }
    return json(200, {
      _tag: "AcceptedInvite",
      workspace: {
        _tag: "Workspace",
        id: workspace.id,
        name: workspace.name,
        role: workspace.roles.get(user.id),
      },
      alreadyMember,
    });
  };

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const workspaceMatch = /^\/api\/workspaces\/([^/]+)(\/.+)$/.exec(url.pathname);
    const isInviteRoute = url.pathname.startsWith("/api/invites/");
    if (workspaceMatch === null && !isInviteRoute) {
      return answering(input, init);
    }
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === "string" ? init.body : undefined;
    server.requests.push({ method, path: url.pathname, headers, body });
    if (server.mode === "down") {
      throw new TypeError("fetch failed");
    }
    if (server.mode === "unavailable") {
      return json(503, { _tag: "WorkspacesUnavailable", message: "Not now." });
    }
    const bearer = headers["authorization"]?.replace(/^Bearer /, "");
    const user = bearer === undefined ? undefined : server.sessions.get(bearer);
    if (isInviteRoute) {
      return method === "POST"
        ? inviteRoute(url.pathname, user, body)
        : new Response("Not found", { status: 404 });
    }
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceMatch?.[1] && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    return workspaceRoute(
      method,
      workspace,
      user,
      workspaceMatch?.[2] ?? "",
      body,
      headers["content-type"] === "application/json",
    );
  };

  return { invites, addInvite };
};

/** Collects every members view the window would have been sent. */
export const makeMembersListener = () => {
  const views: Array<MembersView> = [];
  const layer = Layer.succeed(
    MembersListener,
    MembersListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** Collects every join view the window would have been sent. */
export const makeJoinListener = () => {
  const views: Array<JoinView> = [];
  const layer = Layer.succeed(
    JoinListener,
    JoinListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/** A clipboard that remembers what was copied; `fail` makes it refuse. */
export const makeFakeClipboard = () => {
  const clipboard = { copied: [] as Array<string>, fail: false };
  const layer = Layer.succeed(
    Clipboard,
    Clipboard.of({
      writeText: (text) =>
        Effect.suspend(() => {
          if (clipboard.fail) return Effect.fail(new CopyFailed());
          clipboard.copied.push(text);
          return Effect.void;
        }),
    }),
  );
  return Object.assign(clipboard, { layer });
};

export interface MembersWorld {
  readonly membersViews: ReturnType<typeof makeMembersListener>;
  readonly joinViews: ReturnType<typeof makeJoinListener>;
  readonly clipboard: ReturnType<typeof makeFakeClipboard>;
}

export const makeMembersWorld = (): MembersWorld => ({
  membersViews: makeMembersListener(),
  joinViews: makeJoinListener(),
  clipboard: makeFakeClipboard(),
});

/**
 * `Members` and `Join` on top of `Workspaces` and `Accounts`, as the app
 * builds them; all four services are provided.
 */
export const membersLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  build: "development" | "installed" = "development",
) => {
  const server = ServerApi.layer({ serverAddress, scheme, fetch: world.server.fetch });
  const members = Members.layer({ build }).pipe(
    Layer.provide([server, membersWorld.membersViews.layer, membersWorld.clipboard.layer]),
  );
  const join = Join.layer.pipe(Layer.provide([server, membersWorld.joinViews.layer]));
  return Layer.mergeAll(members, join).pipe(
    Layer.provideMerge(workspacesLayer(world, workspacesWorld)),
  );
};

/** Waits until the members view satisfies `done`, letting background work run. */
export const waitForMembers = (done: (view: MembersView) => boolean) =>
  Effect.gen(function* () {
    const members = yield* Members;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* members.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The members view never reached the expected state: ${JSON.stringify(yield* members.view)}`,
      ),
    );
  });

/** Waits until the join view satisfies `done`, letting background work run. */
export const waitForJoin = (done: (view: JoinView) => boolean) =>
  Effect.gen(function* () {
    const join = yield* Join;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* join.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(new Error("The join view never reached the expected state"));
  });
