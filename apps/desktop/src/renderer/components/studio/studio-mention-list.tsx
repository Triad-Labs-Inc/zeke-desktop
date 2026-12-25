import { MessageSquareIcon } from "lucide-react";
import { compactRelativeTime } from "../../lib/relativeTime.ts";
import { type StudioMentionChoice, studioMentionChoiceOf } from "../../lib/studioMentionChoices.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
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

function StudioMentionItem({ mentionKey }: { readonly mentionKey: string }) {
  const choice = useStudioStore((s) => studioMentionChoiceOf(s, mentionKey));
  return choice === undefined ? null : (
    <TriggerMenuItem value={choice.key} label={choice.name}>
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
export function StudioMentionList({ anchor }: { readonly anchor: HTMLElement | null }) {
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
          items.map((item) =>
            typeof item === "object" && "value" in item && typeof item.value === "string" ? (
              <StudioMentionItem key={item.value} mentionKey={item.value} />
            ) : null,
          )
        }
      </TriggerMenuList>
    </TriggerMenuContent>
  );
}
