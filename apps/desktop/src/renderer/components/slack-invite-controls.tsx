import type { SlackMembersFilter } from "@zeke/shared";
import { roleName } from "../lib/roles.ts";
import {
  type SlackInviteRole,
  slackInviteRoles,
  type SlackPeopleView,
} from "../lib/slackInvites.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import { FailureLine } from "./slack-failure-line.tsx";
import { notAllowedToSeePeople } from "./slack-people-pages.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.tsx";

/** What a Slack Members list with nobody to show says, by its filter, before any search. */
export const noSlackMembersWords: Record<SlackMembersFilter, string> = {
  all: "Zeke has not found any members in this Slack workspace yet.",
  inZeke: "No one in this Slack workspace is in Zeke yet.",
  invited: "No one in this Slack workspace has a Zeke invite waiting.",
  notInZeke: "Everyone in this Slack workspace is in Zeke or invited.",
};

/** Compact Member / Guest selector for one Slack person being invited. */
export function SlackInviteRoleSelect({
  personName,
  value,
  disabled,
  onChange,
}: {
  personName: string;
  value: SlackInviteRole;
  disabled: boolean;
  onChange: (role: SlackInviteRole) => void;
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(nextValue) => {
        const next = slackInviteRoles.find((candidate) => candidate === nextValue);
        if (next !== undefined) onChange(next);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={`Role for ${personName}`}
        className="w-fit min-w-[104px]"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {slackInviteRoles.map((choice) => (
          <SelectItem key={choice} value={choice}>
            {roleName[choice]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Shared loading, unreachable-empty, and empty states for Slack members lists
 * (both Settings › Slack › Members and Invite from Slack dialog). Returns
 * `null` when rows are ready to render.
 */
export function SlackPeopleEmptyState({
  people,
  filter,
  query,
  onTryAgain,
  padded = false,
}: {
  people: SlackPeopleView | null;
  filter: SlackMembersFilter;
  query: string;
  onTryAgain: () => void;
  padded?: boolean;
}) {
  const announceUnreachable = useAnnouncedLine(people?.status === "unreachable");
  const textClass = padded
    ? "py-4 text-[13px]/[18px] text-muted-foreground"
    : "text-[13px]/[18px] text-muted-foreground";

  if (people === null || (people.status === "loading" && people.people.length === 0)) {
    return (
      <p role="status" className={textClass}>
        Loading members…
      </p>
    );
  }
  if (people.status === "unreachable" && people.people.length === 0) {
    return (
      <FailureLine
        text={
          people.refused ? notAllowedToSeePeople : "Zeke could not load the members from Slack."
        }
        announce={announceUnreachable}
        onTryAgain={onTryAgain}
      />
    );
  }
  if (people.people.length === 0) {
    return (
      <p className={textClass}>
        {query.trim() === "" ? noSlackMembersWords[filter] : "No member in Slack matches that."}
      </p>
    );
  }
  return null;
}

/** Shared stale-list banner shown above loaded Slack members when a refresh failed. */
export function SlackPeopleUnreachableBanner({
  people,
  onTryAgain,
}: {
  people: SlackPeopleView;
  onTryAgain: () => void;
}) {
  const announceUnreachable = useAnnouncedLine(people.status === "unreachable");
  if (people.status !== "unreachable") {
    return null;
  }
  return (
    <FailureLine
      text={
        people.refused
          ? notAllowedToSeePeople
          : "Zeke could not reach the server, so this may be out of date."
      }
      announce={announceUnreachable}
      onTryAgain={onTryAgain}
    />
  );
}
