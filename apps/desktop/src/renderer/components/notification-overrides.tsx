import type { ChannelNotify, UnreadViewEncoded } from "@zeke/shared";
import { channelNotifyLabels } from "@zeke/shared/notifySettings";
import { useEffect, useRef, useState } from "react";
import { isConversation, placeName } from "../lib/conversations.ts";
import { type ChannelsController, channelsFor, knownChannelOf } from "../lib/useChannels.ts";
import { setChannelNotify } from "../lib/useUnread.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { activeAccountIdOf } from "../lib/workspaces.ts";
import { ChannelMark } from "./channels.tsx";
import { Notice } from "./notice.tsx";
import { SettingsCard, SettingsGroup } from "./settings-rows.tsx";
import { Button } from "./ui/button.tsx";

/** One channel or conversation with a setting of its own, as the list shows it. */
interface Override {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly channelId: string;
  /** The channel's name without "#" ("design"), or the conversation's title. */
  readonly name: string;
  readonly mark: "public" | "private" | null;
  readonly setting: Exclude<ChannelNotify, "usual">;
}

/** The overrides of a workspace whose channels are not on screen, counted. */
interface Elsewhere {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly count: number;
}

/**
 * `accountId`'s channels and conversations with a setting of their own,
 * in every workspace the unread view knows: named from the channels view
 * where it holds them (the workspace on screen), else only counted per
 * workspace, so the list never shows an id.
 */
export function overridesOf(
  accountId: string,
  unread: UnreadViewEncoded | undefined,
  channels: ChannelsController,
  workspaces: WorkspacesController,
): { named: Array<Override>; elsewhere: Array<Elsewhere>; workspaceCount: number } {
  const listed = workspaces.view?.accounts.find((account) => account.accountId === accountId);
  const listedWorkspaces = listed?.workspaces ?? [];
  const workspaceName = (workspaceId: string) =>
    listedWorkspaces.find((workspace) => workspace.id === workspaceId)?.name ?? "another workspace";
  const named: Array<Override> = [];
  const elsewhere: Array<Elsewhere> = [];
  for (const workspace of unread?.workspaces ?? []) {
    if (workspace.accountId !== accountId) {
      continue;
    }
    const onScreen = channelsFor(channels, workspace);
    let unnamed = 0;
    for (const entry of workspace.notifySettings) {
      if (entry.setting === "usual") {
        continue;
      }
      const channel = knownChannelOf(onScreen, entry.channelId);
      if (channel === undefined) {
        unnamed += 1;
        continue;
      }
      const conversation = isConversation(channel);
      named.push({
        workspaceId: workspace.workspaceId,
        workspaceName: workspaceName(workspace.workspaceId),
        channelId: channel.id,
        name: conversation ? placeName(channel, accountId) : channel.name,
        mark: conversation ? null : channel.visibility,
        setting: entry.setting,
      });
    }
    if (unnamed > 0) {
      elsewhere.push({
        workspaceId: workspace.workspaceId,
        workspaceName: workspaceName(workspace.workspaceId),
        count: unnamed,
      });
    }
  }
  named.sort(
    (a, b) => a.workspaceName.localeCompare(b.workspaceName) || a.name.localeCompare(b.name),
  );
  return { named, elsewhere, workspaceCount: listedWorkspaces.length };
}

/** The note under "Channel overrides" when there is no list to show. */
const noteClass = "py-4 text-detail text-muted-foreground";

/**
 * Settings' "Channel overrides" for one account: each channel or
 * conversation whose own setting is not "My usual setting", with that
 * setting and Reset, which puts it back to the usual one. A channel shows
 * its workspace's name when the account has more than one. The window
 * holds the names of the workspace on screen only, so another workspace's
 * overrides are counted there instead ("2 more in Compilers"). The unread
 * view holds the active account's workspaces only, so another account's
 * part asks to switch to it rather than claim it has none.
 *
 * Reset's row goes once the main process answers. When the focus went
 * with it, it moves to the Reset of the row now in its place, else of the
 * row before, else to the group's heading.
 */
export function ChannelOverrides({
  accountId,
  unread,
  channels,
  workspaces,
}: {
  accountId: string;
  unread: UnreadViewEncoded | undefined;
  channels: ChannelsController;
  workspaces: WorkspacesController;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // The row whose Reset was pressed last, and where it stood, until it has gone.
  const reset = useRef<{ key: string; index: number } | null>(null);
  const [resetTried, setResetTried] = useState(false);
  const { named, elsewhere, workspaceCount } = overridesOf(accountId, unread, channels, workspaces);
  const rowKeys = named.map(overrideKey).join("\n");
  useEffect(() => {
    const pending = reset.current;
    if (pending === null || rowKeys.split("\n").includes(pending.key)) {
      return;
    }
    reset.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) {
      return;
    }
    const resets = [
      ...(list.current?.querySelectorAll<HTMLElement>("[data-override-reset]") ?? []),
    ];
    (resets[pending.index] ?? resets[pending.index - 1] ?? heading.current)?.focus();
    // The refs never change; the compiler cannot tell once they are passed on.
  }, [rowKeys, heading, list, reset]);

  const loading = unread === undefined || workspaces.view === undefined;
  const active = !loading && accountId === activeAccountIdOf(workspaces.view);
  return (
    <>
      <SettingsGroup label="Channel overrides" headingLevel={3} headingRef={heading}>
        <SettingsCard className="gap-0 divide-y py-0">
          {loading ? (
            <p className={noteClass}>Loading your channel overrides…</p>
          ) : !active ? (
            <p className={noteClass}>Switch to this account to see its channel overrides.</p>
          ) : named.length === 0 && elsewhere.length === 0 ? (
            <p className={noteClass}>All channels are using your usual notification setting.</p>
          ) : null}
          {!active || named.length === 0 ? null : (
            <ul ref={list} className="flex flex-col divide-y">
              {named.map((override, index) => (
                <li
                  key={overrideKey(override)}
                  data-override-row=""
                  className="flex items-center gap-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 items-center gap-1 text-sm font-medium">
                      {override.mark === null ? null : <ChannelMark visibility={override.mark} />}
                      <span className="truncate">{override.name}</span>
                      {override.mark === "private" ? (
                        <span className="sr-only">, private</span>
                      ) : null}
                      {workspaceCount > 1 ? (
                        <span className="shrink-0 truncate font-normal text-muted-foreground">
                          · {override.workspaceName}
                        </span>
                      ) : null}
                    </p>
                    <p className="text-detail text-muted-foreground">
                      {channelNotifyLabels[override.setting]}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    data-override-reset=""
                    aria-label={`Reset ${override.mark === null ? override.name : `#${override.name}`}`}
                    onClick={() => {
                      reset.current = { key: overrideKey(override), index };
                      setResetTried(true);
                      setChannelNotify(
                        { accountId, workspaceId: override.workspaceId },
                        override.channelId,
                        "usual",
                      );
                    }}
                  >
                    Reset
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {active
            ? elsewhere.map((other) => (
                <p key={other.workspaceId} className="py-3 text-detail text-muted-foreground">
                  {other.count} more in {other.workspaceName}. Open that workspace to see{" "}
                  {other.count === 1 ? "it" : "them"}.
                </p>
              ))
            : null}
        </SettingsCard>
      </SettingsGroup>
      {active && resetTried ? <Notice text={channels.notice} /> : null}
    </>
  );
}

const overrideKey = (override: Override) => `${override.workspaceId} ${override.channelId}`;
