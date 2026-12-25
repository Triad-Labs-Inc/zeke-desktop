import { useRef } from "react";
import { useAnnouncedLine } from "../lib/useAnnouncedLine.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { useSlackTabLoads } from "../lib/useSlackTabLoads.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { SlackCard, slackCardTableClass } from "./slack-card.tsx";
import { FailureLine } from "./slack-failure-line.tsx";
import { notAllowedToSeePeople, ShowMore, useFocusAfterMore } from "./slack-people-pages.tsx";
import { Badge } from "./ui/badge.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

/** The Apps tab's search: no filter. */
const appsShow = { tab: "apps" } as const;

/**
 * Settings › Slack › Apps: the connected Slack workspace's apps and bots,
 * for everyone but guests, each with its picture's initial and what it is.
 * Apps are never matched to a member, so a row has no action. Its loads
 * are those of every paged tab (`useSlackTabLoads`); the main process
 * holds one people tab at a time, so this draws the pages held only when
 * they are the Apps tab's. Settings keys it by the workspace.
 */
export function SlackApps({
  view,
  slack,
  query,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  query: string;
}) {
  // Just after a switch the view can still hold the Members tab's pages.
  const apps = view.people?.show.tab === "apps" ? view.people : null;
  const { accountId, workspaceId } = view;
  const { searchAgain } = useSlackTabLoads({
    slack,
    held: apps !== null,
    heldQuery: apps?.query,
    query,
    filter: appsShow,
    heldFilter: apps === null ? undefined : appsShow,
    sameFilter: () => true,
    report: (shown) => window.zeke.reportSlackPeopleShown(accountId, workspaceId, shown),
    search: (asked) => window.zeke.searchSlackPeople(accountId, workspaceId, asked, appsShow),
  });
  const tableRef = useRef<HTMLTableElement>(null);
  const focusFrom = useFocusAfterMore(
    tableRef,
    apps?.people.length ?? 0,
    apps?.loadingMore ?? false,
  );
  const announceUnreachable = useAnnouncedLine(apps?.status === "unreachable");

  if (apps === null || (apps.status === "loading" && apps.people.length === 0)) {
    return (
      <p role="status" className="text-detail text-muted-foreground">
        Loading apps…
      </p>
    );
  }
  if (apps.status === "unreachable" && apps.people.length === 0) {
    return (
      <FailureLine
        text={apps.refused ? notAllowedToSeePeople : "Zeke could not load the apps from Slack."}
        announce={announceUnreachable}
        onTryAgain={searchAgain}
      />
    );
  }
  if (apps.people.length === 0) {
    return (
      <p className="text-detail text-muted-foreground">
        {query.trim() === "" ? "No Slack apps in this workspace." : "No Slack app matches that."}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {apps.status === "unreachable" ? (
        <FailureLine
          text={
            apps.refused
              ? notAllowedToSeePeople
              : "Zeke could not reach the server, so this may be out of date."
          }
          announce={announceUnreachable}
          onTryAgain={searchAgain}
        />
      ) : null}
      <SlackCard as="div" data-slack-apps-list="" className="gap-0 overflow-hidden p-0">
        <Table ref={tableRef} className={slackCardTableClass}>
          <TableHeader className="bg-card-fill/60 dark:bg-card-fill">
            <TableRow>
              <TableHead scope="col">App in Slack</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {apps.people.map((app) => (
              <TableRow key={app.id} data-person="" tabIndex={-1} className="h-[50px]">
                <TableCell>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <InitialAvatar userId={null} name={app.name} size="row" shape="square" />
                    <span className="min-w-0 truncate text-sm font-medium" title={app.name}>
                      {app.name}
                    </span>
                    <Badge variant="tag">Slack app</Badge>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SlackCard>
      {apps.hasMore ? (
        <ShowMore
          loadingMore={apps.loadingMore}
          loadingWords="Loading more apps…"
          onMore={() => {
            focusFrom(apps.people.length);
            void slack.act(() => window.zeke.moreSlackPeople(accountId, workspaceId));
          }}
        />
      ) : null}
    </div>
  );
}
