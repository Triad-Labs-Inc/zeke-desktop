import { ListTreeIcon, XIcon } from "lucide-react";
import {
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { changedSummaryOf, selectGitBackedChatId } from "../../lib/studioGitReview.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import {
  closeStudioThreadsPane,
  closeStudioWorkPane,
  makeRoomForStudioThread,
  openStudioThreadsPane,
  openStudioTree,
  selectShownDiffChatId,
  useStudioThreadsPaneShows,
} from "../../lib/studioThreadsPane.ts";
import { canStopStudioThread } from "../../lib/studioThreadStop.ts";
import { studioThreadTitle } from "../../lib/studioProjects.ts";
import { studioThreadLine } from "../../lib/studioThreadTree.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs.tsx";
import {
  type StudioChangesPlace,
  StudioChangesView,
  StudioDiffCounts,
} from "./studio-diff-pane.tsx";
import { StudioExpandToggle, StudioFocusBanner } from "./studio-focus-controls.tsx";
import type { StudioPreviewFocus } from "./studio-preview-pane.tsx";
import { isStudioPageCompact, StudioSidePane } from "./studio-side-pane.tsx";
import { StudioStopButton } from "./studio-stop-button.tsx";
import { studioLineToneClass } from "./studio-thread-row.tsx";
import { StudioThreadTree, type StudioTreePlace } from "./studio-thread-tree.tsx";

/** How many threads of the open thread's tree are at work, itself included; 0 without a tree. */
const useTreeRunningCount = (): number =>
  useStudioStore((s) => {
    const main = openStudioTree(s);
    return main === null ? 0 : main.inside.running + (main.state === "running" ? 1 : 0);
  });

/**
 * `Threads 3` in the header of a thread whose tree has others: opens and
 * closes the Threads pane, and counts what is at work. A narrow header keeps
 * an icon in place of the word.
 */
export const StudioThreadsButton = memo(function StudioThreadsButton() {
  const hasTree = useStudioStore((s) => openStudioTree(s) !== null);
  const running = useTreeRunningCount();
  const isOpen = useStudioThreadsPaneShows();
  if (!hasTree) {
    return null;
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-studio-threads-button=""
      aria-pressed={isOpen}
      aria-label={running === 0 ? "Threads" : `Threads, ${running} working`}
      title="Threads"
      onClick={isOpen ? closeStudioThreadsPane : openStudioThreadsPane}
      className={cn("border border-transparent", isOpen && "border-input bg-sidebar-accent")}
    >
      <ListTreeIcon
        aria-hidden="true"
        className="text-muted-foreground @[560px]/page-header:hidden"
      />
      <span className="hidden @[560px]/page-header:inline">Threads</span>
      {running === 0 ? null : <span className="text-working tabular-nums">{running}</span>}
    </Button>
  );
});

/** "3 working", or first what the tree needs from the person. */
function TreeState() {
  const main = useStudioStore(openStudioTree);
  const line = main === null ? null : studioThreadLine(main, "main");
  return line === null ? null : (
    <p className="flex min-w-0 truncate text-detail text-muted-foreground">
      <span className={studioLineToneClass[line.tone]}>{line.words}</span>
      {line.more === null ? null : (
        <span className={cn("truncate", studioLineToneClass[line.more.tone])}>
          <span className="whitespace-pre text-muted-foreground"> · </span>
          {line.more.words}
        </span>
      )}
    </p>
  );
}

const tabClass = cn(
  "gap-2 rounded-md border-0 px-3 text-detail",
  "hover:bg-accent data-selected:bg-sidebar-accent data-selected:font-medium",
);

/** What is beside a coding thread whose tree has others: its changes, or the tree. */
function WorkTabs() {
  const summary = useStudioStore((s) => changedSummaryOf(s, selectGitBackedChatId(s)));
  const running = useTreeRunningCount();
  return (
    <TabsList aria-label="Beside this thread" className="-ml-1.5 gap-1.5">
      <TabsTrigger value="changes" className={tabClass}>
        Changes
        {summary === null ? null : (
          <StudioDiffCounts
            additions={summary.totalAdditions}
            deletions={summary.totalDeletions}
            className="gap-2 text-xs font-normal"
          />
        )}
      </TabsTrigger>
      <TabsTrigger value="threads" className={tabClass}>
        Threads
        {running === 0 ? null : (
          <span className="text-working tabular-nums">
            {running}
            <span className="sr-only"> working</span>
          </span>
        )}
      </TabsTrigger>
    </TabsList>
  );
}

/** The tree's own tab stop, the open thread: pressed again, it stays open. */
const openRowOf = (button: HTMLElement) =>
  button
    .closest("[data-studio-work-pane]")
    ?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]');

/** Stops every thread of the open thread's tree, while any has work to stop. */
function StopAll() {
  const main = useStudioStore(openStudioTree);
  if (main === null || !canStopStudioThread(main)) return null;
  const { chat } = main.summary;
  return (
    <StudioStopButton
      size="sm"
      chatId={chat.chatId}
      isForAll
      next={openRowOf}
      aria-label={`Stop all threads in ${studioThreadTitle(chat)}`}
      className="text-muted-foreground"
    >
      Stop all
    </StudioStopButton>
  );
}

/** Too narrow for both, the pane closes when another thread opens (`makeRoomForStudioThread`). */
const useRoomForThread = (pageRef: RefObject<HTMLElement | null>): void => {
  const openChatId = useStudioStore((s) => s.selectedChatId);
  useLayoutEffect(() => {
    const page = pageRef.current;
    if (page === null) return undefined;
    const check = () => {
      // Hidden under Settings it measures 0: it asks again once it is back.
      if (page.clientWidth > 0) {
        makeRoomForStudioThread(openChatId, isStudioPageCompact(page.clientWidth));
      }
    };
    check();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(check);
    observer.observe(page);
    return () => observer.disconnect();
  }, [openChatId, pageRef]);
};

/**
 * The pane beside a thread for its changes and for its tree of threads: one
 * frame, so its width, the focus and the tree's scroll stay while the person
 * goes from one to the other, or to another thread of the tree. A coding
 * thread in a tree has both, as tabs.
 */
export const StudioWorkPane = memo(function StudioWorkPane({
  focus,
  pageRef,
}: {
  readonly focus?: StudioPreviewFocus | undefined;
  /** What the thread and the pane share the width of. */
  readonly pageRef: RefObject<HTMLElement | null>;
}) {
  const diffChatId = useStudioStore(selectShownDiffChatId);
  const showsThreads = useStudioThreadsPaneShows();
  const hasTabs = useStudioStore(
    (s) => selectGitBackedChatId(s) !== null && openStudioTree(s) !== null,
  );
  const gitChatId = useStudioStore(selectGitBackedChatId);
  const actions = useStudioStore((s) => s.actions);
  const showsDiff = diffChatId !== null;
  const isOpen = showsDiff || showsThreads;
  useRoomForThread(pageRef);
  const treePlaceRef = useRef<StudioTreePlace | null>(null);
  const [changesPlace, setChangesPlace] = useState<StudioChangesPlace | null>(null);
  // Both are kept from tab to tab; opened anew, the tree starts at the open thread, and the
  // changes at the first file.
  useEffect(() => {
    if (!isOpen) treePlaceRef.current = null;
  }, [isOpen]);
  if (!isOpen) {
    if (changesPlace !== null) setChangesPlace(null);
    return null;
  }

  const expandToggle =
    showsDiff && focus !== undefined ? (
      <StudioExpandToggle expanded={focus.expanded} onToggle={focus.onToggleExpand} />
    ) : null;
  const header = (name: ReactNode, closeLabel: string) => (
    <div className="flex h-12 shrink-0 items-center gap-2.5 border-b border-pane-border pr-3 pl-5.5">
      {name}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {showsDiff ? null : <StopAll />}
        {expandToggle}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={closeLabel}
          onClick={closeStudioWorkPane}
          className="text-muted-foreground"
        >
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </div>
  );

  return (
    <StudioSidePane
      label={showsDiff ? "Changed files" : "Threads"}
      // With tabs, one width for both: else the tabs move away from under the pointer.
      {...(showsDiff && !hasTabs ? { defaultWidthRatio: 0.55 } : { defaultWidthPx: 420 })}
      expanded={showsDiff && focus?.expanded === true}
      onToggleExpand={showsDiff ? focus?.onToggleExpand : undefined}
      onClose={closeStudioWorkPane}
      focusBanner={
        focus !== undefined ? (
          <StudioFocusBanner
            backLabel={focus.backLabel}
            onBack={focus.onToggleExpand}
            onAskStudio={focus.onAskStudio}
          />
        ) : undefined
      }
    >
      <Tabs<"changes" | "threads">
        value={showsDiff ? "changes" : "threads"}
        onValueChange={(next) => {
          if (next === "threads") {
            openStudioThreadsPane();
          } else if (next === "changes" && gitChatId !== null) {
            actions.openDiffPane(gitChatId);
          }
        }}
        data-studio-work-pane=""
        className="min-h-0 flex-1 gap-0"
      >
        {hasTabs
          ? header(<WorkTabs />, showsDiff ? "Close changed files" : "Close threads")
          : showsDiff
            ? null
            : header(
                <>
                  <h2 className="shrink-0 text-heading font-semibold text-foreground">Threads</h2>
                  <TreeState />
                </>,
                "Close threads",
              )}
        <div
          key={showsDiff ? "changes" : "threads"}
          {...(hasTabs
            ? { role: "tabpanel", "aria-label": showsDiff ? "Changes" : "Threads" }
            : {})}
          className="flex min-h-0 flex-1 flex-col"
        >
          {diffChatId === null ? (
            <StudioThreadTree placeRef={treePlaceRef} />
          ) : (
            <StudioChangesView
              chatId={diffChatId}
              place={changesPlace}
              onPlace={setChangesPlace}
              // In tabs, the bar above has its name and these buttons.
              hasOwnBar={!hasTabs}
              expandToggle={expandToggle}
              onClose={closeStudioWorkPane}
            />
          )}
        </div>
      </Tabs>
    </StudioSidePane>
  );
});
