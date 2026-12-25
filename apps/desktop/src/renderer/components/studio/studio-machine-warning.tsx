import type { StudioScope } from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { Loader2Icon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { StudioAnswer } from "../../../studioIpc.ts";
import type {
  StudioMachineUseRequest,
  StudioMachineWarning as Warning,
  StudioThreadUse,
} from "../../../studioMachineLoadIpc.ts";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { studioNavRowClass } from "./studio-sidebar-parts.tsx";

const warningWords = ({ memoryLow, diskFreeBytes }: Warning): string =>
  diskFreeBytes === null
    ? "Your Mac is low on memory"
    : memoryLow
      ? "Low on memory and disk space"
      : `Only ${formatFileSize(diskFreeBytes)} of disk space left`;

/** The last warning read out, so opening Studio again doesn't repeat it. */
let lastReadOut = 0;
/** Long enough to be read out; then the words go, so nobody finds them later and out of date. */
const readOutMillis = 5_000;

/** The warning as main has it now, and what a screen reader should say of it, once. */
const useWarning = () => {
  const [warning, setWarning] = useState<Warning | null>(null);
  const [readOut, setReadOut] = useState("");
  useEffect(() => {
    let current = true;
    let told = false;
    let clearing: number | undefined;
    const take = (next: Warning | null) => {
      told = true;
      setWarning(next);
      if (next !== null && next.appearance !== lastReadOut) {
        lastReadOut = next.appearance;
        setReadOut(warningWords(next));
        window.clearTimeout(clearing);
        clearing = window.setTimeout(() => setReadOut(""), readOutMillis);
      }
    };
    const stop = window.zeke.onStudioMachineWarningChanged(take);
    void window.zeke.getStudioMachineWarning().then(
      // A change that arrived meanwhile is newer than this answer.
      (first) => (current && !told ? take(first) : undefined),
      () => undefined,
    );
    return () => {
      current = false;
      stop();
      window.clearTimeout(clearing);
    };
  }, []);
  return { warning, readOut };
};

const listTitles = {
  memory: "Running threads by memory",
  disk: "Threads by worktree size",
} as const;

const sizeWords = ({ bytes, shared }: StudioThreadUse): string =>
  bytes === null ? "Not measured" : `${formatFileSize(bytes)}${shared ? " shared" : ""}`;

/** What takes the most of one resource, measured when this opens. */
function ThreadsByUse({
  resource,
  scope: { accountId, workspaceId },
  onOpenThread,
}: {
  readonly resource: StudioMachineUseRequest["resource"];
  readonly scope: StudioScope;
  readonly onOpenThread: (chatId: string) => void;
}) {
  const [answer, setAnswer] = useState<StudioAnswer<ReadonlyArray<StudioThreadUse>> | "failed">();
  useEffect(() => {
    let current = true;
    const expectedScope = { accountId, workspaceId };
    void window.zeke
      .getStudioMachineUse({ resource, expectedScope })
      .catch(() => "failed" as const)
      .then((next) => (current ? setAnswer(next) : undefined));
    return () => {
      current = false;
    };
  }, [resource, accountId, workspaceId]);

  const title = listTitles[resource];
  const threads = answer === undefined || answer === "failed" || !answer.ok ? [] : answer.data;
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">{title}</h3>
      {threads.length === 0 ? (
        <p className="flex items-center gap-2 px-2 py-1 text-detail text-muted-foreground">
          {answer === undefined ? (
            <>
              <Loader2Icon aria-hidden="true" className="size-3.5 animate-spin" />
              Measuring…
            </>
          ) : answer === "failed" || !answer.ok ? (
            "Couldn't measure this right now."
          ) : (
            "None in this workspace."
          )}
        </p>
      ) : (
        <ul className="flex flex-col">
          {threads.map((thread) => {
            const name = studioThreadTitle(thread);
            const size = sizeWords(thread);
            return (
              <li key={thread.chatId}>
                <button
                  type="button"
                  title={name}
                  aria-label={`${name}, ${size}`}
                  onClick={() => onOpenThread(thread.chatId)}
                  className="flex h-8 w-full min-w-0 items-center gap-3 rounded-sm px-2 text-left text-sm hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                >
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {size}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * One quiet line that says this Mac is seriously low on memory or disk, and
 * opens what in Studio takes the most. It only tells: the person decides.
 */
export function StudioMachineWarning({
  onOpenThread,
}: {
  readonly onOpenThread: (chatId: string) => void;
}) {
  const { warning, readOut } = useWarning();
  const scope = useStudioStore((s) => s.scope);
  const rootRef = useRef<HTMLDivElement>(null);
  // The warning the open list is about: it stays until closed, even once the warning clears.
  const [opened, setOpened] = useState<Warning | null>(null);
  const shown = opened ?? warning;
  const words = shown === null ? "" : warningWords(shown);
  const resources = [
    ...(shown?.memoryLow === true ? (["memory"] as const) : []),
    ...(shown === null || shown.diskFreeBytes === null ? [] : (["disk"] as const)),
  ];

  return (
    <div ref={rootRef}>
      <p role="status" className="sr-only">
        {readOut}
      </p>
      {shown === null || scope === null ? null : (
        <div className="flex items-center gap-1">
          <Popover open={opened !== null} onOpenChange={(open) => setOpened(open ? shown : null)}>
            <PopoverTrigger
              title={words}
              className={cn(
                studioNavRowClass,
                "w-auto flex-1 px-2.5 text-detail text-muted-foreground hover:text-sidebar-foreground",
              )}
            >
              <TriangleAlertIcon aria-hidden="true" />
              <span className="min-w-0 truncate">{words}</span>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              aria-label={words}
              className="flex max-h-[min(30rem,60vh)] w-80 flex-col gap-3 overflow-y-auto px-2 py-3"
            >
              {resources.map((resource) => (
                <ThreadsByUse
                  // Another workspace's list starts afresh, never from this one's threads.
                  key={`${resource} ${scope.accountId} ${scope.workspaceId}`}
                  resource={resource}
                  scope={scope}
                  onOpenThread={(chatId) => {
                    setOpened(null);
                    onOpenThread(chatId);
                  }}
                />
              ))}
            </PopoverContent>
          </Popover>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Dismiss: ${words}`}
            title="Dismiss"
            className="text-muted-foreground"
            onClick={() => {
              setOpened(null);
              void window.zeke.dismissStudioMachineWarning(shown.appearance);
              // This button goes with the line, so the focus moves on to what is below it.
              const below = rootRef.current?.nextElementSibling;
              if (below instanceof HTMLElement) {
                below.focus();
              }
            }}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  );
}
