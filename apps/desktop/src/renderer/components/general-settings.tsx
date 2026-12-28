import { useId } from "react";
import { setComposerSpellcheck, useComposerSpellcheck } from "../lib/composerSpellcheck.ts";
import { useMacOptions } from "../lib/useMacOptions.ts";
import { useTelemetry } from "../lib/useTelemetry.ts";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { Button } from "./ui/button.tsx";
import { Switch } from "./ui/switch.tsx";

/**
 * Settings' General section: the Desktop group (opening at login and keeping
 * Zeke running on macOS, and spellcheck in the message box everywhere), then
 * Privacy's diagnostics and session replay switches in a build that has
 * telemetry.
 */
export function GeneralSettings() {
  return (
    <div className="flex flex-col gap-6">
      <DesktopSettings />
      <PrivacySettings />
    </div>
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
