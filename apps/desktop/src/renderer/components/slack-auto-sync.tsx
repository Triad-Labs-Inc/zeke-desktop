import type { SlackViewEncoded } from "@zeke/shared";
import { isChannelName, spacedChannelName } from "@zeke/shared/channelNames";
import { slackAutoSyncHeldLine } from "@zeke/shared/slackAutoSync";
import { HashIcon } from "lucide-react";
import { type FormEvent, useId, useRef, useState } from "react";
import { autoSyncLine, suggestedNewName } from "../lib/slackAutoSync.ts";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { ChannelMark, ChannelNameField } from "./channels.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Switch } from "./ui/switch.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

/**
 * "Auto-sync new channels" in Settings › Slack (issue #97):
 *
 * - {@link AutoSyncSwitchRow}: the "New Slack channels" row under "Your
 *   Slack account", for everyone but guests. An owner or admin turns it on
 *   or off; the switch moves only with the server's answer, and a turn
 *   that failed says why under the row, with Try again when the server
 *   could not be reached. Anyone else sees whether it is on, off-limits.
 * - {@link HeldChannels}: for an owner or admin, the new Slack channels
 *   that wait because a channel in Zeke has their name ("#name already
 *   exists in Zeke."), each with "Link to it" (off, with why, when the
 *   server says it cannot work for them), "Create as a new channel" (a
 *   name typed in {@link CreateHeldChannelDialog}) and Dismiss. While it
 *   is mounted, the main process holds auto-sync's list
 *   (`reportSlackAutoSyncShown`), which also gives the Channels tab its
 *   Undo.
 * - {@link UndoAutoSyncDialog}: Undo's confirmation, from the Channels tab.
 *
 * Every decision moves its row only with the server's answer; one that
 * failed says why where it was taken, with Try again when the server
 * could not be reached.
 */

type AutoSyncView = NonNullable<SlackWorkspace["autoSync"]>;
type AutoSyncChannel = AutoSyncView["held"][number];
export type AutoSyncFailure = AutoSyncView["failures"][number];
type AutoSyncAction = AutoSyncFailure["action"];

/** Sends `action` for Slack channel `slackChannelId` of the workspace on screen, answering the view. */
export const decide = (view: SlackWorkspace, slackChannelId: string, action: AutoSyncAction) =>
  window.zeke.decideSlackAutoSync(view.accountId, view.workspaceId, slackChannelId, action);

/** The decision on `slackChannelId` that failed in `answer`, if it is still there. */
const failureIn = (answer: SlackViewEncoded | undefined, slackChannelId: string) =>
  answer?.workspace?.autoSync?.failures.find(
    (failure) => failure.slackChannelId === slackChannelId,
  );

/** The "New Slack channels" row, while the server says how auto-sync stands (`workspace.autoSync`). */
export function AutoSyncSwitchRow({
  view,
  slack,
}: {
  view: SlackWorkspace;
  slack: SlackController;
}) {
  const lineId = useId();
  const savingId = useId();
  const workspace = view.connection?.workspace;
  const autoSync = workspace?.autoSync;
  const failure = view.autoSyncSwitchFailure;
  const announceFailure = useAnnouncedLine(failure !== null);
  if (workspace === undefined || workspace === null || autoSync === undefined) {
    return null;
  }
  const canChange = autoSync.canChange === true;
  const turn = (on: boolean) =>
    void slack.act(() => window.zeke.setSlackAutoSync(view.accountId, view.workspaceId, on));
  return (
    <section
      aria-label="New Slack channels"
      data-auto-sync={autoSync.on ? "on" : "off"}
      className="flex flex-col gap-2 border-t py-4"
    >
      <div className="flex items-center gap-3.5">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border">
          <HashIcon aria-hidden="true" className="size-[18px] text-foreground" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-sm/5 font-medium">New Slack channels</h2>
          <p id={lineId} className="text-[13px]/[18px] text-muted-foreground">
            {autoSyncLine({
              on: autoSync.on,
              canChange,
              connectedByName: workspace.connectedByName,
            })}
          </p>
        </div>
        {view.switchingAutoSync ? (
          <span id={savingId} className="sr-only">
            Saving…
          </span>
        ) : null}
        <Switch
          aria-label="Link new Slack channels automatically"
          aria-describedby={view.switchingAutoSync ? `${lineId} ${savingId}` : lineId}
          checked={autoSync.on}
          // Off-limits for a member and while a turn is out, it stays focusable.
          unavailable={!canChange || view.switchingAutoSync}
          onCheckedChange={turn}
        />
      </div>
      {failure === null ? null : (
        <FailureLine
          className="pl-[50px]"
          text={failure.notice}
          announce={announceFailure}
          onTryAgain={failure.canRetry ? () => turn(failure.on) : undefined}
        />
      )}
    </section>
  );
}

/**
 * The channels waiting for an owner or admin. Mounted for them whenever
 * Slack is connected and the server knows auto-sync, so the main process
 * holds the list (the loads of a paged tab, `useSlackTabLoads`, with one
 * page); it draws nothing while none waits.
 */
export function HeldChannels({ view, slack }: { view: SlackWorkspace; slack: SlackController }) {
  const headingId = useId();
  const list = view.autoSync;
  const { accountId, workspaceId } = view;
  const [creating, setCreating] = useState<AutoSyncChannel | undefined>(undefined);
  // The button that opened the dialog: the focus goes back to it.
  const opener = useRef<HTMLElement | null>(null);
  const announceUnreachable = useAnnouncedLine(
    list?.status === "unreachable" && list.held.length === 0,
  );
  const { searchAgain } = useSlackTabLoads({
    slack,
    held: list !== null,
    heldQuery: list === null ? undefined : "",
    query: "",
    filter: null,
    heldFilter: null,
    sameFilter: () => true,
    report: (shown) => window.zeke.reportSlackAutoSyncShown(accountId, workspaceId, shown),
    search: () => window.zeke.loadSlackAutoSync(accountId, workspaceId),
  });
  if (list === null) {
    return null;
  }
  const heldIds = new Set(list.held.map((row) => row.id));
  // A decision on a held channel whose row the reload took away (decided
  // elsewhere meanwhile) says why here, with the name it had. Undo's
  // failures are the Channels tab's.
  const orphaned = list.failures.filter(
    (failure) => failure.action.kind !== "undo" && !heldIds.has(failure.slackChannelId),
  );
  const orphanLines = orphaned.map((failure) => (
    <OrphanedFailure key={failure.slackChannelId} failure={failure} />
  ));
  if (list.held.length === 0) {
    // A list that never loaded may hide channels that wait: say so.
    return (
      <>
        {orphanLines}
        {list.status === "unreachable" && !list.refused ? (
          <FailureLine
            text="Zeke could not load the new Slack channels waiting for you."
            announce={announceUnreachable}
            onTryAgain={searchAgain}
          />
        ) : null}
      </>
    );
  }
  const failures = new Map(list.failures.map((failure) => [failure.slackChannelId, failure]));
  const current =
    creating === undefined ? undefined : list.held.find((row) => row.id === creating.id);
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 border-t pt-4">
      <div className="flex flex-col gap-0.5">
        <h2 id={headingId} className="text-sm/5 font-medium">
          Waiting for you <span className="text-muted-foreground">{list.held.length}</span>
        </h2>
        <p className="text-[13px]/[18px] text-muted-foreground">
          These new Slack channels have the name of a channel already in Zeke, so they wait until
          you choose.
        </p>
      </div>
      {orphanLines}
      <Table>
        <TableHeader className="sr-only">
          <TableRow>
            <TableHead scope="col">Slack channel</TableHead>
            <TableHead scope="col">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {list.held.map((row) => (
            <HeldRow
              key={row.id}
              row={row}
              deciding={list.deciding.includes(row.id)}
              outdated={list.outdated.includes(row.id)}
              failure={failures.get(row.id)}
              onDecide={(action) => void slack.act(() => decide(view, row.id, action))}
              onCreate={(element) => {
                opener.current = element;
                setCreating(row);
              }}
            />
          ))}
        </TableBody>
      </Table>
      <CreateHeldChannelDialog
        row={current ?? creating}
        gone={creating !== undefined && current === undefined}
        view={view}
        slack={slack}
        finalFocus={() => (opener.current?.isConnected === true ? opener.current : null)}
        onClose={() => setCreating(undefined)}
      />
    </section>
  );
}

/** A held channel's failed decision whose row is no longer in the list, with the name it had. */
function OrphanedFailure({ failure }: { failure: AutoSyncFailure }) {
  const announce = useAnnouncedLine(true);
  return (
    <FailureLine
      text={`${spacedChannelName(failure.channelName)}: ${failure.notice}`}
      announce={announce}
    />
  );
}

/** One held channel, with its three actions and, when its decision failed, why. */
function HeldRow({
  row,
  deciding,
  outdated,
  failure,
  onDecide,
  onCreate,
}: {
  row: AutoSyncChannel;
  deciding: boolean;
  /** Its decision ended without the list as it is now: its actions wait for the reload. */
  outdated: boolean;
  failure: AutoSyncFailure | undefined;
  onDecide: (action: AutoSyncAction) => void;
  onCreate: (element: HTMLElement) => void;
}) {
  const reasonId = useId();
  const savingId = useId();
  const announceFailure = useAnnouncedLine(failure !== undefined);
  const held = row.autoSync?.state === "held" ? row.autoSync : undefined;
  const takenName = held?.name ?? row.name;
  const canLink = held?.canLink === true;
  const off = deciding || outdated;
  const spaced = spacedChannelName(row.name);
  return (
    <>
      <TableRow data-held-channel="" aria-busy={deciding ? true : undefined}>
        <TableCell>
          <div className="flex min-w-0 flex-col gap-0.5 py-1">
            <span className="flex min-w-0 items-center gap-2">
              <ChannelMark visibility={row.isPrivate ? "private" : "public"} />
              <span title={row.name} className="min-w-0 truncate text-sm/5 font-medium">
                {row.name}
              </span>
              <span className="sr-only">{row.isPrivate ? ", private" : ", public"}</span>
            </span>
            <span className="text-xs/4 text-muted-foreground">
              {slackAutoSyncHeldLine(takenName)}
            </span>
            {canLink ? null : (
              <span id={reasonId} className="text-xs/4 text-muted-foreground">
                {`It can't be linked to ${spacedChannelName(takenName)}: that channel is linked already, isn't yours to see, or isn't ${row.isPrivate ? "private" : "public"}.`}
              </span>
            )}
          </div>
        </TableCell>
        <TableCell className="text-right">
          {deciding ? (
            <span id={savingId} className="sr-only">
              Saving…
            </span>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="md"
              variant="outline"
              aria-label={`Link ${spaced} to ${spacedChannelName(takenName)}`}
              aria-describedby={canLink ? (deciding ? savingId : undefined) : reasonId}
              // Not `disabled`: the focus stays, and the reason is read with it.
              aria-disabled={!canLink || off ? true : undefined}
              onClick={() => {
                if (canLink && !off) onDecide({ kind: "link" });
              }}
            >
              Link to it
            </Button>
            <Button
              size="md"
              variant="outline"
              aria-label={`Create ${spaced} as a new channel`}
              aria-disabled={off ? true : undefined}
              onClick={(event) => {
                if (!off) onCreate(event.currentTarget);
              }}
            >
              Create as a new channel
            </Button>
            <Button
              size="md"
              variant="ghost"
              aria-label={`Dismiss ${spaced}`}
              aria-disabled={off ? true : undefined}
              onClick={() => {
                if (!off) onDecide({ kind: "skip" });
              }}
            >
              Dismiss
            </Button>
          </div>
        </TableCell>
      </TableRow>
      {failure === undefined ? null : (
        <TableRow className="border-t-0">
          <TableCell colSpan={2} className="pb-2">
            <FailureLine
              text={failure.notice}
              announce={announceFailure}
              onTryAgain={failure.canRetry ? () => onDecide(failure.action) : undefined}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

/**
 * "Create as a new channel" for a held channel: the name the admin types,
 * checked with the channel name rules as they type and on Create; the
 * server's refusal (a name taken meanwhile, a rule) shows in the dialog,
 * which stays open. It closes once the server took it; the held row then
 * goes with the list's reload. A row decided elsewhere meanwhile (`gone`)
 * closes it.
 */
function CreateHeldChannelDialog({
  row,
  gone,
  view,
  slack,
  finalFocus,
  onClose,
}: {
  row: AutoSyncChannel | undefined;
  gone: boolean;
  view: SlackWorkspace;
  slack: SlackController;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={row !== undefined && !gone}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-[460px]" finalFocus={finalFocus}>
        {row === undefined ? null : (
          <CreateForm key={row.id} row={row} view={view} slack={slack} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CreateForm({
  row,
  view,
  slack,
  onClose,
}: {
  row: AutoSyncChannel;
  view: SlackWorkspace;
  slack: SlackController;
  onClose: () => void;
}) {
  const takenName = row.autoSync?.state === "held" ? row.autoSync.name : row.name;
  const [name, setName] = useState(() => suggestedNewName(takenName));
  const [triedName, setTriedName] = useState(false);
  const [pending, setPending] = useState(false);
  const [refusal, setRefusal] = useState<AutoSyncFailure | null>(null);
  const announceRefusal = useAnnouncedLine(refusal !== null);
  const send = async () => {
    if (pending) return;
    if (!isChannelName(name)) {
      setTriedName(true);
      return;
    }
    setPending(true);
    setRefusal(null);
    let answer: SlackViewEncoded | undefined;
    const done = await slack.act(async () => {
      answer = await decide(view, row.id, { kind: "create", name });
      return answer;
    });
    setPending(false);
    const failure = failureIn(answer, row.id);
    if (failure !== undefined && failure.action.kind === "create") {
      setRefusal(failure);
      return;
    }
    if (done) onClose();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send();
  };
  const visibility = row.isPrivate ? "private" : "public";
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle className="wrap-anywhere">
          Create {spacedChannelName(row.name)} as a new channel
        </DialogTitle>
        <DialogDescription className="wrap-anywhere">
          {`Zeke makes a new ${visibility} channel under this name and links it to ${spacedChannelName(row.name)} in Slack. ${spacedChannelName(takenName)} in Zeke stays as it is.`}
        </DialogDescription>
      </DialogHeader>
      <ChannelNameField value={name} onChange={setName} showProblem={triedName} />
      {refusal === null ? null : (
        <FailureLine
          text={refusal.notice}
          announce={announceRefusal}
          // Only an answer that never came is worth sending again as it is.
          onTryAgain={refusal.canRetry ? () => void send() : undefined}
        />
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
        <Button type="submit" aria-disabled={pending ? true : undefined} disabled={name === ""}>
          {pending ? "Creating…" : "Create channel"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Undo's confirmation for a channel auto-sync linked (`row`, `null` while
 * closed), from the Channels tab: the channel and what it copied leave
 * Zeke, nothing changes in Slack, and that Slack channel never syncs by
 * itself again. It closes once the main process answered; a refusal (someone
 * wrote in it from Zeke meanwhile) shows under the row.
 */
export function UndoAutoSyncDialog({
  row,
  view,
  slack,
  finalFocus,
  onClose,
}: {
  row: { readonly id: string; readonly name: string } | null;
  view: SlackWorkspace;
  slack: SlackController;
  finalFocus: () => HTMLElement | null;
  onClose: () => void;
}) {
  return (
    <AlertDialog
      open={row !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">
            Remove {row === null ? "" : spacedChannelName(row.name)} from Zeke?
          </AlertDialogTitle>
          <AlertDialogDescription>
            The channel and the messages copied from Slack leave Zeke. Nothing changes in Slack, and
            Zeke won't link this Slack channel by itself again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={async () => {
              if (row === null) return false;
              await slack.act(() => decide(view, row.id, { kind: "undo" }));
              // Closes either way: a refusal is said under the row.
              return true;
            }}
          >
            Remove from Zeke
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
