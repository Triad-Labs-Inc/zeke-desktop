import type { StudioRun } from "@zeke/shared";
import {
  type StudioSpaceEdit,
  studioSpaceEditChangedFirst,
  studioSpaceEditPlace,
  studioSpaceEditQuestion,
  studioSpaceEditReason,
} from "@zeke/shared/studioSpaceEdits";
import { isTerminalRunStatus } from "@zeke/shared/studioState";
import { CheckIcon, LockIcon, PencilIcon, ShapesIcon, XIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useStore } from "zustand";
import type { StudioAnswerSpaceEditRequest } from "../../../studioIpc.ts";
import { shortWhen } from "../../lib/messageGroups.ts";
import { studioPlaces } from "../../lib/studioPlaces.ts";
import { useNow } from "../../lib/useNow.ts";
import { Button } from "../ui/button.tsx";
import { OutcomeRow } from "./studio-workspace-send.tsx";

/**
 * A change an agent makes to a doc of any kind in one of the person's Spaces or in Personal: what
 * they are asked when they tagged neither the Space nor that item in Personal, and one line for
 * what became of it.
 */

export function StudioSpaceEditRequest({
  edit,
  line,
  saving,
  onAnswer,
}: {
  readonly edit: StudioSpaceEdit;
  /** The app's own mark of something that waits for the person. */
  readonly line: ReactNode;
  readonly saving: "send" | "skip" | null;
  readonly onAnswer: (action: StudioAnswerSpaceEditRequest["action"]) => void;
}) {
  const isSaving = saving !== null;
  return (
    <div className="flex min-w-0 flex-col gap-3 px-4.5 pt-4 pb-4.5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {line}
        <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">
          <bdi>{studioSpaceEditPlace(edit)}</bdi>
        </span>
      </div>
      <h3 dir="auto" className="text-heading font-semibold wrap-anywhere text-foreground">
        {studioSpaceEditQuestion(edit)}
      </h3>
      <p dir="auto" className="text-detail wrap-anywhere text-foreground">
        {studioSpaceEditReason(edit)}
      </p>
      {edit.isUnsure && !isSaving ? (
        <p className="text-detail wrap-anywhere text-muted-foreground">
          Zeke got no answer the last time, so it may have been changed. Allow it again to be sure:
          it is never changed twice.
        </p>
      ) : null}
      <span className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" disabled={isSaving} onClick={() => onAnswer("allow")}>
          {saving === "send" ? "Allowing…" : "Allow"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isSaving}
          onClick={() => onAnswer("decline")}
        >
          {saving === "skip" ? "Declining…" : "Decline"}
        </Button>
      </span>
    </div>
  );
}

/** What became of one. `closed`: why one that waited can't be allowed any more. */
export function StudioSpaceEditOutcome({
  edit,
  isUnderWay = false,
  closed,
}: {
  readonly edit: StudioSpaceEdit;
  /** Whether the run that makes it by itself is still at work. */
  readonly isUnderWay?: boolean;
  readonly closed?: ReactNode;
}) {
  const open = useStore(studioPlaces, (s) => s.open);
  const now = new Date(useNow(60_000));
  const { status, docId, title, settledAt } = edit;
  const name = <bdi>{title}</bdi>;
  switch (status) {
    case "edited":
      return (
        <OutcomeRow
          icon={CheckIcon}
          detail={settledAt === null ? null : shortWhen(settledAt, now)}
          action={
            open === null || docId === null ? undefined : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Open ${title}`}
                onClick={() => open({ kind: "doc", id: docId })}
              >
                Open
              </Button>
            )
          }
        >
          Edited {name}
        </OutcomeRow>
      );
    case "declined":
      return (
        <OutcomeRow icon={XIcon} detail="You declined it">
          Didn’t edit {name}
        </OutcomeRow>
      );
    case "changed_first":
      return (
        <OutcomeRow icon={PencilIcon} detail={studioSpaceEditChangedFirst(edit)}>
          Read {name} again
        </OutcomeRow>
      );
    case "view_only":
    case "failed":
      return (
        <OutcomeRow icon={status === "view_only" ? ShapesIcon : XIcon} detail={edit.failure}>
          Couldn’t edit {name}
        </OutcomeRow>
      );
    case "no_access":
      return (
        <OutcomeRow icon={LockIcon} detail="You no longer have access">
          Couldn’t open a tagged Space
        </OutcomeRow>
      );
    case "refused":
      return null;
    default:
      return status === "editing" && isUnderWay ? (
        <OutcomeRow icon={PencilIcon} detail={null}>
          Editing {name}…
        </OutcomeRow>
      ) : status === "editing" || edit.isUnsure ? (
        <OutcomeRow icon={XIcon} detail="Zeke got no answer, so look there first">
          May not have edited {name}
        </OutcomeRow>
      ) : (
        <OutcomeRow icon={XIcon} detail={closed}>
          Didn’t edit {name}
        </OutcomeRow>
      );
  }
}

/** Each doc once for what was done there, with the last time, and the rest as it happened. */
const shownOnce = (edits: ReadonlyArray<StudioSpaceEdit>): ReadonlyArray<StudioSpaceEdit> => {
  const last = new Map(edits.map((edit) => [`${edit.status} ${edit.docId}`, edit.id]));
  return edits.filter(
    ({ id, docId, status }) =>
      status !== "refused" && (status === "editing" || last.get(`${status} ${docId}`) === id),
  );
};

/** What a run changed in the person's Spaces and Personal without asking, or could not, under its reply. */
export function StudioEditedSpaces({
  run,
  edits,
}: {
  readonly run: StudioRun;
  readonly edits: ReadonlyArray<StudioSpaceEdit> | undefined;
}) {
  const shown = shownOnce(edits ?? []);
  return shown.length === 0 ? null : (
    <ul aria-label="Changes in your Spaces and Personal" className="flex min-w-0 flex-col gap-2">
      {shown.map((edit) => (
        <li key={edit.id}>
          <StudioSpaceEditOutcome edit={edit} isUnderWay={!isTerminalRunStatus(run.status)} />
        </li>
      ))}
    </ul>
  );
}
