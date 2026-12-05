import type { SlackInvitesOutcome } from "../lib/slackInvites.ts";

/**
 * Quiet summary of the last batch Slack email invite send: how many emails
 * went out, who was skipped and why, and who failed to deliver.
 */
export function SlackInviteOutcomeSummary({ outcome }: { outcome: SlackInvitesOutcome }) {
  const { sentCount, alreadyMembers, noEmail, duplicateEmail, failed } = outcome;
  if (
    sentCount === 0 &&
    alreadyMembers.length === 0 &&
    noEmail.length === 0 &&
    duplicateEmail.length === 0 &&
    failed.length === 0
  ) {
    return null;
  }

  return (
    <div
      role="status"
      className="flex flex-col gap-1 rounded-md border bg-muted/40 px-3.5 py-2.5 text-xs/[18px]"
    >
      {sentCount > 0 ? (
        <p className="text-foreground">
          {sentCount === 1 ? "Sent 1 invite." : `Sent invites to ${sentCount} people.`}
        </p>
      ) : null}
      {alreadyMembers.length > 0 ? (
        <p className="text-muted-foreground">
          Already in this workspace: {alreadyMembers.join(", ")}.
        </p>
      ) : null}
      {noEmail.length > 0 ? (
        <p className="text-muted-foreground">No email on file in Slack: {noEmail.join(", ")}.</p>
      ) : null}
      {duplicateEmail.length > 0 ? (
        <p className="text-muted-foreground">
          Skipped duplicate email: {duplicateEmail.join(", ")}.
        </p>
      ) : null}
      {failed.map((item) => (
        <p key={item.slackPersonId} className="text-destructive">
          Could not send to {item.name}: {item.message}
        </p>
      ))}
    </div>
  );
}
