import type {
  AccountsViewEncoded,
  NotificationSettingsAccountView,
  SaveNotificationSettingsRequest,
  UnreadViewEncoded,
} from "@zeke/shared";
import {
  activePauseOf,
  notifyAboutLabels,
  notifyAboutValues,
  type PausePreset,
  pausedUntilOf,
  pausePresetValues,
} from "@zeke/shared/notifySettings";
import { MoonIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { formatUntil } from "../lib/days.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { ChannelsController } from "../lib/useChannels.ts";
import {
  type NotificationSettingsController,
  reloadSettings,
  saveSettingsChange,
  settingsOf,
} from "../lib/useNotificationSettings.ts";
import { useNow } from "../lib/useNow.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { Notice } from "./notice.tsx";
import { ChannelOverrides } from "./notification-overrides.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { Button } from "./ui/button.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";
import { Switch } from "./ui/switch.tsx";

type Account = AccountsViewEncoded["accounts"][number];

/**
 * Settings' Notifications section. Settings is the app's, and these
 * settings are an account's, kept on the server for every workspace and
 * computer of that account: so the section holds one part per account on
 * this computer that is not signed out, in the order Accounts lists them,
 * each saying whose it is ("For Ada Lovelace (ada@…)"). With one account,
 * that is one part. Each part has "Notify me about", "Pause
 * notifications" (presets, or until when with Resume while paused),
 * whether a notification shows the message, whether it plays a sound,
 * whether someone's reaction to the person's own message notifies them,
 * and "Channel overrides": the channels with a setting of their own, each
 * with Reset (`ChannelOverrides`).
 *
 * Each change is saved at once, whole, with the rest as the view shows
 * them. The controls never wait for a save: the main process sends one at
 * a time and the newest choice after it, and shows the newest throughout,
 * so the arrow keys can walk the radio group. They wait only until the
 * settings have come from the server (a save of the defaults would
 * overwrite what the server holds). A failed save puts back what the
 * server has, and the account's notice says so, in its part. An account
 * the server could not be reached for, or whose settings did not load,
 * says so with Try again.
 */
export function NotificationSettingsSection({
  accounts,
  settings: controller,
  workspaces,
  channels,
  unread,
}: {
  accounts: AccountsController;
  settings: NotificationSettingsController;
  /** For the names of the workspaces in Channel overrides. */
  workspaces: WorkspacesController;
  /** For the names of the channels in Channel overrides: the workspace on screen's. */
  channels: ChannelsController;
  /** Which channels have a setting of their own; `undefined` until the main process answers. */
  unread: UnreadViewEncoded | undefined;
}) {
  const list = (accounts.view?.accounts ?? []).filter((account) => account.status !== "signed-out");
  return (
    <div className="flex flex-col gap-8">
      {list.length === 0 ? (
        <p className="text-muted-foreground">Sign in to an account to choose its notifications.</p>
      ) : (
        list.map((account) => (
          <AccountNotificationSettings
            key={account.id}
            account={account}
            controller={controller}
            overrides={
              <ChannelOverrides
                accountId={account.id}
                unread={unread}
                channels={channels}
                workspaces={workspaces}
              />
            }
          />
        ))
      )}
      <div className="flex flex-col gap-4">
        <Notice text={controller.notice} />
        <p className="text-xs text-muted-foreground">
          These apply to every workspace on this account, on all your computers. A channel or direct
          message can have its own setting, from the Notifications button in its header.
        </p>
      </div>
    </div>
  );
}

/** One account's part of the section: whose it is, then its settings or why they are not here. */
function AccountNotificationSettings({
  account,
  controller,
  overrides,
}: {
  account: Account;
  controller: NotificationSettingsController;
  /** The account's Channel overrides, under its settings once they have loaded. */
  overrides: ReactNode;
}) {
  const forId = useId();
  const settings = settingsOf(controller, account.id);
  return (
    <section aria-labelledby={forId} className="flex flex-col gap-4">
      {/* The part's heading, at the level of main's groups, so heading
          navigation names each account. */}
      <h2 id={forId} className="wrap-anywhere text-muted-foreground">
        For {account.name} ({account.email})
      </h2>
      {settings?.status === "unreachable" ||
      (settings === undefined && account.status === "unreachable") ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-muted-foreground">Zeke could not load your notification settings.</p>
          <Button
            variant="outline"
            pendingAnnouncement="Loading"
            onClick={() => reloadSettings(controller, account.id)}
          >
            Try again
          </Button>
        </div>
      ) : settings === undefined || settings.status === "loading" ? (
        <p role="status" className="text-muted-foreground">
          Loading your notification settings…
        </p>
      ) : (
        <>
          <SettingsForm settings={settings} controller={controller} />
          {overrides}
        </>
      )}
      <Notice text={settings?.notice ?? null} />
    </section>
  );
}

function SettingsForm({
  settings,
  controller,
}: {
  settings: NotificationSettingsAccountView;
  controller: NotificationSettingsController;
}) {
  const notifyLabelId = useId();
  const showTitleId = useId();
  const showHintId = useId();
  const soundTitleId = useId();
  const reactionsTitleId = useId();
  const reactionsHintId = useId();
  const save = (change: Partial<SaveNotificationSettingsRequest>) => {
    void saveSettingsChange(controller, settings, change);
  };

  return (
    <div className="flex flex-col gap-4">
      <SettingsGroup label="Notify me about" headingLevel={3} labelId={notifyLabelId}>
        <SettingsCard className="gap-0 divide-y py-0">
          <RadioGroup
            aria-labelledby={notifyLabelId}
            value={settings.notifyAbout}
            className="py-4"
            onValueChange={(value) => {
              const chosen = notifyAboutValues.find((candidate) => candidate === value);
              if (chosen !== undefined && chosen !== settings.notifyAbout) {
                save({ notifyAbout: chosen });
              }
            }}
          >
            {notifyAboutValues.map((value) => (
              <label key={value} className="flex items-center gap-2.5 text-sm">
                <RadioGroupItem value={value} />
                <span>{notifyAboutLabels[value]}</span>
              </label>
            ))}
          </RadioGroup>
        </SettingsCard>
      </SettingsGroup>
      <PauseNotifications settings={settings} controller={controller} />
      <SettingsGroup>
        <SettingsCard className="gap-0 divide-y py-0">
          <SettingsRow
            titleId={showTitleId}
            descriptionId={showHintId}
            title="Show the message in each notification"
            description="Off: only who wrote and where."
          >
            <Switch
              aria-labelledby={showTitleId}
              aria-describedby={showHintId}
              checked={settings.showMessage}
              onCheckedChange={(next) => save({ showMessage: next })}
            />
          </SettingsRow>
          <SettingsRow titleId={soundTitleId} title="Play a sound">
            <Switch
              aria-labelledby={soundTitleId}
              checked={settings.playSound}
              onCheckedChange={(next) => save({ playSound: next })}
            />
          </SettingsRow>
          <SettingsRow
            titleId={reactionsTitleId}
            descriptionId={reactionsHintId}
            title="Reactions to my messages"
            description="A notification when someone reacts to a message you wrote."
          >
            <Switch
              aria-labelledby={reactionsTitleId}
              aria-describedby={reactionsHintId}
              checked={settings.notifyReactions}
              onCheckedChange={(next) => save({ notifyReactions: next })}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
    </div>
  );
}

/** The presets' words on Settings' buttons, shorter than the account menu's. */
const pauseButtonLabels: Readonly<Record<PausePreset, string>> = {
  "30-minutes": "30 min",
  "1-hour": "1 hour",
  tomorrow: "Until tomorrow",
};

/**
 * "Pause notifications": while paused, until when, with Resume; and the
 * presets either way, each pausing from now. The time is read again every
 * 30 seconds, so a pause that ends shows as ended without a save. Resume
 * goes once the pause has ended; when the focus went with it, it moves to
 * the first preset.
 */
function PauseNotifications({
  settings,
  controller,
}: {
  settings: NotificationSettingsAccountView;
  controller: NotificationSettingsController;
}) {
  const hintId = useId();
  const presets = useRef<HTMLDivElement>(null);
  // Whether Resume was pressed, until the pause it ended has gone.
  const resumed = useRef(false);
  const now = useNow(30_000);
  const pausedUntil = activePauseOf(settings.pausedUntil, now);
  const paused = pausedUntil !== null;
  useEffect(() => {
    if (paused || !resumed.current) {
      return;
    }
    resumed.current = false;
    if (document.activeElement === null || document.activeElement === document.body) {
      presets.current?.querySelector<HTMLElement>("button")?.focus();
    }
  }, [paused]);
  return (
    <SettingsGroup label="Pause notifications" headingLevel={3}>
      <SettingsCard className="gap-0 divide-y py-0">
        {pausedUntil === null ? null : (
          <div data-paused-status="" className="flex items-center gap-3 py-4">
            <MoonIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <p role="status" className="min-w-0 flex-1 text-sm">
              Paused until {formatUntil(pausedUntil, now)}
            </p>
            <Button
              variant="outline"
              pendingAnnouncement="Resuming notifications"
              onClick={() => {
                resumed.current = true;
                return saveSettingsChange(controller, settings, { pausedUntil: null });
              }}
            >
              Resume
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3 py-4">
          <p id={hintId} className="min-w-0 flex-1 text-detail text-muted-foreground">
            {paused
              ? "Pause again from now:"
              : "No notification shows or sounds until then. Unread badges stay."}
          </p>
          <div
            ref={presets}
            role="group"
            aria-label="Pause notifications"
            aria-describedby={hintId}
            className="flex shrink-0 gap-2"
          >
            {pausePresetValues.map((preset) => (
              <Button
                key={preset}
                variant="outline"
                onClick={() =>
                  saveSettingsChange(controller, settings, {
                    pausedUntil: pausedUntilOf(preset, Date.now()),
                  })
                }
              >
                {pauseButtonLabels[preset]}
              </Button>
            ))}
          </div>
        </div>
      </SettingsCard>
    </SettingsGroup>
  );
}
