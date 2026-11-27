import {
  AddChannelMemberRequest,
  canAddToChannel,
  canBrowseChannels,
  canCreateChannels,
  canJoinChannel,
  canLeaveChannel,
  canRemoveFromChannel,
  canRenameChannel,
  canSeeChannel,
  type ChannelsView,
  type ChannelVisibility,
  CreateChannelRequest,
  isAlwaysInGeneral,
  RenameChannelRequest,
} from "@zeke/shared";
import { Effect, Layer, Option, Schema } from "effect";
import { ChannelSelectionFile } from "../src/main/channels/ChannelSelectionFile.ts";
import { Channels, ChannelsListener } from "../src/main/channels/Channels.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import { SelectionFileFailed } from "../src/main/workspaces/SelectionFile.ts";
import {
  type FakeServer,
  type FakeWorkspace,
  isActiveMember,
  requestUrl,
  scheme,
  settle,
  type TestUser,
  type TestWorld,
} from "./accountsFakes.ts";
import { type MembersWorld, membersLayer } from "./membersFakes.ts";
import { type AccountsOptions, serverAddressOf, type WorkspacesWorld } from "./workspacesFakes.ts";

/**
 * The channel routes on the fake server (`accountsFakes.ts`), with the real
 * server's rules from `workspacePermissions.ts` checked in the real
 * server's order (`apps/server/src/channelRoutes.ts`, then the operations
 * in `packages/db/src/channels.ts`): sign-in, membership, the channel
 * check, the body, then the role. Also stand-ins for the channels' window
 * and selection file.
 */

/** A channel on the fake server, with the ids of the people in it. */
export interface FakeChannel {
  readonly id: string;
  readonly workspaceId: string;
  name: string;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly createdBy: string | null;
  readonly members: Set<string>;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const notFound = (tag: string) => json(404, { _tag: tag, message: "Not found." });
const notAllowed = () => json(403, { _tag: "WorkspaceActionNotAllowed", message: "No." });
const badRequest = () => json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
const nameTaken = () => json(409, { _tag: "ChannelNameTaken", message: "Taken." });

const joinedAt = "2026-11-27T12:00:00.000Z";

const decodeBody = <A>(schema: Schema.Decoder<A>, body: string | undefined) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(body ?? "");

/**
 * Adds the channel routes to `server`, in front of whatever answers now.
 * Every workspace gets its "general" the first time it is asked about,
 * with every owner, admin and member in it, as the server does when a
 * workspace is created or someone joins it.
 */
export const installChannelRoutes = (server: FakeServer) => {
  const channels: Array<FakeChannel> = [];

  const addChannel = (
    workspaceId: string,
    name: string,
    visibility: ChannelVisibility,
    members: ReadonlyArray<TestUser>,
    createdBy: TestUser | null = members[0] ?? null,
  ) => {
    const channel: FakeChannel = {
      id: `20000000-0000-4000-8000-${String(channels.length + 1).padStart(12, "0")}`,
      workspaceId,
      name,
      visibility,
      isGeneral: name === "general",
      createdBy: createdBy?.id ?? null,
      members: new Set(members.map((member) => member.id)),
    };
    channels.push(channel);
    return channel;
  };

  /** The workspace's "general", made on first use, with everyone who is always in it. */
  const generalOf = (workspace: FakeWorkspace) => {
    const general =
      channels.find((channel) => channel.workspaceId === workspace.id && channel.isGeneral) ??
      addChannel(workspace.id, "general", "public", [], null);
    for (const [userId, role] of workspace.roles) {
      if (isAlwaysInGeneral(role)) general.members.add(userId);
    }
    return general;
  };

  const channelsOf = (workspace: FakeWorkspace) => {
    generalOf(workspace);
    return channels.filter((channel) => channel.workspaceId === workspace.id);
  };

  const channelView = (workspace: FakeWorkspace, channel: FakeChannel, userId: string) => ({
    _tag: "Channel",
    id: channel.id,
    name: channel.name,
    visibility: channel.visibility,
    isGeneral: channel.isGeneral,
    isInChannel: channel.members.has(userId),
    isCreator: channel.createdBy === userId,
    memberCount: [...channel.members].filter((member) => isActiveMember(workspace, member)).length,
  });

  /** "general" first, then by name, as `inListOrder` in `channelLists.ts` orders them. */
  const inOrder = (left: FakeChannel, right: FakeChannel) =>
    Number(right.isGeneral) - Number(left.isGeneral) || left.name.localeCompare(right.name);

  const channelList = (workspace: FakeWorkspace, userId: string) => ({
    _tag: "ChannelList",
    channels: channelsOf(workspace)
      .filter((channel) => channel.members.has(userId))
      .toSorted(inOrder)
      .map((channel) => channelView(workspace, channel, userId)),
  });

  const memberList = (workspace: FakeWorkspace, channel: FakeChannel) => ({
    _tag: "ChannelMemberList",
    members: [...channel.members]
      .filter((userId) => isActiveMember(workspace, userId))
      .map((userId) => {
        const person = workspace.people.get(userId);
        return {
          _tag: "ChannelMember",
          userId,
          name: person?.name ?? "",
          email: person?.email ?? "",
          image: null,
          role: workspace.roles.get(userId),
          joinedAt,
        };
      }),
  });

  const isNameTaken = (workspace: FakeWorkspace, name: string, except?: FakeChannel) =>
    channelsOf(workspace).some((channel) => channel.name === name && channel !== except);

  const channelRoute = (
    method: string,
    workspace: FakeWorkspace,
    actor: TestUser,
    segments: ReadonlyArray<string>,
    body: string | undefined,
    saysJson: boolean,
  ): Response => {
    const role = workspace.roles.get(actor.id) ?? "guest";
    const [collection, rawChannelId, item, rawUserId] = segments;
    if (collection === "public-channels" && rawChannelId === undefined && method === "GET") {
      if (!canBrowseChannels(role)) return notAllowed();
      return json(200, {
        _tag: "ChannelList",
        channels: channelsOf(workspace)
          .filter((channel) => channel.visibility === "public")
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .map((channel) => channelView(workspace, channel, actor.id)),
      });
    }
    if (collection !== "channels") return new Response("Not found", { status: 404 });
    if (rawChannelId === undefined) {
      if (method === "GET") return json(200, channelList(workspace, actor.id));
      if (method !== "POST") return new Response("Not found", { status: 404 });
      const request = saysJson ? decodeBody(CreateChannelRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      if (!canCreateChannels(role)) return notAllowed();
      if (isNameTaken(workspace, request.value.name)) return nameTaken();
      const created = addChannel(workspace.id, request.value.name, request.value.visibility, [
        actor,
      ]);
      return json(200, channelView(workspace, created, actor.id));
    }

    // The channel check: one answer for every channel the person may not see.
    const channel = channelsOf(workspace).find(
      (candidate) => candidate.id === decodeURIComponent(rawChannelId),
    );
    const isInChannel = channel?.members.has(actor.id) ?? false;
    if (
      channel === undefined ||
      !canSeeChannel({ role, visibility: channel.visibility, isInChannel })
    ) {
      return notFound("ChannelNotFound");
    }
    const person = { role, isInChannel, isCreator: channel.createdBy === actor.id };

    if (item === undefined && method === "PATCH") {
      const request = saysJson ? decodeBody(RenameChannelRequest, body) : Option.none();
      if (Option.isNone(request)) return badRequest();
      if (!canRenameChannel({ actor: person, isGeneral: channel.isGeneral })) return notAllowed();
      if (isNameTaken(workspace, request.value.name, channel)) return nameTaken();
      channel.name = request.value.name;
      return json(200, channelView(workspace, channel, actor.id));
    }
    if ((item === "join" || item === "leave") && method === "POST") {
      if (!saysJson) return badRequest();
      if (item === "join") {
        if (!isInChannel && !canJoinChannel({ role, visibility: channel.visibility })) {
          return notAllowed();
        }
        channel.members.add(actor.id);
      } else {
        if (!canLeaveChannel(channel)) return notAllowed();
        channel.members.delete(actor.id);
      }
      return json(200, channelList(workspace, actor.id));
    }
    if (item === "members" && rawUserId === undefined) {
      if (method === "GET") return json(200, memberList(workspace, channel));
      if (method === "POST") {
        const request = saysJson ? decodeBody(AddChannelMemberRequest, body) : Option.none();
        if (Option.isNone(request)) return badRequest();
        const targetId = request.value.userId;
        const targetRole = workspace.roles.get(targetId);
        if (targetRole === undefined || !isActiveMember(workspace, targetId)) {
          return notFound("MemberNotFound");
        }
        if (!canAddToChannel({ actor: person, targetRole })) return notAllowed();
        channel.members.add(targetId);
        return json(200, memberList(workspace, channel));
      }
    }
    if (item === "members" && rawUserId !== undefined && method === "DELETE") {
      if (!saysJson) return badRequest();
      const targetId = decodeURIComponent(rawUserId);
      const targetRole = workspace.roles.get(targetId);
      if (targetRole === undefined || !channel.members.has(targetId)) {
        return notFound("MemberNotFound");
      }
      if (
        !canRemoveFromChannel({
          actor: { ...person, userId: actor.id },
          target: { userId: targetId, role: targetRole },
          isGeneral: channel.isGeneral,
        })
      ) {
        return notAllowed();
      }
      channel.members.delete(targetId);
      return json(200, memberList(workspace, channel));
    }
    return new Response("Not found", { status: 404 });
  };

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const match = /^\/api\/workspaces\/([^/]+)\/((?:public-)?channels(?:\/.*)?)$/.exec(
      url.pathname,
    );
    if (match === null) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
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
    if (user === undefined) return json(401, { _tag: "NotSignedIn", message: "Sign in." });
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === match[1] && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) return notFound("WorkspaceNotFound");
    return channelRoute(
      method,
      workspace,
      user,
      (match[2] ?? "").split("/"),
      body,
      headers["content-type"] === "application/json",
    );
  };

  return { channels, addChannel, generalOf };
};

/** An in-memory channel selection file. */
export const makeChannelSelectionFile = (contents?: string) => {
  const file = { contents, failRead: false, failWrite: false, writes: 0 };
  const layer = Layer.succeed(
    ChannelSelectionFile,
    ChannelSelectionFile.of({
      read: Effect.suspend(() =>
        file.failRead
          ? Effect.fail(new SelectionFileFailed({ operation: "read" }))
          : Effect.succeed(file.contents),
      ),
      write: (text) =>
        Effect.suspend(() => {
          if (file.failWrite) {
            return Effect.fail(new SelectionFileFailed({ operation: "write" }));
          }
          file.contents = text;
          file.writes += 1;
          return Effect.void;
        }),
    }),
  );
  return Object.assign(file, { layer });
};

/** Collects every channels view the window would have been sent. */
export const makeChannelsListener = () => {
  const views: Array<ChannelsView> = [];
  const layer = Layer.succeed(
    ChannelsListener,
    ChannelsListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

export interface ChannelsWorld {
  readonly selection: ReturnType<typeof makeChannelSelectionFile>;
  readonly channelsViews: ReturnType<typeof makeChannelsListener>;
}

export const makeChannelsWorld = (
  options: { selection?: ReturnType<typeof makeChannelSelectionFile> } = {},
): ChannelsWorld => ({
  selection: options.selection ?? makeChannelSelectionFile(),
  channelsViews: makeChannelsListener(),
});

/**
 * `Channels` beside `Members`, on top of `Workspaces` and `Accounts`, as
 * the app builds them; every service is provided.
 */
export const channelsLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  membersWorld: MembersWorld,
  channelsWorld: ChannelsWorld,
  options: { accounts?: AccountsOptions } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return Channels.layer.pipe(
    Layer.provide([server, channelsWorld.selection.layer, channelsWorld.channelsViews.layer]),
    Layer.provideMerge(membersLayer(world, workspacesWorld, membersWorld, options)),
  );
};

/** Waits until the channels view satisfies `done`, letting background work run. */
export const waitForChannels = (done: (view: ChannelsView) => boolean) =>
  Effect.gen(function* () {
    const channels = yield* Channels;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* channels.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The channels view never reached the expected state: ${JSON.stringify(yield* channels.view)}`,
      ),
    );
  });
