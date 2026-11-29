import type { UpdatesViewEncoded } from "@zeke/shared";
import { ArrowUpIcon, CheckIcon, DownloadIcon, LoaderCircleIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { relativeTime } from "../lib/relativeTime.ts";
import { buildNameOf, downloadedOf } from "../lib/updates.ts";
import { useNow } from "../lib/useNow.ts";
import type { UpdatesController } from "../lib/useUpdates.ts";
import { cn } from "../lib/utils.ts";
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
 * state), Download updates automatically, and the version running. The
 * main process decides everything; this only shows its view and passes
 * the person's clicks on. A copy of Zeke that does not update itself shows
 * a quiet line in place of the card.
 */
export function UpdatesSettings({
  updates,
  hasDrafts,
}: {
  updates: UpdatesController;
  hasDrafts: () => boolean;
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
  // In these states the card does not say the problem itself.
  const showProblemLine =
    view.problem !== null && (view.status === "available" || view.status === "ready");

  return (
    <div className="flex flex-col gap-4">
      {unavailable ? (
        <p className="text-muted-foreground">This copy of Zeke does not update itself.</p>
      ) : (
        <UpdateStatusCard view={view} updates={updates} hasDrafts={hasDrafts} />
      )}
      {showProblemLine && view.problem !== null ? (
        <p role="status" className="text-[13px]/[18px] text-muted-foreground">
          {problemTitleOf(view.problem)}. {view.problem.sentence}
        </p>
      ) : null}
      {showNotice ? (
        <p role="status" className="text-[13px]/[18px] text-muted-foreground">
          {notice}
        </p>
      ) : null}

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
        {/* The next PR adds a "Release notes" link as this row's control. */}
        <SettingsRow title="Version" description={buildNameOf(view)} />
      </SettingsGroup>
    </div>
  );
}

/** The card's title for a problem: which step failed. */
function problemTitleOf(problem: NonNullable<UpdatesViewEncoded["problem"]>) {
  return problem.during === "check"
    ? "Zeke could not check for updates"
    : "Zeke could not download the update";
}

/** The round icon's colours, by what it says. */
const iconTones = {
  good: "bg-online text-white",
  busy: "bg-muted text-foreground",
  update: "bg-clay text-white",
  problem: "bg-destructive text-white",
} as const;

/**
 * The status card's frame: a 28-pixel round icon, the title and the line
 * under it (with anything `below` them), and the state's action at the
 * right.
 */
function StatusCard({
  icon,
  tone,
  title,
  detail,
  below,
  action,
}: {
  icon: ReactNode;
  tone: keyof typeof iconTones;
  title: string;
  detail: string;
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
          <p className="text-[13px]/[18px] text-muted-foreground">{detail}</p>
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
  hasDrafts,
}: {
  view: UpdatesViewEncoded;
  updates: UpdatesController;
  hasDrafts: () => boolean;
}) {
  const running = view.runningVersion;
  const newVersion = view.newVersion ?? "";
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
          title={`Zeke ${newVersion} is available`}
          detail={`You have ${running}.`}
          action={
            <Button onClick={() => updates.act(() => window.zeke.downloadUpdate())}>
              Download Zeke {newVersion}
            </Button>
          }
        />
      );
    case "downloading": {
      const { receivedBytes, totalBytes } = view;
      const counted = receivedBytes !== null && totalBytes !== null && totalBytes > 0;
      return (
        <StatusCard
          icon={<DownloadIcon />}
          tone="busy"
          title={`Downloading Zeke ${newVersion}…`}
          detail={
            counted
              ? `${downloadedOf(receivedBytes, totalBytes)}. You can keep working.`
              : "You can keep working."
          }
          below={
            <Progress
              aria-label={`Downloading Zeke ${newVersion}`}
              value={counted ? Math.min(receivedBytes, totalBytes) : null}
              max={counted ? totalBytes : 100}
              getValueLabel={() => (counted ? downloadedOf(receivedBytes, totalBytes) : "")}
            />
          }
        />
      );
    }
    case "ready":
      return (
        <StatusCard
          icon={<ArrowUpIcon />}
          tone="update"
          title={`Zeke ${newVersion} is ready`}
          detail={`You have ${running}. Restart to finish updating; it takes a few seconds.`}
          below={
            <>
              <p className="text-[13px]/[18px] text-muted-foreground">
                Messages you sent or queued are kept.
              </p>
              {/* What's new: the next PR adds the release notes of the update here. */}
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
            detail={view.problem.sentence}
          />
        );
      }
      return (
        <StatusCard
          icon={<CheckIcon strokeWidth={3} />}
          tone="good"
          title="Zeke is up to date"
          detail={
            view.lastCheckedAt === null
              ? `You have ${running}.`
              : `${running} is the newest version.`
          }
        />
      );
    case "unavailable":
      return null;
  }
  // A new status fails to compile here until it has a card above.
  return view.status satisfies never;
}
