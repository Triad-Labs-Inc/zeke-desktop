import { canCreateInvite } from "@zeke/shared/workspacePermissions";
import type { ApiResult } from "../lib/apiClient.ts";
import { inviteFailureSentence } from "../lib/failureCopy.ts";
import {
  canOpenInvites,
  canRegenerateInvite,
  canResendInvite,
  canRevokeInvite,
  emailBatchOf,
  type GuestEndChoice,
  inviteChoiceOf,
} from "../lib/invitesModel.ts";
import type {
  CreatedInvite,
  EmailInvitesSent,
  GrantableRole,
  Invite,
  WorkspaceRole,
} from "../lib/wire.ts";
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
 * Invite people, for the owner and admins: the live links and email
 * invites, the link just made (the one time the server shows it), and the
 * writes on them. Each write is asked of the shared permission rules
 * first, one at a time; the server's list after it replaces what showed.
 *
 * Nothing loads for anyone else. Another workspace or account forgets
 * everything, the link just made included, and loads again; a new token
 * for the same workspace keeps it.
 */

export type InviteWrite = "create" | "email" | "resend" | "regenerate" | "revoke";

export interface InvitesSnapshot {
  /** `idle` while unbound, or for someone who may not manage invites. */
  readonly status: "idle" | "loading" | "ready" | "error";
  /** The live invites, newest first. */
  readonly invites: ReadonlyArray<Invite>;
  /** Whether this server sends email invites. */
  readonly emailEnabled: boolean;
  /** The link just made or regenerated, shown until Done; never shown again after. */
  readonly created: CreatedInvite | null;
  /** What the last email batch did, until the next one. */
  readonly emailOutcome: EmailInvitesSent | null;
  readonly problem: string | null;
  readonly busy: InviteWrite | null;
  /** The invite a resend, regenerate or revoke is on its way for. */
  readonly busyInviteId: string | null;
}

const initialSnapshot: InvitesSnapshot = {
  status: "idle",
  invites: [],
  emailEnabled: false,
  created: null,
  emailOutcome: null,
  problem: null,
  busy: null,
  busyInviteId: null,
};

/** The invites a created one joins, newest first; it was made just now. */
const withInvite = (invites: ReadonlyArray<Invite>, created: CreatedInvite, replaced?: string) => {
  const { link: _link, _tag, ...fields } = created;
  const invite: Invite = { _tag: "Invite", ...fields };
  return [invite, ...invites.filter(({ id }) => id !== invite.id && id !== replaced)];
};

export const createInvitesController = (services: ManagementServices) => {
  const { api, workspace } = services;
  let snapshot = initialSnapshot;
  let binding: WorkspaceBinding | null = null;
  /** Grows with every rebind to another place: an answer from before it is dropped. */
  let generation = 0;
  /** Grows with every load and every write's answer, so an older list never paints over a newer one. */
  let lists = 0;
  let detach: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<InvitesSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const current = (started: number) => (started === generation ? binding : null);

  const role = (): WorkspaceRole | null => services.workspaceRole();

  const load = async () => {
    const bound = binding;
    if (bound === null || !canOpenInvites(role())) {
      update({ status: "idle" });
      return;
    }
    lists += 1;
    const started = generation;
    const serial = lists;
    update({ status: snapshot.status === "ready" ? "ready" : "loading", problem: null });
    const result = await api.listInvites(bound.token, bound.workspaceId);
    if (current(started) === null || serial !== lists) {
      return;
    }
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      update({ status: "error", problem: inviteFailureSentence(result.error) });
      return;
    }
    update({
      status: "ready",
      invites: result.value.invites,
      emailEnabled: result.value.emailEnabled === true,
      problem: null,
    });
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

  /** One write at a time, checked against the binding it started in. */
  const write = async <A>(
    kind: InviteWrite,
    inviteId: string | null,
    send: (bound: WorkspaceBinding) => Promise<ApiResult<A>>,
    apply: (value: A) => void,
  ): Promise<ActionResult<A>> => {
    const bound = binding;
    if (bound === null) {
      return { ok: false, problem: switchedProblem };
    }
    if (snapshot.busy !== null) {
      return { ok: false, problem: busyProblem };
    }
    const started = generation;
    update({ busy: kind, busyInviteId: inviteId });
    const result = await send(bound);
    if (current(started) === null) {
      return { ok: false, problem: switchedProblem };
    }
    update({ busy: null, busyInviteId: null });
    if (!result.ok) {
      noteFailure(services, bound, result.error);
      if (result.error.kind === "refused" && result.error.tag === "InviteNotFound") {
        // Someone else revoked it, or it expired: the list says which are live.
        void load();
      }
      return { ok: false, problem: inviteFailureSentence(result.error) };
    }
    // Any list still loading started before this write: its answer is older.
    lists += 1;
    apply(result.value);
    if (snapshot.status !== "ready") {
      // If a write answered while the first list was still loading, reload so
      // existing invites and `emailEnabled` finish loading instead of staying stuck.
      void load();
    }
    return { ok: true, value: result.value };
  };

  const refused = { ok: false, problem: notAllowedProblem } as const;

  const inviteOf = (inviteId: string) => snapshot.invites.find(({ id }) => id === inviteId);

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

    /** Loads the live invites again, as pulling down does. */
    reload: load,

    /** The person's role arrived or changed (`null` while unknown): loads what it held back. */
    roleChanged: (known: WorkspaceRole | null) => {
      if (known !== null && snapshot.status === "idle") {
        void load();
      }
    },

    /** Makes a link giving `role`, with a guest's last day; it shows until `dismissCreated`. */
    create: (
      inviteRole: GrantableRole,
      guestEnd: GuestEndChoice,
    ): Promise<ActionResult<CreatedInvite>> => {
      const viewer = role();
      if (viewer === null || !canCreateInvite(viewer, inviteRole)) {
        return Promise.resolve(refused);
      }
      const choice = inviteChoiceOf(inviteRole, guestEnd, services.now());
      return write(
        "create",
        null,
        (bound) => api.createInvite(bound.token, bound.workspaceId, choice),
        (created) => update({ created, invites: withInvite(snapshot.invites, created) }),
      );
    },

    /** Forgets the link just made: the server never shows it again. */
    dismissCreated: () => {
      update({ created: null });
    },

    /** Sends single-use invites to the addresses typed, all with `role`. */
    sendEmails: (
      text: string,
      inviteRole: GrantableRole,
      guestEnd: GuestEndChoice,
    ): Promise<ActionResult<EmailInvitesSent>> => {
      const viewer = role();
      if (viewer === null || !canCreateInvite(viewer, inviteRole)) {
        return Promise.resolve(refused);
      }
      if (!snapshot.emailEnabled) {
        return Promise.resolve({
          ok: false,
          problem: "Email invites are not set up on this server.",
        });
      }
      const batch = emailBatchOf(text);
      if (!batch.ok) {
        return Promise.resolve(batch);
      }
      const choice = inviteChoiceOf(inviteRole, guestEnd, services.now());
      return write(
        "email",
        null,
        (bound) => api.sendEmailInvites(bound.token, bound.workspaceId, batch.emails, choice),
        (sent) => update({ emailOutcome: sent, invites: sent.invites }),
      );
    },

    /** Sends a live email invite again as a fresh link; the old one stops working. */
    resend: (inviteId: string): Promise<ActionResult<unknown>> => {
      const invite = inviteOf(inviteId);
      const viewer = role();
      if (invite === undefined || viewer === null) {
        return Promise.resolve(refused);
      }
      if (!canResendInvite(invite, viewer, snapshot.emailEnabled)) {
        return Promise.resolve(refused);
      }
      return write(
        "resend",
        inviteId,
        (bound) => api.resendInvite(bound.token, bound.workspaceId, inviteId),
        (resent) => update({ invites: resent.invites }),
      );
    },

    /**
     * Swaps a live link for a fresh one like it, shown as the link just
     * made. Refused while one waits to be copied, which this would hide.
     */
    regenerate: (inviteId: string): Promise<ActionResult<CreatedInvite>> => {
      const invite = inviteOf(inviteId);
      const viewer = role();
      if (invite === undefined || viewer === null) {
        return Promise.resolve(refused);
      }
      if (!canRegenerateInvite(invite, viewer, services.now())) {
        return Promise.resolve(refused);
      }
      if (snapshot.created !== null) {
        return Promise.resolve({ ok: false, problem: "Finish copying the new link first." });
      }
      return write(
        "regenerate",
        inviteId,
        (bound) => api.regenerateInvite(bound.token, bound.workspaceId, inviteId),
        (created) => update({ created, invites: withInvite(snapshot.invites, created, inviteId) }),
      );
    },

    /** Stops an invite working, the link just made included. */
    revoke: (inviteId: string): Promise<ActionResult<unknown>> => {
      const invite =
        inviteOf(inviteId) ?? (snapshot.created?.id === inviteId ? snapshot.created : undefined);
      const viewer = role();
      if (invite === undefined || viewer === null || !canRevokeInvite(invite, viewer)) {
        return Promise.resolve(refused);
      }
      return write(
        "revoke",
        inviteId,
        (bound) => api.revokeInvite(bound.token, bound.workspaceId, inviteId),
        (list) =>
          update({
            invites: list.invites,
            emailEnabled: list.emailEnabled === true,
            created: snapshot.created?.id === inviteId ? null : snapshot.created,
          }),
      );
    },
  };
};

export type InvitesController = ReturnType<typeof createInvitesController>;
