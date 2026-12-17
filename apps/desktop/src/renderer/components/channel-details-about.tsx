import {
  channelDescriptionMaxLength,
  normalizeChannelDescription,
} from "@zeke/shared/channelNames";
import { canEditChannelDescription } from "@zeke/shared/workspacePermissions";
import { HashIcon, LockIcon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { isArchivedChannel } from "../lib/channelDirectory.ts";
import { createdDateWords } from "../lib/channelDetails.ts";
import type { ChannelEntry, ChannelsController } from "../lib/useChannels.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { useMounted } from "../lib/useMounted.ts";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import { Textarea } from "./ui/textarea.tsx";

/**
 * The attribute on the description's edit box: an Escape inside it cancels
 * the edit, never the drawer (`channel-details-drawer.tsx`).
 */
export const descriptionEditAttribute = "data-channel-description-edit";

/**
 * The channel details drawer's About tab: the channel's description, with
 * an inline Edit for whoever may (`canEditChannelDescription`: whoever runs
 * it, never in an archived one); who can see it, and whether it is synced
 * with Slack; and who created it and when, by name only.
 */
export function ChannelDetailsAbout({
  entry,
  channel,
  channels,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
}) {
  const isArchived = isArchivedChannel(channel);
  const canEdit = canEditChannelDescription({
    kind: "channel",
    actor: {
      role: entry.workspace.role,
      isInChannel: channel.isInChannel,
      isCreator: channel.isCreator,
    },
    isArchived,
  });
  const created = createdDateWords(channel.createdAt);
  const archived = isArchived ? createdDateWords(channel.archivedAt ?? undefined) : null;

  return (
    <div className="flex flex-col divide-y divide-border">
      <DescriptionSection entry={entry} channel={channel} channels={channels} canEdit={canEdit} />
      <AboutSection title="Visibility">
        <p className="flex items-center gap-1.5 text-[13px]/5 font-medium">
          {channel.visibility === "private" ? (
            <LockIcon aria-hidden="true" className="size-3.5" />
          ) : (
            <HashIcon aria-hidden="true" className="size-3.5" />
          )}
          {channel.visibility === "private" ? "Private" : "Public"}
        </p>
        <p className="text-[13px]/5 text-muted-foreground">
          {channel.visibility === "private"
            ? "Only the people in this channel can see it or find it."
            : "Anyone in the workspace but a guest can find and join it."}
        </p>
        {channel.slack === undefined || channel.slack === null ? null : (
          <p className="text-[13px]/5 text-muted-foreground">
            {channel.slack.synced === false
              ? `Linked to #${channel.slack.channelName} in Slack, but not syncing right now.`
              : `Synced with #${channel.slack.channelName} in Slack.`}
          </p>
        )}
      </AboutSection>
      {channel.createdAt === undefined && !isArchived ? null : (
        <AboutSection title="History">
          {channel.createdAt === undefined ? null : (
            <p className="text-[13px]/5" data-created="">
              Created by {channel.createdByName ?? "someone no longer in this workspace"}
              {created === null ? "" : ` on ${created}`}.
            </p>
          )}
          {isArchived ? (
            <p className="text-[13px]/5 text-muted-foreground">
              Archived{archived === null ? "" : ` on ${archived}`}. It is read-only.
            </p>
          ) : null}
        </AboutSection>
      )}
    </div>
  );
}

function AboutSection({ title, children }: { title: string; children: ReactNode }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-1 py-4 first:pt-0">
      <h3 id={titleId} className="text-xs/4 font-medium text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * The description, and its inline edit: a text box with what is left of
 * {@link channelDescriptionMaxLength}, Save and Cancel. Escape in the box
 * cancels, as Cancel does, and gives the focus back to Edit. A refusal
 * keeps the box open with the channels notice under it.
 */
function DescriptionSection({
  entry,
  channel,
  channels,
  canEdit,
}: {
  entry: AccountWorkspace;
  channel: ChannelEntry;
  channels: ChannelsController;
  canEdit: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const mounted = useMounted();
  const editButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  // Incremented each time editing opens, closes, or is disallowed so an
  // in-flight save from an earlier edit never closes a newer draft.
  const editSession = useRef(0);
  const countId = useId();
  useEffect(() => {
    if (!canEdit) {
      editSession.current += 1;
    }
  }, [canEdit]);
  // Editing ends when it is no longer allowed (the channel archived
  // meanwhile), so the draft never comes back once it is allowed again.
  if (!canEdit && draft !== null) {
    setDraft(null);
    setSubmitted(false);
  }
  const editing = draft !== null;
  const description = channel.description ?? null;
  const length = draft?.trim().length ?? 0;
  const tooLong = length > channelDescriptionMaxLength;

  const startEditing = () => {
    editSession.current += 1;
    setDraft(description ?? "");
    setSubmitted(false);
  };
  const stopEditing = () => {
    editSession.current += 1;
    setDraft(null);
    setSubmitted(false);
    // Edit comes back with the description; focus it once it is drawn.
    requestAnimationFrame(() => editButton.current?.focus());
  };
  // Save's own press: the button stays pending until it settles and
  // ignores presses meanwhile, so ⌘↩ and submitting press it too.
  const save = async () => {
    if (draft === null || tooLong) {
      return;
    }
    const next = normalizeChannelDescription(draft);
    if (next === description) {
      stopEditing();
      return;
    }
    const session = editSession.current;
    setSubmitted(true);
    const saved = await channels.act(() =>
      window.zeke.updateChannelDescription(entry.accountId, entry.workspace.id, channel.id, next),
    );
    if (mounted.current && saved && editSession.current === session) {
      stopEditing();
    }
  };
  const pressSave = () => saveButton.current?.click();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      stopEditing();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      pressSave();
    }
  };

  return (
    <AboutSection title="Description">
      {editing ? (
        <form
          {...{ [descriptionEditAttribute]: "" }}
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            pressSave();
          }}
        >
          <Textarea
            aria-label="Description"
            value={draft}
            onValueChange={setDraft}
            onKeyDown={onKeyDown}
            placeholder="What is this channel about?"
            rows={3}
            autoResize
            autoFocus
            className="max-h-40 min-h-[76px] text-[13px]/5"
            aria-invalid={tooLong ? true : undefined}
            aria-describedby={countId}
          />
          <div className="flex items-center gap-2">
            <span
              id={countId}
              className={
                tooLong
                  ? "font-mono text-[11px]/4 text-destructive"
                  : "font-mono text-[11px]/4 text-muted-foreground"
              }
            >
              {length}/{channelDescriptionMaxLength}
            </span>
            <span className="flex-1" />
            <Button variant="outline" type="button" onClick={stopEditing}>
              Cancel
            </Button>
            <Button
              ref={saveButton}
              disabled={tooLong}
              focusableWhenDisabled
              pendingAnnouncement="Saving"
              onClick={save}
            >
              Save
            </Button>
          </div>
          {tooLong ? (
            <p role="alert" className="text-xs/[18px] text-destructive">
              A description can be up to {channelDescriptionMaxLength} characters.
            </p>
          ) : null}
          {submitted ? <Notice text={channels.notice} /> : null}
        </form>
      ) : (
        <div className="flex items-start gap-2">
          <p
            className={
              description === null
                ? "min-w-0 flex-1 text-[13px]/5 text-muted-foreground"
                : "min-w-0 flex-1 text-[13px]/5 whitespace-pre-wrap wrap-anywhere"
            }
          >
            {description ?? "No description yet."}
          </p>
          {canEdit ? (
            <Button
              ref={editButton}
              variant="ghost"
              className="-my-1 shrink-0"
              aria-label="Edit description"
              onClick={startEditing}
            >
              Edit
            </Button>
          ) : null}
        </div>
      )}
    </AboutSection>
  );
}
