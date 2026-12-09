import { normalizeChannelDescription } from "@zeke/shared/channelNames";
import type { RetentionChoice } from "@zeke/shared/messageRetention";
import {
  canRemoveMemberFrom,
  channelAbilitiesOf,
  channelDescriptionProblem,
  channelNameProblem,
} from "../lib/channelManagementModel.ts";
import { channelFailureSentence } from "../lib/failureCopy.ts";
import { canSetChannelRetention } from "../lib/workspaceSettingsModel.ts";
import type { ApiFailure, ApiResult } from "../lib/apiClient.ts";
import type { Channel, ChannelMember, ChannelMemberList, WorkspaceRole } from "../lib/wire.ts";
import {
  busyProblem,
  type ManagementServices,
  notAllowedProblem,
  noteFailure,
  sameWorkspace,
} from "./managementServices.ts";
import {
  type ActionResult,
  sameBinding,
  switchedProblem,
  type WorkspaceBinding,
} from "./workspaceController.ts";

/**
 * One channel's details: the channel as the person's lists hold it (or,
 * for a public channel they only see, as Browse lists it), its people, and
 * the writes on it. Each write is asked of the shared permission rules
 * first, one at a time, and its answer replaces what showed: the workspace
 * controller's list for a channel the person is in, so Home and the
 * channel's header change with it.
 *
 * It belongs to the account and workspace it opened in: another one
 * closes it (`closed`), and the screen goes back. A new token for the same
 * workspace keeps it.
 */

export type ChannelWrite =
  "rename" | "description" | "archive" | "leave" | "add" | "remove" | "retention";

export interface ChannelDetailsSnapshot {
  /**
   * `loading` until the channel is found; `error` when looking for it
   * failed (offline, or the server did not answer) and can be tried again;
   * `gone` when the server says the person can no longer see it; `left`
   * once they left it here; `closed` after another workspace or account.
   */
  readonly status: "loading" | "ready" | "error" | "gone" | "left" | "closed";
  readonly channel: Channel | null;
  /** Why the channel could not be looked for, while `error`. */
  readonly problem: string | null;
  /** The channel's people, or `null` until they loaded. */
  readonly members: ReadonlyArray<ChannelMember> | null;
  /** Why the people could not load, or `null`. */
  readonly membersProblem: string | null;
  /** The write on its way, or `null`. */
  readonly busy: ChannelWrite | null;
  /** Whom the `remove` on its way is for. */
  readonly removingUserId: string | null;
}

const initialSnapshot: ChannelDetailsSnapshot = {
  status: "loading",
  channel: null,
  problem: null,
  members: null,
  membersProblem: null,
  busy: null,
  removingUserId: null,
};

export const createChannelDetailsController = (services: ManagementServices, channelId: string) => {
  const { api, workspace } = services;
  let snapshot = initialSnapshot;
  /** The account and workspace it opened in, fixed by its first binding. */
  let place: WorkspaceBinding | null = null;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  /** Grows with every member load or member write so older loads never overwrite newer writes. */
  let membersVersion = 0;
  /** A public channel the person sees without being in it, as Browse listed it. */
  let viewed: Channel | null = null;
  let detach: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<ChannelDetailsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const listed = () => workspace.getSnapshot().channels.find(({ id }) => id === channelId);

  /** The channel to show: the person's own entry wins over Browse's. */
  const follow = () => {
    if (snapshot.status === "closed" || snapshot.status === "left") {
      return;
    }
    const channel = listed() ?? viewed;
    if (channel !== undefined && channel !== null && channel !== snapshot.channel) {
      update({ channel, status: "ready", problem: null });
    }
  };

  const role = (): WorkspaceRole | null => services.workspaceRole();

  /** Finds a channel missing from the person's lists among the public ones (never for a guest). */
  const findViewed = async (started: number, bound: WorkspaceBinding) => {
    const result = await api.listPublicChannels(bound.token, bound.workspaceId);
    if (current(started) === null || listed() !== undefined) {
      return;
    }
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      // Not finding out is not the same as not there: offline stays retryable.
      if (snapshot.channel === null) {
        update({ status: "error", problem: channelFailureSentence(result.error) });
      }
      return;
    }
    viewed = result.value.channels.find(({ id }) => id === channelId) ?? null;
    if (viewed === null) {
      update({ status: "gone" });
      return;
    }
    follow();
  };

  const loadMembers = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    membersVersion += 1;
    const serial = membersVersion;
    const result = await api.listChannelMembers(bound.token, bound.workspaceId, channelId);
    if (current(started) === null || serial !== membersVersion) {
      return;
    }
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      if (result.error.kind === "refused" && result.error.tag === "ChannelNotFound") {
        update({ status: "gone" });
        return;
      }
      update({ membersProblem: channelFailureSentence(result.error) });
      return;
    }
    update({ members: result.value.members, membersProblem: null });
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    generation += 1;
    const started = generation;
    const newToken = sameWorkspace(binding, next);
    binding = next;
    if (next === null) {
      return;
    }
    if (snapshot.status === "closed" || (place !== null && !sameWorkspace(place, next))) {
      binding = null;
      update({ ...initialSnapshot, status: "closed" });
      return;
    }
    place = next;
    if (snapshot.busy !== null) {
      // A write that started on the old token is dropped; the lists say what happened.
      update({ busy: null, removingUserId: null });
    }
    if (newToken && snapshot.members !== null) {
      return;
    }
    follow();
    if (listed() === undefined) {
      const viewer = role();
      if (viewer === "guest") {
        update({ status: "gone" });
      } else {
        void findViewed(started, next);
      }
    }
    void loadMembers();
  };

  /** One write at a time, checked against the binding it started in. */
  const write = async <A>(
    kind: ChannelWrite,
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A) => void,
    extra: Partial<ChannelDetailsSnapshot> = {},
  ): Promise<ActionResult> => {
    const bound = binding;
    if (bound === null || snapshot.status === "closed") {
      return { ok: false, problem: switchedProblem };
    }
    if (snapshot.busy !== null) {
      return { ok: false, problem: busyProblem };
    }
    const started = generation;
    update({ busy: kind, ...extra });
    const result = await send(bound);
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    update({ busy: null, removingUserId: null });
    if (!result.ok) {
      return failed(bound, result.error);
    }
    apply(result.value);
    return { ok: true, value: undefined };
  };

  const failed = (bound: WorkspaceBinding, failure: ApiFailure): ActionResult => {
    noteFailure(services, bound, failure);
    if (failure.kind === "refused" && failure.tag === "ChannelNotFound") {
      update({ status: "gone" });
    }
    return { ok: false, problem: channelFailureSentence(failure) };
  };

  /** Shows a channel a write answered, in the person's lists when it is there. */
  const applyChannel = (channel: Channel) => {
    if (listed() !== undefined) {
      workspace.putChannel(channel);
    } else {
      viewed = channel;
    }
    update({ channel: listed() ?? channel });
  };

  const applyMembers = (list: ChannelMemberList) => {
    membersVersion += 1;
    update({ members: list.members, membersProblem: null });
    const channel = snapshot.channel;
    if (channel !== null && channel.memberCount !== list.members.length) {
      applyChannel({ ...channel, memberCount: list.members.length });
    }
  };

  /** The channel and what the person may do to it, or why they may not. */
  const abilities = () => {
    const channel = snapshot.channel;
    const viewer = role();
    return channel === null || viewer === null
      ? null
      : { channel, viewer, can: channelAbilitiesOf(channel, viewer) };
  };

  const refused: ActionResult = { ok: false, problem: notAllowedProblem };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start: () => {
      if (detach === null) {
        unsubscribe = workspace.subscribe(follow);
        detach = workspace.attach({ bind, heard: () => undefined, liveStatus: () => undefined });
      }
    },

    stop: () => {
      detach?.();
      unsubscribe?.();
      detach = null;
      unsubscribe = null;
      binding = null;
      generation += 1;
    },

    /** Loads the channel's people again. */
    reloadMembers: loadMembers,

    /** Looks for the channel again after it could not be looked for (`error`). */
    retry: () => {
      const bound = binding;
      if (bound === null || snapshot.status !== "error") {
        return;
      }
      update({ status: "loading", problem: null });
      void findViewed(generation, bound);
      if (snapshot.members === null) {
        void loadMembers();
      }
    },

    rename: (name: string): Promise<ActionResult> => {
      const allowed = abilities();
      if (allowed === null || !allowed.can.rename) {
        return Promise.resolve(refused);
      }
      const problem = channelNameProblem(name, true);
      if (problem !== undefined) {
        return Promise.resolve({ ok: false, problem });
      }
      if (name === allowed.channel.name) {
        return Promise.resolve({ ok: true, value: undefined });
      }
      return write(
        "rename",
        (bound) => api.renameChannel(bound.token, bound.workspaceId, channelId, name),
        applyChannel,
      );
    },

    /** Saves what the channel is for; blank saves none. */
    setDescription: (text: string): Promise<ActionResult> => {
      const allowed = abilities();
      if (allowed === null || !allowed.can.editDescription) {
        return Promise.resolve(refused);
      }
      const problem = channelDescriptionProblem(text);
      if (problem !== undefined) {
        return Promise.resolve({ ok: false, problem });
      }
      const description = normalizeChannelDescription(text);
      if (description === (allowed.channel.description ?? null)) {
        return Promise.resolve({ ok: true, value: undefined });
      }
      return write(
        "description",
        (bound) =>
          api.setChannelDescription(bound.token, bound.workspaceId, channelId, description),
        applyChannel,
      );
    },

    setArchived: (archived: boolean): Promise<ActionResult> => {
      const allowed = abilities();
      if (allowed === null || allowed.can.archive !== (archived ? "archive" : "unarchive")) {
        return Promise.resolve(refused);
      }
      return write(
        "archive",
        (bound) => api.setChannelArchived(bound.token, bound.workspaceId, channelId, archived),
        applyChannel,
      );
    },

    /**
     * Sets the channel's own "Keep messages", or follows the workspace again
     * with `null` (owners and admins). The screen asks first for a shorter
     * time; this saves what it is given.
     */
    setRetention: (keep: RetentionChoice | null): Promise<ActionResult> => {
      const channel = snapshot.channel;
      const viewer = role();
      if (channel === null || viewer === null || !canSetChannelRetention(channel, viewer)) {
        return Promise.resolve(refused);
      }
      if ((channel.messageRetention?.own ?? null) === keep) {
        return Promise.resolve({ ok: true, value: undefined });
      }
      return write(
        "retention",
        (bound) => api.setChannelRetention(bound.token, bound.workspaceId, channelId, keep),
        applyChannel,
      );
    },

    /** Leaves the channel; the person's lists come back without it, and the screen goes Home. */
    leave: (): Promise<ActionResult> => {
      const allowed = abilities();
      if (allowed === null || !allowed.can.leave) {
        return Promise.resolve(refused);
      }
      const favBefore = workspace.favoriteVersion();
      return write(
        "leave",
        (bound) => api.leaveChannel(bound.token, bound.workspaceId, channelId),
        (list) => {
          workspace.applyChannelList(list, favBefore);
          update({ status: "left" });
        },
      );
    },

    addMember: (userId: string): Promise<ActionResult> => {
      const allowed = abilities();
      const target = workspace.getSnapshot().members.find((member) => member.userId === userId);
      const may =
        allowed !== null &&
        target !== undefined &&
        (target.role === "guest" ? allowed.can.addGuests : allowed.can.addPeople);
      if (!may) {
        return Promise.resolve(refused);
      }
      return write(
        "add",
        (bound) => api.addChannelMember(bound.token, bound.workspaceId, channelId, userId),
        applyMembers,
      );
    },

    removeMember: (userId: string): Promise<ActionResult> => {
      const allowed = abilities();
      const target = snapshot.members?.find((member) => member.userId === userId);
      const viewerId = workspace.getSnapshot().accountId ?? "";
      if (
        allowed === null ||
        target === undefined ||
        !canRemoveMemberFrom(allowed.channel, allowed.viewer, viewerId, target)
      ) {
        return Promise.resolve(refused);
      }
      return write(
        "remove",
        (bound) => api.removeChannelMember(bound.token, bound.workspaceId, channelId, userId),
        applyMembers,
        { removingUserId: userId },
      );
    },
  };
};

export type ChannelDetailsController = ReturnType<typeof createChannelDetailsController>;
