import { slackChannelsQueryMaxLength } from "@zeke/shared/slackChannelLimits";
import { slackPeopleQueryMaxLength } from "@zeke/shared/slackPeopleLimits";
import { useState } from "react";
import type { WorkspaceChannels } from "../lib/useChannels.ts";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackChannels } from "./slack-channels.tsx";
import { SlackPeople } from "./slack-people.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

/** The connection's tabs. */
type ConnectionTab = "channels" | "people";

/** A tab's count beside its name, read once by screen readers as "(29)". */
function TabCount({ count }: { count: number | null }) {
  if (count === null) {
    return null;
  }
  return (
    <>
      <span aria-hidden="true" className="text-[13px]/[18px] font-normal text-muted-foreground">
        {count}
      </span>
      <span className="sr-only"> ({count})</span>
    </>
  );
}

/**
 * The connection's tabs, each with its count (Channels first, then
 * People), and the active tab's search box at the end of their row. Only
 * the active tab is mounted, so the main process holds only its rows.
 * Settings keys it by the workspace, so another one starts afresh.
 */
export function ConnectionTabs({
  view,
  slack,
  members,
  zekeChannels,
  canManage,
  canMatch,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  /** The workspace's Zeke channels, whose history copies the rooms keep current. */
  zekeChannels: WorkspaceChannels | undefined;
  canManage: boolean;
  canMatch: boolean;
}) {
  const [tab, setTab] = useState<ConnectionTab>("channels");
  const [channelsQuery, setChannelsQuery] = useState(view.channels?.query ?? "");
  const [peopleQuery, setPeopleQuery] = useState(view.people?.query ?? "");
  return (
    <Tabs<ConnectionTab>
      value={tab}
      onValueChange={(value) => {
        if (value !== null) setTab(value);
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <TabsList aria-label="Slack connection">
          <TabsTrigger value="channels">
            Channels
            <TabCount count={view.connection?.channels?.count ?? null} />
          </TabsTrigger>
          <TabsTrigger value="people">
            People
            <TabCount count={view.connection?.people?.count ?? null} />
          </TabsTrigger>
        </TabsList>
        {tab === "channels" ? (
          <SearchInput
            key="channels"
            label="Search channels"
            className="w-[220px] shrink-0"
            value={channelsQuery}
            onValueChange={setChannelsQuery}
            maxLength={slackChannelsQueryMaxLength}
          />
        ) : (
          <SearchInput
            key="people"
            label="Search people"
            className="w-[220px] shrink-0"
            value={peopleQuery}
            onValueChange={setPeopleQuery}
            maxLength={slackPeopleQueryMaxLength}
          />
        )}
      </div>
      {/* Each tab's content is drawn only while it is active: it tells the main process. */}
      <TabsContent value="channels">
        {tab === "channels" ? (
          <SlackChannels
            view={view}
            slack={slack}
            zekeChannels={zekeChannels}
            canManage={canManage}
            query={channelsQuery}
          />
        ) : null}
      </TabsContent>
      <TabsContent value="people">
        {tab === "people" ? (
          <SlackPeople
            view={view}
            slack={slack}
            members={members}
            canMatch={canMatch}
            query={peopleQuery}
          />
        ) : null}
      </TabsContent>
    </Tabs>
  );
}
