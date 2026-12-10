import {
  canBrowseChannels,
  canCreateChannels,
  canJoinChannel,
} from "@zeke/shared/workspacePermissions";
import { isArchivedChannel, newChannelOf } from "../lib/channelManagementModel.ts";
import { channelFailureSentence } from "../lib/failureCopy.ts";
import type { Channel, WorkspaceRole } from "../lib/wire.ts";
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
 * Browse channels and Create channel: the workspace's public channels
 * (never loaded for a guest, whom the server refuses), joining one, and
 * making one. The person's own channels stay the workspace controller's;
 * a join or a create hands it the server's answer, so Home shows it at
 * once. Another workspace or account starts over; a new token for the same
 * workspace keeps what loaded.
 */

export interface ChannelsBrowseSnapshot {
  /** `idle` while unbound or for a guest, who browses nothing. */
  readonly status: "idle" | "loading" | "ready" | "error";
  /** Every public channel, whether the person is in it or not. */
  readonly publicChannels: ReadonlyArray<Channel>;
  readonly problem: string | null;
  /** The channel being joined, or `null`. */
  readonly joiningId: string | null;
  readonly creating: boolean;
}

const initialSnapshot: ChannelsBrowseSnapshot = {
  status: "idle",
  publicChannels: [],
  problem: null,
  joiningId: null,
  creating: false,
};

export const createChannelsBrowseController = (services: ManagementServices) => {
  const { api, workspace } = services;
  let snapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  /** Grows with every rebind to another place: an answer from before it is dropped. */
  let generation = 0;
  /** Grows with every load, so only the newest load's answer shows. */
  let loads = 0;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<ChannelsBrowseSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  /** Whether the workspace controller is still in the account and workspace `bound` was for. */
  const stillIn = (bound: WorkspaceBinding) => {
    const { accountId, workspaceId } = workspace.getSnapshot();
    return accountId === bound.accountId && workspaceId === bound.workspaceId;
  };

  const mayBrowse = () => {
    const role = services.workspaceRole();
    return role !== null && canBrowseChannels(role);
  };

  const load = async () => {
    const bound = binding;
    if (bound === null || !mayBrowse()) {
      update({ status: "idle" });
      return;
    }
    loads += 1;
    const started = generation;
    const serial = loads;
    update({ status: "loading", problem: null });
    const result = await api.listPublicChannels(bound.token, bound.workspaceId);
    if (current(started) === null || serial !== loads) {
      return;
    }
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      update({ status: "error", problem: channelFailureSentence(result.error) });
      return;
    }
    update({ status: "ready", publicChannels: result.value.channels, problem: null });
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const keep = sameWorkspace(binding, next);
    binding = next;
    if (keep) {
      return;
    }
    generation += 1;
    snapshot = initialSnapshot;
    update({});
    void load();
  };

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
        detach = workspace.attach({ bind, heard: () => undefined, liveStatus: () => undefined });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      binding = null;
      generation += 1;
      snapshot = initialSnapshot;
    },

    /** Loads the public channels again, as pulling down does. */
    reload: load,

    /** The person's role arrived or changed (`null` while unknown): loads what it held back. */
    roleChanged: (known: WorkspaceRole | null) => {
      if (known !== null && snapshot.status === "idle") {
        void load();
      }
    },

    /** Joins a public channel; the person's lists come back from the server with it. */
    join: async (channelId: string): Promise<ActionResult> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      const role = services.workspaceRole();
      const channel =
        snapshot.publicChannels.find(({ id }) => id === channelId) ??
        workspace.getSnapshot().channels.find(({ id }) => id === channelId);
      if (
        role === null ||
        channel === undefined ||
        !canJoinChannel({
          kind: "channel",
          role,
          visibility: channel.visibility,
          isArchived: isArchivedChannel(channel),
        })
      ) {
        return { ok: false, problem: notAllowedProblem };
      }
      if (snapshot.joiningId !== null) {
        return { ok: false, problem: busyProblem };
      }
      const started = generation;
      const favBefore = workspace.favoriteVersion();
      update({ joiningId: channelId });
      const result = await api.joinChannel(bound.token, bound.workspaceId, channelId);
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      update({ joiningId: null });
      if (!result.ok) {
        noteFailure(services, bound, result.error);
        return { ok: false, problem: channelFailureSentence(result.error) };
      }
      workspace.applyChannelList(result.value, favBefore);
      return { ok: true, value: undefined };
    },

    /**
     * Creates a channel from the form, checked as the server checks it
     * first; answers the new channel, already in Home's list.
     */
    create: async (form: {
      readonly name: string;
      readonly visibility: Channel["visibility"];
      readonly description: string;
    }): Promise<ActionResult<Channel>> => {
      const bound = binding;
      if (bound === null) {
        return { ok: false, problem: switchedProblem };
      }
      const role = services.workspaceRole();
      if (role === null || !canCreateChannels(role)) {
        return { ok: false, problem: notAllowedProblem };
      }
      if (snapshot.creating) {
        return { ok: false, problem: busyProblem };
      }
      const request = newChannelOf(form);
      if (!request.ok) {
        return request;
      }
      const started = generation;
      update({ creating: true });
      const result = await api.createChannel(bound.token, bound.workspaceId, request.value);
      if (result.ok && stillIn(bound)) {
        // The channel exists whether or not Browse still shows: Home lists it.
        workspace.putChannel(result.value);
      }
      if (current(started) === null) {
        return { ok: false, problem: switchedProblem };
      }
      update({ creating: false });
      if (!result.ok) {
        noteFailure(services, bound, result.error);
        return { ok: false, problem: channelFailureSentence(result.error) };
      }
      const channel = result.value;
      if (channel.visibility === "public") {
        update({
          publicChannels: [
            ...snapshot.publicChannels.filter(({ id }) => id !== channel.id),
            channel,
          ],
        });
      }
      return { ok: true, value: channel };
    },
  };
};

export type ChannelsBrowseController = ReturnType<typeof createChannelsBrowseController>;
