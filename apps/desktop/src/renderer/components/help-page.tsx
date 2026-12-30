import { useEffect, useId, useRef } from "react";
import { type HelpTopicId, helpTopicOf, helpTopics, searchHelpTopics } from "../lib/helpTopics.ts";
import type { HelpController } from "../lib/useWindowOverlay.ts";
import { HelpArticle, HelpOverview, HelpSearchResults, HelpSupportCard } from "./help-views.tsx";

/**
 * The main column while the Help Center is open:
 * - Overview ("All topics") with 1-click common tasks, suggested search chips,
 *   and a 2-column scannable topic directory with direct section jump links.
 * - Individual guides with an "On this page" jump bar, crisp UI-path badges,
 *   inline highlighted keys/actions, and macOS shortcut tables.
 * - Live section-level search with highlighted matches and direct section jumps.
 */
export function HelpPage({
  help,
  buildLabel,
  onEmailSupport,
}: {
  help: HelpController;
  buildLabel: string | null;
  /** Opens a prefilled support email in the system mail app via main-process IPC. */
  onEmailSupport: (topicTitle?: string) => Promise<boolean>;
}) {
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const trimmedQuery = help.searchQuery.trim();
  const searching = trimmedQuery !== "";

  const viewKey = searching
    ? `search:${trimmedQuery}`
    : `${help.topic}:${help.sectionId ?? ""}:${help.jumpToken}`;
  const lastView = useRef<string | null>(null);

  useEffect(() => {
    const firstMount = lastView.current === null;
    if (lastView.current === viewKey) {
      return;
    }
    lastView.current = viewKey;

    let scrolledToSection = false;
    if (!searching && help.sectionId !== undefined) {
      const target = document.getElementById(`help-sec-${help.sectionId}`);
      if (target !== null && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ block: "start" });
        scrolledToSection = true;
      }
    }
    if (!scrolledToSection && scrollRef.current !== null) {
      scrollRef.current.scrollTop = 0;
    }

    // Focus the heading on initial mount (matching SettingsPage), and restore
    // focus after in-page navigations whose trigger unmounted (dropping focus
    // to <body>) without stealing focus from sidebar search or arrow nav.
    const focusDropped =
      document.activeElement === null || document.activeElement === document.body;
    if (firstMount || focusDropped) {
      if (!firstMount && !searching && help.sectionId !== undefined) {
        const heading = document.getElementById(`help-sec-title-${help.sectionId}`);
        if (heading !== null) {
          heading.focus();
          return;
        }
      }
      titleRef.current?.focus();
    }
  }, [viewKey, searching, help.sectionId]);

  const jumpTo = (topicId: HelpTopicId, sectionId?: string) => {
    help.open(topicId, sectionId);
  };

  const activeTopic = !searching && help.topic !== "overview" ? helpTopicOf(help.topic) : undefined;
  const activeTopicIndex =
    activeTopic === undefined ? -1 : helpTopics.findIndex((item) => item.id === activeTopic.id);
  const previousTopic = activeTopicIndex > 0 ? helpTopics[activeTopicIndex - 1] : undefined;
  const nextTopic =
    activeTopicIndex >= 0 && activeTopicIndex < helpTopics.length - 1
      ? helpTopics[activeTopicIndex + 1]
      : undefined;

  const containerClass = searching
    ? "flex w-full max-w-[720px] flex-col gap-7"
    : activeTopic === undefined
      ? "flex w-full max-w-[740px] flex-col gap-9"
      : "flex w-full max-w-[700px] flex-col gap-8";

  const Container = activeTopic === undefined ? "div" : "article";

  const content = searching ? (
    <HelpSearchResults
      titleId={titleId}
      titleRef={titleRef}
      query={trimmedQuery}
      matches={searchHelpTopics(trimmedQuery)}
      onJumpTo={jumpTo}
      onClearSearch={() => help.setSearchQuery("")}
      onEmailSupport={() => onEmailSupport()}
    />
  ) : activeTopic === undefined ? (
    <HelpOverview
      titleId={titleId}
      titleRef={titleRef}
      onSelectQuery={help.setSearchQuery}
      onJumpTo={jumpTo}
    />
  ) : (
    <HelpArticle
      titleId={titleId}
      titleRef={titleRef}
      topic={activeTopic}
      previousTopic={previousTopic}
      nextTopic={nextTopic}
      onSelectOverview={() => help.open("overview")}
      onSelectTopic={(id) => help.open(id)}
      onJumpToSection={(sectionId) => help.open(activeTopic.id, sectionId)}
    />
  );

  return (
    <main aria-labelledby={titleId} className="flex min-w-0 flex-1 flex-col bg-background">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-14 pt-10 pb-16">
        <Container className={containerClass}>
          {content}
          <HelpSupportCard
            buildLabel={buildLabel}
            resetKey={viewKey}
            onEmailSupport={() => onEmailSupport(activeTopic?.title)}
          />
        </Container>
      </div>
    </main>
  );
}
