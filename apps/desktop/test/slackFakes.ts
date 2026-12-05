import { canManageSlack, type SlackView } from "@zeke/shared";
import { Effect, Layer } from "effect";
import { ServerApi } from "../src/main/ServerApi.ts";
import { Slack, SlackListener } from "../src/main/slack/Slack.ts";
import {
  type FakeServer,
  isActiveMember,
  json,
  requestUrl,
  scheme,
  settle,
  type TestWorld,
} from "./accountsFakes.ts";
import {
  type AccountsOptions,
  serverAddressOf,
  type WorkspacesWorld,
  workspacesLayer,
} from "./workspacesFakes.ts";

/**
 * The Slack routes of the fake server, as the real server behaves: the
 * workspace's connection for any member, connecting and disconnecting for
 * owners and admins, and finishing with a code only by the person who
 * started. Slack itself is not here: {@link SlackRoutes.approve} stands for
 * the person approving at Slack and the server's page showing the code.
 */

interface FakeAttempt {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly code: string;
  readonly purpose: "workspace" | "own";
  readonly sharedChannels?: boolean;
  used: boolean;
}

/** A person of the fake server's Slack, as the People tab shows them. */
export interface FakeSlackPerson {
  readonly id: string;
  readonly name: string;
  readonly kind: "person" | "app";
  readonly company: string | null;
  readonly external: boolean;
  match: { userId: string; name: string; how: "email" | "account" | "admin" } | null;
  /** An admin said "Not in Zeke" for them; `false` when left out. */
  pinned?: boolean;
  /** A guest of the Slack workspace: off the Members tab. */
  readonly guest?: boolean;
  /** A live invite link was made for them from their row. */
  invited?: boolean;
}

/** A fake person as the server answers them (with no guest flag: the wire has none). */
const answerOf = ({ guest: _guest, ...person }: FakeSlackPerson) => ({
  ...person,
  pinned: person.pinned ?? false,
  invited: person.match === null && person.invited === true,
});

/** Whether the fake person is on the Members tab's roster. */
const onRoster = (person: FakeSlackPerson) =>
  person.kind === "person" && !person.external && person.guest !== true;

/** Whether the fake person answers the Members tab's `filter`. */
const fitsFilter = (person: FakeSlackPerson, filter: string | null) => {
  const invited = person.match === null && person.invited === true;
  switch (filter) {
    case "inZeke":
      return person.match !== null;
    case "invited":
      return invited;
    case "notInZeke":
      return person.match === null && !invited;
    default:
      return true;
  }
};

/** The fake People tab's page size, small so tests page. */
export const fakePeoplePageSize = 3;

/** A channel of the fake server's Slack, as the Channels tab shows it. */
export interface FakeSlackChannel {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
  readonly isShared: boolean;
  readonly isArchived: boolean;
  readonly memberCount: number | null;
  link: {
    readonly id: string;
    readonly channel: {
      readonly id: string;
      readonly name: string;
      readonly visibility: "public" | "private";
    } | null;
    readonly attention: "deleted" | "archived" | "unreadable" | "no-member" | null;
    /** Where the Zeke Sync bot stands, only once the bot is on (`botOn`). */
    readonly bot?: "in" | "adding" | "add-by-hand" | "removed";
    readonly canAddBot?: true;
  } | null;
  /** Why Zeke turned its link off, for a channel with none. */
  readonly unlinkedReason: "now-private" | null;
  /** What auto-sync did with it, as the server's list says. */
  autoSync?:
    | {
        readonly state: "held";
        readonly reason: "name-taken";
        readonly name: string;
        readonly at: string;
        readonly canLink?: true;
      }
    | { readonly state: "synced"; readonly at: string; readonly canUndo?: true };
}

/** A field of a parsed JSON body, if it is an object with one. */
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

/** The fake Channels tab's page size, small so tests page. */
export const fakeChannelsPageSize = 3;

const connectedAt = "2026-12-02T10:00:00.000Z";

export const installSlackRoutes = (server: FakeServer) => {
  const connections = new Map<
    string,
    {
      teamName: string;
      status: "connected" | "disconnected";
      connectedByName: string | null;
      disconnectedBy: "admin" | "slack" | null;
      /** The Zeke Sync bot, as a server with `SLACK_BOT=on` says it. */
      bot?: { state: "none" | "ready" | "revoked" };
    }
  >();
  const accounts = new Map<string, "connected" | "revoked">();
  const attempts: Array<FakeAttempt> = [];
  const people = new Map<string, Array<FakeSlackPerson>>();
  const slackChannels = new Map<string, Array<FakeSlackChannel>>();
  const routes = {
    available: true,
    connections,
    accounts,
    attempts,
    people,
    slackChannels,
    refreshes: 0,
    /** The people a page holds when the request names no `limit`. */
    peoplePageSize: fakePeoplePageSize,
    /** Each People request's `limit`, `null` for none. */
    peopleLimits: [] as Array<string | null>,
    /** Each People request's `tab` and `filter`, `null` for none. */
    peopleTabs: [] as Array<{ tab: string | null; filter: string | null }>,
    /** Whether the server knows the Members and Apps tabs (`false`: one before them). */
    peopleByTabs: true,
    /** The Slack channels a page holds when the request names no `limit`. */
    channelsPageSize: fakeChannelsPageSize,
    /** Each Channels request's `limit`, `null` for none. */
    channelsLimits: [] as Array<string | null>,
    /** Each match request's body, as sent. */
    matchRequests: [] as Array<unknown>,
    /** Whether a match's answer says who is matched (`false`: a server before it). */
    matchAnswersMatched: true,
    /** Starts of one's own account are refused for the role, with no sentence. */
    ownStartRefused: false,
    /** A refusal every link answers with, by its tag, while set. */
    linkRefusal: undefined as
      undefined | { readonly status: number; readonly tag: string; readonly message?: string },
    /** Whether a link's and an unlink's answers carry the row (`false`: a server before it). */
    linkAnswersRow: true,
    /**
     * Whether "Add Zeke Sync" works (`SLACK_BOT=on`); `false`, the default,
     * answers it 404 as a plain-text page, as a server with the bot off does.
     */
    botOn: false,
    /** A refusal "Add Zeke Sync" answers with, by its tag, while set (the bot on). */
    botRefusal: undefined as
      undefined | { readonly status: number; readonly tag: string; readonly message?: string },
    /** "Auto-sync new channels" per workspace, once a test sets it (else the key is left out). */
    autoSyncOn: new Map<string, boolean>(),
    /** Workspace "Let people bring their own direct messages" policy, once a test sets it. */
    dmSyncAllowed: new Map<string, boolean>(),
    /** Personal DM sync view per `${workspaceId}/${userId}`, once a test sets it. */
    dmSyncStates: new Map<
      string,
      {
        readonly state: "off" | "active" | "removing" | "revoked";
        readonly revokedReason: "account" | "permission" | null;
        readonly hasScopes: boolean;
        readonly discovering: boolean;
        readonly totalConversations: number;
        readonly syncedConversations: number;
        readonly removingConversations: number;
      }
    >(),
    /** A refusal `POST …/slack/dms/start` answers with while set. */
    dmStartRefusal: undefined as
      undefined | { readonly status: number; readonly tag: string; readonly message?: string },
    /** Workspace Slack Connect shared channels state, once a test sets it. */
    sharedChannels: new Map<string, { enabled: boolean; hasScopes: boolean }>(),
    /** A refusal `PUT`/`POST …/slack/shared-channels` answers with while set. */
    sharedChannelsRefusal: undefined as
      undefined | { readonly status: number; readonly tag: string; readonly message?: string },
    /** Optional callback invoked when `POST …/slack/shared-channels` creates a channel. */
    onSharedChannelCreated: undefined as
      | undefined
      | ((created: {
          readonly id: string;
          readonly workspaceId: string;
          readonly name: string;
          readonly visibility: "public" | "private";
          readonly recipientEmail: string;
          readonly creatorId: string;
          readonly createdAt: string;
        }) => void),
    /** The held and auto-synced channels per workspace, as `GET …/auto-sync` answers them. */
    autoSyncChannels: new Map<string, Array<FakeSlackChannel>>(),
    /** Each auto-sync decision's body, as sent. */
    autoSyncDecisions: [] as Array<unknown>,
    /** A refusal every auto-sync decision answers with, by its tag, while set. */
    autoSyncRefusal: undefined as
      | undefined
      | {
          readonly status: number;
          readonly tag: string;
          readonly message?: string;
          /** More of the refusal's body (a widening's `count`). */
          readonly fields?: Record<string, unknown>;
        },
    /** The link dialog's choices the server answers, for any Slack channel it knows. */
    linkChoices: [] as Array<{
      readonly id: string;
      readonly name: string;
      readonly visibility: "public" | "private";
      readonly memberCount: number;
    }>,
  };
  const peopleOf = (workspaceId: string) => people.get(workspaceId) ?? [];
  const channelsOf = (workspaceId: string) => slackChannels.get(workspaceId) ?? [];

  const connectionOf = (workspaceId: string, userId: string) => {
    const known = connections.get(workspaceId);
    const autoSyncOn = routes.autoSyncOn.get(workspaceId);
    const dmSyncAllowed = routes.dmSyncAllowed.get(workspaceId);
    const sharedChannels = routes.sharedChannels.get(workspaceId);
    const role = server.workspaces
      .find((candidate) => candidate.id === workspaceId)
      ?.roles.get(userId);
    const workspace =
      known === undefined || known.status !== "connected"
        ? known
        : {
            ...known,
            ...(autoSyncOn === undefined
              ? {}
              : {
                  autoSync: {
                    on: autoSyncOn,
                    ...(role !== undefined && canManageSlack(role)
                      ? { canChange: true as const }
                      : {}),
                  },
                }),
            ...(dmSyncAllowed === undefined
              ? {}
              : {
                  dmSync: {
                    allowed: dmSyncAllowed,
                    ...(role !== undefined && canManageSlack(role)
                      ? { canChange: true as const }
                      : {}),
                  },
                }),
            ...(sharedChannels === undefined
              ? {}
              : {
                  sharedChannels: {
                    enabled: sharedChannels.enabled,
                    hasScopes: sharedChannels.hasScopes,
                    ...(role !== undefined && canManageSlack(role)
                      ? { canChange: true as const }
                      : {}),
                  },
                }),
          };
    const account = accounts.get(`${workspaceId}/${userId}`);
    const personalDmSync = routes.dmSyncStates.get(`${workspaceId}/${userId}`);
    const listed = people.get(workspaceId);
    const read = slackChannels.get(workspaceId);
    return {
      ...(read === undefined ? {} : { channels: { count: read.length } }),
      ...(personalDmSync === undefined ? {} : { dmSync: personalDmSync }),
      _tag: "SlackConnection",
      available: routes.available,
      workspace: workspace === undefined ? null : { ...workspace, connectedAt },
      account:
        account === undefined
          ? null
          : {
              status: account,
              revokedReason: account === "revoked" ? "slack" : null,
              connectedAt,
            },
      // Only a test that gives the workspace people answers their summary.
      ...(listed === undefined
        ? {}
        : {
            people: {
              readAt: connectedAt,
              count: listed.length,
              ...(routes.peopleByTabs
                ? {
                    members: listed.filter(onRoster).length,
                    apps: listed.filter((person) => person.kind === "app").length,
                  }
                : {}),
              ownPersonFound: listed.some((person) => person.match?.userId === userId),
            },
          }),
    };
  };

  const answering = server.answer;
  server.answer = async (input, init) => {
    const url = requestUrl(input);
    const workspaceMatch =
      /^\/api\/workspaces\/([^/]+)\/slack(?:\/(connect|disconnect|account\/disconnect|refresh|people|people\/[^/]+\/match|channels|link-choices|links|links\/[^/]+|links\/[^/]+\/bot|auto-sync|auto-sync\/[^/]+|dms|dms\/start|dms\/stop|shared-channels))?$/.exec(
        url.pathname,
      );
    if (workspaceMatch === null && url.pathname !== "/api/slack/connect/finish") {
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

    if (workspaceMatch === null) {
      if (method !== "POST") return new Response("Not found", { status: 404 });
      const parsed: unknown = JSON.parse(body ?? "{}");
      const code =
        typeof parsed === "object" && parsed !== null && "code" in parsed ? parsed.code : undefined;
      const attempt = attempts.find(
        (candidate) => candidate.code === code && !candidate.used && candidate.userId === user.id,
      );
      if (attempt === undefined) {
        return json(404, { _tag: "SlackConnectNotFound", message: "No." });
      }
      attempt.used = true;
      if (attempt.purpose === "workspace") {
        const existing = connections.get(attempt.workspaceId);
        connections.set(attempt.workspaceId, {
          teamName: existing?.teamName ?? "Example Team",
          status: "connected",
          connectedByName: user.name,
          disconnectedBy: null,
          ...(attempt.sharedChannels
            ? { bot: { state: "ready" as const } }
            : existing?.bot === undefined
              ? {}
              : { bot: existing.bot }),
        });
        if (attempt.sharedChannels) {
          routes.sharedChannels.set(attempt.workspaceId, { enabled: true, hasScopes: true });
        }
      }
      accounts.set(`${attempt.workspaceId}/${user.id}`, "connected");
      return json(200, {
        _tag: "SlackConnectFinished",
        workspaceId: attempt.workspaceId,
        connection: connectionOf(attempt.workspaceId, user.id),
      });
    }

    const [, workspaceId = "", action] = workspaceMatch;
    const workspace = server.workspaces.find(
      (candidate) => candidate.id === workspaceId && isActiveMember(candidate, user.id),
    );
    if (workspace === undefined) {
      return json(404, { _tag: "WorkspaceNotFound", message: "No such workspace." });
    }
    const role = workspace.roles.get(user.id) ?? "guest";
    if (action === undefined) {
      return method === "GET"
        ? json(200, connectionOf(workspaceId, user.id))
        : new Response("Not found", { status: 404 });
    }
    if (action === "people") {
      if (method !== "GET") return new Response("Not found", { status: 404 });
      if (role === "guest") return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      const start = Number(url.searchParams.get("cursor") ?? "0");
      const tab = url.searchParams.get("tab");
      const filter = url.searchParams.get("filter");
      routes.peopleTabs.push({ tab, filter });
      const byTabs = routes.peopleByTabs && tab !== null;
      const inTab = (person: FakeSlackPerson) =>
        !byTabs ||
        (tab === "apps" ? person.kind === "app" : onRoster(person) && fitsFilter(person, filter));
      const matching = peopleOf(workspaceId).filter(
        (person) => inTab(person) && person.name.toLowerCase().includes(query),
      );
      routes.peopleLimits.push(url.searchParams.get("limit"));
      const size = Number(url.searchParams.get("limit") ?? routes.peoplePageSize);
      const page = matching.slice(start, start + size);
      const roster = peopleOf(workspaceId).filter(onRoster);
      const count = (choice: string) =>
        roster.filter((person) => fitsFilter(person, choice)).length;
      return json(200, {
        _tag: "SlackPeoplePage",
        people: page.map(answerOf),
        nextCursor: start + size < matching.length ? String(start + size) : null,
        matchedUserIds: peopleOf(workspaceId).flatMap((person) =>
          person.match === null ? [] : [person.match.userId],
        ),
        ...(byTabs ? { tab } : {}),
        ...(byTabs && tab === "members" && start === 0
          ? {
              counts: {
                all: roster.length,
                inZeke: count("inZeke"),
                invited: count("invited"),
                notInZeke: count("notInZeke"),
              },
            }
          : {}),
      });
    }
    if (action === "channels") {
      if (method !== "GET") return new Response("Not found", { status: 404 });
      if (role === "guest") return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      const start = Number(url.searchParams.get("cursor") ?? "0");
      const matching = channelsOf(workspaceId).filter((channel) =>
        channel.name.toLowerCase().includes(query),
      );
      routes.channelsLimits.push(url.searchParams.get("limit"));
      const size = Number(url.searchParams.get("limit") ?? routes.channelsPageSize);
      return json(200, {
        _tag: "SlackChannelsPage",
        channels: matching.slice(start, start + size),
        nextCursor: start + size < matching.length ? String(start + size) : null,
      });
    }
    if (action === "auto-sync" || action.startsWith("auto-sync/")) {
      const listed = routes.autoSyncChannels.get(workspaceId) ?? [];
      if (action === "auto-sync" && method === "GET") {
        if (role === "guest") return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
        return json(200, {
          _tag: "SlackAutoSyncList",
          held: listed.filter((channel) => channel.autoSync?.state === "held"),
          synced: listed.filter((channel) => channel.autoSync?.state === "synced"),
        });
      }
      const expected = action === "auto-sync" ? "PUT" : "POST";
      if (method !== expected || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      const parsed: unknown = JSON.parse(body ?? "{}");
      if (action === "auto-sync") {
        if (connections.get(workspaceId)?.status !== "connected") {
          return json(409, { _tag: "SlackNotConnected", message: "Not connected." });
        }
        routes.autoSyncOn.set(workspaceId, field(parsed, "on") === true);
        return json(200, connectionOf(workspaceId, user.id));
      }
      routes.autoSyncDecisions.push(parsed);
      if (routes.autoSyncRefusal !== undefined) {
        return json(routes.autoSyncRefusal.status, {
          _tag: routes.autoSyncRefusal.tag,
          message: routes.autoSyncRefusal.message ?? "No.",
          ...routes.autoSyncRefusal.fields,
        });
      }
      const slackChannelId = decodeURIComponent(action.slice("auto-sync/".length));
      const decided = listed.find((channel) => channel.id === slackChannelId);
      if (decided === undefined) {
        return json(404, { _tag: "SlackAutoSyncNotFound", message: "No." });
      }
      routes.autoSyncChannels.set(
        workspaceId,
        listed.filter((channel) => channel !== decided),
      );
      const kind = field(parsed, "kind");
      return json(200, {
        _tag: "SlackAutoSyncDone",
        channelId: kind === "link" || kind === "create" ? crypto.randomUUID() : null,
        channel: null,
      });
    }
    if (action === "link-choices") {
      if (method !== "GET") return new Response("Not found", { status: 404 });
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      const known = channelsOf(workspaceId).some(
        (channel) => channel.id === url.searchParams.get("slackChannelId") && channel.link === null,
      );
      return known
        ? json(200, { _tag: "SlackLinkChoices", channels: routes.linkChoices })
        : json(404, { _tag: "SlackChannelNotFound", message: "No." });
    }
    const botAction = /^links\/([^/]+)\/bot$/.exec(action);
    if (botAction !== null) {
      if (!routes.botOn) {
        return new Response("Not found", { status: 404 });
      }
      if (method !== "POST" || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      if (routes.botRefusal !== undefined) {
        return json(routes.botRefusal.status, {
          _tag: routes.botRefusal.tag,
          message: routes.botRefusal.message ?? "No.",
        });
      }
      const linkId = decodeURIComponent(botAction[1] ?? "");
      const linked = channelsOf(workspaceId).find((channel) => channel.link?.id === linkId);
      if (linked?.link === null || linked?.link === undefined) {
        return json(404, { _tag: "SlackLinkNotFound", message: "No." });
      }
      linked.link = {
        id: linked.link.id,
        channel: linked.link.channel,
        attention: null,
        bot: "in",
      };
      return json(200, { _tag: "SlackLinkBotAdded", channel: { ...linked } });
    }
    if (action === "links" || action.startsWith("links/")) {
      const expected = action === "links" ? "POST" : "DELETE";
      if (method !== expected || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      if (action !== "links") {
        const linkId = decodeURIComponent(action.slice("links/".length));
        const linked = channelsOf(workspaceId).find((channel) => channel.link?.id === linkId);
        if (linked?.link === null || linked?.link === undefined) {
          return json(404, { _tag: "SlackLinkNotFound", message: "No." });
        }
        const channelId = linked.link.channel?.id ?? crypto.randomUUID();
        linked.link = null;
        return json(200, {
          _tag: "SlackChannelUnlinked",
          channelId,
          ...(routes.linkAnswersRow ? { channel: { ...linked } } : {}),
        });
      }
      if (routes.linkRefusal !== undefined) {
        return json(routes.linkRefusal.status, {
          _tag: routes.linkRefusal.tag,
          message: routes.linkRefusal.message ?? "No.",
        });
      }
      const parsed: unknown = JSON.parse(body ?? "{}");
      const target = field(parsed, "target");
      const targetChannelId = field(target, "channelId");
      const channel = channelsOf(workspaceId).find(
        (entry) => entry.id === field(parsed, "slackChannelId"),
      );
      if (channel === undefined) {
        return json(404, { _tag: "SlackChannelNotFound", message: "No." });
      }
      if (channel.link !== null) {
        return json(409, { _tag: "SlackLinkTaken", message: "Taken." });
      }
      const created = field(target, "kind") !== "existing";
      const channelId = created
        ? crypto.randomUUID()
        : typeof targetChannelId === "string"
          ? targetChannelId
          : "";
      channel.link = {
        id: `link-${channel.id}`,
        channel: {
          id: channelId,
          name: created ? channel.name : "existing",
          visibility: channel.isPrivate ? "private" : "public",
        },
        attention: null,
      };
      return json(200, {
        _tag: "SlackChannelLinked",
        linkId: channel.link.id,
        channelId,
        created,
        ...(routes.linkAnswersRow ? { channel: { ...channel } } : {}),
      });
    }
    const matchAction = /^people\/([^/]+)\/match$/.exec(action);
    if (matchAction !== null) {
      if (method !== "PUT" || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      const person = peopleOf(workspaceId).find(
        (candidate) => candidate.id === decodeURIComponent(matchAction[1] ?? ""),
      );
      if (person === undefined || person.kind === "app" || person.external) {
        return json(404, { _tag: "SlackPersonNotFound", message: "No." });
      }
      const parsed: unknown = JSON.parse(body ?? "{}");
      const kind =
        typeof parsed === "object" && parsed !== null && "kind" in parsed ? parsed.kind : undefined;
      const given =
        typeof parsed === "object" && parsed !== null && "userId" in parsed
          ? parsed.userId
          : undefined;
      if (kind !== "member" && kind !== "notInZeke" && kind !== "automatic") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      routes.matchRequests.push(parsed);
      const userId = typeof given === "string" ? given : null;
      if (kind === "notInZeke") {
        person.match = null;
        person.pinned = true;
      } else if (kind === "automatic") {
        person.pinned = false;
        if (person.match?.how === "admin") person.match = null;
      } else if (userId === null) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      } else if (person.match?.userId === userId) {
        // Nothing changes: the server keeps how they were matched.
      } else {
        const member = server.workspaces
          .find((candidate) => candidate.id === workspaceId)
          ?.roles.has(userId);
        if (member !== true) {
          return json(404, { _tag: "MemberNotFound", message: "No." });
        }
        if (
          peopleOf(workspaceId).some(
            (other) => other.id !== person.id && other.match?.userId === userId,
          )
        ) {
          return json(409, { _tag: "SlackMatchTaken", message: "Taken." });
        }
        person.match = { userId, name: `Member ${userId}`, how: "admin" };
        person.pinned = false;
      }
      return json(200, {
        _tag: "SlackPersonMatched",
        person: answerOf(person),
        ...(routes.matchAnswersMatched
          ? {
              matchedUserIds: peopleOf(workspaceId).flatMap((each) =>
                each.match === null ? [] : [each.match.userId],
              ),
            }
          : {}),
      });
    }
    if (action === "dms") {
      if (method !== "PUT" || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      const allowed = field(JSON.parse(body ?? "{}"), "allowed");
      if (typeof allowed !== "boolean") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      routes.dmSyncAllowed.set(workspaceId, allowed);
      if (!allowed) {
        for (const [key, entry] of routes.dmSyncStates.entries()) {
          if (key.startsWith(`${workspaceId}/`) && entry.state === "active") {
            routes.dmSyncStates.set(key, { ...entry, state: "off", discovering: false });
          }
        }
      }
      return json(200, connectionOf(workspaceId, user.id));
    }
    if (action === "dms/start") {
      if (method !== "POST" || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (routes.dmStartRefusal !== undefined) {
        return json(routes.dmStartRefusal.status, {
          _tag: routes.dmStartRefusal.tag,
          message: routes.dmStartRefusal.message ?? "No.",
        });
      }
      if (routes.dmSyncAllowed.get(workspaceId) === false) {
        return json(403, { _tag: "SlackDmSyncDisabled", message: "Turned off by an admin." });
      }
      const key = `${workspaceId}/${user.id}`;
      if (accounts.get(key) !== "connected") {
        return json(403, {
          _tag: "SlackAccountNeeded",
          message: "Connect your Slack account first.",
        });
      }
      const existing = routes.dmSyncStates.get(key);
      if (existing !== undefined && !existing.hasScopes) {
        return json(409, { _tag: "SlackDmScopesMissing", message: "Reconnect Slack." });
      }
      if (existing?.state === "removing") {
        return json(409, { _tag: "SlackDmSyncRemoving", message: "Removing copies." });
      }
      routes.dmSyncStates.set(key, {
        state: "active",
        revokedReason: null,
        hasScopes: true,
        discovering: true,
        totalConversations: existing?.totalConversations ?? 0,
        syncedConversations: existing?.syncedConversations ?? 0,
        removingConversations: 0,
      });
      return json(200, connectionOf(workspaceId, user.id));
    }
    if (action === "dms/stop") {
      if (method !== "POST" || headers["content-type"] !== "application/json") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      const removeCopies = field(JSON.parse(body ?? "{}"), "removeCopies");
      if (typeof removeCopies !== "boolean") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      const key = `${workspaceId}/${user.id}`;
      const existing = routes.dmSyncStates.get(key);
      routes.dmSyncStates.set(key, {
        state: removeCopies ? "removing" : "off",
        revokedReason: null,
        hasScopes: existing?.hasScopes ?? true,
        discovering: false,
        totalConversations: existing?.totalConversations ?? 0,
        syncedConversations: existing?.syncedConversations ?? 0,
        removingConversations: removeCopies ? 2 : 0,
      });
      return json(200, connectionOf(workspaceId, user.id));
    }
    if (action === "shared-channels") {
      if (!routes.botOn) {
        return new Response("Not found", { status: 404 });
      }
      if (
        (method !== "PUT" && method !== "POST") ||
        headers["content-type"] !== "application/json"
      ) {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      if (!canManageSlack(role)) {
        return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
      }
      if (routes.sharedChannelsRefusal !== undefined) {
        return json(routes.sharedChannelsRefusal.status, {
          _tag: routes.sharedChannelsRefusal.tag,
          message: routes.sharedChannelsRefusal.message ?? "No.",
        });
      }
      if (connections.get(workspaceId)?.status !== "connected") {
        return json(409, { _tag: "SlackNotConnected", message: "Not connected." });
      }
      const parsed: unknown = JSON.parse(body ?? "{}");
      if (method === "PUT") {
        const enabled = field(parsed, "enabled");
        if (typeof enabled !== "boolean") {
          return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
        }
        const current = routes.sharedChannels.get(workspaceId) ?? {
          enabled: false,
          hasScopes: false,
        };
        if (enabled && !current.hasScopes) {
          return json(409, {
            _tag: "SlackSharedChannelsScopesMissing",
            message: "Approve Zeke Sync with shared-channel permissions in Settings › Slack first.",
          });
        }
        routes.sharedChannels.set(workspaceId, { ...current, enabled });
        return json(200, connectionOf(workspaceId, user.id));
      }
      const current = routes.sharedChannels.get(workspaceId) ?? {
        enabled: false,
        hasScopes: false,
      };
      if (!current.enabled) {
        return json(403, {
          _tag: "SlackSharedChannelsDisabled",
          message: "Turn on shared channels in Settings › Slack first.",
        });
      }
      if (!current.hasScopes) {
        return json(409, {
          _tag: "SlackSharedChannelsScopesMissing",
          message: "Approve Zeke Sync with shared-channel permissions in Settings › Slack first.",
        });
      }
      const name = field(parsed, "name");
      const recipientEmail = field(parsed, "recipientEmail");
      const rawVisibility = field(parsed, "visibility");
      const visibility = rawVisibility === "public" ? "public" : "private";
      if (typeof name !== "string" || typeof recipientEmail !== "string") {
        return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
      }
      const channelId = crypto.randomUUID();
      routes.onSharedChannelCreated?.({
        id: channelId,
        workspaceId,
        name,
        visibility,
        recipientEmail,
        creatorId: user.id,
        createdAt: connectedAt,
      });
      return json(200, {
        _tag: "SlackSharedChannelCreated",
        linkId: crypto.randomUUID(),
        channel: {
          _tag: "Channel",
          id: channelId,
          name,
          visibility,
          isGeneral: false,
          isInChannel: true,
          isCreator: true,
          memberCount: 1,
          slack: {
            channelName: name,
            synced: true,
            botPosts: true,
            sharedInvite: {
              recipientEmail,
              status: "pending",
              createdAt: connectedAt,
              resolvedAt: null,
            },
          },
        },
      });
    }
    if (method !== "POST" || headers["content-type"] !== "application/json") {
      return json(400, { _tag: "InvalidWorkspaceRequest", message: "Bad." });
    }
    if (action === "account/disconnect") {
      accounts.delete(`${workspaceId}/${user.id}`);
      return json(200, connectionOf(workspaceId, user.id));
    }
    const parsedStart: unknown = action === "connect" ? JSON.parse(body ?? "{}") : {};
    const purpose =
      typeof parsedStart === "object" &&
      parsedStart !== null &&
      "purpose" in parsedStart &&
      parsedStart.purpose === "own"
        ? "own"
        : "workspace";
    if (
      (purpose === "workspace" && !canManageSlack(role)) ||
      (purpose === "own" && action === "connect" && routes.ownStartRefused)
    ) {
      return json(403, { _tag: "WorkspaceActionNotAllowed", message: "" });
    }
    if (action === "refresh") {
      if (connections.get(workspaceId)?.status !== "connected") {
        return json(409, { _tag: "SlackNotConnected", message: "Not connected." });
      }
      routes.refreshes += 1;
      return json(200, connectionOf(workspaceId, user.id));
    }
    if (action === "connect") {
      if (!routes.available) {
        return json(409, { _tag: "SlackNotSetUp", message: "Not set up." });
      }
      if (purpose === "own" && connections.get(workspaceId)?.status !== "connected") {
        return json(409, { _tag: "SlackNotConnected", message: "Not connected." });
      }
      if (
        purpose === "own" &&
        field(parsedStart, "dms") === true &&
        routes.dmSyncAllowed.get(workspaceId) === false
      ) {
        return json(403, { _tag: "SlackDmSyncDisabled", message: "Turned off by an admin." });
      }
      const number = attempts.length + 1;
      const code = `FakeFinishCode${String(number).padStart(29, "0")}`;
      const id = `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
      const sharedChannels =
        purpose === "workspace" && field(parsedStart, "sharedChannels") === true;
      attempts.push({
        id,
        workspaceId,
        userId: user.id,
        code,
        purpose,
        sharedChannels,
        used: false,
      });
      return json(200, {
        _tag: "SlackConnectStarted",
        authorizeUrl: `https://slack.com/oauth/v2/authorize?client_id=0000.0001&state=fake-state-${number}`,
        attemptId: id,
      });
    }
    const current = connections.get(workspaceId);
    if (current !== undefined && current.status === "connected") {
      connections.set(workspaceId, { ...current, status: "disconnected", disconnectedBy: "admin" });
    }
    for (const key of accounts.keys()) {
      if (key.startsWith(`${workspaceId}/`)) accounts.delete(key);
    }
    return json(200, connectionOf(workspaceId, user.id));
  };

  return Object.assign(routes, {
    /** The person approves at Slack: answers the finish code the server's page would show. */
    approve: () => attempts.at(-1)?.code ?? "",
    /** The same, with the attempt's id, as the page's link carries them. */
    approveLink: (index = attempts.length - 1) => ({
      code: attempts[index]?.code ?? "",
      attemptId: attempts[index]?.id,
    }),
  });
};

export type SlackRoutes = ReturnType<typeof installSlackRoutes>;

/** Collects every Slack view the window would have been sent. */
export const makeSlackListener = () => {
  const views: Array<SlackView> = [];
  const layer = Layer.succeed(
    SlackListener,
    SlackListener.of({ changed: (view) => Effect.sync(() => views.push(view)) }),
  );
  return Object.assign(views, { layer });
};

/**
 * `Slack` on top of `Workspaces` and `Accounts`, as the app builds them;
 * the browser is the world's.
 */
export const slackLayer = (
  world: TestWorld,
  workspacesWorld: WorkspacesWorld,
  slackViews: ReturnType<typeof makeSlackListener>,
  options: { accounts?: AccountsOptions; build?: "development" | "installed" } = {},
) => {
  const server = ServerApi.layer({
    serverAddress: serverAddressOf(options.accounts),
    scheme,
    fetch: world.server.fetch,
  });
  return Slack.layer({ build: options.build ?? "development" }).pipe(
    Layer.provide([server, world.browser.layer, slackViews.layer]),
    Layer.provideMerge(workspacesLayer(world, workspacesWorld, options.accounts)),
  );
};

/** Waits until the Slack view satisfies `done`, letting background work run. */
export const waitForSlack = (done: (view: SlackView) => boolean) =>
  Effect.gen(function* () {
    const slack = yield* Slack;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = yield* slack.view;
      if (done(view)) return view;
      yield* settle;
    }
    return yield* Effect.die(
      new Error(
        `The Slack view never reached the expected state: ${JSON.stringify(yield* slack.view)}`,
      ),
    );
  });
