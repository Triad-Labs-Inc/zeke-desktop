import { slackPeopleQueryMaxLength } from "@zeke/shared/slackPeopleLimits";
import { useState } from "react";
import type { MembersController } from "../lib/useMembers.ts";
import type { SlackController, SlackWorkspace } from "../lib/useSlack.ts";
import { SlackPeople } from "./slack-people.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs.tsx";

/** The connection's tabs. */
type ConnectionTab = "people";

/**
 * The connection's tabs, each with its count, and the active tab's search
 * box at the end of their row. Only People exists so far; Channels goes
 * first in the list once it does, with its own search in the same place.
 * Settings keys it by the workspace, so another one starts afresh.
 */
export function ConnectionTabs({
  view,
  slack,
  members,
  canMatch,
}: {
  view: SlackWorkspace;
  slack: SlackController;
  members: MembersController;
  canMatch: boolean;
}) {
  const [tab, setTab] = useState<ConnectionTab>("people");
  const [peopleQuery, setPeopleQuery] = useState(view.people?.query ?? "");
  const count = view.connection?.people?.count ?? null;
  return (
    <Tabs<ConnectionTab>
      value={tab}
      onValueChange={(value) => {
        if (value !== null) setTab(value);
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <TabsList aria-label="Slack connection">
          <TabsTrigger value="people">
            People
            {count === null ? null : (
              <>
                <span
                  aria-hidden="true"
                  className="text-[13px]/[18px] font-normal text-muted-foreground"
                >
                  {count}
                </span>
                <span className="sr-only"> ({count})</span>
              </>
            )}
          </TabsTrigger>
        </TabsList>
        {tab === "people" ? (
          <SearchInput
            label="Search people"
            className="w-[220px] shrink-0"
            value={peopleQuery}
            onValueChange={setPeopleQuery}
            maxLength={slackPeopleQueryMaxLength}
          />
        ) : null}
      </div>
      <TabsContent value="people">
        <SlackPeople
          view={view}
          slack={slack}
          members={members}
          canMatch={canMatch}
          query={peopleQuery}
        />
      </TabsContent>
    </Tabs>
  );
}
