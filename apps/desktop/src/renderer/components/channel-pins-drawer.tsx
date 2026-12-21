import { BookmarkIcon, PinIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PinnedMessageEncoded } from "../../pinsIpc.ts";
import type { SavedItemAnswer } from "../../savedItemsIpc.ts";
import { plainExcerpt } from "../lib/mentions.ts";
import { dayAndTime, deletedAccountName } from "../lib/messageGroups.ts";
import type { ChannelEntry } from "../lib/useChannels.ts";
import { useNow } from "../lib/useNow.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { pinnedLine } from "./message-rows.tsx";
import { InitialAvatar } from "./person-avatar.tsx";
import { SideDrawer } from "./side-drawer.tsx";
import { Button } from "./ui/button.tsx";

type PinsState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | {
      readonly status: "loaded";
      readonly items: ReadonlyArray<PinnedMessageEncoded>;
      readonly totalCount: number;
    };

/**
 * The channel's pins, read when the drawer opens and again whenever they
 * change (`onPinsChanged`, from this computer or the room). A read that
 * answers after a newer one started is dropped.
 */
function useChannelPins(entry: AccountWorkspace, channelId: string) {
  const [state, setState] = useState<PinsState>({ status: "loading" });
  const asked = useRef(0);
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const load = useCallback(() => {
    asked.current += 1;
    const ask = asked.current;
    void window.zeke.listChannelPins(accountId, workspaceId, channelId).then(
      (answer) => {
        if (asked.current !== ask) {
          return;
        }
        setState(
          answer.status === "loaded"
            ? {
                status: "loaded",
                items: answer.list.items,
                totalCount: answer.list.totalCount,
              }
            : { status: "error", message: answer.message },
        );
      },
      () => {
        if (asked.current === ask) {
          setState({
            status: "error",
            message: "Zeke could not load the pinned messages. Try again in a moment.",
          });
        }
      },
    );
  }, [accountId, workspaceId, channelId]);
  useEffect(() => {
    load();
    return window.zeke.onPinsChanged((change) => {
      if (
        change.accountId === accountId &&
        change.workspaceId === workspaceId &&
        change.channelId === channelId
      ) {
        load();
      }
    });
  }, [load, accountId, workspaceId, channelId]);
  return { state, reload: load };
}

/**
 * One pinned message, a calm bordered card: who pinned it and when, its
 * author, time and words, and Jump to message, Save or Saved, and Unpin
 * where the person may unpin.
 */
function PinnedCard({
  item,
  people,
  canUnpin,
  now,
  onJump,
  onSave,
  onUnpin,
}: {
  item: PinnedMessageEncoded;
  now: Date;
  people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  canUnpin: boolean;
  onJump: () => void;
  onSave: (saved: boolean) => Promise<SavedItemAnswer>;
  onUnpin: () => Promise<unknown>;
}) {
  const name =
    item.author?.name ??
    (item.slackAuthor === null ? deletedAccountName : (item.slackAuthor.name ?? "Someone"));
  const words = item.docShared === null ? plainExcerpt(item.text, people) : item.docShared.title;
  // Shown at once, synced whenever the pin list refreshes, and reverted if the save fails.
  const [propSaved, setPropSaved] = useState(item.isSaved);
  const [saved, setSaved] = useState(item.isSaved);
  if (propSaved !== item.isSaved) {
    setPropSaved(item.isSaved);
    setSaved(item.isSaved);
  }
  return (
    <li
      data-pinned-message=""
      className="flex flex-col gap-2 rounded-[10px] border border-border bg-background px-3 py-2.5"
    >
      <p className="flex items-center gap-1.5 text-xs/4 text-muted-foreground">
        <PinIcon aria-hidden="true" className="size-3" />
        {pinnedLine(item.pinnedByName, item.pinnedAt)}
      </p>
      <div className="flex min-w-0 items-start gap-2">
        <InitialAvatar userId={item.author?.userId ?? null} name={name} size="quote" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-[13px]/[18px] font-semibold">{name}</span>
            <time dateTime={item.createdAt} className="shrink-0 text-xs/4 text-muted-foreground">
              {dayAndTime(item.createdAt, now)}
            </time>
          </p>
          {words === "" ? null : (
            <p className="line-clamp-4 text-[13px]/[18px] break-words whitespace-pre-wrap">
              {words}
            </p>
          )}
          {item.files.length > 0 ? (
            <p className="text-xs/4 text-muted-foreground">
              {item.files.length === 1 ? item.files[0]?.name : `${item.files.length} files`}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-1">
        <Button variant="ghost" size="md" className="h-7 px-2 text-xs/4" onClick={onJump}>
          Jump to message
          <span aria-hidden="true">→</span>
        </Button>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="md"
          aria-pressed={saved}
          className={saved ? "h-7 px-2 text-xs/4 text-clay" : "h-7 px-2 text-xs/4"}
          onClick={() => {
            const previous = saved;
            const next = !previous;
            setSaved(next);
            return onSave(next).then(
              (answer) => {
                if (!answer.ok) {
                  setSaved(previous);
                }
              },
              () => {
                setSaved(previous);
              },
            );
          }}
        >
          <BookmarkIcon aria-hidden="true" className={saved ? "fill-current" : undefined} />
          {saved ? "Saved" : "Save"}
        </Button>
        {canUnpin ? (
          <Button
            variant="ghost"
            size="md"
            className="h-7 px-2 text-xs/4"
            pendingAnnouncement="Unpinning"
            onClick={onUnpin}
          >
            Unpin
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The channel's pinned messages, newest pin first, in the right pane:
 * "Pinned #design · 3", then each as a card on the drawer's surface. Its
 * cards stay in step with every pin and unpin while it is open; the last
 * unpinned leaves a calm empty line.
 */
export function ChannelPinsDrawer({
  id,
  entry,
  channel,
  placeName,
  people,
  canUnpin,
  onJump,
  onClose,
  focusWhenClosed,
}: {
  id: string;
  entry: AccountWorkspace;
  channel: ChannelEntry;
  /** "#design", or a conversation's names. */
  placeName: string;
  people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
  canUnpin: boolean;
  onJump: (item: PinnedMessageEncoded) => void;
  onClose: () => void;
  focusWhenClosed: () => HTMLElement | null;
}) {
  const { state, reload } = useChannelPins(entry, channel.id);
  const now = new Date(useNow(60_000));
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const count = state.status === "loaded" ? state.totalCount : (channel.pinnedCount ?? 0);
  return (
    <SideDrawer
      id={id}
      title="Pinned"
      place={`${placeName} · ${count}`}
      closeLabel="Close pinned messages"
      onClose={onClose}
      focusWhenClosed={focusWhenClosed}
      dataAttribute="channel-pins"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {state.status === "loading" ? (
          <p role="status" className="py-6 text-center text-[13px]/5 text-muted-foreground">
            Loading the pinned messages…
          </p>
        ) : state.status === "error" ? (
          <div className="flex flex-col items-center gap-2 py-6 text-center text-[13px]/5">
            <p className="text-muted-foreground">{state.message}</p>
            <Button variant="link" className="h-auto p-0" onClick={reload}>
              Try again
            </Button>
          </div>
        ) : state.items.length === 0 ? (
          <p className="py-6 text-center text-[13px]/5 text-muted-foreground">
            Nothing is pinned here. Pin a message from its More menu to keep it close.
          </p>
        ) : (
          <ol aria-label="Pinned messages" className="flex flex-col gap-2">
            {state.items.map((item) => (
              <PinnedCard
                key={item.id}
                item={item}
                people={people}
                canUnpin={canUnpin}
                now={now}
                onJump={() => onJump(item)}
                onSave={(saved) =>
                  saved
                    ? window.zeke.saveMessage(accountId, workspaceId, channel.id, item.id)
                    : window.zeke.unsaveMessage(accountId, workspaceId, channel.id, item.id)
                }
                onUnpin={() =>
                  window.zeke.unpinMessage(accountId, workspaceId, channel.id, item.id)
                }
              />
            ))}
          </ol>
        )}
      </div>
    </SideDrawer>
  );
}
