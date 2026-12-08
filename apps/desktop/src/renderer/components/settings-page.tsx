import type { ThemeChoice, UnreadViewEncoded } from "@zeke/shared";
import { ChevronLeftIcon, MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import {
  type SettingsSection,
  settingsSectionOf,
  settingsSubpageLabels,
} from "../lib/settingsSections.ts";
import { type AccountsController, shownAccountOf } from "../lib/useAccounts.ts";
import { type AppearanceController, themeLabels } from "../lib/useAppearance.ts";
import { useMacOptions } from "../lib/useMacOptions.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import {
  type NotificationSettingsController,
  notificationNoticeOf,
} from "../lib/useNotificationSettings.ts";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { SettingsController } from "../lib/useSettings.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import type { MembersPageController } from "../lib/useMembers.ts";
import { isSlackConnected, type SlackController } from "../lib/useSlack.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { readyVersionOf } from "../lib/updates.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { AccountsSettings } from "./accounts.tsx";
import { NotificationSettingsSection } from "./notification-settings.tsx";
import { Notice } from "./notice.tsx";
import { ReleaseNotesList } from "./release-notes.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { SlackSettings } from "./slack-settings.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Switch } from "./ui/switch.tsx";
import { MessagesSettings } from "./messages-settings.tsx";
import { EmojiSettings } from "./emoji-settings.tsx";
import type { CustomEmojiController } from "../lib/useCustomEmoji.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { UpdatesSettings } from "./updates-settings.tsx";
import { WorkspaceSettings } from "./workspace-settings.tsx";

/**
 * The main column while Settings is open: the section's title and its
 * settings, 600 pixels wide at most (760 for a wide section, Slack), scrolling when taller than the
 * window. Its top 48 pixels move the window on macOS, as the other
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
}) {
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const { label, description: sectionDescription, width } = settingsSectionOf(section);
  // Slack's line is about the channels of a connection: only once there is one.
  const description =
    section === "slack" && !isSlackConnected(slack.view) ? undefined : sectionDescription;
  const subpage = settings.subpage;
  // A quick pause from the rail can fail while another Settings section is
  // open; Notifications already shows every account's own notice below.
  const notificationNotice =
    section === "notifications"
      ? null
      : notificationNoticeOf(notificationSettings, shownAccountOf(accounts.view, workspaces.view));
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
    <main aria-labelledby={titleId} className="flex min-w-0 flex-1 flex-col bg-background">
      <div className="min-h-0 flex-1 overflow-y-auto px-16 pt-10 pb-16">
        <div
          className={`flex w-full flex-col gap-8 ${width === "wide" ? "max-w-[760px]" : "max-w-[600px]"}`}
        >
          <div className="flex flex-col gap-1">
            {subpage === undefined ? null : (
              <button
                type="button"
                aria-label={`Back to ${label}`}
                onClick={() => settings.showSubpage(undefined)}
                className="mb-2 flex h-6 max-w-full items-center gap-1 self-start rounded-sm text-[13px]/4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
                {label}
              </button>
            )}
            <h1
              ref={title}
              id={titleId}
              tabIndex={-1}
              className="font-display text-[26px]/8 font-bold outline-none"
            >
              {subpage === undefined ? label : settingsSubpageLabels[subpage]}
            </h1>
            {description === undefined || subpage !== undefined ? null : (
              <p className="text-muted-foreground">{description}</p>
            )}
          </div>
          <Notice text={notificationNotice} />
          {section === "general" ? <GeneralSettings appearance={appearance} /> : null}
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
          {section === "updates" && subpage === undefined ? (
            <UpdatesSettings
              updates={updates}
              releaseNotes={releaseNotes}
              hasDrafts={messages.hasDrafts}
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
              focusWhenGone={() => title.current}
            />
          ) : null}
          {section === "messages" ? <MessagesSettings workspaces={workspaces} /> : null}
          {section === "emoji" ? (
            <EmojiSettings
              customEmoji={customEmoji}
              settings={settings}
              workspaceName={findSelectedEntry(workspaces.view)?.workspace.name ?? "this workspace"}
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

/** Settings' General section: the theme, for this computer, and on macOS "On this Mac". */
function GeneralSettings({ appearance }: { appearance: AppearanceController }) {
  const themeTitleId = useId();
  const chooseTheme = (theme: ThemeChoice | null) => {
    if (theme !== null) {
      void appearance.act(() => window.zeke.setTheme(theme));
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <SettingsGroup label="Appearance">
        <SettingsRow titleId={themeTitleId} title="Theme" description="On this computer only.">
          <SegmentedControl<ThemeChoice>
            aria-labelledby={themeTitleId}
            value={appearance.view?.theme ?? "system"}
            onValueChange={chooseTheme}
          >
            <SegmentedControlItem value="system">
              <MonitorIcon aria-hidden="true" />
              {themeLabels.system}
            </SegmentedControlItem>
            <SegmentedControlItem value="light">
              <SunIcon aria-hidden="true" />
              {themeLabels.light}
            </SegmentedControlItem>
            <SegmentedControlItem value="dark">
              <MoonIcon aria-hidden="true" />
              {themeLabels.dark}
            </SegmentedControlItem>
          </SegmentedControl>
        </SettingsRow>
      </SettingsGroup>
      <Notice text={appearance.notice} />
      <MacSettings />
    </div>
  );
}

/**
 * The "On this Mac" group: opening Zeke at login, which only the
 * installed app can change, and keeping Zeke running with its window
 * closed. Not drawn at all off macOS, or until the main process answers.
 */
function MacSettings() {
  const macOptions = useMacOptions();
  const openAtLoginTitleId = useId();
  const openAtLoginDescriptionId = useId();
  const keepRunningTitleId = useId();
  const keepRunningDescriptionId = useId();
  const view = macOptions.view;
  if (view === undefined || !view.applies) {
    return null;
  }
  return (
    <>
      <SettingsGroup label="On this Mac">
        <SettingsRow
          titleId={openAtLoginTitleId}
          descriptionId={openAtLoginDescriptionId}
          title="Open Zeke when you log in"
          description={
            <>
              <p>So messages and notifications are there from the start.</p>
              {view.canChangeOpenAtLogin ? null : <p>Only the installed app can open at login.</p>}
            </>
          }
        >
          <Switch
            aria-labelledby={openAtLoginTitleId}
            aria-describedby={openAtLoginDescriptionId}
            checked={view.openAtLogin}
            disabled={!view.canChangeOpenAtLogin}
            onCheckedChange={(open) => {
              void macOptions.act(() => window.zeke.setOpenAtLogin(open));
            }}
          />
        </SettingsRow>
        <SettingsRow
          titleId={keepRunningTitleId}
          descriptionId={keepRunningDescriptionId}
          title="Keep Zeke running when the window is closed"
          description="Notifications keep arriving. Quit from the Dock or with ⌘Q."
        >
          <Switch
            aria-labelledby={keepRunningTitleId}
            aria-describedby={keepRunningDescriptionId}
            checked={view.keepRunning}
            onCheckedChange={(on) => {
              void macOptions.act(() => window.zeke.setKeepRunning(on));
            }}
          />
        </SettingsRow>
      </SettingsGroup>
      <Notice text={macOptions.notice} />
    </>
  );
}
