import { HashIcon, LockIcon, MessageSquareIcon } from "lucide-react";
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
import { KindTile } from "../doc-kind-mark.tsx";
import { SpaceTile } from "../space-tile.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

/** What tells a choice from others of its title: what and where it is, and a thread's age. */
const detailOf = ({ target, place, project, isSettled, changedAt }: StudioMentionChoice): string =>
  place !== null
    ? place.detail
    : target.kind === "project"
      ? "Project"
      : `${project?.name ?? "Thread"} · ${
          isSettled ? "Settled" : compactRelativeTime(Date.parse(changedAt), Date.now())
        }`;

const iconClass = "size-4 text-muted-foreground";

/** People and direct messages are only words. */
const hasMark = ({ target }: StudioMentionChoice): boolean =>
  target.kind !== "person" && target.kind !== "dm";

function ChoiceMark({
  choice: { target, title, place, project },
}: {
  choice: StudioMentionChoice;
}) {
  switch (target.kind) {
    case "project":
      return <StudioProjectBadge name={title} tintIndex={project?.tintIndex ?? 0} />;
    case "space":
      return <SpaceTile name={title} />;
    case "doc":
      return <KindTile kind={place?.docKind ?? "doc"} />;
    case "channel": {
      const Icon = place?.isPrivate === true ? LockIcon : HashIcon;
      return <Icon className={iconClass} />;
    }
    case "thread":
      return <MessageSquareIcon className={iconClass} />;
    default:
      return null;
  }
}

function StudioMentionItem({
  value,
  choice,
  leavesMarkSpace,
}: {
  readonly value: string;
  readonly choice: StudioMentionChoice;
  readonly leavesMarkSpace: boolean;
}) {
  return (
    <TriggerMenuItem value={value} label={choice.name}>
      {leavesMarkSpace ? (
        // All as wide as a document's tile, so titles line up.
        <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center">
          <ChoiceMark choice={choice} />
        </span>
      ) : null}
      <bdi className="min-w-0 flex-1 truncate font-medium" title={choice.title}>
        {choice.title}
      </bdi>
      <bdi className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">
        {detailOf(choice)}
      </bdi>
    </TriggerMenuItem>
  );
}

/** What `@` offers, above Studio's message box. Goes inside its `TriggerMenu`. */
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
      aria-label="Mention something"
      className="w-[min(26rem,var(--available-width))]"
    >
      <TriggerMenuStatus />
      <TriggerMenuList>
        {({ items }) => {
          const rows = items.flatMap((item) => {
            const value = typeof item === "object" && "value" in item ? item.value : undefined;
            const choice = studioMentionIn(choices, value);
            return typeof value !== "string" || choice === undefined ? [] : [{ value, choice }];
          });
          const leavesMarkSpace = rows.some(({ choice }) => hasMark(choice));
          return rows.map(({ value, choice }) => (
            <StudioMentionItem
              key={value}
              value={value}
              choice={choice}
              leavesMarkSpace={leavesMarkSpace}
            />
          ));
        }}
      </TriggerMenuList>
    </TriggerMenuContent>
  );
}
