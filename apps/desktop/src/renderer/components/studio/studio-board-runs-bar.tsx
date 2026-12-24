import type {
  StudioBoardAgent,
  StudioBoardRuns,
  StudioWorkingBoardRun,
} from "../../lib/useStudioBoardRuns.ts";
import { Button } from "../ui/button.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";

/**
 * Who works on the board, with Stop all, and what each agent that finished
 * did there, to keep or take back. It lies over the canvas: one that pushed
 * it down would move the board under whatever the person is drawing just
 * then.
 */
export function StudioBoardRunsBar({
  runs,
  chatBeside,
  onShowChat,
  onOpenFile,
}: {
  readonly runs: StudioBoardRuns;
  /** The chat that shows beside the board, if any: a run there needs no way to it. */
  readonly chatBeside: string | null;
  readonly onShowChat: (chatId: string) => void;
  readonly onOpenFile: (fileId: string, name: string) => void;
}) {
  const { working, ended, isSettling, notice, dismissNotice, settle, keepAll, stopAll } = runs;
  if (working.length === 0 && ended.length === 0 && notice === null) return null;
  const showChat = ({ chatId, name }: StudioBoardAgent) =>
    chatId === chatBeside ? null : (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={`Show ${name}’s chat`}
        onClick={() => onShowChat(chatId)}
      >
        Show chat
      </Button>
    );
  return (
    <section
      aria-label="Agents on this board"
      data-testid="studio-board-runs"
      className="absolute inset-x-3 top-3 z-10 mx-auto flex max-h-[45%] max-w-[640px] flex-col overflow-y-auto rounded-xl border border-border bg-popover py-1 text-[13px]/5 text-foreground shadow-xs"
    >
      {working.length === 0 ? null : (
        <div className="flex min-h-11 items-center gap-2.5 pr-2 pl-3">
          <span className="flex shrink-0 -space-x-1" aria-hidden="true">
            {working.slice(0, 5).map((agent) => (
              <Face key={agent.runId} agent={agent} isFaded={agent.isWaiting} />
            ))}
          </span>
          <p role="status" className="min-w-0 flex-1 font-medium wrap-anywhere">
            {workingWords(working)}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isSettling}
            onClick={stopAll}
          >
            {working.length === 1 ? "Stop" : "Stop all"}
          </Button>
        </div>
      )}
      {working
        .filter(({ needsPermission }) => needsPermission)
        .map((agent) => (
          <div key={agent.runId} className="flex min-h-9 items-center gap-1.5 pr-2 pl-3.5">
            <p role="status" className="min-w-0 flex-1 wrap-anywhere">
              {agent.name} needs your permission in {agent.chatId === chatBeside ? "the" : "its"}{" "}
              chat to go on.
            </p>
            {showChat(agent)}
          </div>
        ))}
      {ended.map((agent) => {
        const { runId, name, task, sentence, hasChanges, made } = agent;
        const [file] = made;
        const which = task === null ? name : `${name}, ${task}`;
        return (
          <div
            key={runId}
            role="group"
            aria-label={which}
            className="flex min-h-9 flex-wrap items-center justify-end gap-x-1.5 pr-2 pl-3"
          >
            <span className="flex min-w-[220px] flex-1 items-start gap-2.5 py-1.5">
              <Face agent={agent} />
              <span className="flex min-w-0 flex-col">
                <p role="status" className="wrap-anywhere">
                  {sentence}
                </p>
                {task === null ? null : (
                  <span className="truncate text-[12px]/4 text-muted-foreground">{task}</span>
                )}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {file === undefined ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenFile(file.fileId, file.name)}
                >
                  Open
                </Button>
              )}
              {showChat(agent)}
              {hasChanges ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isSettling}
                  onClick={() => settle(runId, "discard")}
                >
                  Discard
                </Button>
              ) : null}
              <Button
                type="button"
                variant={hasChanges ? "secondary" : "ghost"}
                size="sm"
                disabled={isSettling}
                onClick={() => settle(runId, "keep")}
              >
                {hasChanges ? "Keep" : "Dismiss"}
              </Button>
            </span>
          </div>
        );
      })}
      {ended.filter(({ hasChanges }) => hasChanges).length > 1 ? (
        <div className="flex min-h-10 items-center justify-end border-t border-border pr-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isSettling}
            onClick={keepAll}
          >
            Keep all
          </Button>
        </div>
      ) : null}
      {notice === null ? null : (
        <div className="flex min-h-9 items-center gap-1.5 pr-2 pl-3.5">
          <p role="status" className="min-w-0 flex-1 text-muted-foreground">
            {notice}
          </p>
          <Button type="button" variant="ghost" size="sm" onClick={dismissNotice}>
            Dismiss
          </Button>
        </div>
      )}
    </section>
  );
}

/** "3 agents are working for you", "Claude Code is working for you · 1 waiting". */
const workingWords = (working: ReadonlyArray<StudioWorkingBoardRun>): string => {
  const waiting = working.filter(({ isWaiting }) => isWaiting).length;
  const busy = working.length - waiting;
  const said = (count: number, one: string, many: string) => {
    const [only] = working.filter(({ isWaiting }) => isWaiting === (busy === 0));
    return count === 1 ? `${only?.name ?? "An agent"} is ${one}` : `${count} agents are ${many}`;
  };
  if (busy === 0) return said(waiting, "waiting to start", "waiting to start");
  const now = said(busy, "working for you", "working for you");
  return waiting === 0 ? now : `${now} · ${waiting} waiting`;
};

function Face({
  agent: { color, provider },
  isFaded = false,
}: {
  readonly agent: StudioBoardAgent;
  readonly isFaded?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor: color }}
      className={`flex size-6 shrink-0 items-center justify-center rounded-full text-white ring-2 ring-popover ${isFaded ? "opacity-50" : ""}`}
    >
      <StudioProviderIcon provider={provider} className="size-3.5" />
    </span>
  );
}
