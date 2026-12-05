import type { MembersViewEncoded, SlackMembersFilter, SlackViewEncoded } from "@zeke/shared";
import { isPickableEndDay, pickableEndYears } from "@zeke/shared/desktopInvites";
import { maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import type { SlackInviteInput } from "../../ipc.ts";

export type SlackInviteRole = "member" | "guest";

export const slackInviteRoles: ReadonlyArray<SlackInviteRole> = ["member", "guest"];

export type SlackInvitesOutcome = NonNullable<
  NonNullable<MembersViewEncoded["workspace"]>["slackInviteOutcome"]
>;

export type SlackPeopleView = NonNullable<NonNullable<SlackViewEncoded["workspace"]>["people"]>;

export type SlackPersonRow = SlackPeopleView["people"][number];

/** Selection metadata kept per Slack person so stale IDs can be pruned on reload. */
export interface SelectedSlackPerson {
  readonly isGuest: boolean;
  readonly query: string;
  readonly filter: SlackMembersFilter;
}

/** Default Zeke role for a Slack person: Guest for Slack guests, Member otherwise. */
export const defaultSlackInviteRole = (person: {
  readonly isGuest?: boolean | undefined;
}): SlackInviteRole => (person.isGuest === true ? "guest" : "member");

/** Chosen role for a Slack person, falling back to their Slack guest default. */
export const effectiveSlackInviteRole = (
  personId: string,
  isGuest: boolean,
  roles: Readonly<Record<string, SlackInviteRole>>,
): SlackInviteRole => roles[personId] ?? (isGuest ? "guest" : "member");

/** Whether any selected person is being invited as a guest. */
export const hasSelectedGuestRole = (
  selected: ReadonlyMap<string, SelectedSlackPerson>,
  roles: Readonly<Record<string, SlackInviteRole>>,
): boolean => {
  for (const [personId, entry] of selected) {
    if (effectiveSlackInviteRole(personId, entry.isGuest, roles) === "guest") {
      return true;
    }
  }
  return false;
};

/** Validates a Slack invite batch and builds the IPC payload. */
export const buildSlackInviteBatch = (
  selected: ReadonlyMap<string, SelectedSlackPerson>,
  roles: Readonly<Record<string, SlackInviteRole>>,
  endDay: string,
):
  | { readonly ok: true; readonly people: ReadonlyArray<SlackInviteInput> }
  | { readonly ok: false; readonly error: string } => {
  if (selected.size === 0) {
    return { ok: false, error: "Select at least one person." };
  }
  if (selected.size > maxEmailInvitesPerBatch) {
    return {
      ok: false,
      error: `Select at most ${maxEmailInvitesPerBatch} people at a time.`,
    };
  }
  const hasGuest = hasSelectedGuestRole(selected, roles);
  const guestEnd = hasGuest && endDay !== "" ? endDay : null;
  if (guestEnd !== null && !isPickableEndDay(guestEnd)) {
    return {
      ok: false,
      error: `Pick an end date between the years ${pickableEndYears.first} and ${pickableEndYears.last}.`,
    };
  }
  const people: Array<SlackInviteInput> = [];
  for (const [slackPersonId, entry] of selected) {
    const role = effectiveSlackInviteRole(slackPersonId, entry.isGuest, roles);
    people.push({
      slackPersonId,
      role,
      guestAccessEndDay: role === "guest" ? guestEnd : null,
    });
  }
  return { ok: true, people };
};

/** Returns the Slack invite outcome from `view` only when it succeeded for this workspace. */
export const slackInviteOutcomeFor = (
  view: MembersViewEncoded | undefined,
  accountId: string,
  workspaceId: string,
): SlackInvitesOutcome | undefined => {
  if (
    view === undefined ||
    view.notice !== null ||
    view.workspace?.accountId !== accountId ||
    view.workspace.workspaceId !== workspaceId
  ) {
    return undefined;
  }
  return view.workspace.slackInviteOutcome;
};

/** Keeps only the people whose invite failed selected so the admin can retry them. */
export const retainFailedSlackSelection = (
  selected: ReadonlyMap<string, SelectedSlackPerson>,
  outcome: SlackInvitesOutcome,
): Map<string, SelectedSlackPerson> => {
  const failedIds = new Set(outcome.failed.map((item) => item.slackPersonId));
  const next = new Map<string, SelectedSlackPerson>();
  for (const [personId, entry] of selected) {
    if (failedIds.has(personId)) {
      next.set(personId, entry);
    }
  }
  return next;
};

const isEmailInvitable = (person: SlackPersonRow) =>
  person.kind === "person" &&
  !person.external &&
  person.match === null &&
  person.invited !== true &&
  person.hasEmail === true;

/**
 * Drops selected IDs that are no longer email-invitable:
 * - any selected person visible in `peopleView` who is now matched, invited, or lacks an email;
 * - any selected person absent from a complete (`!hasMore`) loaded roster for either the
 *   unfiltered `all`/`notInZeke` view or the exact `(query, filter)` where they were selected.
 */
export const pruneUnavailableSlackSelection = (
  selected: ReadonlyMap<string, SelectedSlackPerson>,
  peopleView: SlackPeopleView | null,
): ReadonlyMap<string, SelectedSlackPerson> => {
  if (selected.size === 0 || peopleView === null) return selected;
  const byId = new Map(peopleView.people.map((person) => [person.id, person]));
  const completeMembersView =
    peopleView.status === "loaded" && !peopleView.hasMore && peopleView.show.tab === "members";
  const viewFilter = peopleView.show.tab === "members" ? peopleView.show.filter : undefined;
  const coversAllInvitable =
    completeMembersView &&
    peopleView.query === "" &&
    (viewFilter === "all" || viewFilter === "notInZeke");

  let changed = false;
  for (const [personId, entry] of selected) {
    const visible = byId.get(personId);
    if (visible !== undefined) {
      if (!isEmailInvitable(visible) || entry.isGuest !== (visible.isGuest === true)) {
        changed = true;
        break;
      }
      continue;
    }
    if (
      coversAllInvitable ||
      (completeMembersView && peopleView.query === entry.query && viewFilter === entry.filter)
    ) {
      changed = true;
      break;
    }
  }
  if (!changed) return selected;

  const next = new Map<string, SelectedSlackPerson>();
  for (const [personId, entry] of selected) {
    const visible = byId.get(personId);
    if (visible !== undefined) {
      if (isEmailInvitable(visible)) {
        const liveIsGuest = visible.isGuest === true;
        next.set(
          personId,
          entry.isGuest === liveIsGuest ? entry : { ...entry, isGuest: liveIsGuest },
        );
      }
      continue;
    }
    if (
      !coversAllInvitable &&
      !(completeMembersView && peopleView.query === entry.query && viewFilter === entry.filter)
    ) {
      next.set(personId, entry);
    }
  }
  return next;
};

/**
 * Keeps recently-invited IDs locked until the roster reloads showing them as
 * invited/matched or drops them from a complete `notInZeke` list.
 */
export const activeRecentlyInvitedIds = (
  recentlyInvitedIds: ReadonlySet<string>,
  peopleView: SlackPeopleView | null,
): ReadonlySet<string> => {
  if (recentlyInvitedIds.size === 0 || peopleView === null) return recentlyInvitedIds;
  const byId = new Map(peopleView.people.map((person) => [person.id, person]));
  const completeNotInZeke =
    peopleView.status === "loaded" &&
    !peopleView.hasMore &&
    peopleView.query === "" &&
    peopleView.show.tab === "members" &&
    peopleView.show.filter === "notInZeke";

  let changed = false;
  for (const id of recentlyInvitedIds) {
    const visible = byId.get(id);
    if (visible !== undefined) {
      if (visible.invited === true || visible.match !== null) {
        changed = true;
        break;
      }
    } else if (completeNotInZeke) {
      changed = true;
      break;
    }
  }
  if (!changed) return recentlyInvitedIds;

  const next = new Set<string>();
  for (const id of recentlyInvitedIds) {
    const visible = byId.get(id);
    if (visible !== undefined) {
      if (visible.invited !== true && visible.match === null) {
        next.add(id);
      }
    } else if (!completeNotInZeke) {
      next.add(id);
    }
  }
  return next;
};
