import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { ConnectedAgentEncoded } from "../../../connectedAgentsIpc.ts";
import {
  abilityWords,
  lastUsedWords,
  placesInShort,
  waitingWorkspaces,
} from "../../lib/connectedAgentWords.ts";
import type { ConnectedAgentsController } from "../../lib/useConnectedAgents.ts";
import { useShownRefresh } from "../../lib/useShownRefresh.ts";
import { Notice } from "../notice.tsx";
import { SettingsCard } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { AddAgentDialog } from "./add-agent-dialog.tsx";
import { ConnectedAgentMark } from "./connected-agent-mark.tsx";
import { ConnectedAgentPage } from "./connected-agent-page.tsx";
import { ConnectedAgentsHeading } from "./connected-agents-heading.tsx";
import { Echo } from "./echo.tsx";

export interface ConnectedAgentsSettingsProps {
  readonly controller: ConnectedAgentsController;
  /** The account's email, while more than one is signed in, to say whose agents these are. */
  readonly accountEmail: string | null;
  readonly titleId: string;
  readonly title: RefObject<HTMLHeadingElement | null>;
}

/**
 * Settings' Connected agents (boards 7, 7b and 7c): the person's agents,
 * one agent's own page in the list's place, and "Add an agent". Loaded with
 * the section, and keyed by the account.
 */
export default function ConnectedAgentsSettings(props: ConnectedAgentsSettingsProps) {
  const { controller, titleId, title } = props;
  const { list, error, reload, accountId } = controller;
  const [openId, setOpenId] = useState<string | undefined>(undefined);
  const [news, setNews] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const open = list?.agents.find((agent) => agent.id === openId);

  // The page of an agent and the list each take the other's place, and the focus with it.
  const shownId = open?.id;
  const previousId = useRef(shownId);
  useEffect(() => {
    const previous = previousId.current;
    previousId.current = shownId;
    if (shownId !== undefined) {
      title.current?.focus();
    } else if (previous !== undefined) {
      (rows.current.get(previous) ?? title.current)?.focus();
    }
  }, [shownId, title]);
  // Settings opened straight at this section: its title was not here yet to take the focus.
  useEffect(() => {
    if (document.activeElement === document.body) {
      title.current?.focus();
    }
  }, [title]);

  const onEnded = useCallback((message: string) => {
    setOpenId(undefined);
    setNews(message);
  }, []);

  if (open !== undefined && accountId !== undefined) {
    return (
      <ConnectedAgentPage
        key={open.id}
        agent={open}
        viewerId={accountId}
        controller={controller}
        titleId={titleId}
        title={title}
        onBack={() => {
          setOpenId(undefined);
          void reload();
        }}
        onEnded={onEnded}
      />
    );
  }
  const add = <Button onClick={() => setAdding(true)}>Add an agent</Button>;
  const isEmpty = list?.agents.length === 0;
  return (
    <div className="flex flex-col gap-7">
      <ConnectedAgentsHeading {...props}>
        {list === undefined || isEmpty ? null : add}
      </ConnectedAgentsHeading>
      <span
        role="status"
        className={news === null ? "sr-only" : "wrap-anywhere text-muted-foreground"}
      >
        {news}
      </span>
      <Notice text={error} />
      {list === undefined ? (
        error === null ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : (
          <div>
            <Button variant="outline" onClick={() => reload()}>
              Try again
            </Button>
          </div>
        )
      ) : (
        <>
          {isEmpty ? (
            <NoAgents reload={reload}>{add}</NoAgents>
          ) : (
            <AgentList
              agents={list.agents}
              reload={reload}
              rows={rows}
              onOpen={(id) => {
                setNews(null);
                setOpenId(id);
              }}
            />
          )}
          <AddAgentDialog open={adding} address={list.address} onOpenChange={setAdding} />
        </>
      )}
    </div>
  );
}

/** Asks again while it shows: the first agent is connected in its app and the browser. */
function NoAgents({ reload, children }: { reload: () => Promise<void>; children: ReactNode }) {
  useShownRefresh(reload);
  return (
    <div className="flex flex-col items-center gap-3 pt-14 text-center">
      <Echo className="h-45 w-60" />
      <div className="flex flex-col gap-1">
        <h2 className="font-display text-2xl font-bold">No agents connected yet.</h2>
        <p className="text-muted-foreground">
          Let Claude Code, Codex or ChatGPT read and write in Zeke as you.
        </p>
      </div>
      {children}
    </div>
  );
}

function AgentList({
  agents,
  reload,
  rows,
  onOpen,
}: {
  agents: ReadonlyArray<ConnectedAgentEncoded>;
  reload: () => Promise<void>;
  /** Each agent's row, to give it the focus back. */
  rows: RefObject<Map<string, HTMLButtonElement>>;
  onOpen: (agentId: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const refresh = useCallback(() => {
    setNow(Date.now());
    void reload();
  }, [reload]);
  useShownRefresh(refresh);
  return (
    <SettingsCard className="gap-0 py-0">
      <ul className="flex flex-col divide-y">
        {agents.map((agent) => (
          <li key={agent.id}>
            <button
              type="button"
              ref={(row) => {
                if (row === null) {
                  rows.current.delete(agent.id);
                } else {
                  rows.current.set(agent.id, row);
                }
              }}
              onClick={() => onOpen(agent.id)}
              className="group flex w-full items-center gap-3 rounded-sm py-4 text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ConnectedAgentMark agent={agent} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-medium">{agent.name}</span>
                  {agent.verified.kind === "known" ? null : (
                    <span className="shrink-0 text-xs text-muted-foreground">Not verified</span>
                  )}
                </span>
                <span className="truncate text-detail text-muted-foreground">
                  {[
                    abilityWords(agent),
                    ...waitingWorkspaces(agent)
                      .slice(0, 1)
                      .map((workspace) => `Allow it again in ${workspace.name}`),
                  ].join(" · ")}
                </span>
              </span>
              <span className="w-[150px] shrink-0 truncate text-detail text-muted-foreground max-[1100px]:hidden">
                {placesInShort(agent)}
              </span>
              <span className="w-[110px] shrink-0 text-detail text-muted-foreground">
                {lastUsedWords(agent.lastUsedAt, now)}
              </span>
              <ChevronRightIcon
                aria-hidden="true"
                className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground"
              />
            </button>
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}
