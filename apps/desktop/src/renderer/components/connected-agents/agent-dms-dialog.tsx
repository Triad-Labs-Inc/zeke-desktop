import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import { useId, useMemo, useState } from "react";
import type {
  ConnectedAgentDetailsEncoded,
  ConnectedAgentDmEncoded,
  ConnectedAgentEncoded,
} from "../../../connectedAgentsIpc.ts";
import { Notice } from "../notice.tsx";
import { InitialAvatar } from "../person-avatar.tsx";
import { sectionHeadingClass } from "../sidebar.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { SearchInput } from "../ui/search-input.tsx";
import { Switch } from "../ui/switch.tsx";

type Dms = ConnectedAgentDetailsEncoded["dms"];

export interface DmRow {
  readonly dm: ConnectedAgentDmEncoded;
  readonly workspaceId: string;
  readonly title: string;
}

interface DmsProps {
  readonly agent: ConnectedAgentEncoded;
  readonly dms: Dms;
  readonly viewerId: string;
  readonly isOn: (row: DmRow) => boolean;
  readonly onChange: (row: DmRow, isOpen: boolean) => void;
  readonly notice: string | null;
}

/** Opening DMs to an agent, one by one (board 2). A change saves at once. */
export function AgentDmsDialog({
  open,
  onOpenChange,
  ...props
}: DmsProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">DMs {props.agent.name} can read</DialogTitle>
          <DialogDescription>
            It can read everything in a DM you turn on, older messages too. While “Send messages” is
            on, it can send there as you.
          </DialogDescription>
        </DialogHeader>
        <DmChoices {...props} />
      </DialogContent>
    </Dialog>
  );
}

/** More than this are drawn only by searching, so a long list opens at once. */
const mostDrawn = 100;
const rowHeight = 44;
const headingHeight = 32;
const listMaxHeight = 352;

function DmChoices({ agent, dms, viewerId, isOn, onChange, notice }: DmsProps) {
  const baseId = useId();
  const [search, setSearch] = useState("");
  // The open ones first, as they were when this opened, so no row moves under the pointer.
  const [openFirst] = useState(
    () =>
      new Set(
        dms.flatMap(({ conversations }) =>
          conversations.filter((dm) => dm.isOpen).map((dm) => dm.id),
        ),
      ),
  );
  const rows = useMemo(
    () =>
      dms.flatMap(({ workspaceId, conversations }) =>
        conversations
          .map((dm): DmRow => ({ dm, workspaceId, title: conversationTitleOf(dm, viewerId) }))
          .toSorted((a, b) => Number(openFirst.has(b.dm.id)) - Number(openFirst.has(a.dm.id))),
      ),
    [dms, viewerId, openFirst],
  );
  const wanted = search.trim().toLowerCase();
  const found =
    wanted === "" ? rows : rows.filter((row) => row.title.toLowerCase().includes(wanted));
  const drawn = found.slice(0, mostDrawn);
  const groups = agent.workspaces
    .map(({ id, name }) => ({ id, name, rows: drawn.filter((row) => row.workspaceId === id) }))
    .filter((group) => group.rows.length > 0);
  const manyPlaces = dms.filter(({ conversations }) => conversations.length > 0).length > 1;
  // By every DM, not those found, so searching never resizes the dialog.
  const height = Math.min(
    rows.length * rowHeight + (manyPlaces ? dms.length * headingHeight : 0),
    listMaxHeight,
  );

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {rows.length === 0 ? (
        <p className="py-3 text-detail text-muted-foreground">
          You have no DMs in the workspaces where it works.
        </p>
      ) : (
        <>
          <SearchInput
            label="Search DMs"
            value={search}
            onValueChange={setSearch}
            onClear={() => setSearch("")}
          />
          <div className="-mr-3 overflow-y-auto pr-3" style={{ height }}>
            {groups.map((group) => (
              <section
                key={group.id}
                {...(manyPlaces
                  ? { "aria-labelledby": `${baseId}-${group.id}` }
                  : { "aria-label": "DMs" })}
              >
                {manyPlaces ? (
                  <h3
                    id={`${baseId}-${group.id}`}
                    className={`${sectionHeadingClass} flex h-8 items-center truncate`}
                  >
                    {group.name}
                  </h3>
                ) : null}
                <ul>
                  {group.rows.map((row) => (
                    <li key={row.dm.id} className="flex h-11 items-center gap-3">
                      <DmAvatar dm={row.dm} viewerId={viewerId} />
                      <span
                        id={`${baseId}-${row.dm.id}`}
                        className="min-w-0 flex-1 truncate text-sm font-medium"
                      >
                        {row.title}
                      </span>
                      <Switch
                        aria-labelledby={`${baseId}-${row.dm.id}`}
                        checked={isOn(row)}
                        onCheckedChange={(next) => onChange(row, next)}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {found.length === 0 ? (
              <p className="py-3 text-detail wrap-anywhere text-muted-foreground">
                No DMs match “{search.trim()}”.
              </p>
            ) : null}
            {found.length > drawn.length ? (
              <p className="py-3 text-detail text-muted-foreground">
                Search to find the other {found.length - drawn.length}.
              </p>
            ) : null}
          </div>
        </>
      )}
      <Notice text={notice} />
      <div>
        <DialogClose render={<Button type="button" />}>Done</DialogClose>
      </div>
    </div>
  );
}

function DmAvatar({ dm, viewerId }: { dm: ConnectedAgentDmEncoded; viewerId: string }) {
  const person = dm.people.find((one) => one.userId !== viewerId);
  const slackPerson = dm.slackPeople[0];
  const [self] = dm.people;
  return person === undefined && slackPerson !== undefined ? (
    <InitialAvatar userId={null} name={slackPerson.name} size="sm" />
  ) : (
    <InitialAvatar
      userId={(person ?? self)?.userId ?? null}
      name={(person ?? self)?.name ?? null}
      size="sm"
    />
  );
}
