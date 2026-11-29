import type { UpdatesViewEncoded } from "@zeke/shared";
import { ArrowUpIcon, CheckIcon, DownloadIcon, LoaderCircleIcon, MinusIcon } from "lucide-react";
import { type ReactNode, type RefObject, useId } from "react";
import { settingsSubpageLabels } from "../lib/settingsSections.ts";
import { relativeTime } from "../lib/relativeTime.ts";
import {
  buildNameOf,
  downloadedOf,
  problemAdvice,
  problemTitleOf,
  updateTitleOf,
} from "../lib/updates.ts";
import { useNow } from "../lib/useNow.ts";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { cn } from "../lib/utils.ts";
import { releaseOf, WhatsNew } from "./release-notes.tsx";
import { RestartToUpdateButton } from "./restart-to-update.tsx";
import { SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { Button } from "./ui/button.tsx";
import { Progress } from "./ui/progress.tsx";
import { Switch } from "./ui/switch.tsx";

/** How often "Last checked 2 minutes ago" is worked out again. */
const lastCheckedRefresh = 30_000;

/** The statuses in which Check now would start nothing, so it is disabled. */
const checkStartsNothing: ReadonlyArray<UpdatesViewEncoded["status"]> = [
  "unavailable",
  "checking",
  "downloading",
  "restarting",
  "stopped",
];

/**
 * Settings' Updates section: one card that says where updating is, with
 * the one action that state offers (Download, or Restart to update), then
 * the rows: Check for updates (the one place for Check now, in every
 * state), Download updates automatically, and the version running, with
 * Release notes, which opens the notes in this section's place. The card
 * of an update ready or available lists the first of its changes under
 * "What's new" once its notes are known. The main process decides
 * everything; this only shows its view and passes the person's clicks
 * on. A copy of Zeke that does not update itself shows a quiet line in
 * place of the card.
 *
 * The card and the lines under it sit in one live region that stays
 * mounted, so a screen reader hears "Checking for updates…" and then what
 * the check found; the download's bytes are left out of it (the progress
 * bar carries them), so they are not read out at every tick.
 */
export function UpdatesSettings({
  updates,
  releaseNotes,
  hasDrafts,
  releaseNotesButton,
  onOpenReleaseNotes,
}: {
  updates: UpdatesController;
  releaseNotes: ReleaseNotesController;
  hasDrafts: () => boolean;
  /** The Release notes button, which takes the focus back from the notes page. */
  releaseNotesButton: RefObject<HTMLButtonElement | null>;
  onOpenReleaseNotes: () => void;
}) {
  const automaticTitleId = useId();
  const now = useNow(lastCheckedRefresh);
  const { view, notice } = updates;
  if (view === undefined) {
    return null;
  }
  const unavailable = view.status === "unavailable";
  // The stopped card already says why; the notice would repeat it.
  const showNotice = notice !== null && view.status !== "stopped";
  // Only in these states is a problem a line under the card; in `idle` the
  // card says it, and elsewhere it is not news.
  const problemLine =
    view.problem !== null && (view.status === "available" || view.status === "ready")
      ? `${problemTitleOf(view.problem)}. ${problemAdvice}`
      : null;

  return (
    <div className="flex flex-col gap-4">
      <div aria-live="polite" className="flex flex-col gap-4">
        {unavailable ? (
          <p className="text-muted-foreground">This copy of Zeke does not update itself.</p>
        ) : (
          <UpdateStatusCard
            view={view}
            updates={updates}
            releaseNotes={releaseNotes}
            hasDrafts={hasDrafts}
          />
        )}
        {problemLine === null ? null : (
          <p className="text-[13px]/[18px] text-muted-foreground">{problemLine}</p>
        )}
        {showNotice ? <p className="text-[13px]/[18px] text-muted-foreground">{notice}</p> : null}
      </div>

      <SettingsGroup>
        <SettingsRow
          title="Check for updates"
          description={
            view.lastCheckedAt === null
              ? "Not checked yet"
              : `Last checked ${relativeTime(view.lastCheckedAt, now)}`
          }
        >
          <Button
            variant="outline"
            pendingAnnouncement="Checking"
            disabled={checkStartsNothing.includes(view.status)}
            onClick={() => updates.act(() => window.zeke.checkForUpdates())}
          >
            {view.problem === null ? "Check now" : "Try again"}
          </Button>
        </SettingsRow>
        <SettingsRow
          titleId={automaticTitleId}
          title="Download updates automatically"
          description="Zeke looks every hour while it's open and never restarts on its own."
        >
          <Switch
            aria-labelledby={automaticTitleId}
            checked={view.automaticDownloads}
            disabled={unavailable}
            onCheckedChange={(on) => {
              void updates.act(() => window.zeke.setAutomaticDownloads(on));
            }}
          />
        </SettingsRow>
        <SettingsRow title="Version" description={buildNameOf(view)}>
          <Button
            ref={releaseNotesButton}
            variant="link"
            className="px-0"
            onClick={onOpenReleaseNotes}
          >
            {settingsSubpageLabels["release-notes"]}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}

/** The round icon's colours, by what it says. */
const iconTones = {
  good: "bg-online text-white",
  busy: "bg-muted text-foreground",
  quiet: "bg-muted text-muted-foreground",
  update: "bg-clay text-white",
  problem: "bg-destructive text-white",
} as const;

/**
 * The status card's frame: a 28-pixel round icon, the title and the line
 * under it (with anything `below` them), and the state's action at the
 * right. A `detail` that changes all the time (the bytes downloaded) is
 * `quietDetail`: the live region around the card does not read it out.
 */
function StatusCard({
  icon,
  tone,
  title,
  detail,
  quietDetail = false,
  below,
  action,
}: {
  icon: ReactNode;
  tone: keyof typeof iconTones;
  title: string;
  detail: string;
  quietDetail?: boolean;
  below?: ReactNode;
  action?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className="flex items-center gap-3 rounded-[10px] border px-5 py-4"
    >
      <div
        aria-hidden="true"
        className={cn(
          "flex size-7 shrink-0 items-center justify-center self-start rounded-full [&_svg]:size-4",
          iconTones[tone],
        )}
      >
        {icon}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-col">
          <h2 id={titleId} className="text-sm/5 font-medium">
            {title}
          </h2>
          <p
            aria-live={quietDetail ? "off" : undefined}
            className="text-[13px]/[18px] text-muted-foreground"
          >
            {detail}
          </p>
        </div>
        {below}
      </div>
      {action === undefined ? null : <div className="flex shrink-0 items-center">{action}</div>}
    </section>
  );
}

const spinner = <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />;

/** The card for each state the main process reports, but `unavailable`. */
function UpdateStatusCard({
  view,
  updates,
  releaseNotes,
  hasDrafts,
}: {
  view: UpdatesViewEncoded;
  updates: UpdatesController;
  releaseNotes: ReleaseNotesController;
  hasDrafts: () => boolean;
}) {
  const running = view.runningVersion;
  const newVersion = view.newVersion ?? "";
  // Nothing at all while the notes of the new version are not known.
  const newRelease = releaseOf(releaseNotes.view, view.newVersion);
  const whatsNew = newRelease === undefined ? null : <WhatsNew release={newRelease} />;
  switch (view.status) {
    case "checking":
      return (
        <StatusCard
          icon={spinner}
          tone="busy"
          title="Checking for updates…"
          detail={`You have ${running}.`}
        />
      );
    case "available":
      return (
        <StatusCard
          icon={<ArrowUpIcon />}
          tone="update"
          title={updateTitleOf(view) ?? ""}
          detail={`You have ${running}.`}
          below={whatsNew}
          action={
            <Button onClick={() => updates.act(() => window.zeke.downloadUpdate())}>
              Download Zeke {newVersion}
            </Button>
          }
        />
      );
    case "downloading": {
      // Until the size is known there is no bar: it would only say "busy",
      // which the title says already.
      const receivedBytes = view.download?.receivedBytes ?? 0;
      const totalBytes = view.download?.totalBytes ?? null;
      const sized = totalBytes !== null && totalBytes > 0;
      return (
        <StatusCard
          icon={<DownloadIcon />}
          tone="busy"
          title={`Downloading Zeke ${newVersion}…`}
          detail={
            sized
              ? `${downloadedOf(receivedBytes, totalBytes)}. You can keep working.`
              : "You can keep working."
          }
          quietDetail
          below={
            sized ? (
              <Progress
                aria-label={`Downloading Zeke ${newVersion}`}
                value={receivedBytes}
                max={totalBytes}
                getValueLabel={() => downloadedOf(receivedBytes, totalBytes)}
              />
            ) : null
          }
        />
      );
    }
    case "ready":
      return (
        <StatusCard
          icon={<ArrowUpIcon />}
          tone="update"
          title={updateTitleOf(view) ?? ""}
          detail={`You have ${running}. Restart to finish updating; it takes a few seconds.`}
          below={
            <>
              <p className="text-[13px]/[18px] text-muted-foreground">
                Messages you sent or queued are kept.
              </p>
              {whatsNew}
            </>
          }
          action={<RestartToUpdateButton updates={updates} hasDrafts={hasDrafts} />}
        />
      );
    case "restarting":
      return (
        <StatusCard
          icon={spinner}
          tone="update"
          title="Restarting to update…"
          detail={`Zeke ${newVersion} will open once it is installed.`}
        />
      );
    case "stopped":
      return (
        <StatusCard
          icon={<span className="text-sm font-bold">!</span>}
          tone="problem"
          title="Zeke could not install the update"
          detail="Quit Zeke and open it again to try once more."
        />
      );
    case "idle":
      if (view.problem !== null) {
        return (
          <StatusCard
            icon={<span className="text-sm font-bold">!</span>}
            tone="problem"
            title={problemTitleOf(view.problem)}
            detail={problemAdvice}
          />
        );
      }
      // Up to date only once the feed has said so this run.
      if (view.lastCheckedAt === null) {
        return (
          <StatusCard
            icon={<MinusIcon />}
            tone="quiet"
            title="Zeke has not checked for updates yet"
            detail={`You have ${running}.`}
          />
        );
      }
      return (
        <StatusCard
          icon={<CheckIcon strokeWidth={3} />}
          tone="good"
          title="Zeke is up to date"
          detail={`${running} is the newest version.`}
        />
      );
    case "unavailable":
      return null;
  }
  // A new status fails to compile here until it has a card above.
  return view.status satisfies never;
}
