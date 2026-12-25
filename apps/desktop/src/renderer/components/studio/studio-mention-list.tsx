import { MessageSquareIcon } from "lucide-react";
import { useStore } from "zustand";
import { compactRelativeTime } from "../../lib/relativeTime.ts";
import type { StudioMentionChoice } from "../../lib/studioMentionChoices.ts";
import { studioMentionIn, type StudioMentions } from "../../lib/useStudioMentions.ts";
import {
  TriggerMenuContent,
  TriggerMenuItem,
  TriggerMenuList,
  TriggerMenuStatus,
} from "../ui/trigger-menu.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

/** What tells a choice from others of its title: its project, and its age or that it is settled. */
const detailOf = ({ target, project, isSettled, changedAt }: StudioMentionChoice): string =>
  target.kind === "project"
    ? "Project"
    : [
        project?.name,
        isSettled ? "Settled" : compactRelativeTime(Date.parse(changedAt), Date.now()),
      ]
        .filter((part) => part !== undefined)
        .join(" · ");

function StudioMentionItem({
  value,
  choice,
}: {
  readonly value: string;
  readonly choice: StudioMentionChoice;
}) {
  return (
    <TriggerMenuItem value={value} label={choice.name}>
      {choice.target.kind === "project" ? (
        <StudioProjectBadge name={choice.title} tintIndex={choice.project?.tintIndex ?? 0} />
      ) : (
        <MessageSquareIcon
          aria-hidden="true"
          // As wide as a project's badge, so titles line up.
          className="size-4.5 shrink-0 p-px text-muted-foreground"
        />
      )}
      <bdi className="min-w-0 flex-1 truncate font-medium" title={choice.title}>
        {choice.title}
      </bdi>
      <bdi className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
        {detailOf(choice)}
      </bdi>
    </TriggerMenuItem>
  );
}

/** The threads and projects `@` offers, above Studio's message box. Goes inside its `TriggerMenu`. */
export function StudioMentionList({
  held,
  anchor,
}: {
  readonly held: StudioMentions["held"];
  readonly anchor: HTMLElement | null;
}) {
  const choices = useStore(held);
  return (
    <TriggerMenuContent
      side="top"
      align="start"
      anchor={anchor}
      aria-label="Threads and projects"
      className="w-[min(26rem,var(--available-width))]"
    >
      <TriggerMenuStatus />
      <TriggerMenuList>
        {({ items }) =>
          items.map((item) => {
            const value = typeof item === "object" && "value" in item ? item.value : undefined;
            const choice = studioMentionIn(choices, value);
            return typeof value !== "string" || choice === undefined ? null : (
              <StudioMentionItem key={value} value={value} choice={choice} />
            );
          })
        }
      </TriggerMenuList>
    </TriggerMenuContent>
  );
}
