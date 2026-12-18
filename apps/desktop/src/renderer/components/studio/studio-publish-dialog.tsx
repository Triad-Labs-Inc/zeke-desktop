import type { StudioScope } from "@zeke/shared";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";
import { CheckIcon, MinusIcon } from "lucide-react";
import { useId } from "react";
import type { StudioPublishedCopy } from "../../../studioPublishIpc.ts";
import type { StudioPublishKind } from "../../../studioPublishKinds.ts";
import {
  canTryAgain,
  type StudioPublishApi,
  type StudioPublishTarget,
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
 * published (`studioPublishKinds.ts`): pick a Space where you can edit,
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
  /** The Spaces where the person can edit; `undefined` while they load. */
  readonly spaces: ReadonlyArray<StudioPublishTarget> | undefined;
  readonly api: StudioPublishApi;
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

function PublishForm({
  onClose,
  kind,
  fileId,
  defaultTitle,
  scope,
  spaces,
  api,
  onPublished,
  onOpenDoc,
}: StudioPublishDialogProps) {
  const controller = useStudioPublish({
    api,
    fileId,
    title: defaultTitle,
    spaceId: spaces?.length === 1 ? (spaces[0]?.id ?? null) : null,
    expectedScope: scope,
    ...(onPublished === undefined ? {} : { onPublished }),
  });
  const { state } = controller;
  const step = state.current;
  const spaceName = spaces?.find((space) => space.id === state.spaceId)?.name ?? "the Space";

  if (step.step === "publishing") {
    return (
      <DialogContent className="gap-0 p-0 sm:max-w-[480px]" showCloseButton={false}>
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle className="font-display text-xl/7 font-bold tracking-[-0.01em]">
            Publishing to {spaceName}
          </DialogTitle>
          <DialogDescription className="text-sm/5">
            {step.cancelling
              ? "Stopping…"
              : `Sending a copy of this ${kind.noun}. It appears in the Space when it's done.`}
          </DialogDescription>
        </DialogHeader>
        <div className="px-6 py-2">
          <Progress value={null} aria-label={`Publishing this ${kind.noun}`} size="lg" />
        </div>
        <DialogFooter className="px-6 pt-4 pb-5">
          <Button
            variant="outline"
            type="button"
            disabled={step.cancelling}
            onClick={controller.cancel}
          >
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    );
  }

  if (step.step === "published") {
    const { copy } = step;
    const where = copy.spaceName === "" ? spaceName : copy.spaceName;
    return (
      <DialogContent className="gap-0 p-0 sm:max-w-[480px]">
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle className="font-display text-xl/7 font-bold tracking-[-0.01em]">
            Published to {where}
          </DialogTitle>
          <DialogDescription className="text-sm/5">
            {`“${copy.title === "" ? "Untitled" : copy.title}” is in ${where} now. It is a separate copy: changes to it or to this ${kind.noun} never sync.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="px-6 pt-4 pb-5">
          <Button variant="outline" type="button" onClick={onClose}>
            Stay in Studio
          </Button>
          {onOpenDoc === undefined ? null : (
            <Button
              type="button"
              onClick={() => {
                onClose();
                onOpenDoc(copy.docId);
              }}
            >
              Open in Space
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    );
  }

  if (step.step === "failed") {
    const retry = canTryAgain(step.reason);
    return (
      <DialogContent className="gap-0 p-0 sm:max-w-[480px]">
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle className="font-display text-xl/7 font-bold tracking-[-0.01em]">
            Not published
          </DialogTitle>
          <DialogDescription role="alert" className="text-sm/5">
            {step.message}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="px-6 pt-4 pb-5">
          <Button variant="outline" type="button" onClick={controller.back}>
            Back
          </Button>
          {retry ? (
            <Button type="button" onClick={controller.publish}>
              Try again
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    );
  }

  return (
    <ChooseForm
      kind={kind}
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

function ChooseForm({
  kind,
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
  spaces: ReadonlyArray<StudioPublishTarget> | undefined;
  spaceId: string | null;
  title: string;
  notice: string | null;
  onChooseSpace: (spaceId: string) => void;
  onEditTitle: (title: string) => void;
  onPublish: () => void;
  onClose: () => void;
}) {
  const spacesLabelId = useId();
  const titleId = useId();
  const none = spaces !== undefined && spaces.length === 0;
  return (
    <DialogContent className="gap-0 p-0 sm:max-w-[480px]">
      <DialogHeader className="gap-1 px-6 pt-5 pb-3">
        <DialogTitle className="font-display text-xl/7 font-bold tracking-[-0.01em]">
          Publish to a Space
        </DialogTitle>
        <DialogDescription className="text-sm/5">
          {`The Space gets a copy of this ${kind.noun}. Your Studio ${kind.noun} stays private.`}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pb-2">
        <section className="flex flex-col gap-1.5">
          <h3 id={spacesLabelId} className="text-[13px]/4 font-medium text-foreground">
            Space
          </h3>
          {spaces === undefined ? (
            <p className="text-[13px]/5 text-muted-foreground">Loading your Spaces…</p>
          ) : none ? (
            <p className="text-[13px]/5 text-muted-foreground">
              There is no Space in this workspace where you can edit. Ask someone who edits one to
              make you an editor, or create a Space.
            </p>
          ) : (
            <RadioGroup
              aria-labelledby={spacesLabelId}
              value={spaceId}
              onValueChange={(value) => {
                if (typeof value === "string") onChooseSpace(value);
              }}
              className="flex max-h-48 flex-col gap-0 overflow-y-auto"
            >
              {spaces.map((space) => (
                <label
                  key={space.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5",
                    space.id === spaceId && "bg-accent",
                  )}
                >
                  <RadioGroupItem value={space.id} />
                  <span className="min-w-0 flex-1 truncate text-sm/5 text-foreground">
                    {space.name}
                  </span>
                </label>
              ))}
            </RadioGroup>
          )}
        </section>
        <section className="flex flex-col gap-1.5">
          <label htmlFor={titleId} className="text-[13px]/4 font-medium text-foreground">
            Name of the copy
          </label>
          <Input
            id={titleId}
            value={title}
            maxLength={studioMaxDocumentTitleLength}
            onValueChange={(value) => onEditTitle(value)}
          />
        </section>
        <div className="grid grid-cols-2 gap-4 rounded-md border border-border px-3 py-2.5">
          <IncludedList heading="Included" items={kind.included} included />
          <IncludedList heading="Never included" items={kind.neverIncluded} included={false} />
        </div>
        <p className="text-[12.5px]/5 text-muted-foreground">
          {`The copy is independent: changes to it or to this ${kind.noun} never sync.`}
        </p>
        {notice === null ? null : (
          <p role="status" className="text-[12.5px]/5 text-muted-foreground">
            {notice}
          </p>
        )}
      </div>
      <DialogFooter className="px-6 pt-3 pb-5">
        <Button variant="outline" type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={spaceId === null || none || spaces === undefined}
          onClick={onPublish}
        >
          Publish
        </Button>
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
  const Icon = included ? CheckIcon : MinusIcon;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="text-[12px]/4 font-medium text-foreground">{heading}</p>
      <ul aria-label={heading} className="flex flex-col gap-0.5">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-1.5 text-[12px]/4 text-muted-foreground">
            <Icon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}
