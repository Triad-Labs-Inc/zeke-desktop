import type { ApiClient, ApiResult } from "../lib/apiClient.ts";
import { canManageDocLinks } from "../lib/docAdminModel.ts";
import { publicLinksFailureSentence } from "../lib/failureCopy.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { LiveStatus } from "../lib/liveRoom.ts";
import type { Workspace, WorkspacePublicDocLinks, WorkspaceRole } from "../lib/wire.ts";
import {
  busyProblem,
  notAllowedProblem,
  noteFailure,
  sameWorkspace,
} from "./managementServices.ts";
import {
  type ActionResult,
  sameBinding,
  switchedProblem,
  type WorkspaceBinding,
  type WorkspaceController,
} from "./workspaceController.ts";

/**
 * Workspace settings › Docs (Paper M19): the workspace's "Allow public
 * links" switch, and every doc with a public link on, by title, with who
 * turned it on and when, and Turn off for each. Owners and admins only
 * (`canManagePublicDocLinks`); the server decides, and nothing is asked of
 * it for anyone else. Never a doc's text or a link's address.
 *
 * - The list is read when the screen opens, again when it comes back
 *   into view, and on Try again. While the screen is open it is also read
 *   again, keeping what shows, when the room says another admin may have
 *   changed it (`MembersChanged` for the switch, `DocsChanged` for a link)
 *   and when the room connects again. A notice heard while a change is out
 *   waits for it, then reads again.
 * - Every read and every change is numbered: only the latest one's answer
 *   shows. A change whose answer a newer read or change overtook reads the
 *   list again, so a link turned off never stays listed.
 * - While the switch's change is out, the switch shows what was asked
 *   (`pendingEnabled`), so it never flicks back and forth; a failure puts
 *   it back and says why. Turn off for a single doc waits for it. The
 *   session's entry of the workspace follows the latest answer, so a doc's
 *   Share sheet knows at once.
 * - Another workspace or account forgets everything and reads again; a
 *   new token for the same workspace keeps it. Answers from before are
 *   dropped.
 */

export interface DocAdminServices {
  readonly api: Pick<
    ApiClient,
    "listWorkspacePublicDocLinks" | "setWorkspacePublicDocLinks" | "revokeWorkspacePublicDocLink"
  >;
  readonly workspace: Pick<WorkspaceController, "attach">;
  /** The person's role in the bound workspace, or `null` while unknown. */
  readonly workspaceRole: () => WorkspaceRole | null;
  /** The session's entry of the bound workspace, or `null` while unknown. */
  readonly currentWorkspace: () => Workspace | null;
  /** The server answered the workspace's switch: the session shows it, if still its account's. */
  readonly savedWorkspace: (binding: WorkspaceBinding, workspace: Workspace) => void;
  readonly onSessionEnded: (accountId: string) => void;
}

export interface DocAdminSnapshot {
  /** Whether the person may see and change these: an owner or admin. */
  readonly allowed: boolean;
  readonly status: "idle" | "loading" | "ready" | "error";
  /** The server's last answer, kept through a later failed read. */
  readonly links: WorkspacePublicDocLinks | null;
  /** Why the last read failed, or `null`. */
  readonly problem: string | null;
  /** Why the last change failed, or `null`. */
  readonly actionProblem: string | null;
  /** The switch as asked while its change is out; `null` otherwise. */
  readonly pendingEnabled: boolean | null;
  /** The docs whose link is being turned off. */
  readonly revoking: ReadonlyArray<string>;
}

const initialSnapshot: DocAdminSnapshot = {
  allowed: false,
  status: "idle",
  links: null,
  problem: null,
  actionProblem: null,
  pendingEnabled: null,
  revoking: [],
};

/**
 * What the switch shows: what was asked while it is out, else the
 * server's answer, else the session's entry (an older server says
 * nothing, and reads as allowed).
 */
export const shownLinksEnabled = (
  snapshot: DocAdminSnapshot,
  workspace: Pick<Workspace, "publicDocLinksEnabled"> | null | undefined,
): boolean =>
  snapshot.pendingEnabled ?? snapshot.links?.enabled ?? workspace?.publicDocLinksEnabled !== false;

/**
 * Whether turning the switch off should ask first: links are on, or the
 * list was never read, so off may turn off links nobody saw.
 */
export const offNeedsConfirming = (snapshot: DocAdminSnapshot): boolean =>
  snapshot.links === null || snapshot.links.links.length > 0;

export const createDocAdminController = (services: DocAdminServices) => {
  const { api } = services;
  let snapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  /** Grows with every rebind to another place, and on stop: an answer from before is dropped. */
  let generation = 0;
  /** Counts every read and every change: only the latest one's answer shows. */
  let latest = 0;
  let detach: (() => void) | null = null;
  /** Whether the workspace's room was connected when last heard of. */
  let connected = false;
  /** A notice or reconnect came while a change was out: read again once none is. */
  let missedNotice = false;
  const listeners = new Set<() => void>();

  const update = (change: Partial<DocAdminSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const mayManage = () => canManageDocLinks(services.workspaceRole());

  /**
   * Keeps the session's entry of the workspace in step with the server's
   * switch. Only from the latest answer: an overtaken one may be older.
   */
  const keepWorkspace = (bound: WorkspaceBinding, enabled: boolean) => {
    const entry = services.currentWorkspace();
    if (
      entry !== null &&
      entry.id === bound.workspaceId &&
      entry.publicDocLinksEnabled !== enabled
    ) {
      services.savedWorkspace(bound, { ...entry, publicDocLinksEnabled: enabled });
    }
  };

  /** Whether a change of the switch or of a link is out. */
  const writing = () => snapshot.pendingEnabled !== null || snapshot.revoking.length > 0;

  /** Reads the list; `quiet` keeps the status (and the list) showing until it answers. */
  const load = async (quiet = false) => {
    const bound = binding;
    if (bound === null || !mayManage()) {
      return;
    }
    // Any read from now on is newer than every notice heard so far.
    missedNotice = false;
    const started = generation;
    const turn = ++latest;
    if (!quiet) {
      update({ status: "loading" });
    }
    const result = await api
      .listWorkspacePublicDocLinks(bound.token, bound.workspaceId)
      .catch((): ApiResult<WorkspacePublicDocLinks> => ({
        ok: false,
        error: { kind: "offline", reason: "network" },
      }));
    if (started !== generation || turn !== latest) {
      return;
    }
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      update({ status: "error", problem: publicLinksFailureSentence(result.error) });
      return;
    }
    keepWorkspace(bound, result.value.enabled);
    update({ status: "ready", links: result.value, problem: null });
  };

  /**
   * Another admin may have changed the switch or a link: reads again
   * quietly, or once no change is out, so a change's answer never hides it.
   */
  const readAgain = () => {
    if (binding === null || !snapshot.allowed) {
      return;
    }
    if (writing()) {
      missedNotice = true;
      return;
    }
    void load(true);
  };

  /** A change settled: reads again if it must, or if a notice came while changes were out. */
  const changeSettled = (mustRead: boolean) => {
    if (mustRead || (missedNotice && !writing())) {
      void load(true);
    }
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] === "MembersChanged" || notice["_tag"] === "DocsChanged") {
      readAgain();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const reconnected = status === "connected" && !connected;
    connected = status === "connected";
    // Only once a read answered: the first read is already out.
    if (reconnected && (snapshot.status === "ready" || snapshot.status === "error")) {
      readAgain();
    }
  };

  /**
   * One change, checked against the place it started in: its answer shows
   * unless a newer read or change overtook it, which reads the list again.
   */
  const change = async (
    send: (bound: WorkspaceBinding) => Promise<ApiResult<WorkspacePublicDocLinks>>,
    begin: Partial<DocAdminSnapshot>,
    end: () => Partial<DocAdminSnapshot>,
  ): Promise<ActionResult> => {
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (!mayManage()) {
      return { ok: false, problem: notAllowedProblem };
    }
    const started = generation;
    const turn = ++latest;
    update({ ...begin, actionProblem: null });
    const result = await send(bound).catch((): ApiResult<WorkspacePublicDocLinks> => ({
      ok: false,
      error: { kind: "offline", reason: "network" },
    }));
    if (started !== generation) {
      return { ok: false, problem: switchedProblem };
    }
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      const problem = publicLinksFailureSentence(result.error);
      update({ ...end(), actionProblem: problem });
      // The list may be out of date (a link already off): read it again.
      changeSettled(true);
      return { ok: false, problem };
    }
    if (turn === latest) {
      keepWorkspace(bound, result.value.enabled);
      update({ ...end(), status: "ready", links: result.value, problem: null });
      changeSettled(false);
    } else {
      update(end());
      changeSettled(true);
    }
    return { ok: true, value: undefined };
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
    snapshot = { ...initialSnapshot, allowed: mayManage() };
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
        detach = services.workspace.attach({ bind, heard, liveStatus });
      }
    },

    stop: () => {
      detach?.();
      detach = null;
      binding = null;
      connected = false;
      missedNotice = false;
      generation += 1;
      snapshot = initialSnapshot;
    },

    /** Reads the list again: the screen came back into view, or Try again. */
    reload: () => load(),

    /**
     * The person's role arrived or changed (`null` while unknown): an owner
     * or admin reads the list; anyone else sees nothing of it, at once.
     */
    roleChanged: (role: WorkspaceRole | null) => {
      if (role === null) {
        return;
      }
      const allowed = canManageDocLinks(role);
      if (allowed === snapshot.allowed) {
        return;
      }
      if (!allowed) {
        // Answers still out are dropped with what was shown.
        generation += 1;
        missedNotice = false;
        update({ ...initialSnapshot });
        return;
      }
      update({ allowed: true });
      void load();
    },

    /**
     * "Allow public links". Off turns every doc's link off at once: the
     * screen asks first (`offNeedsConfirming`). One change of the switch at
     * a time.
     */
    setEnabled: (enabled: boolean): Promise<ActionResult> => {
      if (snapshot.pendingEnabled !== null) {
        return Promise.resolve({ ok: false, problem: busyProblem });
      }
      return change(
        (bound) => api.setWorkspacePublicDocLinks(bound.token, bound.workspaceId, enabled),
        { pendingEnabled: enabled },
        () => ({ pendingEnabled: null }),
      );
    },

    /**
     * Turns one doc's public link off, even a doc the person cannot open.
     * Once per doc at a time, and never while the switch's change is out.
     */
    revoke: (docId: string): Promise<ActionResult> => {
      // Not while the switch's change is out: its answer decides every link.
      if (snapshot.pendingEnabled !== null || snapshot.revoking.includes(docId)) {
        return Promise.resolve({ ok: false, problem: busyProblem });
      }
      return change(
        (bound) => api.revokeWorkspacePublicDocLink(bound.token, bound.workspaceId, docId),
        { revoking: [...snapshot.revoking, docId] },
        () => ({ revoking: snapshot.revoking.filter((each) => each !== docId) }),
      );
    },

    dismissProblem: () => {
      if (snapshot.actionProblem !== null) update({ actionProblem: null });
    },
  };
};

export type DocAdminController = ReturnType<typeof createDocAdminController>;
