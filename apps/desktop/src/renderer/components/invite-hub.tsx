import { UsersRoundIcon } from "lucide-react";
import { type ReactNode, useContext, useId } from "react";
import { isEmailInvite } from "../lib/inviteSummary.ts";
import { OpenSettingsContext } from "../lib/openSettings.ts";
import { membersOf, type MembersPageController } from "../lib/useMembers.ts";
import { type SlackController, slackOf } from "../lib/useSlack.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { InviteByEmail } from "./email-invites.tsx";
import { InviteFromSlackDialog } from "./invite-from-slack-dialog.tsx";
import { InviteLinks } from "./invite-links.tsx";
import { CouldNotLoadPeople, LoadingPeople, PeoplePage } from "./people-status.tsx";
import { SlackMark } from "./slack-mark.tsx";
import { Button } from "./ui/button.tsx";

/**
 * The Invite page, the rail's Invite for the owner and admins: a header
 * with the way to Members in Settings, then email invites with the ones still
 * pending, invite links, and, while Slack is connected, importing people
 * from Slack, each in its own card. Its invites are those of the members
 * view, which the main process loads for the selected workspace whichever
 * page opens first.
 *
 * `useWorkspacePage` shows the channel instead to anyone who may not invite;
 * here only the main process's answer counts, so no invite control ever
 * shows to someone it gave no invites (`invites` is `null` for them).
 */
export function InvitePage({
  entry,
  members,
  slack,
  notices,
}: {
  entry: AccountWorkspace;
  members: MembersPageController;
  slack?: SlackController;
  notices: ReactNode;
}) {
  const openSettings = useContext(OpenSettingsContext);
  const peopleCount = membersOf(members, entry)?.members.length;
  return (
    <PeoplePage
      title="Invite people"
      action={
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => openSettings?.("members")}
        >
          <UsersRoundIcon aria-hidden="true" />
          Members
          {peopleCount === undefined ? null : (
            <>
              <span aria-hidden="true" className="text-muted-foreground tabular-nums">
                {peopleCount}
              </span>
              <span className="sr-only"> ({peopleCount})</span>
            </>
          )}
        </Button>
      }
      notices={notices}
    >
      <InviteCards entry={entry} members={members} slack={slack} />
    </PeoplePage>
  );
}

function InviteCards({
  entry,
  members,
  slack,
}: {
  entry: AccountWorkspace;
  members: MembersPageController;
  slack: SlackController | undefined;
}) {
  const shown = membersOf(members, entry);
  if (shown === undefined || (shown.status === "loading" && shown.members.length === 0)) {
    return <LoadingPeople />;
  }
  // Said whenever the last load failed, over whatever older lists still show.
  const problem = shown.status === "unreachable" ? <CouldNotLoadPeople members={members} /> : null;
  const you = shown.members.find((member) => member.isYou);
  if (shown.invites === null || you === undefined) {
    return (
      problem ?? (
        <p role="status" className="text-muted-foreground">
          Only the owner and admins can invite people to {entry.workspace.name}.
        </p>
      )
    );
  }
  const emailInvites = shown.invites.filter(isEmailInvite);
  const links = shown.invites.filter((invite) => !isEmailInvite(invite));
  const slackWorkspace =
    slack === undefined ? undefined : slackOf(slack.view, shown.accountId, shown.workspaceId);
  const slackConnected = slackWorkspace?.connection?.workspace?.status === "connected";
  return (
    <div className="flex flex-col gap-6">
      {problem}
      <InviteByEmail
        key={`email:${shown.accountId}:${shown.workspaceId}`}
        workspace={shown}
        invites={emailInvites}
        you={you}
        members={members}
      />
      <InviteLinks
        key={`links:${shown.accountId}:${shown.workspaceId}`}
        workspace={shown}
        invites={links}
        you={you}
        members={members}
      />
      {slack !== undefined && slackWorkspace !== undefined && slackConnected ? (
        <ImportFromSlack>
          {/* Mounted while email is off too: if it turns off while the
              dialog is open, the dialog says so until closed. */}
          <InviteFromSlackDialog
            workspace={shown}
            slackWorkspace={slackWorkspace}
            slack={slack}
            members={members}
          />
          {shown.emailEnabled === true ? null : (
            <p className="text-muted-foreground">
              Email invites are not set up on this server, so Zeke cannot email people from Slack.
              Make an invite link above and share it in Slack instead.
            </p>
          )}
        </ImportFromSlack>
      ) : null}
    </div>
  );
}

/** The card that says what importing from Slack does, around its button. */
function ImportFromSlack({ children }: { children: ReactNode }) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-5"
    >
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold">
          <SlackMark aria-hidden="true" className="size-4 shrink-0" />
          Import from Slack
        </h2>
        <p className="text-muted-foreground">
          Pick people from your connected Slack workspace who are not in Zeke yet. Each gets an
          email invite with the role you choose.
        </p>
      </div>
      <div>{children}</div>
    </section>
  );
}
