import type { SlackMembersFilter } from "@zeke/shared";
import { slackChannelsQueryMaxLength } from "@zeke/shared/slackChannelLimits";
import { slackPeopleQueryMaxLength } from "@zeke/shared/slackPeopleLimits";
import { useState } from "react";
import type { WorkspaceChannels } from "../lib/useChannels.ts";
import type { MembersPageController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackChannels } from "./slack-channels.tsx";
import { SlackApps } from "./slack-apps.tsx";
import { membersFilterWords, SlackMembers } from "./slack-people.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";
import { Toggle } from "./ui/toggle.tsx";

/** The connection's tabs. */
type ConnectionTab = "channels" | "members" | "apps";

/** A tab's count beside its name, read once by screen readers as "(29)". */
function TabCount({ count }: { count: number | null }) {
  if (count === null) {
    return null;
  }
  return (
    <>
      <span
        aria-hidden="true"
        className="text-detail font-normal text-muted-foreground tabular-nums"
      >
        {count}
      </span>
      <span className="sr-only"> ({count})</span>
    </>
  );
}

/**
 * The Members filter pills, the ones that need the person first: who is
 * not in Zeke yet, then who is, who is invited, and everyone.
 */
const membersFilterPills: ReadonlyArray<SlackMembersFilter> = [
  "notInZeke",
  "inZeke",
  "invited",
  "all",
];

/**
 * The Members tab's filter as pills, each with how many it holds once the
 * first page said (read once by screen readers as "(3)"); the chosen one
 * filled with the primary colour.
 */
function MembersFilterPills({
  value,
  counts,
  onChange,
}: {
  value: SlackMembersFilter;
  counts: Partial<Record<SlackMembersFilter, number>> | null;
  onChange: (next: SlackMembersFilter) => void;
}) {
  return (
    <div role="group" aria-label="Filter Slack members" className="flex flex-wrap gap-1.5">
      {membersFilterPills.map((choice) => {
        const count = counts?.[choice];
        return (
          <Toggle
            key={choice}
            pressed={value === choice}
            onPressedChange={() => onChange(choice)}
            className="h-7 rounded-full border border-input bg-quiet-button px-3 text-muted-foreground hover:bg-quiet-button hover:text-foreground data-pressed:border-control-border data-pressed:bg-sidebar-accent data-pressed:text-foreground data-pressed:hover:bg-sidebar-accent data-pressed:hover:text-foreground"
          >
            {membersFilterWords[choice]}
            {count === undefined ? null : (
              <>
                <span aria-hidden="true" className="font-normal tabular-nums opacity-80">
                  {count}
                </span>
                <span className="sr-only"> ({count})</span>
              </>
            )}
          </Toggle>
        );
      })}
    </div>
  );
}

/**
 * The connection's tabs, each with its count (Channels first, then
 * Members and Apps), and the active tab's search box at the end of their
 * row, each tab's search its own; on Members, its filter pills (Not in
 * Zeke, In Zeke, Invited, All, each with how many it holds once the first
 * page said) on a row of their own under the tabs, the search box beside
 * them, wrapping under them when the column is narrow. A server before
 * tabs has no Apps tab and no
 * filter here: Members shows its pages as they come, as 0.1.10 did. Only
 * the active tab is mounted, so the main process
 * holds only its rows. Settings keys it by the workspace, so another one
 * starts afresh.
 */
export function ConnectionTabs({
  view,
  slack,
  members,
  zekeChannels,
  canManage,
  canMatch,
  canInvite,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersPageController;
  /** The workspace's Zeke channels, whose history copies the rooms keep current. */
  zekeChannels: WorkspaceChannels | undefined;
  canManage: boolean;
  canMatch: boolean;
  /** Whether the person may make a member invite link (owners and admins). */
  canInvite: boolean;
}) {
  const [tab, setTab] = useState<ConnectionTab>("channels");
  const [channelsQuery, setChannelsQuery] = useState(view.channels?.query ?? "");
  const [membersQuery, setMembersQuery] = useState(
    view.people?.show.tab === "members" ? view.people.query : "",
  );
  const [appsQuery, setAppsQuery] = useState(
    view.people?.show.tab === "apps" ? view.people.query : "",
  );
  const [membersFilter, setMembersFilter] = useState<SlackMembersFilter>(
    view.people?.show.tab === "members" ? view.people.show.filter : "all",
  );
  const peopleSummary = view.connection?.people;
  // A server that lists by tab says how many each holds (`null` for a
  // guest, who has no tabs here); one before tabs says neither, and then
  // Members shows its pages as they come, with no filter, and no Apps tab.
  const byTabs = peopleSummary?.members !== undefined;
  // The counts of the Members tab's first page, while it is the one held:
  // the tab's own count follows them, so the two never disagree.
  const counts = view.people?.show.tab === "members" ? view.people.counts : null;
  const shownTab = tab === "apps" && !byTabs ? "members" : tab;
  return (
    <Tabs<ConnectionTab>
      value={shownTab}
      onValueChange={(value) => {
        if (value !== null) setTab(value);
      }}
    >
      {/* The tabs sit on the row's hairline, the active one's underline over it. */}
      <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2 border-b">
        <TabsList aria-label="Slack connection" className="-mb-px">
          <TabsTrigger value="channels">
            Channels
            <TabCount count={view.connection?.channels?.count ?? null} />
          </TabsTrigger>
          <TabsTrigger value="members">
            Members
            {/* A server before tabs counts everyone, whom Members then shows. */}
            <TabCount
              count={counts?.all ?? peopleSummary?.members ?? peopleSummary?.count ?? null}
            />
          </TabsTrigger>
          {byTabs ? (
            <TabsTrigger value="apps">
              Apps
              <TabCount count={peopleSummary?.apps ?? null} />
            </TabsTrigger>
          ) : null}
        </TabsList>
        {shownTab === "channels" ? (
          <SearchInput
            key="channels"
            label="Search channels"
            className="mb-2 w-[220px] shrink-0"
            value={channelsQuery}
            onValueChange={setChannelsQuery}
            maxLength={slackChannelsQueryMaxLength}
          />
        ) : shownTab === "members" ? (
          byTabs ? null : (
            <SearchInput
              key="members"
              label="Search members"
              className="mb-2 w-[220px] shrink-0"
              value={membersQuery}
              onValueChange={setMembersQuery}
              maxLength={slackPeopleQueryMaxLength}
            />
          )
        ) : (
          <SearchInput
            key="apps"
            label="Search apps"
            className="mb-2 w-[220px] shrink-0"
            value={appsQuery}
            onValueChange={setAppsQuery}
            maxLength={slackPeopleQueryMaxLength}
          />
        )}
      </div>
      {shownTab === "members" && byTabs ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-3">
          <MembersFilterPills value={membersFilter} counts={counts} onChange={setMembersFilter} />
          <SearchInput
            key="members"
            label="Search members"
            className="w-[220px] shrink-0"
            value={membersQuery}
            onValueChange={setMembersQuery}
            maxLength={slackPeopleQueryMaxLength}
          />
        </div>
      ) : null}
      {/* Each tab's content is drawn only while it is active: it tells the main process. */}
      <TabsContent value="channels">
        {shownTab === "channels" ? (
          <SlackChannels
            view={view}
            slack={slack}
            zekeChannels={zekeChannels}
            canManage={canManage}
            query={channelsQuery}
          />
        ) : null}
      </TabsContent>
      <TabsContent value="members">
        {shownTab === "members" ? (
          <SlackMembers
            view={view}
            slack={slack}
            members={members}
            canMatch={canMatch}
            // A server before tabs would make such a link for anyone: it
            // knows no person on it, so the link would not work once.
            canInvite={canInvite && byTabs}
            query={membersQuery}
            filter={byTabs ? membersFilter : "all"}
          />
        ) : null}
      </TabsContent>
      <TabsContent value="apps">
        {shownTab === "apps" ? <SlackApps view={view} slack={slack} query={appsQuery} /> : null}
      </TabsContent>
    </Tabs>
  );
}
