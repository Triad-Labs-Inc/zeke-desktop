import type { ThemeChoice } from "@zeke/shared";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { type SettingsSection, settingsSectionOf } from "../lib/settingsSections.ts";
import type { AccountsController } from "../lib/useAccounts.ts";
import type { AppearanceController } from "../lib/useAppearance.ts";
import type { MessagesController } from "../lib/useMessages.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { AccountsSettings } from "./accounts.tsx";
import { Notice } from "./notice.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { UpdatesSettings } from "./updates-settings.tsx";

/**
 * The main column while Settings is open: the section's title and its
 * settings, 600 pixels wide at most, scrolling when taller than the
 * window. Its top 48 pixels move the window on macOS, as the other pages'
 * headers do. The title takes the focus when Settings opens, so a screen
 * reader announces the page; moving between sections leaves the focus in
 * the list.
 */
export function SettingsPage({
  section,
  accounts,
  messages,
  appearance,
  updates,
}: {
  section: SettingsSection;
  accounts: AccountsController;
  messages: MessagesController;
  appearance: AppearanceController;
  updates: UpdatesController;
}) {
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const { label, description } = settingsSectionOf(section);

  // Once, when Settings opens.
  useEffect(() => {
    title.current?.focus();
  }, []);

  return (
    <main aria-labelledby={titleId} className="flex min-w-0 flex-1 flex-col bg-background">
      <div aria-hidden="true" className="window-drag h-12 shrink-0" />
      <div className="min-h-0 flex-1 overflow-y-auto px-16 pt-4 pb-16">
        <div className="flex w-full max-w-[600px] flex-col gap-8">
          <div className="flex flex-col gap-1">
            <h1
              ref={title}
              id={titleId}
              tabIndex={-1}
              className="font-display text-[26px]/8 font-bold outline-none"
            >
              {label}
            </h1>
            {description === undefined ? null : (
              <p className="text-muted-foreground">{description}</p>
            )}
          </div>
          {section === "general" ? <GeneralSettings appearance={appearance} /> : null}
          {section === "accounts" ? (
            <AccountsSettings accounts={accounts} messages={messages} />
          ) : null}
          {section === "updates" ? (
            <UpdatesSettings updates={updates} hasDrafts={messages.hasDrafts} />
          ) : null}
        </div>
      </div>
    </main>
  );
}

/** Settings' General section: the theme, for this computer. */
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
              System
            </SegmentedControlItem>
            <SegmentedControlItem value="light">
              <SunIcon aria-hidden="true" />
              Light
            </SegmentedControlItem>
            <SegmentedControlItem value="dark">
              <MoonIcon aria-hidden="true" />
              Dark
            </SegmentedControlItem>
          </SegmentedControl>
        </SettingsRow>
      </SettingsGroup>
      <Notice text={appearance.notice} />
    </div>
  );
}
