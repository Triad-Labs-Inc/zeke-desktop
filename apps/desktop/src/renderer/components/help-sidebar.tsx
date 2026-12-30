import {
  BookOpenIcon,
  ChevronLeftIcon,
  CompassIcon,
  FileTextIcon,
  HashIcon,
  InboxIcon,
  KeyboardIcon,
  type LucideIcon,
  MailIcon,
  MessageCircleIcon,
  PaperclipIcon,
  RefreshCwIcon,
  ShieldIcon,
} from "lucide-react";
import { type RefObject, useId, useRef, useState } from "react";
import {
  guideHelpTopics,
  helpTopicOf,
  type HelpTopicId,
  referenceHelpTopics,
  SUPPORT_EMAIL,
} from "../lib/helpTopics.ts";
import { modalDialogIsOpen } from "../lib/modalDialog.ts";
import { moveBetweenSidebarRows } from "../lib/sidebarNav.ts";
import type { HelpController } from "../lib/useWindowOverlay.ts";
import type { WorkspacesController } from "../lib/useWorkspaces.ts";
import { cn } from "../lib/utils.ts";
import { findSelectedEntry } from "../lib/workspaces.ts";
import { pageButtonClass, sectionHeadingClass, sidebarBodyClass } from "./sidebar.tsx";
import { SearchInput } from "./ui/search-input.tsx";
import { useShortcut } from "./ui/shortcuts.tsx";

const topicIcons: Record<HelpTopicId, LucideIcon> = {
  "getting-started": CompassIcon,
  "channels-and-messaging": HashIcon,
  "direct-messages": MessageCircleIcon,
  "inbox-and-search": InboxIcon,
  docs: FileTextIcon,
  "files-and-media": PaperclipIcon,
  "slack-sync": RefreshCwIcon,
  "workspaces-and-privacy": ShieldIcon,
  "keyboard-shortcuts": KeyboardIcon,
};

/**
 * The sidebar column while the Help Center is open, matching `SettingsSidebar`:
 * Back to the workspace on screen, the "Help" heading, live search (also
 * focusable via mod+f while Help is open and no modal dialog covers it),
 * All topics + grouped guides, and a quiet direct email support button pinned
 * at the bottom.
 */
export function HelpSidebar({
  ref,
  help,
  workspaces,
  onEmailSupport,
}: {
  ref: RefObject<HTMLElement | null>;
  help: HelpController;
  workspaces: WorkspacesController;
  onEmailSupport: (topicTitle?: string) => Promise<boolean>;
}) {
  const selected = findSelectedEntry(workspaces.view);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const guidesGroupId = useId();
  const referenceGroupId = useId();
  const [mailFailedFor, setMailFailedFor] = useState<string | null>(null);
  const searching = help.searchQuery.trim() !== "";
  const activeTopicTitle =
    !searching && help.topic !== "overview" ? helpTopicOf(help.topic).title : undefined;
  const scopeKey = searching ? "search" : help.topic;
  const mailFailed = mailFailedFor === scopeKey;

  useShortcut(
    "mod+f",
    () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    },
    { when: () => !modalDialogIsOpen() },
  );

  const handleEmailSupport = async () => {
    setMailFailedFor(null);
    const opened = await onEmailSupport(activeTopicTitle);
    if (!opened) {
      setMailFailedFor(scopeKey);
    }
  };

  return (
    <aside ref={ref} tabIndex={-1} aria-label="Help" className={sidebarBodyClass}>
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={help.close}
          className="flex h-6 max-w-full items-center gap-1 self-start rounded-sm px-2 text-detail text-muted-foreground hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate">
            {selected === undefined ? "Back" : `Back to ${selected.workspace.name}`}
          </span>
        </button>
        <h2 className="px-2 text-heading font-semibold text-sidebar-foreground">Help</h2>
        <div className="px-1 pt-0.5">
          <SearchInput
            ref={searchInputRef}
            label="Search help"
            value={help.searchQuery}
            onChange={(event) => help.setSearchQuery(event.target.value)}
            onClear={() => help.setSearchQuery("")}
          />
        </div>
      </div>

      <nav
        aria-label="Help topics"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
        onKeyDown={(event) => moveBetweenSidebarRows(event, "[data-help-row]")}
      >
        <ul className="mb-3 flex flex-col gap-0.5">
          <HelpTopicNavRow
            icon={BookOpenIcon}
            label="All topics"
            current={!searching && help.topic === "overview"}
            onSelect={() => help.open("overview")}
          />
        </ul>

        <h3 id={guidesGroupId} className={cn(sectionHeadingClass, "px-2 pb-1.5")}>
          Guides
        </h3>
        <ul aria-labelledby={guidesGroupId} className="flex flex-col gap-0.5">
          {guideHelpTopics.map((topic) => (
            <HelpTopicNavRow
              key={topic.id}
              icon={topicIcons[topic.id]}
              label={topic.title}
              current={!searching && help.topic === topic.id}
              onSelect={() => help.open(topic.id)}
            />
          ))}
        </ul>

        <div aria-hidden="true" className="mx-2 my-3.5 h-px shrink-0 bg-sidebar-border" />

        <h3 id={referenceGroupId} className={cn(sectionHeadingClass, "px-2 pb-1.5")}>
          Reference
        </h3>
        <ul aria-labelledby={referenceGroupId} className="flex flex-col gap-0.5">
          {referenceHelpTopics.map((topic) => (
            <HelpTopicNavRow
              key={topic.id}
              icon={topicIcons[topic.id]}
              label={topic.title}
              current={!searching && help.topic === topic.id}
              onSelect={() => help.open(topic.id)}
            />
          ))}
        </ul>
      </nav>

      <div className="mt-auto border-t border-sidebar-border pt-2.5">
        <button
          type="button"
          onClick={() => void handleEmailSupport()}
          className={cn(
            "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors",
            "text-sidebar-foreground hover:bg-accent",
            "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
          )}
        >
          <MailIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-detail font-medium">Email support</span>
            <span className="block truncate text-xs text-muted-foreground">{SUPPORT_EMAIL}</span>
          </span>
        </button>
        {mailFailed ? (
          <p role="status" className="px-2 pt-1 text-xs text-muted-foreground">
            Could not open your mail app. Copy {SUPPORT_EMAIL} instead.
          </p>
        ) : null}
      </div>
    </aside>
  );
}

function HelpTopicNavRow({
  icon: Icon,
  label,
  current,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  current: boolean;
  onSelect: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        data-help-row=""
        onClick={onSelect}
        className={pageButtonClass}
      >
        <Icon aria-hidden="true" />
        <span className="truncate">{label}</span>
      </button>
    </li>
  );
}
