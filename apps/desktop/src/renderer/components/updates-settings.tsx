import type { UpdatesViewEncoded } from "@zeke/shared";
import { ChevronRightIcon, LoaderCircleIcon } from "lucide-react";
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
import { type HealthReportState, useHealthReport } from "../lib/useHealthReport.ts";
import { useNow } from "../lib/useNow.ts";
import type { ReleaseNotesController } from "../lib/useReleaseNotes.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { releaseOf, WhatsNew } from "./release-notes.tsx";
import { RestartToUpdateButton } from "./restart-to-update.tsx";
import { SettingsCard, SettingsGroup, SettingsRow } from "./settings-rows.tsx";
import { Button } from "./ui/button.tsx";
import { Progress } from "./ui/progress.tsx";
import { StatusDot } from "./ui/status-dot.tsx";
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
 * the rows, in a hairline card: Check for updates (the one place for
 * Check now, in every state), Download updates automatically, and the
 * version running, with the app's status and Release notes, which opens
 * the notes in this section's place. The card of an update ready or
 * available lists the first of its changes under "What's new" once its
 * notes are known. The main process decides everything; this only shows
 * its view and passes the person's clicks on. A copy of Zeke that does
 * not update itself shows a quiet line in place of the card.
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
  const health = useHealthReport();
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
    <div className="flex flex-col gap-6">
      <div aria-live="polite" className="flex flex-col gap-3">
        {unavailable ? (
          <SettingsCard className="px-5 py-[18px] text-[13px]/[18px] text-muted-foreground">
            This copy of Zeke does not update itself.
          </SettingsCard>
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
        <SettingsCard className="gap-0 divide-y py-0">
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
            description="Zeke checks every hour while it's open and downloads in the background. It never restarts on its own."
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
          <SettingsRow
            title={buildNameOf(view)}
            description={<AppHealthLine report={health.report} now={now} />}
          >
            <Button ref={releaseNotesButton} variant="outline" onClick={onOpenReleaseNotes}>
              {settingsSubpageLabels["release-notes"]}
              <ChevronRightIcon aria-hidden="true" className="-mr-1" />
            </Button>
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
    </div>
  );
}

/**
 * The version row's second line: whether the main process answered the
 * window's HealthReport ask, and when. That is all the report proves (on
 * the desktop it reports no database), so the words claim nothing more.
 */
function AppHealthLine({ report, now }: { report: HealthReportState; now: number }) {
  if (report === undefined) {
    return <span>Checking app status…</span>;
  }
  if (report === "failed") {
    return (
      <span className="inline-flex items-center gap-1.5">
        <StatusDot variant="attention" />
        App status: not answering
      </span>
    );
  }
  const checkedAt = Date.parse(report.checkedAt);
  return (
    <span className="inline-flex items-center gap-1.5">
      <StatusDot variant="connected" />
      App status: OK
      {Number.isNaN(checkedAt) ? null : ` · checked ${relativeTime(checkedAt, now)}`}
    </span>
  );
}

/** The marker before the card's title: a status dot, or a spinner while busy. */
type Marker = "good" | "update" | "problem" | "quiet" | "busy";

const dotVariants = {
  good: "connected",
  update: "working",
  problem: "attention",
  quiet: "quiet",
} as const;

/**
 * The status card (J11.2b): a hairline `SettingsCard` with a dot (or a
 * spinner) before the title, the line under it and any `note`, the
 * state's one action at the right, and anything `below` (a progress bar,
 * What's new) across the card's width. A `detail` that changes all the
 * time (the bytes downloaded) is `quietDetail`: the live region around
 * the card does not read it out.
 */
function StatusCard({
  marker,
  title,
  detail,
  quietDetail = false,
  note,
  below,
  action,
}: {
  marker: Marker;
  title: string;
  detail: string;
  quietDetail?: boolean;
  note?: string;
  below?: ReactNode;
  action?: ReactNode;
}) {
  const titleId = useId();
  return (
    <SettingsCard as="section" aria-labelledby={titleId} className="gap-3.5 px-5 py-[18px]">
      <div className="flex items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <div className="flex items-center gap-2">
            {marker === "busy" ? (
              <LoaderCircleIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
              />
            ) : (
              <StatusDot variant={dotVariants[marker]} className="size-2" />
            )}
            <h2 id={titleId} className="text-[15px]/[18px] font-bold">
              {title}
            </h2>
          </div>
          <p
            aria-live={quietDetail ? "off" : undefined}
            className="text-[13px]/[18px] text-muted-foreground"
          >
            {detail}
          </p>
          {note === undefined ? null : (
            <p className="text-[13px]/[18px] text-muted-foreground">{note}</p>
          )}
        </div>
        {action === undefined ? null : <div className="flex shrink-0 items-center">{action}</div>}
      </div>
      {below}
    </SettingsCard>
  );
}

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
        <StatusCard marker="busy" title="Checking for updates…" detail={`You have ${running}.`} />
      );
    case "available":
      return (
        <StatusCard
          marker="update"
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
          marker="busy"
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
          marker="update"
          title={updateTitleOf(view) ?? ""}
          detail={`You have ${running}. Restart to finish updating; it takes a few seconds.`}
          // True to `RestartToUpdateButton`: the send queue is on disk, but
          // text typed and not sent lives only in the window.
          note="Messages you sent or queued are kept. If you have typed text you haven't sent, Zeke asks before restarting."
          below={whatsNew}
          action={<RestartToUpdateButton updates={updates} hasDrafts={hasDrafts} />}
        />
      );
    case "restarting":
      return (
        <StatusCard
          marker="busy"
          title="Restarting to update…"
          detail={`Zeke ${newVersion} will open once it is installed.`}
        />
      );
    case "stopped":
      return (
        <StatusCard
          marker="problem"
          title="Zeke could not install the update"
          detail="Quit Zeke and open it again to try once more."
        />
      );
    case "idle":
      if (view.problem !== null) {
        return (
          <StatusCard
            marker="problem"
            title={problemTitleOf(view.problem)}
            detail={problemAdvice}
          />
        );
      }
      // Up to date only once the feed has said so this run.
      if (view.lastCheckedAt === null) {
        return (
          <StatusCard
            marker="quiet"
            title="Zeke has not checked for updates yet"
            detail={`You have ${running}.`}
          />
        );
      }
      return (
        <StatusCard
          marker="good"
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
