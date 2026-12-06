import { HashIcon, LockIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { type SlackController, type SlackWorkspace, slackOf } from "../lib/useSlack.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { Notice } from "./notice.tsx";
import { OnboardingCard, OnboardingDivider, OnboardingTitle } from "./onboarding-layout.tsx";
import { cancelPendingSlack, isWaitingForSlack, SlackBrowserWait } from "./slack-browser-wait.tsx";
import type { SlackChannelRow } from "./slack-channel-rows.tsx";
import { SlackColorMark } from "./slack-mark.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Switch } from "./ui/switch.tsx";
import { WorkspaceAvatar } from "./workspace-avatar.tsx";

type LinkTarget = Parameters<typeof window.zeke.linkSlackChannel>[3];

/** Slack's #general, which links to the #general every new Zeke workspace starts with. */
const isSlackGeneral = (row: SlackChannelRow) => row.name === "general" && !row.isPrivate;

const channelNames = (rows: ReadonlyArray<SlackChannelRow>) =>
  rows.map((row) => `#${row.name}`).join(", ");

/**
 * Whether "Sync active direct messages" can be offered: the server says
 * where DM sync stands, an admin has not turned it off for the workspace,
 * and it is neither on already nor still removing copies.
 */
const offersDms = (view: SlackWorkspace) => {
  const policy = view.connection?.workspace?.dmSync;
  const own = view.connection?.dmSync ?? null;
  if (policy?.allowed === false || (policy === undefined && own === null)) {
    return false;
  }
  return own?.state !== "active" && own?.state !== "removing";
};

/**
 * Whether DM sync can start straight away: the person's own Slack
 * account (connected along with the workspace) already granted the DM
 * scopes. Otherwise Slack has to be asked once more in the browser
 * (`connectOwnSlack` with `dms`), and the finish turns sync on.
 */
const canStartDmsNow = (view: SlackWorkspace) =>
  view.connection?.account?.status === "connected" &&
  view.connection.dmSync?.hasScopes === true &&
  view.connection.dmSync.state === "off";

/**
 * After Slack connected during setup: which Slack channels to bring in,
 * and whether to sync the person's active direct messages. The list is
 * Settings › Slack › Channels' own (`searchSlackChannels`, held only
 * while this is on screen), filtered by its search. Slack's #general
 * starts ticked and links to Zeke's #general; every other channel links
 * to a new channel of its name. A link that fails says so and stays
 * ticked, so Sync tries it again; Skip always leads into the workspace.
 */
export function SlackChannelPicker({
  view,
  slack,
  zekeGeneralId,
  importedIcon,
  onDone,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  /** Zeke's #general in this workspace, when the channel list has it. */
  zekeGeneralId: string | undefined;
  /** The workspace's picture, when connecting brought the Slack workspace's. */
  importedIcon?: { readonly name: string; readonly src: string } | undefined;
  onDone: () => void;
}) {
  const titleId = useId();
  const dmLabelId = useId();
  const dmHelpId = useId();
  const { accountId, workspaceId } = view;
  const tab = view.channels;
  const [query, setQuery] = useState("");
  // Kept by id with the row as last seen, so a filter that hides a ticked
  // row keeps it ticked and counted.
  const [selected, setSelected] = useState<ReadonlyMap<string, SlackChannelRow>>(new Map());
  const [dmOn, setDmOn] = useState(true);
  const [phase, setPhase] = useState<"choose" | "saving" | "dms">("choose");
  const [problem, setProblem] = useState<string | null>(null);
  const { searchAgain } = useSlackTabLoads({
    slack,
    held: tab !== null,
    heldQuery: tab?.query,
    query,
    filter: null,
    heldFilter: null,
    sameFilter: () => true,
    report: (shown) => window.zeke.reportSlackChannelsShown(accountId, workspaceId, shown),
    search: (asked) => window.zeke.searchSlackChannels(accountId, workspaceId, asked),
  });

  const rows = (tab?.channels ?? []).filter((row) => !row.isArchived);
  // #general starts ticked, once, the first time the visible list has it unlinked.
  // Adjusted during the render, so the first paint already shows it.
  const generalRow = rows.find(isSlackGeneral);
  const [generalSeen, setGeneralSeen] = useState(false);
  if (!generalSeen && generalRow !== undefined) {
    setGeneralSeen(true);
    if (generalRow.link === null) {
      setSelected((current) => new Map(current).set(generalRow.id, generalRow));
    }
  }

  const dmsOffered = offersDms(view);
  const dmsWanted = dmsOffered && dmOn;
  // A ticked channel someone linked meanwhile is done: never linked twice.
  const linkedNow = new Set(
    (tab?.channels ?? []).flatMap((entry) => (entry.link === null ? [] : [entry.id])),
  );
  const toLink = [...selected.values()].filter((entry) => !linkedNow.has(entry.id));
  const count = toLink.length;
  const ownWaiting = isWaitingForSlack(view, "own");
  const dmState = view.connection?.dmSync?.state;

  // False once the picker is gone, so a slow channel link loop does not
  // update unmounted state or open the workspace after Settings/account switch.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const finishPicker = useEffectEvent(onDone);

  // The browser asked Slack for the DM scopes: once the finish turned DM
  // sync on, into the workspace.
  useEffect(() => {
    if (phase === "dms" && !ownWaiting && dmState === "active") {
      finishPicker();
    }
  }, [phase, ownWaiting, dmState]);

  const toggle = (row: SlackChannelRow, on: boolean) =>
    setSelected((current) => {
      const next = new Map(current);
      if (on) next.set(row.id, row);
      else next.delete(row.id);
      return next;
    });

  const targetFor = async (row: SlackChannelRow): Promise<LinkTarget | null> => {
    if (!isSlackGeneral(row)) {
      return { kind: "new" };
    }
    if (zekeGeneralId !== undefined) {
      return { kind: "existing", channelId: zekeGeneralId };
    }
    // The channel list has not loaded yet: ask the server for Zeke's #general.
    // Never fall back to `{ kind: "new" }` on failure — that would create a
    // second `general-2` channel while setup opens the unlinked `#general`.
    const choices = await window.zeke
      .slackLinkChoices(accountId, workspaceId, row.id)
      .catch((error: unknown) => {
        console.error("Could not read the link's choices", error);
        return null;
      });
    const general =
      choices?.kind === "choices"
        ? choices.channels.find((channel) => channel.name === "general")
        : undefined;
    return general === undefined ? null : { kind: "existing", channelId: general.id };
  };

  /** Links one row; `true` when the server took it. */
  const link = async (row: SlackChannelRow) => {
    const target = await targetFor(row);
    if (target === null) {
      return false;
    }
    const answer = await slack.actView(() =>
      window.zeke.linkSlackChannel(accountId, workspaceId, row.id, target),
    );
    const ok = answer !== undefined && answer.notice === null;
    // A refused link is no error to the call: it is the tab's failure for the row.
    const failed =
      slackOf(answer, accountId, workspaceId)?.channels?.linkFailures.some(
        (failure) => failure.slackChannelId === row.id,
      ) ?? false;
    return ok && !failed;
  };

  const startDms = async () => {
    setProblem(null);
    if (canStartDmsNow(view)) {
      const answer = await slack.actView(() =>
        window.zeke.startSlackDmSync(accountId, workspaceId),
      );
      const ok = answer !== undefined && answer.notice === null;
      const failure = slackOf(answer, accountId, workspaceId)?.dmSyncFailure ?? null;
      if (!mounted.current) {
        return;
      }
      if (ok && failure === null) {
        onDone();
        return;
      }
      setProblem(failure?.notice ?? null);
      setPhase("dms");
      return;
    }
    await slack.act(() => window.zeke.connectOwnSlack(accountId, workspaceId, false, true));
    if (!mounted.current) {
      return;
    }
    // Waiting for the browser, or the notice says why not.
    setPhase("dms");
  };

  const submit = async () => {
    if (phase !== "choose") return;
    setPhase("saving");
    setProblem(null);
    const failed: Array<SlackChannelRow> = [];
    // One at a time: each link reloads the tab in the main process.
    for (const row of toLink) {
      if (!(await link(row))) failed.push(row);
      if (!mounted.current) return;
    }
    setSelected(new Map(failed.map((row) => [row.id, row])));
    if (failed.length > 0) {
      setProblem(
        `Zeke could not link ${channelNames(failed)}. Try again, or skip and link ${
          failed.length === 1 ? "it" : "them"
        } later in Settings.`,
      );
      setPhase("choose");
      return;
    }
    if (dmsWanted) {
      await startDms();
      return;
    }
    onDone();
  };

  const openWorkspace = () => {
    cancelPendingSlack(view, slack, "own");
    onDone();
  };

  const teamName = view.connection?.workspace?.teamName ?? "";
  return (
    <OnboardingCard labelledBy={titleId}>
      <div data-slack-status="" className="flex flex-wrap items-center gap-1.5">
        <p className="inline-flex w-fit items-center gap-2 rounded-full border border-onboarding-border bg-onboarding-canvas px-2.5 py-1 text-xs/4 font-medium">
          <SlackColorMark className="size-3.5" />
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-online" />
          {teamName.trim() === "" ? "Connected to Slack" : `Connected to ${teamName} Slack`}
        </p>
        {importedIcon === undefined ? null : (
          <p
            data-workspace-icon-imported=""
            className="inline-flex w-fit items-center gap-2 rounded-full border border-onboarding-border bg-onboarding-canvas py-1 pr-2.5 pl-1.5 text-xs/4 font-medium"
          >
            <WorkspaceAvatar
              name={importedIcon.name}
              src={importedIcon.src}
              className="size-4 rounded-[4px] text-[10px]/none"
            />
            Workspace icon imported
          </p>
        )}
      </div>
      <OnboardingTitle id={titleId}>Choose channels to bring into Zeke</OnboardingTitle>
      {phase === "dms" ? (
        <DmsStep
          view={view}
          slack={slack}
          problem={problem ?? slack.notice}
          waiting={ownWaiting}
          onTryAgain={startDms}
          onOpenWorkspace={openWorkspace}
        />
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <SearchInput label="Filter channels…" value={query} onValueChange={setQuery} />
            <ChannelList
              tab={tab}
              rows={rows}
              query={query}
              selected={selected}
              disabled={phase === "saving"}
              onToggle={toggle}
              onTryAgain={searchAgain}
              onMore={() =>
                void slack.act(() => window.zeke.moreSlackChannels(accountId, workspaceId))
              }
            />
            <p aria-live="polite" className="text-xs/4 text-muted-foreground">
              {count} selected
            </p>
          </div>
          {dmsOffered ? (
            <div className="flex items-start gap-3 rounded-lg border border-onboarding-border px-3 py-2.5">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <p id={dmLabelId} className="text-[14px]/5 font-medium">
                  Sync active direct messages
                </p>
                <p id={dmHelpId} className="text-xs/[18px] text-muted-foreground">
                  Focuses on DMs active in the last 30 days.
                  {canStartDmsNow(view)
                    ? ""
                    : " Your browser opens once more so Slack can allow it."}
                </p>
              </div>
              <Switch
                aria-labelledby={dmLabelId}
                aria-describedby={dmHelpId}
                checked={dmOn}
                unavailable={phase === "saving"}
                onCheckedChange={(next) => setDmOn(next)}
                className="mt-0.5"
              />
            </div>
          ) : null}
          <Notice text={problem ?? slack.notice} />
          <Button
            className="h-10 w-full rounded-md text-[14px]/5"
            disabled={phase !== "choose" || (count === 0 && !dmsWanted)}
            onClick={submit}
          >
            {count === 0
              ? "Open workspace"
              : `Sync ${count} ${count === 1 ? "channel" : "channels"} & open workspace`}
          </Button>
          <OnboardingDivider />
          <div className="flex justify-center">
            <Button variant="ghost" disabled={phase === "saving"} onClick={onDone}>
              Skip — link channels later in Settings
            </Button>
          </div>
        </>
      )}
    </OnboardingCard>
  );
}

function ChannelList({
  tab,
  rows,
  query,
  selected,
  disabled,
  onToggle,
  onTryAgain,
  onMore,
}: {
  tab: SlackWorkspace["channels"];
  rows: ReadonlyArray<SlackChannelRow>;
  query: string;
  selected: ReadonlyMap<string, SlackChannelRow>;
  disabled: boolean;
  onToggle: (row: SlackChannelRow, on: boolean) => void;
  onTryAgain: () => void;
  onMore: () => void;
}) {
  if (tab === null || (tab.status === "loading" && rows.length === 0)) {
    return (
      <p role="status" className="py-6 text-center text-muted-foreground">
        Loading channels…
      </p>
    );
  }
  if (rows.length === 0) {
    const unreachable = tab.status === "unreachable";
    return (
      <div className="flex flex-col items-center gap-2 py-5 text-center">
        <p role={unreachable ? "alert" : undefined} className="text-muted-foreground">
          {unreachable
            ? "Zeke could not load the channels from Slack."
            : query.trim() === ""
              ? "Zeke has not found any channels in Slack yet."
              : "No channel in Slack matches that."}
        </p>
        {unreachable || query.trim() === "" ? (
          <Button variant="outline" onClick={onTryAgain}>
            {unreachable ? "Try again" : "Check again"}
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <ul
        aria-label="Slack channels"
        className="flex max-h-[264px] flex-col overflow-y-auto rounded-lg border border-onboarding-border py-1"
      >
        {rows.map((row) => {
          const linked = row.link !== null;
          const saving = tab.linking.includes(row.id);
          return (
            <li key={row.id}>
              <label
                data-channel={row.name}
                className="flex min-h-9 cursor-default items-center gap-2.5 px-3 py-1.5 hover:bg-accent/60"
              >
                <Checkbox
                  checked={linked || selected.has(row.id)}
                  disabled={linked || saving || disabled}
                  onCheckedChange={(next) => onToggle(row, next === true)}
                />
                {row.isPrivate ? (
                  <LockIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                ) : (
                  <HashIcon
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-[14px]/5">
                  {row.name}
                  {row.isPrivate ? <span className="sr-only">, private</span> : null}
                </span>
                {row.isShared ? (
                  <Badge variant="tag" title="Shared with another company (Slack Connect)">
                    EXT
                  </Badge>
                ) : null}
                {linked ? (
                  <Badge variant="tag">Linked</Badge>
                ) : isSlackGeneral(row) ? (
                  <Badge variant="tag">Links to #general</Badge>
                ) : null}
              </label>
            </li>
          );
        })}
      </ul>
      {tab.status === "unreachable" ? (
        <div className="flex items-center justify-between gap-2">
          <p role="alert" className="text-xs/4 text-muted-foreground">
            Zeke could not reach the server, so this may be out of date.
          </p>
          <Button variant="ghost" onClick={onTryAgain}>
            Try again
          </Button>
        </div>
      ) : null}
      {tab.hasMore ? (
        <div>
          <Button variant="outline" disabled={tab.loadingMore} onClick={onMore}>
            Show more
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The channels are in; direct messages wait for Slack's leave in the
 * browser, or starting them failed. Either way the workspace is one
 * click away.
 */
function DmsStep({
  view,
  slack,
  problem,
  waiting,
  onTryAgain,
  onOpenWorkspace,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  problem: string | null;
  waiting: boolean;
  onTryAgain: () => Promise<void>;
  onOpenWorkspace: () => void;
}) {
  return (
    <>
      <Notice text={problem} />
      {waiting ? (
        <SlackBrowserWait
          view={view}
          slack={slack}
          purpose="own"
          waitingLine="Your browser is open at Slack. Allow Zeke Sync to read your direct messages there, and Zeke opens again by itself."
          onReopen={() =>
            slack.act(() =>
              window.zeke.connectOwnSlack(view.accountId, view.workspaceId, false, true),
            )
          }
        />
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-muted-foreground">
            Your channels are linked. Direct messages are not syncing yet.
          </p>
          <div>
            <Button
              variant="outline"
              disabled={view.connecting === "opening" || view.switchingDmSync}
              onClick={onTryAgain}
            >
              Try again
            </Button>
          </div>
        </div>
      )}
      <OnboardingDivider />
      <div className="flex justify-center">
        <Button variant="ghost" onClick={onOpenWorkspace}>
          {waiting ? "Skip direct messages — open workspace" : "Open workspace"}
        </Button>
      </div>
    </>
  );
}
