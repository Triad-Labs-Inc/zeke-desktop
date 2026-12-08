import type { SlackMembersFilter } from "@zeke/shared";
import { isPickableEndDay, pickableEndYears } from "@zeke/shared/desktopInvites";
import { maxEmailInvitesPerBatch } from "@zeke/shared/inviteEmails";
import { useEffect, useMemo, useRef, useState } from "react";
import { slackPersonGoneNotice } from "../../memberNotices.ts";
import {
  activeRecentlyInvitedIds,
  buildSlackInviteBatch,
  effectiveSlackInviteRole,
  hasSelectedGuestRole,
  pruneUnavailableSlackSelection,
  retainFailedSlackSelection,
  type SelectedSlackPerson,
  type SlackInviteRole,
  slackInviteOutcomeFor,
  type SlackInvitesOutcome,
  type SlackPeopleView,
  type SlackPersonRow,
} from "./slackInvites.ts";
import type { MembersPageController } from "./useMembers.ts";

interface PendingReloadLock {
  readonly ids: ReadonlySet<string>;
  readonly reloadInFlight: boolean;
  /** Captured pre-reload view when `onReloadRoster()` fails/rejects, so stale rows stay locked until a later view arrives. */
  readonly stalePeople: SlackPeopleView | null | undefined;
}

const isPendingReloadLockSettled = (
  lock: PendingReloadLock,
  people: SlackPeopleView | null,
): boolean => {
  if (lock.reloadInFlight) return false;
  if (people === null) return true;
  if (lock.stalePeople !== undefined && people === lock.stalePeople) return false;
  if (
    people.status === "loading" ||
    people.status === "unreachable" ||
    people.loadingMore ||
    people.refreshing === true
  ) {
    return false;
  }
  return true;
};

/**
 * Shared selection, role override, guest end-date, in-flight lock, and outcome
 * state for inviting Slack people from both Settings › Slack › Members and the
 * Invite page's Invite from Slack dialog.
 */
export function useSlackInviteSelection({
  accountId,
  workspaceId,
  people,
  filter,
  members,
  onReloadRoster,
}: {
  accountId: string;
  workspaceId: string;
  people: SlackPeopleView | null;
  filter: SlackMembersFilter;
  members: MembersPageController;
  onReloadRoster: () => Promise<boolean> | void;
}) {
  const [selected, setSelected] = useState<ReadonlyMap<string, SelectedSlackPerson>>(
    () => new Map(),
  );
  const [roles, setRoles] = useState<Readonly<Record<string, SlackInviteRole>>>({});
  const [endDay, setEndDayState] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recentlyInvitedIds, setRecentlyInvitedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // For mixed batches with skips (alreadyMembers/noEmail/duplicateEmail), keep
  // non-failed IDs locked until the post-send reload finishes and no load is
  // still refreshing, then clear the lock to `null`.
  const [pendingReloadLock, setPendingReloadLock] = useState<PendingReloadLock | null>(null);
  const [lastOutcome, setLastOutcome] = useState<SlackInvitesOutcome | null>(null);
  const [hasSubmitted, setHasSubmitted] = useState(false);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pendingLockActive =
    pendingReloadLock !== null && !isPendingReloadLockSettled(pendingReloadLock, people);
  if (pendingReloadLock !== null && !pendingLockActive) {
    setPendingReloadLock(null);
  }

  const effectiveSelected = useMemo(
    () => pruneUnavailableSlackSelection(selected, people),
    [selected, people],
  );
  const effectiveRecentlyInvited = useMemo(() => {
    const persistent = activeRecentlyInvitedIds(recentlyInvitedIds, people);
    if (!pendingLockActive || pendingReloadLock === null) {
      return persistent;
    }
    const merged = new Set(persistent);
    for (const id of pendingReloadLock.ids) {
      merged.add(id);
    }
    return merged;
  }, [recentlyInvitedIds, pendingLockActive, pendingReloadLock, people]);
  const hasSelectedGuest = useMemo(
    () => hasSelectedGuestRole(effectiveSelected, roles),
    [effectiveSelected, roles],
  );
  const atLimit = effectiveSelected.size >= maxEmailInvitesPerBatch;
  // The role every selected person gets, "mixed" while they differ, or
  // `null` with nobody selected: the bulk bar's Role picker shows it.
  const selectedRole = useMemo((): SlackInviteRole | "mixed" | null => {
    let shared: SlackInviteRole | null = null;
    for (const [personId, entry] of effectiveSelected) {
      const role = effectiveSlackInviteRole(personId, entry.isGuest, roles);
      if (shared !== null && shared !== role) return "mixed";
      shared = role;
    }
    return shared;
  }, [effectiveSelected, roles]);

  const setEndDay = (value: string) => {
    setEndDayState(value);
    if (validationError !== null) {
      setValidationError(null);
    }
  };

  const toggleSelected = (person: SlackPersonRow, checked: boolean) => {
    setValidationError(null);
    setSelected((current) => {
      const pruned = pruneUnavailableSlackSelection(current, people);
      const next = new Map(pruned);
      if (checked) {
        if (!next.has(person.id) && next.size >= maxEmailInvitesPerBatch) {
          return pruned;
        }
        next.set(person.id, {
          isGuest: person.isGuest === true,
          query: people?.query ?? "",
          filter,
        });
      } else {
        next.delete(person.id);
      }
      return next;
    });
  };

  const deselect = (personId: string) => {
    setSelected((current) => {
      if (!current.has(personId)) return current;
      const next = new Map(current);
      next.delete(personId);
      return next;
    });
  };

  const changePersonRole = (personId: string, role: SlackInviteRole) => {
    setValidationError(null);
    setRoles((current) => ({ ...current, [personId]: role }));
  };

  /** Gives every selected person the same role, from the bulk bar's Role picker. */
  const setSelectedRole = (role: SlackInviteRole) => {
    if (effectiveSelected.size === 0) return;
    setValidationError(null);
    setRoles((current) => {
      const next = { ...current };
      for (const personId of effectiveSelected.keys()) {
        next[personId] = role;
      }
      return next;
    });
  };

  const clearSelection = () => {
    setSelected(new Map());
    setValidationError(null);
  };

  const markRecentlyInvited = (ids: ReadonlyArray<string>) => {
    if (ids.length === 0) return;
    setRecentlyInvitedIds((current) => {
      const next = new Set(activeRecentlyInvitedIds(current, people));
      for (const id of ids) {
        next.add(id);
      }
      return next;
    });
  };

  /** Runs any invite mutation (email, copy link, resend) under one shared lock. */
  const runExclusive = async <A>(action: () => Promise<A>): Promise<A | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy(true);
    try {
      return await action();
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const visibleEndDayFor = (personId: string) =>
    effectiveSelected.has(personId) && hasSelectedGuest ? endDay : "";

  /** Resolves and validates the guest end date for Copy link using the same rule as row Invite. */
  const resolveCopyLinkEndDay = (
    personId: string,
    role: SlackInviteRole,
  ): { readonly ok: true; readonly endDay: string | null } | { readonly ok: false } => {
    if (role !== "guest") {
      setValidationError(null);
      return { ok: true, endDay: null };
    }
    const chosen = visibleEndDayFor(personId);
    if (chosen === "") {
      setValidationError(null);
      return { ok: true, endDay: null };
    }
    if (!isPickableEndDay(chosen)) {
      setValidationError(
        `Pick an end date between the years ${pickableEndYears.first} and ${pickableEndYears.last}.`,
      );
      return { ok: false };
    }
    setValidationError(null);
    return { ok: true, endDay: chosen };
  };

  const sendTargets = async (
    targets: ReadonlyMap<string, SelectedSlackPerson>,
    guestEndDay: string,
    mode: "batch" | { readonly singleId: string },
  ) => {
    if (busyRef.current) return;
    const batch = buildSlackInviteBatch(targets, roles, guestEndDay);
    if (!batch.ok) {
      setValidationError(batch.error);
      return;
    }
    setValidationError(null);
    setLastOutcome(null);
    setHasSubmitted(true);
    await runExclusive(async () => {
      const nextView = await members.actView(() =>
        window.zeke.sendSlackInvites(accountId, workspaceId, batch.people),
      );
      if (!mountedRef.current) return;
      const outcome = slackInviteOutcomeFor(nextView, accountId, workspaceId);
      if (outcome !== undefined) {
        setLastOutcome(outcome);
        const failedIds = new Set(outcome.failed.map((item) => item.slackPersonId));
        if (mode === "batch") {
          setSelected((current) =>
            retainFailedSlackSelection(pruneUnavailableSlackSelection(current, people), outcome),
          );
        } else if (!failedIds.has(mode.singleId)) {
          deselect(mode.singleId);
        }
        if (outcome.sentCount > 0) {
          const nonFailedIds = batch.people
            .map((person) => person.slackPersonId)
            .filter((id) => !failedIds.has(id));
          const hasSkips =
            outcome.alreadyMembers.length > 0 ||
            outcome.noEmail.length > 0 ||
            outcome.duplicateEmail.length > 0;
          if (!hasSkips && outcome.sentCount === nonFailedIds.length) {
            markRecentlyInvited(nonFailedIds);
            void onReloadRoster();
          } else {
            const peopleBeforeReload = people;
            setPendingReloadLock({
              ids: new Set(nonFailedIds),
              reloadInFlight: true,
              stalePeople: undefined,
            });
            let reloaded = true;
            try {
              reloaded = (await onReloadRoster()) !== false;
            } catch {
              reloaded = false;
            } finally {
              if (mountedRef.current) {
                setPendingReloadLock((current) =>
                  current === null
                    ? null
                    : {
                        ...current,
                        reloadInFlight: false,
                        stalePeople: reloaded ? undefined : peopleBeforeReload,
                      },
                );
              }
            }
          }
        } else if (outcome.alreadyMembers.length > 0) {
          // Reload so rows skipped as already in Zeke update from "Not in Zeke" to "In Zeke".
          void onReloadRoster();
        }
        return;
      }
      if (nextView?.notice === slackPersonGoneNotice) {
        if (mode === "batch") {
          setSelected(new Map());
        } else {
          deselect(mode.singleId);
        }
        void onReloadRoster();
      }
    });
  };

  const sendBatch = () => sendTargets(effectiveSelected, endDay, "batch");

  const sendOne = (person: SlackPersonRow) => {
    if (effectiveRecentlyInvited.has(person.id)) return Promise.resolve();
    const single = new Map<string, SelectedSlackPerson>([
      [
        person.id,
        {
          isGuest: person.isGuest === true,
          query: people?.query ?? "",
          filter,
        },
      ],
    ]);
    return sendTargets(single, visibleEndDayFor(person.id), { singleId: person.id });
  };

  return {
    effectiveSelected,
    effectiveRecentlyInvited,
    hasSelectedGuest,
    atLimit,
    selectedRole,
    roles,
    endDay,
    setEndDay,
    validationError,
    busy,
    lastOutcome,
    hasSubmitted,
    toggleSelected,
    deselect,
    changePersonRole,
    setSelectedRole,
    clearSelection,
    markRecentlyInvited,
    resolveCopyLinkEndDay,
    runExclusive,
    sendBatch,
    sendOne,
  };
}
