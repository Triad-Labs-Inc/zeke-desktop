import {
  canChangeMemberRole,
  canCreateInvite,
  canLeaveWorkspace,
  canManageInvites,
  canManageMembers,
  canRemoveMember,
  canSetGuestAccessEnd,
  ChangeMemberRequest,
  CreateInviteRequest,
  type GrantableRole,
  InviteCodeRequest,
  isSingleUseInvite,
  type MembersView,
  normalizeInviteEmail,
  SendEmailInvitesRequest,
  SendSlackInvitesRequest,
} from "@zeke/shared";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { Clipboard, CopyFailed, Members, MembersListener } from "../src/main/members/Members.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import {
  type FakeServer,
  type FakeWorkspace,
  isActiveMember,
  json,
  notFound,
  requestUrl,
  scheme,
  settle,
  type TestUser,
  type TestWorld,
} from "./accountsFakes.ts";
import {
  type AccountsOptions,
  serverAddressOf,
  workspacesLayer,
  type WorkspacesWorld,
} from "./workspacesFakes.ts";

/**
 * The member and invite routes on the fake server (`accountsFakes.ts`), with
 * the real server's rules from `workspacePermissions.ts` checked in the real
 * server's order (`apps/server/src/memberRoutes.ts` and `inviteRoutes.ts`,
 * then the operations in `packages/db/src/members.ts` and `invites.ts`):
 * sign-in, membership, the body, then the role, and only then the person or
 * link the request names. Also stand-ins for the members' window and the
 * clipboard; `invitesFakes.ts` has joining's.
 */

/** An invite link or email invite on the fake server. */
export interface FakeInvite {
  readonly id: string;
  readonly workspaceId: string;
  readonly code: string;
  readonly role: GrantableRole;
  readonly email: string | null;
  readonly guestAccessEndsAt: string | null;
  readonly createdBy: TestUser;
  revoked: boolean;
  used: boolean;
}

/** The origin of the fake server's invite links. */
export const inviteOrigin = "https://zeke.test";

const notAllowed = () => json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
const badRequest = () => json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });

const createdAt = "2026-11-27T12:00:00.000Z";
const expiresAt = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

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
export interface FakeSlackPerson {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
}

export const installMemberRoutes = (server: FakeServer) => {
  const invites: Array<FakeInvite> = [];
  const slackPeople = new Map<string, FakeSlackPerson>();
  const emailControls = {
    emailEnabled: true,
    rateLimitEmails: false,
    failResend: false,
    failEmails: new Set<string>(),
  };

  const addSlackPerson = (person: FakeSlackPerson) => {
    slackPeople.set(person.id, person);
    return person;
  };

  const addInvite = (
    workspaceId: string,
    createdBy: TestUser,
    role: GrantableRole,
    guestAccessEndsAt: string | null = null,
    email: string | null = null,
  ) => {
    const invite: FakeInvite = {
      id: `10000000-0000-4000-8000-${String(invites.length + 1).padStart(12, "0")}`,
      workspaceId,
      code: `invite-code-${invites.length + 1}`,
      role,
      email,
      guestAccessEndsAt,
      createdBy,
      revoked: false,
      used: false,
    };
    invites.push(invite);
    return invite;
  };

  /** Not revoked, not used up, and for a guest link, an end date still ahead. */
  const isLive = (invite: FakeInvite) =>
    !invite.revoked &&
    !invite.used &&
    (invite.guestAccessEndsAt === null || Date.parse(invite.guestAccessEndsAt) > Date.now());

  const inviteOf = (invite: FakeInvite) => ({
    _tag: "Invite",
    id: invite.id,
    role: invite.role,
    ...(invite.email !== null ? { email: invite.email } : {}),
    createdAt,
    expiresAt: expiresAt(),
    guestAccessEndsAt: invite.guestAccessEndsAt,
    createdByName: invite.createdBy.name,
  });

  const inviteList = (workspaceId: string) => ({
    _tag: "InviteList",
    invites: invites
      .filter((invite) => invite.workspaceId === workspaceId && isLive(invite))
      .toReversed()
      .map(inviteOf),
    emailEnabled: emailControls.emailEnabled,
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
        // A member or guest is refused before the target is looked up, so
        // they learn nothing about who is in the workspace.
        if (!canManageMembers(actorRole)) return notAllowed();
        const targetRole = workspace.roles.get(targetId);
        if (targetRole === undefined) return notFound("MemberNotFound");
        const target = { userId: targetId, role: targetRole };
        const { role, accessEndsAt } = request.value;
        if (role !== undefined) {
          if (!canChangeMemberRole({ actor: person, target, newRole: role })) return notAllowed();
          if (role !== targetRole) {
            workspace.roles.set(targetId, role);
            workspace.accessEndsAt.delete(targetId);
          }
        } else {
          // Only a guest has an end date: for anyone else this is a wrong
          // request, not a wrong role.
          if (targetRole !== "guest") return badRequest();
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
        if (!canManageMembers(actorRole)) return notAllowed();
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
      if (guestAccessEndsAt != null && (role !== "guest" || !isInFuture(guestAccessEndsAt))) {
        return badRequest();
      }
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
    if (rest === "/invites/email" && method === "POST") {
      const request = saysJson ? decodeBody(SendEmailInvitesRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      const { emails, role, guestAccessEndsAt } = request.value;
      if (!canCreateInvite(actorRole, role)) return notAllowed();
      if (guestAccessEndsAt != null && (role !== "guest" || !isInFuture(guestAccessEndsAt))) {
        return badRequest();
      }
      if (!emailControls.emailEnabled) {
        return json(409, {
          _tag: "EmailInvitesDisabled",
          message: "Email invites are not configured on this server.",
        });
      }
      if (emailControls.rateLimitEmails) {
        return json(429, {
          _tag: "TooManyEmailInvites",
          message: "Too many email invites sent. Try again later.",
        });
      }
      const existingEmails = new Set(
        [...workspace.people.entries()]
          .filter(([userId]) => isActiveMember(workspace, userId))
          .map(([, member]) => normalizeInviteEmail(member.email)),
      );
      const unique: Array<string> = [];
      const seen = new Set<string>();
      for (const email of emails) {
        const normalized = normalizeInviteEmail(email);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          unique.push(normalized);
        }
      }
      const sent: Array<ReturnType<typeof inviteOf>> = [];
      const alreadyMembers: Array<string> = [];
      const failed: Array<{ email: string; message: string }> = [];
      const endsAtIso = guestAccessEndsAt == null ? null : DateTime.formatIso(guestAccessEndsAt);
      for (const email of unique) {
        if (existingEmails.has(email)) {
          alreadyMembers.push(email);
        } else if (emailControls.failEmails.has(email)) {
          failed.push({ email, message: "Could not deliver email." });
        } else {
          sent.push(inviteOf(addInvite(workspace.id, actor, role, endsAtIso, email)));
        }
      }
      return json(200, {
        _tag: "EmailInvitesSent",
        sent,
        alreadyMembers,
        failed,
        invites: inviteList(workspace.id).invites,
      });
    }
    if (rest === "/invites/slack" && method === "POST") {
      const request = saysJson ? decodeBody(SendSlackInvitesRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      const { people } = request.value;
      for (const item of people) {
        if (!canCreateInvite(actorRole, item.role)) return notAllowed();
        if (
          item.guestAccessEndsAt != null &&
          (item.role !== "guest" || !isInFuture(item.guestAccessEndsAt))
        ) {
          return badRequest();
        }
      }
      if (!emailControls.emailEnabled) {
        return json(409, {
          _tag: "EmailInvitesDisabled",
          message: "Email invites are not configured on this server.",
        });
      }
      if (emailControls.rateLimitEmails) {
        return json(429, {
          _tag: "TooManyEmailInvites",
          message: "Too many email invites sent. Try again later.",
        });
      }
      const existingEmails = new Set(
        [...workspace.people.entries()]
          .filter(([userId]) => isActiveMember(workspace, userId))
          .map(([, member]) => normalizeInviteEmail(member.email)),
      );
      const seenPersonIds = new Set<string>();
      const seenEmails = new Set<string>();
      const sent: Array<ReturnType<typeof inviteOf>> = [];
      const alreadyMembers: Array<string> = [];
      const noEmail: Array<string> = [];
      const duplicateEmail: Array<string> = [];
      const failed: Array<{ slackPersonId: string; name: string; message: string }> = [];
      for (const item of people) {
        if (seenPersonIds.has(item.slackPersonId)) continue;
        seenPersonIds.add(item.slackPersonId);
        const rosterPerson = slackPeople.get(item.slackPersonId);
        if (rosterPerson === undefined) return notFound("SlackPersonNotFound");
        if (rosterPerson.email === null) {
          noEmail.push(rosterPerson.name);
          continue;
        }
        const normalized = normalizeInviteEmail(rosterPerson.email);
        if (existingEmails.has(normalized)) {
          alreadyMembers.push(rosterPerson.name);
          continue;
        }
        if (seenEmails.has(normalized)) {
          duplicateEmail.push(rosterPerson.name);
          continue;
        }
        seenEmails.add(normalized);
        if (emailControls.failEmails.has(normalized)) {
          failed.push({
            slackPersonId: rosterPerson.id,
            name: rosterPerson.name,
            message: "Could not deliver email.",
          });
          continue;
        }
        const endsAtIso =
          item.guestAccessEndsAt == null ? null : DateTime.formatIso(item.guestAccessEndsAt);
        sent.push(inviteOf(addInvite(workspace.id, actor, item.role, endsAtIso, normalized)));
      }
      return json(200, {
        _tag: "SlackInvitesSent",
        sent,
        alreadyMembers,
        noEmail,
        duplicateEmail,
        failed,
        invites: inviteList(workspace.id).invites,
      });
    }
    const resendMatch = /^\/invites\/([^/]+)\/resend$/.exec(rest);
    if (resendMatch !== null && method === "POST") {
      if (!saysJson) return badRequest();
      if (!canManageInvites(actorRole)) return notAllowed();
      if (!emailControls.emailEnabled) {
        return json(409, {
          _tag: "EmailInvitesDisabled",
          message: "Email invites are not configured on this server.",
        });
      }
      if (emailControls.rateLimitEmails) {
        return json(429, {
          _tag: "TooManyEmailInvites",
          message: "Too many email invites sent. Try again later.",
        });
      }
      const invite = invites.find(
        (candidate) =>
          candidate.id === resendMatch[1] &&
          candidate.workspaceId === workspace.id &&
          candidate.email !== null &&
          isLive(candidate),
      );
      if (invite === undefined) return notFound("InviteNotFound");
      if (!canCreateInvite(actorRole, invite.role)) return notAllowed();
      invite.revoked = true;
      if (emailControls.failResend) {
        return json(409, {
          _tag: "EmailInviteSendFailed",
          message: "This address can't receive invite emails.",
        });
      }
      const fresh = addInvite(
        workspace.id,
        actor,
        invite.role,
        invite.guestAccessEndsAt,
        invite.email,
      );
      return json(200, {
        _tag: "InviteResent",
        invite: inviteOf(fresh),
        invites: inviteList(workspace.id).invites,
      });
    }
    const regenerateMatch = /^\/invites\/([^/]+)\/regenerate$/.exec(rest);
    if (regenerateMatch !== null && method === "POST") {
      if (!saysJson) return badRequest();
      if (!canManageInvites(actorRole)) return notAllowed();
      const invite = invites.find(
        (candidate) =>
          candidate.id === regenerateMatch[1] &&
          candidate.workspaceId === workspace.id &&
          candidate.email === null &&
          isLive(candidate),
      );
      if (invite === undefined) return notFound("InviteNotFound");
      if (!canCreateInvite(actorRole, invite.role)) return notAllowed();
      invite.revoked = true;
      const fresh = addInvite(workspace.id, actor, invite.role, invite.guestAccessEndsAt);
      return json(200, {
        ...inviteOf(fresh),
        _tag: "CreatedInvite",
        link: `${inviteOrigin}/invite#${fresh.code}`,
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

  /** The invite whose code the body names, in whatever state it is. */
  const inviteWithCode = (body: string | undefined) => {
    const request = decodeBody(InviteCodeRequest, body);
    return Option.isNone(request)
      ? undefined
      : invites.find((invite) => invite.code === request.value.code);
  };

  const inviteRoute = (pathname: string, user: TestUser | undefined, body: string | undefined) => {
    if (pathname === "/api/invites/preview") {
      const invite = inviteWithCode(body);
      const workspace = server.workspaces.find((candidate) => candidate.id === invite?.workspaceId);
      if (invite === undefined || !isLive(invite) || workspace === undefined) {
        return notFound("InviteNotFound");
      }
      return json(200, { _tag: "InvitePreview", workspaceName: workspace.name, role: invite.role });
    }
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const invite = inviteWithCode(body);
    const workspace = server.workspaces.find((candidate) => candidate.id === invite?.workspaceId);
    if (invite === undefined || workspace === undefined) return notFound("InviteNotFound");
    // An active member of the invite's workspace is told so whatever state
    // the link is in; anyone else gets the one answer for a dead link.
    const alreadyMember = isActiveMember(workspace, user.id);
    if (!alreadyMember) {
      if (!isLive(invite)) return notFound("InviteNotFound");
      // A guest whose end date passed gets a fresh row, like a newcomer.
      workspace.roles.set(user.id, invite.role);
      workspace.people.set(user.id, user);
      workspace.accessEndsAt.delete(user.id);
      if (invite.guestAccessEndsAt !== null) {
        workspace.accessEndsAt.set(user.id, invite.guestAccessEndsAt);
      }
      if (isSingleUseInvite(invite.role) || invite.email !== null) invite.used = true;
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
    // The workspace's own routes (its link previews switch, "Keep messages",
    // its picture) are the accounts fake's.
    if (
      (workspaceMatch === null ||
        workspaceMatch[2] === "/link-previews" ||
        workspaceMatch[2] === "/icon" ||
        workspaceMatch[2]?.startsWith("/message-retention") === true) &&
      !isInviteRoute
    ) {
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

  return { invites, addInvite, addSlackPerson, emailControls };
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
  readonly clipboard: ReturnType<typeof makeFakeClipboard>;
}

export const makeMembersWorld = (): MembersWorld => ({
  membersViews: makeMembersListener(),
  clipboard: makeFakeClipboard(),
});

/**
 * `Members` on top of `Workspaces` and `Accounts`, as the app builds them;
 * all three services are provided. `accounts` says which server the run
 * has, as for `accountsLayer`.
 */
export const membersLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  options: { build?: "development" | "installed" | undefined; accounts?: AccountsOptions } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return Members.layer({ build: options.build ?? "development" }).pipe(
    Layer.provide([server, membersWorld.membersViews.layer, membersWorld.clipboard.layer]),
    Layer.provideMerge(workspacesLayer(world, workspacesWorld, options.accounts)),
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
