import type { MatchSlackPersonRequest } from "@zeke/shared";
import { memo } from "react";
import {
  defaultSlackInviteRole,
  type SlackInviteRole,
  type SlackPersonRow,
} from "../lib/slackInvites.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackWorkspace } from "../lib/useSlack.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { SlackInviteRoleSelect } from "./slack-invite-controls.tsx";
import { matchWords } from "./slack-match-dialog.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
import { TableCell, TableRow } from "./ui/table.tsx";

type PeopleView = NonNullable<SlackWorkspace["people"]>;

/** Where a member in Slack stands in Zeke: In Zeke, Invited, or Not in Zeke. */
function MemberState({ person }: { person: SlackPersonRow }) {
  if (person.match !== null) {
    const matched = `${person.match.name} · ${matchWords[person.match.how]}`;
    return (
      <span className="flex min-w-0 flex-col">
        <span className="flex items-center gap-1.5 text-[13px]/[18px] font-medium text-pill-connected-foreground">
          <StatusDot variant="connected" />
          In Zeke
        </span>
        <span className="truncate text-xs/4 text-muted-foreground" title={matched}>
          {matched}
        </span>
      </span>
    );
  }
  if (person.invited === true) {
    return (
      <span className="flex min-w-0 flex-col">
        <span className="flex items-center gap-1.5 text-[13px]/[18px]">
          <StatusDot variant="working" />
          Invited
        </span>
        <span className="text-xs/4 text-muted-foreground">
          {person.emailInviteId != null ? "Invite emailed" : "Invite link made"}
        </span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col">
      <span className="flex items-center gap-1.5 text-[13px]/[18px] text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-[7px] shrink-0 rounded-full border border-border-strong"
        />
        Not in Zeke
      </span>
      {person.pinned ? (
        <span className="text-xs/4 text-muted-foreground">Set by an admin</span>
      ) : null}
    </span>
  );
}

/** A member's row in Settings › Slack › Members, plus an inline failure row when a match failed. */
export const SlackMemberRow = memo(function SlackMemberRow({
  person,
  canMatch,
  canInvite,
  emailEnabled,
  showSelectColumn,
  isSelected,
  atLimit,
  chosenRole,
  busy,
  recentlyInvited,
  alreadyResent,
  saving,
  failure,
  onToggleSelect,
  onRoleChange,
  onMatch,
  onEmailInvite,
  onCopyInviteLink,
  onResend,
  onMatchAgain,
}: {
  person: SlackPersonRow;
  canMatch: boolean;
  canInvite: boolean;
  emailEnabled: boolean;
  showSelectColumn: boolean;
  isSelected: boolean;
  atLimit: boolean;
  chosenRole: SlackInviteRole;
  busy: boolean;
  recentlyInvited: boolean;
  alreadyResent: boolean;
  saving: boolean;
  failure: PeopleView["matchFailures"][number] | undefined;
  onToggleSelect: (person: SlackPersonRow, checked: boolean) => void;
  onRoleChange: (personId: string, role: SlackInviteRole) => void;
  onMatch: (person: SlackPersonRow, button: HTMLElement) => void;
  onEmailInvite: (person: SlackPersonRow) => void;
  onCopyInviteLink: (person: SlackPersonRow, role: SlackInviteRole, button: HTMLElement) => void;
  onResend: (person: SlackPersonRow) => void;
  onMatchAgain: (personId: string, choice: MatchSlackPersonRequest) => void;
}) {
  // A server before tabs lists apps and other companies here too, as
  // 0.1.10 showed them: never matched or invited.
  const app = person.kind === "app";
  const matchable = !app && !person.external;
  const notInZeke = matchable && person.match === null && person.invited !== true;
  const canEmailInvite = canInvite && emailEnabled && notInZeke && person.hasEmail === true;
  const canResend =
    canInvite &&
    emailEnabled &&
    matchable &&
    person.match === null &&
    person.invited === true &&
    person.emailInviteId != null;
  const inviteDisabled = busy || recentlyInvited;
  const announceFailure = useAnnouncedLine(failure !== undefined);
  const columnCount = 2 + (showSelectColumn ? 1 : 0) + (canMatch || canInvite ? 1 : 0);

  return (
    <>
      <TableRow data-person="" tabIndex={-1} className="h-[50px]">
        {showSelectColumn ? (
          <TableCell className="w-9 pr-0">
            {canEmailInvite ? (
              <Checkbox
                aria-label={`Select ${person.name}`}
                checked={isSelected}
                disabled={inviteDisabled || (!isSelected && atLimit)}
                onCheckedChange={(checked) => onToggleSelect(person, checked === true)}
              />
            ) : null}
          </TableCell>
        ) : null}
        <TableCell>
          <div className="flex min-w-0 items-center gap-2.5">
            <InitialAvatar
              userId={app ? null : person.id}
              name={person.name}
              size="row"
              shape={app ? "square" : "circle"}
            />
            <span className="min-w-0 truncate text-sm/5 font-medium" title={person.name}>
              {person.name}
            </span>
            {person.company === null ? null : (
              <span className="min-w-0 truncate text-[13px]/[18px] text-muted-foreground">
                {person.company}
              </span>
            )}
            {app ? <Badge variant="tag">Slack app</Badge> : null}
            {person.isGuest === true ? <Badge variant="tag">Guest</Badge> : null}
          </div>
        </TableCell>
        <TableCell>
          <MemberState person={person} />
        </TableCell>
        {canMatch || canInvite ? (
          <TableCell className="py-2 text-right">
            {/* Wraps onto a second line in a narrow window rather than squeezing. */}
            <div className="flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1 whitespace-nowrap">
              {canEmailInvite ? (
                <>
                  <SlackInviteRoleSelect
                    personName={person.name}
                    value={chosenRole}
                    disabled={inviteDisabled}
                    onChange={(next) => onRoleChange(person.id, next)}
                  />
                  <Button
                    variant="row-action"
                    size="inline"
                    disabled={inviteDisabled}
                    aria-label={`Invite ${person.name}`}
                    onClick={() => onEmailInvite(person)}
                  >
                    Invite
                  </Button>
                  <Button
                    variant="row-action"
                    size="inline"
                    disabled={inviteDisabled}
                    aria-label={`Copy link for ${person.name}`}
                    onClick={(event) => onCopyInviteLink(person, chosenRole, event.currentTarget)}
                  >
                    Copy link
                  </Button>
                </>
              ) : canInvite && notInZeke ? (
                <Button
                  variant="row-action"
                  size="inline"
                  disabled={inviteDisabled}
                  aria-label={`Invite to Zeke (${person.name})`}
                  onClick={(event) =>
                    onCopyInviteLink(person, defaultSlackInviteRole(person), event.currentTarget)
                  }
                >
                  Invite to Zeke
                </Button>
              ) : null}
              {canResend ? (
                <Button
                  variant="row-action"
                  size="inline"
                  disabled={busy || alreadyResent}
                  aria-label={`Resend invite to ${person.name}`}
                  onClick={() => onResend(person)}
                >
                  Resend
                </Button>
              ) : null}
              {canMatch && matchable ? (
                <Button
                  variant="row-action"
                  size="inline"
                  // The visible words first, then whose (WCAG 2.5.3).
                  aria-label={
                    person.match === null
                      ? `Match existing… (${person.name})`
                      : `Change the match of ${person.name}`
                  }
                  // Off while a match saves, but focusable: the button keeps
                  // the focus the picker gave back to it.
                  disabled={saving}
                  focusableWhenDisabled
                  onClick={(event) => onMatch(person, event.currentTarget)}
                >
                  {person.match === null ? "Match existing…" : "Change"}
                </Button>
              ) : null}
            </div>
          </TableCell>
        ) : null}
      </TableRow>
      {failure === undefined ? null : (
        <TableRow className="border-t-0">
          <TableCell colSpan={columnCount} className="pb-2">
            <FailureLine
              text={failure.notice}
              announce={announceFailure}
              onTryAgain={() => onMatchAgain(person.id, failure.choice)}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
});
