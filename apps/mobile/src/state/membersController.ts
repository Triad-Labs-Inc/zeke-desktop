import type { ApiResult } from "../lib/apiClient.ts";
import { memberFailureSentence } from "../lib/failureCopy.ts";
import { accessEndsAtFor, guestEndPresets, manageAbilitiesOf } from "../lib/membersModel.ts";
import type { GrantableRole, Member, MemberList } from "../lib/wire.ts";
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
 * The Members screen's changes to people, for the owner and admins: a
 * role, a guest's end date, removing someone. The people themselves are
 * the workspace controller's (everyone sees them, `canSeeMembers`); each
 * write is asked of the shared permission rules about that target first,
 * one at a time, checked against the account and workspace it started in,
 * and its answer replaces the workspace's people (`putMember`,
 * `putMembers`), which then load again.
 */

export type MemberWrite = "role" | "access-end" | "remove";

export interface MembersSnapshot {
  /** The write on its way and whom it is for, or `null`. */
  readonly busy: { readonly kind: MemberWrite; readonly userId: string } | null;
}

const initialSnapshot: MembersSnapshot = { busy: null };

/** A guest's last day: days from today on the phone's calendar, or `null` to clear it. */
export type AccessEndChoice = (typeof guestEndPresets)[number] | null;

export const createMembersController = (services: ManagementServices) => {
  const { api, workspace } = services;
  let snapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  let generation = 0;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<MembersSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const keep = sameWorkspace(binding, next);
    binding = next;
    if (!keep) {
      generation += 1;
      snapshot = initialSnapshot;
      update({});
    }
  };

  /** The target and what the person may change about them, or `null` when it may not be asked. */
  const abilities = (userId: string) => {
    const bound = binding;
    const viewer = services.workspaceRole();
    const target = workspace.getSnapshot().members.find((member) => member.userId === userId);
    if (bound === null || viewer === null || target === undefined) {
      return null;
    }
    return { target, can: manageAbilitiesOf({ userId: bound.accountId, role: viewer }, target) };
  };

  const write = async <A>(
    kind: MemberWrite,
    userId: string,
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A) => void,
  ): Promise<ActionResult> => {
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (snapshot.busy !== null) {
      return { ok: false, problem: busyProblem };
    }
    const started = generation;
    update({ busy: { kind, userId } });
    const result = await send(bound);
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    update({ busy: null });
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      if (result.error.kind === "refused") {
        // Someone else changed or removed them, or the person's own role
        // changed: the list says how things stand now.
        void workspace.refresh();
      }
      return { ok: false, problem: memberFailureSentence(result.error) };
    }
    apply(result.value);
    return { ok: true, value: undefined };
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

    /** Gives someone another role, among those the person may give them. */
    changeRole: (userId: string, role: GrantableRole): Promise<ActionResult> => {
      const allowed = abilities(userId);
      if (allowed === null || !allowed.can.roles.includes(role)) {
        return Promise.resolve(refused);
      }
      return write(
        "role",
        userId,
        (bound) => api.changeMemberRole(bound.token, bound.workspaceId, userId, role),
        (member: Member) => workspace.putMember(member),
      );
    },

    /** Sets a guest's last day, `days` from today, or clears it with `null`. */
    setAccessEnd: (userId: string, days: AccessEndChoice): Promise<ActionResult> => {
      const allowed = abilities(userId);
      if (allowed === null || !allowed.can.accessEnd) {
        return Promise.resolve(refused);
      }
      if (days === null && allowed.target.accessEndsAt === null) {
        return Promise.resolve({ ok: true, value: undefined });
      }
      const endsAt = days === null ? null : accessEndsAtFor(days, services.now());
      return write(
        "access-end",
        userId,
        (bound) => api.setGuestAccessEndsAt(bound.token, bound.workspaceId, userId, endsAt),
        (member: Member) => workspace.putMember(member),
      );
    },

    /** Removes someone from the workspace. */
    remove: (userId: string): Promise<ActionResult> => {
      const allowed = abilities(userId);
      if (allowed === null || !allowed.can.remove) {
        return Promise.resolve(refused);
      }
      return write(
        "remove",
        userId,
        (bound) => api.removeMember(bound.token, bound.workspaceId, userId),
        (list: MemberList) => workspace.putMembers(list.members),
      );
    },
  };
};

export type MembersController = ReturnType<typeof createMembersController>;
