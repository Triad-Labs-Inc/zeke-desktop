import type { StudioScope } from "@zeke/shared";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";
import { CheckIcon } from "lucide-react";
import { useId } from "react";
import type { StudioPublishedCopy } from "../../../studioPublishIpc.ts";
import type { StudioPublishKind } from "../../../studioPublishKinds.ts";
import {
  canPublishInto,
  canTryAgain,
  type StudioPublishApi,
  type StudioPublishTarget,
  type StudioShownContent,
  useStudioPublish,
} from "../../lib/studioPublish.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Progress } from "../ui/progress.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";

/**
 * "Publish to a Space" for a Studio document of any kind that can be
 * published (`studioPublishKinds.ts`), as board E29 draws it: pick a Space
 * where you can edit (the others show dimmed),
 * name the copy, see what goes with it and what never does, then publish,
 * with Cancel while it runs and Try again when it fails. The steps and
 * the request id are `useStudioPublish`'s.
 */

export interface StudioPublishDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly kind: StudioPublishKind;
  readonly fileId: string;
  readonly defaultTitle: string;
  readonly scope: StudioScope | null;
  /** The workspace's Spaces, editable first (`publishSpacesFor`); `undefined` while they load. */
  readonly spaces: ReadonlyArray<StudioPublishTarget> | undefined;
  readonly api: StudioPublishApi;
  readonly content?: StudioShownContent | undefined;
  readonly onPublished?: (copy: StudioPublishedCopy) => void;
  /** Opens the published copy; left out where documents cannot be opened. */
  readonly onOpenDoc?: ((docId: string) => void) | undefined;
}

export function StudioPublishDialog(props: StudioPublishDialogProps) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      {/* Mounted only while open, so each opening is a publish of its own. */}
      {props.open ? <PublishForm {...props} /> : null}
    </Dialog>
  );
}

/** The dialog's frame (board E29): 520 wide, radius 12, a soft shadow. */
// `ph-no-capture`: titles and links never reach session replay (`lib/analytics.ts`).
const contentClass = "ph-no-capture gap-0 rounded-xl p-0 sm:max-w-[520px]";

const peopleOf = (count: number) => `${count} ${count === 1 ? "person" : "people"}`;

function PublishForm({
  onClose,
  kind,
  fileId,
  defaultTitle,
  scope,
  spaces,
  api,
  content,
  onPublished,
  onOpenDoc,
}: StudioPublishDialogProps) {
  const editable = spaces?.filter(canPublishInto);
  const controller = useStudioPublish({
    api,
    fileId,
    title: defaultTitle,
    spaceId: editable?.length === 1 ? (editable[0]?.id ?? null) : null,
    expectedScope: scope,
    content,
    ...(onPublished === undefined ? {} : { onPublished }),
  });
  const { state } = controller;
  const step = state.current;
  const spaceName = spaces?.find((space) => space.id === state.spaceId)?.name ?? "the Space";

  if (step.step === "publishing") {
    return (
      <DialogContent className={contentClass} showCloseButton={false}>
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle>Publishing to {spaceName}…</DialogTitle>
          <DialogDescription className="sr-only">
            {`Sending a copy of this ${kind.noun}. It appears in the Space when it's done.`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2 px-6 pt-1 pb-5">
          <Progress value={null} aria-label={`Publishing this ${kind.noun}`} size="lg" />
          <div className="flex items-center justify-between gap-3 text-detail">
            <p role="status" className="min-w-0 truncate text-muted-foreground">
              {step.cancelling ? "Stopping…" : `Sending a copy of this ${kind.noun}`}
            </p>
            <button
              type="button"
              disabled={step.cancelling}
              onClick={controller.cancel}
              className="shrink-0 rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      </DialogContent>
    );
  }

  if (step.step === "published") {
    const { copy } = step;
    const where = copy.spaceName === "" ? spaceName : copy.spaceName;
    return (
      <DialogContent className={contentClass}>
        <DialogHeader className="gap-2 px-6 pt-5 pb-3">
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden="true"
              className="flex size-6 shrink-0 items-center justify-center rounded-full bg-pill-connected text-connected"
            >
              <CheckIcon className="size-3.5" strokeWidth={2.5} />
            </span>
            <DialogTitle>Published to {where}</DialogTitle>
          </div>
          <DialogDescription className="text-sm">
            {`“${copy.title === "" ? "Untitled" : copy.title}” is in the Space. Changes you make here won't reach it, and theirs won't reach you.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="px-6 pt-4 pb-5">
          <Button variant="outline" type="button" onClick={onClose}>
            Done
          </Button>
          {onOpenDoc === undefined ? null : (
            <Button
              type="button"
              onClick={() => {
                onClose();
                onOpenDoc(copy.docId);
              }}
            >
              Open in the Space
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    );
  }

  if (step.step === "failed") {
    const retry = canTryAgain(step.reason);
    return (
      <DialogContent className={contentClass}>
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle>Couldn't publish to {spaceName}</DialogTitle>
          <DialogDescription role="alert" className="text-sm">
            {step.message}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="items-center px-6 pt-4 pb-5">
          <p role="status" className="mr-auto text-detail text-muted-foreground empty:hidden">
            {controller.refreshing ? "Loading the new version…" : null}
          </p>
          <Button variant="outline" type="button" onClick={onClose}>
            Close
          </Button>
          {retry ? (
            <Button type="button" onClick={controller.publish}>
              Try again
            </Button>
          ) : (
            // Needs a change first (another Space, a smaller file): back to choosing.
            <Button type="button" disabled={controller.refreshing} onClick={controller.back}>
              Back
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    );
  }

  return (
    <ChooseForm
      kind={kind}
      defaultTitle={defaultTitle}
      spaces={spaces}
      spaceId={state.spaceId}
      title={state.title}
      notice={step.notice}
      onChooseSpace={controller.chooseSpace}
      onEditTitle={controller.editTitle}
      onPublish={controller.publish}
      onClose={onClose}
    />
  );
}

/** A Space's meta at the right of its row: its people, and what this person can do there. */
const spaceMetaOf = (space: StudioPublishTarget) =>
  `${space.memberCount} ${space.memberCount === 1 ? "member" : "members"} · ${
    space.role === "edit"
      ? "you can edit"
      : space.role === "comment"
        ? "you can only comment"
        : "you can only view"
  }`;

function ChooseForm({
  kind,
  defaultTitle,
  spaces,
  spaceId,
  title,
  notice,
  onChooseSpace,
  onEditTitle,
  onPublish,
  onClose,
}: {
  kind: StudioPublishKind;
  defaultTitle: string;
  spaces: ReadonlyArray<StudioPublishTarget> | undefined;
  spaceId: string | null;
  title: string;
  notice: string | null;
  onChooseSpace: (spaceId: string) => void;
  onEditTitle: (title: string) => void;
  onPublish: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const none = spaces !== undefined && !spaces.some(canPublishInto);
  const chosen = spaces?.find((space) => space.id === spaceId && canPublishInto(space));
  return (
    <DialogContent className={contentClass}>
      <DialogHeader className="gap-1 px-6 pt-5 pb-3">
        <DialogTitle>
          {`Publish a copy of “${defaultTitle === "" ? "Untitled" : defaultTitle}”`}
        </DialogTitle>
        <DialogDescription className="text-sm">
          {`The copy goes to a Space. Your private ${kind.noun} stays here, unchanged.`}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pb-2">
        {spaces === undefined ? (
          <p className="text-detail text-muted-foreground">Loading your Spaces…</p>
        ) : none ? (
          <p className="text-detail text-muted-foreground">
            There is no Space in this workspace where you can edit. Ask someone who edits one to
            make you an editor, or create a Space.
          </p>
        ) : null}
        {spaces === undefined || spaces.length === 0 ? null : (
          <RadioGroup
            aria-label="Space"
            value={spaceId}
            onValueChange={(value) => {
              if (typeof value === "string") onChooseSpace(value);
            }}
            className="flex max-h-56 flex-col gap-0 overflow-y-auto"
          >
            {spaces.map((space) => {
              const can = canPublishInto(space);
              return (
                <label
                  key={space.id}
                  className={cn(
                    "flex items-center gap-2.5 rounded-lg px-2.5 py-2",
                    can ? "cursor-pointer hover:bg-message-hover" : "opacity-45",
                    space.id === spaceId && can && "bg-message-hover",
                  )}
                >
                  <RadioGroupItem value={space.id} disabled={!can} aria-label={space.name} />
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                    {space.name}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {spaceMetaOf(space)}
                  </span>
                </label>
              );
            })}
          </RadioGroup>
        )}
        <section className="flex flex-col gap-1.5">
          <label htmlFor={titleId} className="text-detail font-medium text-foreground">
            Name in the Space
          </label>
          <Input
            id={titleId}
            value={title}
            maxLength={studioMaxDocumentTitleLength}
            onValueChange={(value) => onEditTitle(value)}
          />
        </section>
        <div className="grid grid-cols-2 gap-4">
          <IncludedList heading="Included" items={kind.included} included />
          <IncludedList heading="Never included" items={kind.neverIncluded} included={false} />
        </div>
        {(kind.notes ?? []).map((note) => (
          <p key={note} className="text-detail text-foreground/80">
            {note}
          </p>
        ))}
        {notice === null ? null : (
          <p role="status" className="text-detail text-muted-foreground">
            {notice}
          </p>
        )}
      </div>
      <DialogFooter className="items-center px-6 pt-3 pb-5 sm:justify-between">
        <p className="text-detail text-muted-foreground empty:hidden">
          {chosen === undefined ? null : `${peopleOf(chosen.memberCount)} will be able to open it.`}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={chosen === undefined || none} onClick={onPublish}>
            {chosen === undefined ? "Publish" : `Publish to ${chosen.name}`}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  );
}

function IncludedList({
  heading,
  items,
  included,
}: {
  heading: string;
  items: ReadonlyArray<string>;
  included: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <p
        className={cn(
          "text-detail",
          included ? "font-semibold text-connected" : "font-medium text-muted-foreground",
        )}
      >
        {heading}
      </p>
      <ul aria-label={heading} className="flex flex-col gap-1">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-1.5 text-detail text-foreground/80">
            <span aria-hidden="true" className="w-3 shrink-0 text-muted-foreground">
              {included ? "✓" : "–"}
            </span>
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}
