import { type StudioLinkTarget, studioLinkOf } from "@zeke/shared/studioLinks";
import type { ReactNode } from "react";
import { openStudioReference, useStudioReference } from "../../lib/studioReferences.ts";
import { isStudioPlaceTarget } from "../../lib/studioPlaces.ts";
import { cn } from "../../lib/utils.ts";
import { mentionChipClass } from "../mention-chip.tsx";

const lowerFirst = (words: string): string => words.charAt(0).toLowerCase() + words.slice(1);

/**
 * A thread, a project or a place of the workspace named in a conversation, by today's title,
 * which opens it. A person's name is only that: there is nothing of theirs to open.
 * One the window doesn't list, such as a deleted one, stays `children`: words.
 * It is a link, not a button, so a long title wraps with the line around it.
 */
export function StudioReferenceLink({
  target,
  look = "plain",
  children,
}: {
  readonly target: StudioLinkTarget;
  /**
   * `mention`: the chip of what a person named with `@`. `state` says beside the title what
   * the thread is doing, and `project` where it is.
   */
  readonly look?: "plain" | "state" | "project" | "mention";
  readonly children: ReactNode;
}) {
  const reference = useStudioReference(target);
  if (reference === null) return children;
  const { title, project, state } = reference;
  const isMention = look === "mention";
  const isPlace = isStudioPlaceTarget(target);
  const mark = target.kind === "channel" ? "#" : isMention ? "@" : null;
  const chipClass = mentionChipClass(isPlace ? "other" : "thread", false);
  if (target.kind === "person") {
    return (
      <span className={isMention ? chipClass : "font-medium"}>
        {mark}
        <bdi>{title}</bdi>
      </span>
    );
  }
  const beside = look === "state" ? state : look === "project" ? project : null;
  return (
    <>
      <a
        href={studioLinkOf(target)}
        title={[project, state].filter((part) => part !== null).join(" · ") || undefined}
        data-studio-leads-to={target.id}
        className={cn(
          "cursor-pointer hover:underline hover:underline-offset-2 focus-visible:rounded-xs focus-visible:outline-2 focus-visible:outline-ring",
          isMention ? chipClass : "font-medium text-link",
        )}
        onClick={(event) => {
          event.preventDefault();
          openStudioReference(target);
        }}
        onAuxClick={(event) => event.preventDefault()}
      >
        {mark}
        <bdi>{title}</bdi>
      </a>
      {beside === null ? null : (
        <span data-not-copied="" className="text-muted-foreground">
          {" ("}
          <bdi>{look === "state" ? lowerFirst(beside) : beside}</bdi>)
        </span>
      )}
    </>
  );
}
