import type { AccountsViewEncoded, NotificationSettingsAccountView } from "@zeke/shared";
import { notifyAboutLabels, notifyAboutValues } from "@zeke/shared/notifySettings";
import { useId } from "react";
import type { AccountsController } from "../lib/useAccounts.ts";
import {
  type NotificationSettingsController,
  reloadSettings,
  saveSettings,
  settingsOf,
} from "../lib/useNotificationSettings.ts";
import { Notice } from "./notice.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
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
 * that is one part. Each part has "Notify me about", whether a
 * notification shows the message, whether it plays a sound, and whether
 * someone's reaction to the person's own message notifies them.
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
}: {
  accounts: AccountsController;
  settings: NotificationSettingsController;
}) {
  const list = (accounts.view?.accounts ?? []).filter((account) => account.status !== "signed-out");
  return (
    <div className="flex flex-col gap-8">
      {list.length === 0 ? (
        <p className="text-muted-foreground">Sign in to an account to choose its notifications.</p>
      ) : (
        list.map((account) => (
          <AccountNotificationSettings key={account.id} account={account} controller={controller} />
        ))
      )}
      <div className="flex flex-col gap-4">
        <Notice text={controller.notice} />
        <p className="text-xs/[18px] text-muted-foreground">
          These apply to every workspace on this account, on all your computers. A channel can have
          its own setting, from its "…" menu.
        </p>
      </div>
    </div>
  );
}

/** One account's part of the section: whose it is, then its settings or why they are not here. */
function AccountNotificationSettings({
  account,
  controller,
}: {
  account: Account;
  controller: NotificationSettingsController;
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
        <SettingsForm accountId={account.id} settings={settings} controller={controller} />
      )}
      <Notice text={settings?.notice ?? null} />
    </section>
  );
}

function SettingsForm({
  accountId,
  settings,
  controller,
}: {
  accountId: string;
  settings: NotificationSettingsAccountView;
  controller: NotificationSettingsController;
}) {
  const notifyLabelId = useId();
  const showTitleId = useId();
  const showHintId = useId();
  const soundTitleId = useId();
  const reactionsTitleId = useId();
  const reactionsHintId = useId();
  const current = {
    notifyAbout: settings.notifyAbout,
    showMessage: settings.showMessage,
    playSound: settings.playSound,
    notifyReactions: settings.notifyReactions,
    pausedUntil: settings.pausedUntil,
  };
  const save = (change: Partial<typeof current>) => {
    void saveSettings(controller, accountId, { ...current, ...change });
  };

  return (
    <div className="flex flex-col gap-4">
      <SettingsGroup label="Notify me about" headingLevel={3} labelId={notifyLabelId}>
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
            <label key={value} className="flex items-center gap-2.5 text-sm/5">
              <RadioGroupItem value={value} />
              <span>{notifyAboutLabels[value]}</span>
            </label>
          ))}
        </RadioGroup>
      </SettingsGroup>
      <SettingsGroup>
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
      </SettingsGroup>
    </div>
  );
}
