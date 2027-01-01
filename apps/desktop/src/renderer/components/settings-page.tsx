import type { LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { ChevronLeftIcon } from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useId, useRef } from "react";
import {
  type SettingsSection,
  settingsSectionOf,
  settingsSubpageLabels,
} from "../lib/settingsSections.ts";
import { type AccountsController, shownAccountOf, signedInAccounts } from "../lib/useAccounts.ts";
import type { AppearanceController } from "../lib/useAppearance.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import {
  type NotificationSettingsController,
  notificationNoticeOf,
} from "../lib/useNotificationSettings.ts";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { ConnectedAgentsController } from "../lib/useConnectedAgents.ts";
import { stepIntoStudioThread } from "../lib/studioThreadOpen.ts";
import type { ConnectionsController } from "../lib/useConnections.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { LateRefusal } from "../lib/useLateRefusal.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import type { MembersPageController } from "../lib/useMembers.ts";
import { isSlackConnected, type SlackController } from "../lib/useSlack.ts";
import type { WorkspacePageController } from "../lib/useWorkspacePage.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { readyVersionOf } from "../lib/updates.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { AccountsSettings } from "./accounts-settings.tsx";
import { AppearanceSettings } from "./appearance-settings.tsx";
import { ConnectedAgentsHeading } from "./connected-agents/connected-agents-heading.tsx";
import { ConnectionsHeading } from "./connections/connections-heading.tsx";
import { MembersDirectory, MembersHeading } from "./members.tsx";
import { GeneralSettings } from "./general-settings.tsx";
import { NotificationSettingsSection } from "./notification-settings.tsx";
import { Notice } from "./notice.tsx";
import { ReleaseNotesList } from "./release-notes.tsx";
import { SlackSettings } from "./slack-settings.tsx";
import { StudioSettings } from "./studio-settings.tsx";
import { MessagesSettings } from "./messages-settings.tsx";
import { DocsSettings } from "./docs-settings.tsx";
import type { DocsController } from "../lib/useDocs.ts";
import { EmojiSettings } from "./emoji-settings.tsx";
import type { CustomEmojiController } from "../lib/useCustomEmoji.ts";
import { cn } from "../lib/utils.ts";
import { entryKey, findSelectedEntry, workspaceKey } from "../lib/workspaces.ts";
import { UpdatesSettings } from "./updates-settings.tsx";
import { WorkspaceSettings } from "./workspace-settings.tsx";

const ConnectedAgentsSettings = lazy(
  () => import("./connected-agents/connected-agents-settings.tsx"),
);

const ConnectionsSettings = lazy(() => import("./connections/connections-settings.tsx"));

/** The column of a section, by its entry's `width`. */
const columnClass = {
  reading: "max-w-[640px] gap-8",
  wide: "max-w-[760px] gap-8",
  centered: "mx-auto max-w-[760px] gap-4",
};

/**
 * The main column while Settings is open: the section's title and its
 * settings, 640 pixels wide at most, a comfortable reading measure (760
 * for a wide section, Slack and Emoji, and for Members, which is centred),
 * scrolling when taller than the window. Its top 48 pixels move the window on macOS, as the other
 * pages' headers do. The title takes the focus when Settings opens, so a
 * screen reader announces the page; moving between sections leaves the
 * focus in the list. A section's own page (Updates' release notes) shows
 * in the section's place under a back row to it ("Back to Updates"). Its
 * title takes the focus when it opens, since the button that opened it
 * is gone; going back gives the focus to that button.
 */
export function SettingsPage({
  section,
  settings,
  accounts,
  messages,
  appearance,
  updates,
  releaseNotes,
  notificationSettings,
  unread,
  slack,
  workspaces,
  members,
  channels,
  customEmoji,
  docs,
  connectedAgents,
  connections,
  lateRefusal,
  pages,
  live,
  notices,
}: {
  section: SettingsSection;
  settings: SettingsController;
  accounts: AccountsController;
  messages: MessagesController;
  appearance: AppearanceController;
  updates: UpdatesController;
  releaseNotes: ReleaseNotesController;
  notificationSettings: NotificationSettingsController;
  /** Which channels have a notification setting of their own, for Notifications. */
  unread: UnreadViewEncoded | undefined;
  slack: SlackController;
  workspaces: WorkspacesController;
  members: MembersPageController;
  channels: ChannelsController;
  customEmoji: CustomEmojiController;
  /** The docs list on screen, whose public-link marks Docs follows. */
  docs: DocsController;
  /** The agents of the account on screen, and whether the server has them at all. */
  connectedAgents: ConnectedAgentsController;
  /** The outside apps of the account and workspace on screen, if this copy of Zeke has any. */
  connections: ConnectionsController;
  /** Why a change to an app was not kept once its page was left. */
  lateRefusal: LateRefusal;
  /** Where Members' Message and Invite people go, which closes Settings. */
  pages: WorkspacePageController;
  /** Who is online, for Members. */
  live: LiveViewEncoded | undefined;
  /** The workspace's notices, where Members says why a change was refused. */
  notices: ReactNode;
}) {
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const { label, description: sectionDescription, width } = settingsSectionOf(section);
  // Slack's line is about the channels of a connection: only once there is one.
  const description =
    section === "slack" && !isSlackConnected(slack.view) ? undefined : sectionDescription;
  const subpage = settings.subpage;
  const selected = findSelectedEntry(workspaces.view);
  // A quick pause from the rail can fail while another Settings section is
  // open; Notifications already shows every account's own notice below.
  const notificationNotice =
    section === "notifications"
      ? null
      : notificationNoticeOf(notificationSettings, shownAccountOf(accounts.view, workspaces.view));
  const agentsHeading = {
    titleId,
    title,
    accountEmail:
      signedInAccounts(accounts.view).length > 1
        ? (shownAccountOf(accounts.view, workspaces.view)?.email ?? null)
        : null,
  };
  const releaseNotesButton = useRef<HTMLButtonElement>(null);
  const previousSubpage = useRef(subpage);

  // When Settings opens, and when a section's own page opens or closes.
  useEffect(() => {
    const closed = previousSubpage.current === "release-notes" && subpage === undefined;
    previousSubpage.current = subpage;
    if (!closed) {
      title.current?.focus();
    } else if (document.activeElement === document.body) {
      // The back row was used, and went away with the focus on it. A
      // click in the section list keeps its focus there.
      (releaseNotesButton.current ?? title.current)?.focus();
    }
  }, [subpage]);

  return (
    <main
      data-settings-page=""
      aria-labelledby={titleId}
      className="flex min-w-0 flex-1 flex-col bg-background"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-16 pt-10 pb-16 max-[760px]:px-6">
        <div className={cn("flex w-full flex-col", columnClass[width ?? "reading"])}>
          {section === "connected-agents" || section === "connections" ? null : (
            <div className="flex flex-col gap-1">
              {subpage === undefined ? null : (
                <button
                  type="button"
                  aria-label={`Back to ${label}`}
                  onClick={() => settings.showSubpage(undefined)}
                  className="mb-2 flex h-6 max-w-full items-center gap-1 self-start rounded-sm text-detail text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
                  {label}
                </button>
              )}
              <div className="flex items-baseline gap-2.5">
                <h1
                  ref={title}
                  id={titleId}
                  tabIndex={-1}
                  className="font-display text-2xl font-bold outline-none"
                >
                  {subpage === undefined ? label : settingsSubpageLabels[subpage]}
                </h1>
                {section === "members" && selected !== undefined ? (
                  <MembersHeading entry={selected} members={members} pages={pages} />
                ) : null}
              </div>
              {description === undefined || subpage !== undefined ? null : (
                <p className="text-muted-foreground">{description}</p>
              )}
            </div>
          )}
          {section === "members" ? (
            notices
          ) : (
            <>
              <Notice text={notificationNotice} />
              <Notice text={lateRefusal.notice} />
            </>
          )}
          {section === "general" ? <GeneralSettings /> : null}
          {section === "appearance" ? <AppearanceSettings appearance={appearance} /> : null}
          {section === "notifications" ? (
            <NotificationSettingsSection
              accounts={accounts}
              settings={notificationSettings}
              workspaces={workspaces}
              channels={channels}
              unread={unread}
            />
          ) : null}
          {section === "accounts" ? (
            <AccountsSettings accounts={accounts} workspaces={workspaces} messages={messages} />
          ) : null}
          {section === "connected-agents" ? (
            // It brings its own title, which an agent's page replaces.
            <Suspense fallback={<ConnectedAgentsHeading {...agentsHeading} />}>
              <ConnectedAgentsSettings
                key={connectedAgents.accountId}
                controller={connectedAgents}
                {...agentsHeading}
              />
            </Suspense>
          ) : null}
          {section === "connections" && connections.scope !== null ? (
            <Suspense fallback={<ConnectionsHeading titleId={titleId} title={title} />}>
              <ConnectionsSettings
                key={workspaceKey(connections.scope.accountId, connections.scope.workspaceId)}
                controller={connections}
                lateRefusal={lateRefusal}
                scope={connections.scope}
                workspaces={
                  workspaces.view?.accounts.find(
                    (one) => one.accountId === connections.scope?.accountId,
                  )?.workspaces ?? []
                }
                titleId={titleId}
                title={title}
                onOpenThread={(chatId) => {
                  stepIntoStudioThread(chatId);
                  pages.go("studio");
                }}
              />
            </Suspense>
          ) : null}
          {section === "studio" ? <StudioSettings /> : null}
          {section === "updates" && subpage === undefined ? (
            <UpdatesSettings
              updates={updates}
              releaseNotes={releaseNotes}
              drafts={messages.drafts}
              releaseNotesButton={releaseNotesButton}
              onOpenReleaseNotes={() => settings.showSubpage("release-notes")}
            />
          ) : null}
          {section === "slack" ? (
            <SlackSettings
              slack={slack}
              workspaces={workspaces}
              accounts={accounts}
              members={members}
              channels={channels}
            />
          ) : null}
          {section === "workspace" ? (
            <WorkspaceSettings
              accounts={accounts}
              workspaces={workspaces}
              settings={settings}
              connectedAgents={connectedAgents}
              focusWhenGone={() => title.current}
            />
          ) : null}
          {section === "members" && selected !== undefined ? (
            <MembersDirectory
              // Afresh for each workspace: its search and role filter start over.
              key={entryKey(selected)}
              entry={selected}
              members={members}
              channels={channels}
              pages={pages}
              live={live}
              unsentCounts={messages.view?.unsentCounts}
              unsentUnchecked={
                messages.view?.uncheckedAccounts.includes(selected.accountId) ?? false
              }
            />
          ) : null}
          {section === "messages" ? <MessagesSettings workspaces={workspaces} /> : null}
          {section === "docs" ? <DocsSettings workspaces={workspaces} docs={docs} /> : null}
          {section === "emoji" ? (
            <EmojiSettings
              customEmoji={customEmoji}
              settings={settings}
              workspaceName={selected?.workspace.name ?? "this workspace"}
            />
          ) : null}
          {section === "updates" && subpage === "release-notes" ? (
            <ReleaseNotesList
              releaseNotes={releaseNotes}
              readyVersion={readyVersionOf(updates.view)}
            />
          ) : null}
        </div>
      </div>
    </main>
  );
}
