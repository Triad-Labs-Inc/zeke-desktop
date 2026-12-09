import * as Clipboard from "expo-clipboard";
import { type ReactNode, useState } from "react";
import { ActivityIndicator, Alert, Share, StyleSheet, View } from "react-native";
import {
  canOpenInvites,
  canRegenerateInvite,
  canResendInvite,
  canRevokeInvite,
  emailCountLine,
  emailOutcomeLines,
  emailRoleLines,
  expiresInWords,
  type GuestEndChoice,
  guestEndChoices,
  guestEndLabels,
  inviteLinksLine,
  inviteRoleChoices,
  inviteRoleLines,
  inviteSummaryLine,
  inviteUsageWord,
  madeByLine,
  roleName,
  splitInvites,
} from "../src/lib/invitesModel.ts";
import { formatDay } from "../src/lib/channelManagementModel.ts";
import type { CreatedInvite, GrantableRole, Invite, WorkspaceRole } from "../src/lib/wire.ts";
import { useCurrentWorkspace, useWorkspace } from "../src/state/AppSessionProvider.tsx";
import type { InvitesController, InvitesSnapshot } from "../src/state/invitesController.ts";
import { useInvites } from "../src/state/useManagement.ts";
import type { ActionResult } from "../src/state/workspaceController.ts";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { AppText } from "../src/ui/AppText.tsx";
import { Banner } from "../src/ui/Banner.tsx";
import { Button } from "../src/ui/Button.tsx";
import { Card } from "../src/ui/Card.tsx";
import { Chip } from "../src/ui/Chip.tsx";
import { ScreenContainer } from "../src/ui/ScreenContainer.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";
import { SegmentedControl } from "../src/ui/SegmentedControl.tsx";
import { SmallButton } from "../src/ui/SmallButton.tsx";
import { TextInputField } from "../src/ui/TextInputField.tsx";
import { useMinuteClock } from "../src/ui/useMinuteClock.ts";

/**
 * Invite people, for the owner and admins: make a link for a role (a
 * guest's with an optional last day), copy or share it the one time it
 * shows, send email invites when the server sends email, and the live
 * links and pending email invites with Regenerate, Resend and Revoke.
 * Another workspace or account starts the screen over, so addresses typed
 * or a role chosen for one never carry into the other.
 */
export default function InvitesScreen() {
  const { workspace } = useWorkspace();
  return <Invites key={`${workspace.accountId ?? ""}:${workspace.workspaceId ?? ""}`} />;
}

function Invites() {
  const { colors, spacing } = useTheme();
  const current = useCurrentWorkspace();
  const { invites, actions } = useInvites();
  const [problem, setProblem] = useState<string | null>(null);

  const role = current?.role ?? null;

  const report = (result: Promise<ActionResult<unknown>>) => {
    void result.then((done) => setProblem(done.ok ? null : done.problem));
  };

  if (role === null || !canOpenInvites(role)) {
    return (
      <ScreenContainer>
        <ScreenHeader title="Invite people" variant="inline" />
        <AppText color="secondary">
          {role === null
            ? "Loading your workspace…"
            : "Only the owner and admins invite people to this workspace."}
        </AppText>
      </ScreenContainer>
    );
  }

  const { links, emails } = splitInvites(invites.invites);

  return (
    <ScreenContainer>
      <ScreenHeader title="Invite people" variant="inline" />
      <AppText variant="footnote" color="secondary">
        {`People you invite join ${current?.name ?? "this workspace"}.`}
      </AppText>
      {invites.problem === null ? null : (
        <Banner
          tone="offline"
          message={invites.problem}
          actionLabel="Try again"
          onAction={() => {
            void actions.reload();
          }}
        />
      )}
      {problem === null ? null : (
        <Banner
          tone="problem"
          message={problem}
          actionLabel="Dismiss"
          onAction={() => setProblem(null)}
        />
      )}

      <View style={{ gap: spacing.sm }}>
        <AppText variant="headline" accessibilityRole="header">
          Invite links
        </AppText>
        <AppText variant="footnote" color="secondary">
          {inviteLinksLine}
        </AppText>
        {invites.created === null ? (
          <CreateLinkForm role={role} invites={invites} actions={actions} report={report} />
        ) : (
          <CreatedLink
            created={invites.created}
            invites={invites}
            actions={actions}
            report={report}
            onCopyFailed={() => setProblem(copyProblem)}
          />
        )}
      </View>

      <View style={{ gap: spacing.sm }}>
        <AppText variant="footnote" color="secondary">
          Live links
        </AppText>
        {invites.status === "loading" ? (
          <ActivityIndicator accessibilityLabel="Loading invites" color={colors.secondary} />
        ) : links.length === 0 ? (
          invites.status === "ready" ? (
            <AppText color="secondary">No live links.</AppText>
          ) : null
        ) : (
          <InviteRows
            invites={links}
            role={role}
            snapshot={invites}
            actions={actions}
            report={report}
          />
        )}
      </View>

      {invites.emailEnabled ? (
        <EmailInvitesForm role={role} invites={invites} actions={actions} />
      ) : null}

      {emails.length === 0 ? null : (
        <View style={{ gap: spacing.sm }}>
          <AppText variant="footnote" color="secondary">
            Pending email invites
          </AppText>
          <InviteRows
            invites={emails}
            role={role}
            snapshot={invites}
            actions={actions}
            report={report}
          />
        </View>
      )}
    </ScreenContainer>
  );
}

type Report = (result: Promise<ActionResult<unknown>>) => void;

const copyProblem = "Zeke couldn't copy the link. Select it and copy it instead.";

/** A padded card holding a form. */
function Panel({ children }: { readonly children: ReactNode }) {
  const { spacing } = useTheme();
  return (
    <Card>
      <View style={{ padding: spacing.lg, gap: spacing.md }}>{children}</View>
    </Card>
  );
}

/** A role choice and, for a guest, their last day, shared by links and email invites. */
function RoleAndEnd({
  role,
  chosen,
  onChoose,
  guestEnd,
  onGuestEnd,
  lines,
}: {
  readonly role: WorkspaceRole;
  readonly chosen: GrantableRole;
  readonly onChoose: (role: GrantableRole) => void;
  readonly guestEnd: GuestEndChoice;
  readonly onGuestEnd: (choice: GuestEndChoice) => void;
  readonly lines: Readonly<Record<GrantableRole, string>>;
}) {
  const { spacing } = useTheme();
  const choices = inviteRoleChoices(role);
  return (
    <View style={{ gap: spacing.sm }}>
      <SegmentedControl<GrantableRole>
        accessibilityLabel="Role"
        value={chosen}
        onChange={onChoose}
        options={choices.map((choice) => ({ value: choice, label: roleName[choice] }))}
      />
      <AppText variant="footnote" color="secondary">
        {lines[chosen]}
      </AppText>
      {chosen === "guest" ? (
        <View style={{ gap: spacing.xs }}>
          <AppText variant="footnote" color="secondary">
            Last day of access
          </AppText>
          <View style={[styles.wrap, { gap: spacing.sm }]}>
            {guestEndChoices.map((choice) => (
              <Chip
                key={choice}
                label={guestEndLabels[choice]}
                accessibilityLabel={`Last day of access: ${guestEndLabels[choice]}`}
                selected={guestEnd === choice}
                onPress={() => onGuestEnd(choice)}
              />
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function CreateLinkForm({
  role,
  invites,
  actions,
  report,
}: {
  readonly role: WorkspaceRole;
  readonly invites: InvitesSnapshot;
  readonly actions: InvitesController;
  readonly report: Report;
}) {
  const [chosen, setChosen] = useState<GrantableRole>("member");
  const [guestEnd, setGuestEnd] = useState<GuestEndChoice>("none");
  return (
    <Panel>
      <RoleAndEnd
        role={role}
        chosen={chosen}
        onChoose={setChosen}
        guestEnd={guestEnd}
        onGuestEnd={setGuestEnd}
        lines={inviteRoleLines}
      />
      <Button
        label="Create link"
        busy={invites.busy === "create"}
        disabled={invites.busy !== null}
        onPress={() => report(actions.create(chosen, guestEnd))}
      />
    </Panel>
  );
}

/** The link just made: the one chance to copy or share it. */
function CreatedLink({
  created,
  invites,
  actions,
  report,
  onCopyFailed,
}: {
  readonly created: CreatedInvite;
  readonly invites: InvitesSnapshot;
  readonly actions: InvitesController;
  readonly report: Report;
  readonly onCopyFailed: () => void;
}) {
  const { spacing } = useTheme();
  const [copied, setCopied] = useState(false);
  const [shownAt] = useState(Date.now);
  const summary = [inviteUsageWord(created), expiresInWords(created.expiresAt, shownAt)];
  if (created.guestAccessEndsAt !== null) {
    summary.push(`Guest access ends ${formatDay(created.guestAccessEndsAt)}`);
  }
  const confirmRevoke = () => {
    Alert.alert(
      `Revoke this ${roleName[created.role].toLowerCase()} link?`,
      "It stops working at once.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Revoke", style: "destructive", onPress: () => report(actions.revoke(created.id)) },
      ],
    );
  };
  return (
    <Panel>
      <AppText variant="headline">{`New ${roleName[created.role].toLowerCase()} link`}</AppText>
      <AppText selectable variant="footnote">
        {created.link}
      </AppText>
      <AppText variant="footnote" color="secondary">
        {summary.join(" · ")}
      </AppText>
      <AppText variant="footnote" color="secondary">
        Zeke will not show this link again. Copy it before you close it.
      </AppText>
      <View style={[styles.wrap, { gap: spacing.sm }]}>
        <SmallButton
          label={copied ? "Copied" : "Copy link"}
          onPress={() => {
            void Clipboard.setStringAsync(created.link)
              .then(() => setCopied(true))
              .catch(onCopyFailed);
          }}
        />
        <SmallButton
          label="Share"
          onPress={() => {
            void Share.share({ message: created.link }).catch(() => undefined);
          }}
        />
        <SmallButton
          label="Revoke"
          tone="problem"
          busy={invites.busy === "revoke" && invites.busyInviteId === created.id}
          disabled={invites.busy !== null}
          onPress={confirmRevoke}
        />
      </View>
      <Button label="Done" onPress={actions.dismissCreated} />
    </Panel>
  );
}

/** Asks before an invite changes: Revoke reads as destructive. */
const confirm = (title: string, message: string, action: string, run: () => void) => {
  Alert.alert(title, message, [
    { text: "Cancel", style: "cancel" },
    { text: action, style: action === "Revoke" ? "destructive" : "default", onPress: run },
  ]);
};

function InviteRows({
  invites,
  role,
  snapshot,
  actions,
  report,
}: {
  readonly invites: ReadonlyArray<Invite>;
  readonly role: WorkspaceRole;
  readonly snapshot: InvitesSnapshot;
  readonly actions: InvitesController;
  readonly report: Report;
}) {
  const { spacing } = useTheme();
  const now = useMinuteClock();
  const busyFor = (invite: Invite, kind: InvitesSnapshot["busy"]) =>
    snapshot.busy === kind && snapshot.busyInviteId === invite.id;

  return (
    <Card inset={spacing.lg}>
      {invites.map((invite) => {
        const name = roleName[invite.role];
        const what =
          invite.email === undefined || invite.email === null
            ? `${name.toLowerCase()} link`
            : `invite to ${invite.email}`;
        return (
          <View key={invite.id} style={{ padding: spacing.md, gap: spacing.sm }}>
            <View style={{ gap: 2 }}>
              <AppText numberOfLines={1}>
                {invite.email === undefined || invite.email === null
                  ? name
                  : `${invite.email} · ${name}`}
              </AppText>
              <AppText variant="footnote" color="secondary">
                {inviteSummaryLine(invite)}
              </AppText>
              <AppText variant="footnote" color="secondary">
                {invite.forSlackPerson === true
                  ? `${madeByLine(invite)} · For someone in Slack`
                  : madeByLine(invite)}
              </AppText>
            </View>
            <View style={[styles.wrap, { gap: spacing.sm }]}>
              {canResendInvite(invite, role, snapshot.emailEnabled) ? (
                <SmallButton
                  label="Resend"
                  accessibilityLabel={`Resend the ${what}`}
                  busy={busyFor(invite, "resend")}
                  disabled={snapshot.busy !== null}
                  onPress={() => report(actions.resend(invite.id))}
                />
              ) : null}
              {canRegenerateInvite(invite, role, now) ? (
                <SmallButton
                  label="Regenerate"
                  accessibilityLabel={`Regenerate the ${what}`}
                  busy={busyFor(invite, "regenerate")}
                  disabled={snapshot.busy !== null || snapshot.created !== null}
                  onPress={() =>
                    confirm(
                      "Regenerate this invite link?",
                      "The old link stops working, and a new one like it shows here to copy.",
                      "Regenerate",
                      () => report(actions.regenerate(invite.id)),
                    )
                  }
                />
              ) : null}
              {canRevokeInvite(invite, role) ? (
                <SmallButton
                  label="Revoke"
                  accessibilityLabel={`Revoke the ${what}`}
                  tone="problem"
                  busy={busyFor(invite, "revoke")}
                  disabled={snapshot.busy !== null}
                  onPress={() =>
                    confirm(`Revoke this ${what}?`, "It stops working at once.", "Revoke", () =>
                      report(actions.revoke(invite.id)),
                    )
                  }
                />
              ) : null}
            </View>
          </View>
        );
      })}
    </Card>
  );
}

function EmailInvitesForm({
  role,
  invites,
  actions,
}: {
  readonly role: WorkspaceRole;
  readonly invites: InvitesSnapshot;
  readonly actions: InvitesController;
}) {
  const { spacing } = useTheme();
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<GrantableRole>("member");
  const [guestEnd, setGuestEnd] = useState<GuestEndChoice>("none");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const count = emailCountLine(text);

  const send = () => {
    void actions.sendEmails(text, chosen, guestEnd).then((result) => {
      if (result.ok) {
        setProblem(undefined);
        if (result.value.failed.length === 0) {
          setText("");
        } else {
          setText(result.value.failed.map(({ email }) => email).join("\n"));
        }
      } else {
        setProblem(result.problem);
      }
    });
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <AppText variant="headline" accessibilityRole="header">
        Invite by email
      </AppText>
      <Panel>
        <TextInputField
          label="Email addresses"
          value={text}
          onChangeText={(next) => {
            setText(next);
            setProblem(undefined);
          }}
          placeholder="name@company.example, another@company.example"
          {...(count === null ? {} : { hint: count })}
          error={problem}
          multiline
          autoCapitalize="none"
        />
        <AppText variant="footnote" color="secondary">
          Role for email invites
        </AppText>
        <RoleAndEnd
          role={role}
          chosen={chosen}
          onChoose={setChosen}
          guestEnd={guestEnd}
          onGuestEnd={setGuestEnd}
          lines={emailRoleLines}
        />
        <Button
          label="Send invites"
          busy={invites.busy === "email"}
          disabled={invites.busy !== null || text.trim() === ""}
          onPress={send}
        />
        {invites.emailOutcome === null
          ? null
          : emailOutcomeLines(invites.emailOutcome).map((line) => (
              <Banner key={line.text} tone={line.tone} message={line.text} />
            ))}
      </Panel>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
});
