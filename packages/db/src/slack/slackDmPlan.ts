import { conversationPeopleKey, peopleKey } from "../workspaces.ts";

/**
 * Pure participant planning for a discovered Slack DM (`im` or `mpim`).
 *
 * - A self-DM (only the actor's own Slack user id) maps to the actor's Zeke
 *   notes space (`kind: "self"`).
 * - Any other participant matched to an active Zeke workspace member joins
 *   `userIds`; any unmatched or external participant joins `slackPersonIds`.
 * - If any non-actor participant is unknown in `knownBySlackUserId`, the DM
 *   is `unresolved` until their Slack profile is saved.
 */
export type DmParticipantPlan =
  | { readonly kind: "self"; readonly key: string; readonly userIds: ReadonlyArray<string> }
  | {
      readonly kind: "dm";
      readonly key: string;
      readonly userIds: ReadonlyArray<string>;
      readonly slackPersonIds: ReadonlyArray<string>;
    }
  | { readonly kind: "unresolved" };

/** Known Slack person identity read inside the transaction before planning. */
export interface KnownDmParticipant {
  readonly slackPersonId: string;
  readonly matchedActiveUserId: string | null;
}

/** Plans Zeke vs Slack-only participants and the canonical `people_key` for one discovered DM. */
export const planDmParticipants = (input: {
  readonly actorUserId: string;
  readonly actorSlackUserId: string;
  readonly participantSlackUserIds: ReadonlyArray<string>;
  readonly knownBySlackUserId: ReadonlyMap<string, KnownDmParticipant>;
}): DmParticipantPlan => {
  const others = [
    ...new Set(input.participantSlackUserIds.filter((id) => id !== input.actorSlackUserId)),
  ];
  if (others.length === 0) {
    return {
      kind: "self",
      key: peopleKey([input.actorUserId]),
      userIds: [input.actorUserId],
    };
  }
  const userIds = new Set<string>([input.actorUserId]);
  const slackPersonIds = new Set<string>();
  for (const otherSlackId of others) {
    const known = input.knownBySlackUserId.get(otherSlackId);
    if (known === undefined) {
      return { kind: "unresolved" };
    }
    if (known.matchedActiveUserId !== null) {
      userIds.add(known.matchedActiveUserId);
    } else {
      slackPersonIds.add(known.slackPersonId);
    }
  }
  const sortedUsers = [...userIds].toSorted();
  const sortedSlack = [...slackPersonIds].toSorted();
  return {
    kind: "dm",
    key: conversationPeopleKey({ userIds: sortedUsers, slackPersonIds: sortedSlack }),
    userIds: sortedUsers,
    slackPersonIds: sortedSlack,
  };
};
