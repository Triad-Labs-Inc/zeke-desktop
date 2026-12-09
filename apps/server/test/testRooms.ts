import { Effect } from "effect";
import type * as Headers from "effect/http/Headers";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  admitCountInWindow,
  admitOf,
  emailInviteLimit,
  type LimitWindow,
  type LinkPreviewFetch,
  linkPreviewLimits,
  reactionLimit,
  slackReadsLimit,
  type WindowLimit,
} from "../src/live/windowLimits.ts";
import {
  admitSlackDownloadOf,
  noSlackDownloads,
  releaseSlackDownloadOf,
  type SlackDownloadLimits,
} from "../src/live/slackDownloadLimits.ts";
import type { RoomCheck, RoomCommand } from "../src/live/roomProtocol.ts";
import { Rooms, type RoomTransport } from "../src/Rooms.ts";

/**
 * A `Rooms` for route tests: the real `Rooms.make` over a transport that
 * records what reaches it. Background work runs inline, so a test sees
 * what a route told the room as soon as the route has answered.
 */

export interface RecordedRooms {
  readonly rooms: Rooms["Service"];
  /** Every command the routes told a room, in order. */
  readonly told: Array<{ readonly workspaceId: string; readonly command: RoomCommand }>;
  readonly checks: Array<{ readonly workspaceId: string; readonly input: RoomCheck }>;
  /** The headers of every upgrade request forwarded to a room. */
  readonly connects: Array<{ readonly workspaceId: string; readonly headers: Headers.Headers }>;
  /** The workspace of every time a route asked a room who is online. */
  readonly onlineAsks: Array<string>;
  /** Who the rooms answer is online; empty unless a test sets it. */
  readonly online: Array<string>;
  /** Who the rooms answer is online on desktop; defaults to `online` when unset. */
  readonly desktopOnline: { current: Array<string> | undefined };
  /** The workspace and user of every reaction a route asked a room to count. */
  readonly reactionAsks: Array<{ readonly workspaceId: string; readonly userId: string }>;
  /** Every link preview fetch the server asked a room to count. */
  readonly linkPreviewAsks: Array<{
    readonly workspaceId: string;
    readonly userId: string;
    readonly kind: LinkPreviewFetch;
  }>;
  /**
   * The rooms' Slack download limits, by workspace: a test clears it to
   * start a new minute, as the room would after its window.
   */
  readonly slackDownloads: Map<string, SlackDownloadLimits>;
  /**
   * The rooms' windows of asks of reads from Slack, by workspace: a test
   * clears it to start a new minute, as the room would after its window.
   */
  readonly slackReads: Map<string, Map<string, LimitWindow>>;
  /** The workspace and user of every ask of reads from Slack a route asked a room to count. */
  readonly slackReadsAsks: Array<{ readonly workspaceId: string; readonly userId: string }>;
  /**
   * What the rooms answer an ask of reads from Slack with, when a test sets
   * it (a room that fails or never answers); their own count otherwise.
   */
  readonly slackReadsAnswer: { current: Effect.Effect<boolean, unknown> | undefined };
  /** The rooms' per-workspace email invite rate-limit windows. */
  readonly emailInviteWindows: Map<string, LimitWindow>;
  /** Every email invite count ask sent to a room. */
  readonly emailInviteAsks: Array<{ readonly workspaceId: string; readonly count: number }>;
  /** Override for `admitEmailInvites`, when a test wants to simulate room failure/limit. */
  readonly emailInviteAnswer: { current: Effect.Effect<boolean, unknown> | undefined };
  /**
   * Background work runs inline unless a test sets `hold`: then it waits in
   * `held` until the test runs it, so the test sees what a request or a
   * queue message did before its background work.
   */
  readonly background: { hold: boolean; readonly held: Array<Effect.Effect<void>> };
}

/**
 * The status a forwarded upgrade answers with. A real room answers 101,
 * which a `Response` outside a Worker cannot carry.
 */
export const fakeRoomStatus = 299;

/** Records what the routes send to the rooms; `transport` replaces any part of it. */
export const makeRecordingRooms = (transport: Partial<RoomTransport> = {}): RecordedRooms => {
  const told: RecordedRooms["told"] = [];
  const checks: RecordedRooms["checks"] = [];
  const connects: RecordedRooms["connects"] = [];
  const onlineAsks: Array<string> = [];
  const online: Array<string> = [];
  const desktopOnline: RecordedRooms["desktopOnline"] = { current: undefined };
  const reactionAsks: RecordedRooms["reactionAsks"] = [];
  const linkPreviewAsks: RecordedRooms["linkPreviewAsks"] = [];
  const background: RecordedRooms["background"] = { hold: false, held: [] };
  // The rooms' own fixed windows, per workspace and limit, by the wall clock.
  const windows = new Map<string, Map<string, LimitWindow>>();
  const admit = (workspaceId: string, name: string, userId: string, rule: WindowLimit) => {
    const key = `${workspaceId} ${name}`;
    const held = windows.get(key) ?? new Map<string, LimitWindow>();
    windows.set(key, held);
    return admitOf(held, userId, Date.now(), rule);
  };
  // The room's Slack download limits, per workspace, by the wall clock.
  const slackDownloads = new Map<string, SlackDownloadLimits>();
  const slackDownloadsOf = (workspaceId: string) => {
    const limits = slackDownloads.get(workspaceId) ?? noSlackDownloads();
    slackDownloads.set(workspaceId, limits);
    return limits;
  };
  // The rooms' windows of asks of reads from Slack, per workspace, by the wall clock.
  const slackReads = new Map<string, Map<string, LimitWindow>>();
  const slackReadsAsks: RecordedRooms["slackReadsAsks"] = [];
  const slackReadsAnswer: RecordedRooms["slackReadsAnswer"] = { current: undefined };
  const emailInviteWindows = new Map<string, LimitWindow>();
  const emailInviteAsks: RecordedRooms["emailInviteAsks"] = [];
  const emailInviteAnswer: RecordedRooms["emailInviteAnswer"] = { current: undefined };
  const rooms = Rooms.make({
    forward: (workspaceId, request) =>
      Effect.sync(() => {
        connects.push({ workspaceId, headers: request.headers });
        return HttpServerResponse.text("room", { status: fakeRoomStatus });
      }),
    check: (workspaceId, input) => Effect.sync(() => void checks.push({ workspaceId, input })),
    tell: (workspaceId, command) => Effect.sync(() => void told.push({ workspaceId, command })),
    online: (workspaceId) =>
      Effect.sync(() => {
        onlineAsks.push(workspaceId);
        return [...online];
      }),
    desktopOnline: (workspaceId) =>
      Effect.sync(() => {
        onlineAsks.push(workspaceId);
        return [...(desktopOnline.current ?? online)];
      }),
    admitReaction: (workspaceId, userId) =>
      Effect.sync(() => {
        reactionAsks.push({ workspaceId, userId });
        return admit(workspaceId, "reaction", userId, reactionLimit);
      }),
    admitLinkPreview: (workspaceId, userId, kind) =>
      Effect.sync(() => {
        linkPreviewAsks.push({ workspaceId, userId, kind });
        return admit(workspaceId, kind, userId, linkPreviewLimits[kind]);
      }),
    admitSlackDownload: (workspaceId, lease) =>
      Effect.sync(() => admitSlackDownloadOf(slackDownloadsOf(workspaceId), lease, Date.now())),
    admitSlackReads: (workspaceId, userId) =>
      Effect.suspend(() => {
        slackReadsAsks.push({ workspaceId, userId });
        if (slackReadsAnswer.current !== undefined) {
          return slackReadsAnswer.current;
        }
        const held = slackReads.get(workspaceId) ?? new Map<string, LimitWindow>();
        slackReads.set(workspaceId, held);
        return Effect.succeed(admitOf(held, userId, Date.now(), slackReadsLimit));
      }),
    admitEmailInvites: (workspaceId, count) =>
      Effect.suspend(() => {
        emailInviteAsks.push({ workspaceId, count });
        if (emailInviteAnswer.current !== undefined) {
          return emailInviteAnswer.current;
        }
        const admitted = admitCountInWindow(
          emailInviteWindows.get(workspaceId),
          Date.now(),
          emailInviteLimit,
          count,
        );
        if (admitted.window === undefined) {
          emailInviteWindows.delete(workspaceId);
        } else {
          emailInviteWindows.set(workspaceId, admitted.window);
        }
        return Effect.succeed(admitted.allowed);
      }),
    releaseSlackDownload: (workspaceId, lease) =>
      Effect.sync(() => releaseSlackDownloadOf(slackDownloadsOf(workspaceId), lease)),
    inBackground: (effect) =>
      background.hold ? Effect.sync(() => void background.held.push(effect)) : effect,
    ...transport,
  });
  return {
    rooms,
    told,
    checks,
    connects,
    onlineAsks,
    online,
    desktopOnline,
    reactionAsks,
    linkPreviewAsks,
    slackDownloads,
    slackReads,
    slackReadsAsks,
    slackReadsAnswer,
    emailInviteWindows,
    emailInviteAsks,
    emailInviteAnswer,
    background,
  };
};

/** `message` without its position, after checking it is a whole number of 1 or more. */
const checkedWithoutPosition = <T extends { readonly position?: number | null }>(message: T) => {
  const { position, ...rest } = message;
  if (typeof position !== "number" || !Number.isSafeInteger(position) || position < 1) {
    throw new Error(`A notice's position is not a position: ${String(position)}.`);
  }
  return rest;
};

/**
 * `command` without the channel's largest position its `ChannelMessage`
 * (and a `NotesRefreshed`'s message) carries, after checking it is one: a
 * whole number of 1 or more. For tests about what else a notice says,
 * whose positions come from the clock.
 */
export const withoutPosition = (command: RoomCommand): RoomCommand => {
  if (command.kind === "ChannelMessage") {
    return checkedWithoutPosition(command);
  }
  if (command.kind === "NotesRefreshed" && command.thenMessage !== null) {
    return { ...command, thenMessage: checkedWithoutPosition(command.thenMessage) };
  }
  return command;
};
