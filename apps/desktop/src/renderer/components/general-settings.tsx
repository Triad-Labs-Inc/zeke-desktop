import type { ThemeChoice } from "@zeke/shared";
import { useId } from "react";
import { setComposerSpellcheck, useComposerSpellcheck } from "../lib/composerSpellcheck.ts";
import { type AppearanceController, themeLabels } from "../lib/useAppearance.ts";
import { useMacOptions } from "../lib/useMacOptions.ts";
import { useTelemetry } from "../lib/useTelemetry.ts";
import { cn } from "../lib/utils.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { sectionHeadingClass } from "./sidebar.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Settings' General section: the theme, as three pictures of the window,
 * then the Desktop group (opening at login and keeping Zeke running on
 * macOS, and spellcheck in the message box everywhere), then Privacy's
 * diagnostics and session replay switches in a build that has telemetry.
 */
export function GeneralSettings({ appearance }: { appearance: AppearanceController }) {
  return (
    <div className="flex flex-col gap-6">
      <AppearanceTiles appearance={appearance} />
      <Notice text={appearance.notice} />
      <DesktopSettings />
      <PrivacySettings />
    </div>
  );
}

const themeChoices: ReadonlyArray<ThemeChoice> = ["system", "light", "dark"];

/** The quiet word beside a picture that is not the chosen one. */
const themeCaptions: Record<ThemeChoice, string> = {
  system: "Auto",
  light: "Paper",
  dark: "Charcoal",
};

/**
 * The Appearance group: System, Light and Dark as a radio group of
 * pictures of the window, the chosen one outlined with "Active" beside
 * its name. Choosing one changes the theme at once, on this computer only.
 * Arrow keys move the choice, as in any radio group.
 */
function AppearanceTiles({ appearance }: { appearance: AppearanceController }) {
  const titleId = useId();
  const descriptionId = useId();
  const chosen = appearance.view?.theme ?? "system";
  const choose = (theme: ThemeChoice | null) => {
    if (theme !== null) {
      void appearance.act(() => window.zeke.setTheme(theme));
    }
  };
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2">
      <h2 id={titleId} className={sectionHeadingClass}>
        Appearance
      </h2>
      <SegmentedControl<ThemeChoice>
        aria-label="Theme"
        aria-describedby={descriptionId}
        value={chosen}
        onValueChange={choose}
        className="grid-cols-3 grid-flow-row gap-3.5 rounded-none bg-transparent p-0"
      >
        {themeChoices.map((theme) => (
          <SegmentedControlItem
            key={theme}
            value={theme}
            aria-label={themeLabels[theme]}
            className={cn(
              "h-auto flex-col items-stretch justify-start gap-2.5 rounded-xl border bg-card p-3 text-left whitespace-normal text-foreground",
              "hover:not-data-checked:border-border-strong",
              // The chosen picture: its outline twice as strong, never a stripe.
              "data-checked:border-primary data-checked:bg-card-fill data-checked:shadow-[0_0_0_1px_var(--primary)]",
            )}
          >
            <ThemePicture theme={theme} />
            <span className="flex min-w-0 items-center justify-between gap-2">
              <span className="truncate text-detail font-semibold">{themeLabels[theme]}</span>
              {theme === chosen ? (
                <Badge aria-hidden="true" className="px-[7px] py-px font-semibold">
                  Active
                </Badge>
              ) : (
                <span aria-hidden="true" className="text-xs text-muted-foreground">
                  {themeCaptions[theme]}
                </span>
              )}
            </span>
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      <p id={descriptionId} className="text-detail text-muted-foreground">
        On this computer only.
      </p>
    </section>
  );
}

/**
 * The colors of each theme's picture. Fixed, not the window's tokens: each
 * picture shows its own theme whichever theme the window is in (the
 * greys of `theme.css`).
 */
const palettes = {
  light: {
    page: "bg-[#ffffff]",
    side: "bg-[#f6f6f8]",
    line: "border-[#e3e5ea]",
    ink: "bg-[#1f2024]",
    soft: "bg-[#c5c8d0]",
    faint: "bg-[#e3e5ea]",
  },
  dark: {
    page: "bg-[#151619]",
    side: "bg-[#1c1d21]",
    line: "border-[#2b2d34]",
    ink: "bg-[#ecedef]",
    soft: "bg-[#41444e]",
    faint: "bg-[#2b2d34]",
  },
} as const;

/** A small picture of the window in `theme`: System's is half light, half dark. */
function ThemePicture({ theme }: { theme: ThemeChoice }) {
  if (theme === "system") {
    return (
      <span aria-hidden="true" className="flex h-[82px] overflow-hidden rounded-md border">
        <SystemHalf palette={palettes.light} background={palettes.light.side} />
        <SystemHalf palette={palettes.dark} background={palettes.dark.page} />
      </span>
    );
  }
  const palette = palettes[theme];
  return (
    <span
      aria-hidden="true"
      className={cn("flex h-[82px] gap-2 rounded-md border p-2.5", palette.page, palette.line)}
    >
      <span className={cn("w-9 shrink-0 rounded-[4px] border", palette.side, palette.line)} />
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
        <span className={cn("h-1.5 w-[58px] max-w-full rounded-[3px]", palette.ink)} />
        <span className={cn("h-[5px] w-[84px] max-w-full rounded-[3px]", palette.soft)} />
        <span className={cn("h-[5px] w-[68px] max-w-full rounded-[3px]", palette.faint)} />
      </span>
    </span>
  );
}

function SystemHalf({
  palette,
  background,
}: {
  palette: (typeof palettes)[keyof typeof palettes];
  background: string;
}) {
  return (
    <span className={cn("flex min-w-0 flex-1 flex-col gap-[5px] p-2.5", background)}>
      <span className={cn("h-1.5 w-[34px] max-w-full rounded-[3px]", palette.ink)} />
      <span className={cn("h-[5px] w-12 max-w-full rounded-[3px]", palette.soft)} />
    </span>
  );
}

/**
 * The Desktop group: on macOS, opening Zeke at login (which only the
 * installed app can change), keeping it running with its window closed
 * and what it shows in Mission Control, once the main process answers;
 * everywhere, spellcheck in the message box.
 */
function DesktopSettings() {
  const macOptions = useMacOptions();
  const openAtLoginTitleId = useId();
  const openAtLoginDescriptionId = useId();
  const keepRunningTitleId = useId();
  const keepRunningDescriptionId = useId();
  const missionControlTitleId = useId();
  const missionControlDescriptionId = useId();
  const spellcheckTitleId = useId();
  const spellcheckDescriptionId = useId();
  const spellcheck = useComposerSpellcheck();
  const view = macOptions.view;
  const onMac = view !== undefined && view.applies;
  return (
    <>
      <SettingsGroup label="Desktop">
        <SettingsCard className="gap-0 divide-y py-0">
          {onMac ? (
            <>
              <SettingsRow
                titleId={openAtLoginTitleId}
                descriptionId={openAtLoginDescriptionId}
                title="Launch Zeke when you log in"
                description={
                  <>
                    <p>So messages and notifications are there from the start.</p>
                    {view.canChangeOpenAtLogin ? null : (
                      <p>Only the installed app can open at login.</p>
                    )}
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
              <SettingsRow
                titleId={missionControlTitleId}
                descriptionId={missionControlDescriptionId}
                title="Hide messages in Mission Control"
                description="Swipe up and Zeke shows whether anything needs you instead."
              >
                <Switch
                  aria-labelledby={missionControlTitleId}
                  aria-describedby={missionControlDescriptionId}
                  checked={view.missionControlScene}
                  onCheckedChange={(on) => {
                    void macOptions.act(() => window.zeke.setMissionControlScene(on));
                  }}
                />
              </SettingsRow>
            </>
          ) : null}
          <SettingsRow
            titleId={spellcheckTitleId}
            descriptionId={spellcheckDescriptionId}
            title="Spellcheck in message composer"
            description="Underlines misspelled words as you type."
          >
            <Switch
              aria-labelledby={spellcheckTitleId}
              aria-describedby={spellcheckDescriptionId}
              checked={spellcheck}
              onCheckedChange={setComposerSpellcheck}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
      <Notice text={macOptions.notice} />
    </>
  );
}

/**
 * The Privacy group: whether Zeke may send pseudonymous usage and crash
 * diagnostics, for this computer and the account in use, and apart from
 * that whether it may record masked session replays, which start off and
 * need diagnostics on. Only in a build with telemetry: a build without it
 * (a fork, a self-hosted or local build) sends nothing, so it shows no
 * switch. The main process remembers the choices and tells the window's own
 * analytics, which stop or start at once.
 */
function PrivacySettings() {
  const telemetry = useTelemetry();
  const titleId = useId();
  const descriptionId = useId();
  const replayTitleId = useId();
  const replayDescriptionId = useId();
  const view = telemetry.view;
  if (view === undefined || !view.available) {
    return null;
  }
  return (
    <>
      <SettingsGroup label="Privacy">
        <SettingsCard className="gap-0 divide-y py-0">
          <SettingsRow
            titleId={titleId}
            descriptionId={descriptionId}
            title="Send usage and crash diagnostics"
            description={
              <>
                <p>
                  Pseudonymous: linked to a random account ID, never your name or email. Never
                  includes messages, documents, or code.
                </p>
                <p>
                  Turning this off also stops our server from recording account activity, such as
                  creating a channel.
                </p>
              </>
            }
          >
            <Switch
              aria-labelledby={titleId}
              aria-describedby={descriptionId}
              checked={view.enabled}
              onCheckedChange={(on) => {
                void telemetry.act(() => window.zeke.setTelemetryEnabled(on));
              }}
            />
          </SettingsRow>
          <SettingsRow
            titleId={replayTitleId}
            descriptionId={replayDescriptionId}
            title="Record masked session replays"
            description={
              <>
                <p>
                  Records which screens you use and where you click, with all text and inputs
                  masked. Never includes messages, documents, or anything in Studio.
                </p>
                {view.enabled ? null : <p>Needs diagnostics on.</p>}
              </>
            }
          >
            <Switch
              aria-labelledby={replayTitleId}
              aria-describedby={replayDescriptionId}
              checked={view.sessionReplayEnabled}
              disabled={!view.enabled}
              onCheckedChange={(on) => {
                void telemetry.act(() => window.zeke.setSessionReplayEnabled(on));
              }}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
      <Notice text={telemetry.notice} />
      {view.notice !== null ? (
        <div className="flex">
          <Button
            variant="outline"
            onClick={() => {
              void telemetry.act(() => window.zeke.retryTelemetrySave());
            }}
          >
            Try again
          </Button>
        </div>
      ) : null}
    </>
  );
}
