import { connectionToolGroups, listedAppRules } from "@zeke/shared/connectionRules";
import { ExternalLinkIcon, EyeIcon, LockIcon } from "lucide-react";
import { type RefObject, useId, useState } from "react";
import type { DirectoryApp, DirectoryTool } from "../../../connectionDirectory/directoryApp.ts";
import type { ConnectionSummary } from "../../../connectionsIpc.ts";
import {
  connectedWord,
  groupTitles,
  startingRuleWords,
  toolCountWords,
} from "../../lib/connectionWords.ts";
import { Button } from "../ui/button.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import {
  BackToConnections,
  ConnectionGroup,
  FactRow,
  RowsCard,
  UnfoldingWords,
} from "./connection-parts.tsx";

/** One listed app before it is connected (board 3): what agents could do, and what to know first. */
export function AppDetails({
  app,
  connection,
  titleId,
  title,
  onConnect,
  onBack,
}: {
  app: DirectoryApp;
  connection: ConnectionSummary | undefined;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  onConnect: (opener: HTMLElement) => void;
  onBack: () => void;
}) {
  const { name } = app;
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <BackToConnections onBack={onBack} />
        <div className="flex items-center gap-3.5">
          <ConnectionMark appId={app.appId} size="page" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h1
              ref={title}
              id={titleId}
              tabIndex={-1}
              className="truncate font-display text-2xl font-bold outline-hidden"
            >
              {name}
            </h1>
            <p className="text-detail leading-5 text-muted-foreground">
              Made by {app.maker}
              {app.state.kind === "ready"
                ? ` · checked by Zeke in ${app.state.checkedIn}`
                : " · not checked by Zeke yet"}
            </p>
          </div>
          {connection === undefined ? (
            <Button onClick={(event) => onConnect(event.currentTarget)}>Connect</Button>
          ) : (
            <span className="text-detail text-muted-foreground">{connectedWord(connection)}</span>
          )}
        </div>
      </div>
      <p className="max-w-[620px] text-reading">{app.about}</p>

      <ConnectionGroup title="What agents can do">
        <RowsCard>
          {app.tools.length > 0 ? null : (
            <FactRow
              icon={EyeIcon}
              title="Zeke doesn’t know its tools yet"
              detail="Once it’s connected, each one stays blocked until you look at it."
            />
          )}
          {connectionToolGroups.map((group) => {
            const tools = app.tools.filter((tool) => tool.group === group);
            return tools.length === 0 ? null : (
              <ToolGroup
                key={group}
                title={groupTitles[group]}
                topics={app.topics[group]}
                tools={tools}
                word={startingRuleWords[listedAppRules.groups[group]]}
                startsOpen={group === "write"}
              />
            );
          })}
        </RowsCard>
        <p className="text-detail leading-5 text-muted-foreground">
          You can change this when you connect, and at any time after.
        </p>
      </ConnectionGroup>

      <ConnectionGroup title="Good to know">
        <RowsCard>
          <FactRow
            icon={LockIcon}
            title="Your sign-in stays on this computer"
            detail={`Agents ask Zeke to do things in ${name}. They never get the sign-in itself.`}
          />
          <FactRow
            icon={ExternalLinkIcon}
            title="What agents read goes to their AI"
            detail={`${app.thing} that Claude Code reads is sent to Claude, like a file it opens.`}
          />
        </RowsCard>
      </ConnectionGroup>

      <ConnectionGroup title="Try asking">
        {app.tryAsking.map((words) => (
          <p key={words} className="text-reading text-muted-foreground">
            {words}
          </p>
        ))}
      </ConnectionGroup>
      {app.trademark === undefined ? null : (
        <p className="text-detail leading-5 text-muted-foreground">{app.trademark}</p>
      )}
    </div>
  );
}

function ToolGroup({
  title,
  topics,
  tools,
  word,
  startsOpen,
}: {
  title: string;
  topics: string | undefined;
  tools: ReadonlyArray<DirectoryTool>;
  word: string;
  startsOpen: boolean;
}) {
  const [isOpen, setOpen] = useState(startsOpen);
  const listId = useId();
  const count = toolCountWords(tools.length);
  return (
    <div>
      <div className="flex items-center gap-3 py-3.5">
        <UnfoldingWords
          isOpen={isOpen}
          controls={listId}
          onToggle={() => setOpen(!isOpen)}
          title={title}
          detail={topics === undefined ? count : `${count}: ${topics}`}
        />
        <span className="shrink-0 text-detail text-muted-foreground">{word}</span>
      </div>
      {isOpen ? (
        <ul id={listId} className="grid grid-cols-2 gap-x-4 gap-y-2 pb-4 pl-7">
          {tools.map((tool) => (
            <li key={tool.name} className="wrap-anywhere text-sm">
              {tool.title}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
