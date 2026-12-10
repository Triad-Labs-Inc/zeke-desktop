import type { RetentionChoice } from "@zeke/shared/messageRetention";
import {
  canChangeLinkPreviews,
  canChangeMessageRetention,
  canLeaveWorkspace,
  canRenameWorkspace,
  canSeeStorage,
} from "@zeke/shared/workspacePermissions";
import type { ApiFailure, ApiResult } from "../lib/apiClient.ts";
import { failureSentence, settingsFailureSentence } from "../lib/failureCopy.ts";
import type { Workspace, WorkspaceList, WorkspaceRole, WorkspaceStorage } from "../lib/wire.ts";
import { workspaceNameProblem } from "../lib/workspaceName.ts";
import { linkPreviewsOn, workspaceKeepOf } from "../lib/workspaceSettingsModel.ts";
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
 * Workspace settings: its name, "Show link previews", "Keep messages",
 * its file storage, and leaving it. Each write is asked of the shared
 * permission rules first, one at a time, and checked against the account
 * and workspace it started in; the workspace the server answers replaces
 * the session's entry (`savedWorkspace`), so every screen shows it.
 *
 * Storage loads only for the owner and admins (`canSeeStorage`), whom the
 * server alone answers. Another workspace or account forgets everything
 * and loads again; a new token for the same workspace keeps it.
 */

export interface WorkspaceSettingsServices extends ManagementServices {
  /** The session's entry of the bound workspace, or `null` while unknown. */
  readonly currentWorkspace: () => Workspace | null;
  /** The server answered the workspace after a write: the session shows it, if still its account's. */
  readonly savedWorkspace: (binding: WorkspaceBinding, workspace: Workspace) => void;
  /** The person left the workspace: the session shows the workspaces the server answered without it. */
  readonly leftWorkspace: (binding: WorkspaceBinding, remaining: WorkspaceList) => Promise<void>;
  /** The person may no longer be in the workspace: the session loads the workspaces again. */
  readonly workspacesChanged: () => void;
  /** How many messages wait to be sent in the bound workspace. */
  readonly unsentCount: (binding: WorkspaceBinding) => Promise<number>;
}

export type SettingsWrite = "rename" | "link-previews" | "retention" | "leave";

export interface StorageView {
  /** `idle` while unbound or for someone who may not see it. */
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly storage: WorkspaceStorage | null;
  readonly problem: string | null;
}

export interface WorkspaceSettingsSnapshot {
  readonly storage: StorageView;
  /** The write on its way, or `null`. */
  readonly busy: SettingsWrite | null;
  /** Set once the person left the workspace here: the screen goes on. */
  readonly left: boolean;
}

const idleStorage: StorageView = { status: "idle", storage: null, problem: null };

const initialSnapshot: WorkspaceSettingsSnapshot = {
  storage: idleStorage,
  busy: null,
  left: false,
};

export const createWorkspaceSettingsController = (services: WorkspaceSettingsServices) => {
  const { api, workspace } = services;
  let snapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  /** Grows with every rebind to another place: an answer from before it is dropped. */
  let generation = 0;
  /** Grows with every storage load, so an older answer never paints over a newer one. */
  let storageLoads = 0;
  let storageAbort: AbortController | null = null;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<WorkspaceSettingsSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const role = (): WorkspaceRole | null => services.workspaceRole();

  const cancelStorage = () => {
    storageAbort?.abort();
    storageAbort = null;
  };

  const loadStorage = async () => {
    const bound = binding;
    const viewer = role();
    if (bound === null || viewer === null || !canSeeStorage(viewer)) {
      cancelStorage();
      storageLoads += 1;
      update({ storage: idleStorage });
      return;
    }
    cancelStorage();
    storageLoads += 1;
    const started = generation;
    const serial = storageLoads;
    const abort = new AbortController();
    storageAbort = abort;
    update({
      storage: { status: "loading", storage: snapshot.storage.storage, problem: null },
    });
    const result = await api.getWorkspaceStorage(bound.token, bound.workspaceId, {
      signal: abort.signal,
    });
    if (current(started) === null || serial !== storageLoads) {
      return;
    }
    storageAbort = null;
    if (!result.ok) {
      noted(bound, result.error);
      update({
        storage: {
          status: "error",
          storage: snapshot.storage.storage,
          problem: settingsFailureSentence(result.error),
        },
      });
      return;
    }
    update({ storage: { status: "ready", storage: result.value, problem: null } });
  };

  /** Tells the session what a failure means beyond its sentence. */
  const noted = (bound: WorkspaceBinding, failure: ApiFailure) => {
    noteFailure(services, bound, failure);
    if (failure.kind === "refused" && failure.tag === "WorkspaceNotFound") {
      services.workspacesChanged();
    }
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
    cancelStorage();
    snapshot = initialSnapshot;
    update({});
    void loadStorage();
  };

  /** One write at a time, checked against the binding it started in. */
  const write = async <A>(
    kind: SettingsWrite,
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (bound: WorkspaceBinding, value: A) => void | Promise<void>,
    sentence: (failure: ApiFailure) => string = settingsFailureSentence,
  ): Promise<ActionResult> => {
    const bound = binding;
    if (bound === null || snapshot.left) {
      return { ok: false, problem: switchedProblem };
    }
    if (snapshot.busy !== null) {
      return { ok: false, problem: busyProblem };
    }
    const started = generation;
    update({ busy: kind });
    const result = await send(bound);
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    update({ busy: null });
    if (!result.ok) {
      noted(bound, result.error);
      return { ok: false, problem: sentence(result.error) };
    }
    await apply(bound, result.value);
    return { ok: true, value: undefined };
  };

  const refused: ActionResult = { ok: false, problem: notAllowedProblem };
  const unchanged: ActionResult = { ok: true, value: undefined };

  /** The bound workspace and the person's role in it, or `null` while either is unknown. */
  const known = () => {
    const entry = services.currentWorkspace();
    const viewer = role();
    return entry === null || viewer === null ? null : { entry, viewer };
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
      cancelStorage();
      snapshot = initialSnapshot;
    },

    /** Loads the storage again, as Try again and pulling down do. */
    reloadStorage: loadStorage,

    /** The person's role arrived or changed (`null` while unknown): loads or forgets the storage. */
    roleChanged: (viewer: WorkspaceRole | null) => {
      if (viewer === null) {
        return;
      }
      const may = canSeeStorage(viewer);
      if (may && snapshot.storage.status === "idle") {
        void loadStorage();
      } else if (!may && snapshot.storage.status !== "idle") {
        cancelStorage();
        storageLoads += 1;
        update({ storage: idleStorage });
      }
    },

    /** Renames the workspace (the owner alone); the same name again changes nothing. */
    rename: (name: string): Promise<ActionResult> => {
      const now = known();
      if (now === null || !canRenameWorkspace(now.viewer)) {
        return Promise.resolve(refused);
      }
      const problem = workspaceNameProblem(name);
      if (problem !== undefined) {
        return Promise.resolve({ ok: false, problem });
      }
      const trimmed = name.trim();
      if (trimmed === now.entry.name) {
        return Promise.resolve(unchanged);
      }
      return write(
        "rename",
        (bound) => api.renameWorkspace(bound.token, bound.workspaceId, trimmed),
        services.savedWorkspace,
        failureSentence,
      );
    },

    /** Turns "Show link previews" on or off for everyone (owners and admins). */
    setLinkPreviews: (on: boolean): Promise<ActionResult> => {
      const now = known();
      if (now === null || !canChangeLinkPreviews(now.viewer)) {
        return Promise.resolve(refused);
      }
      if (linkPreviewsOn(now.entry) === on) {
        return Promise.resolve(unchanged);
      }
      return write(
        "link-previews",
        (bound) => api.setWorkspaceLinkPreviews(bound.token, bound.workspaceId, on),
        services.savedWorkspace,
      );
    },

    /**
     * Sets how long the workspace keeps messages (owners and admins). The
     * screen asks first for a shorter time; this saves what it is given.
     */
    setRetention: (keep: RetentionChoice): Promise<ActionResult> => {
      const now = known();
      if (now === null || !canChangeMessageRetention(now.viewer)) {
        return Promise.resolve(refused);
      }
      if (workspaceKeepOf(now.entry) === keep) {
        return Promise.resolve(unchanged);
      }
      return write(
        "retention",
        (bound) => api.setWorkspaceRetention(bound.token, bound.workspaceId, keep),
        services.savedWorkspace,
      );
    },

    /** How many messages wait to be sent here, for the leave confirmation. */
    unsentCount: async (): Promise<number> => {
      const bound = binding;
      return bound === null ? 0 : services.unsentCount(bound).catch(() => 0);
    },

    /** Leaves the workspace (anyone but the owner); the session moves on to what remains. */
    leave: (): Promise<ActionResult> => {
      const now = known();
      if (now === null || !canLeaveWorkspace(now.viewer)) {
        return Promise.resolve(refused);
      }
      return write(
        "leave",
        (bound) => api.leaveWorkspace(bound.token, bound.workspaceId),
        async (bound, remaining) => {
          update({ left: true });
          await services.leftWorkspace(bound, remaining);
        },
      );
    },
  };
};

export type WorkspaceSettingsController = ReturnType<typeof createWorkspaceSettingsController>;
