import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  InfoIcon,
  MailIcon,
} from "lucide-react";
import { type RefObject, useEffect, useId, useState } from "react";
import {
  helpQuickTasks,
  type HelpSearchMatch,
  type HelpShortcutGroup,
  helpSuggestedQueries,
  type HelpTopic,
  type HelpTopicId,
  helpTopics,
  SUPPORT_EMAIL,
} from "../lib/helpTopics.ts";
import { highlightHelpMatch, renderHelpRichText } from "./help-rich-text.tsx";
import { Button } from "./ui/button.tsx";
import { useShortcutHint } from "./ui/shortcuts.tsx";

export function HelpOverview({
  titleId,
  titleRef,
  onSelectQuery,
  onJumpTo,
}: {
  titleId: string;
  titleRef: RefObject<HTMLHeadingElement | null>;
  onSelectQuery: (query: string) => void;
  onJumpTo: (topicId: HelpTopicId, sectionId?: string) => void;
}) {
  const quickTasksId = useId();
  const allTopicsId = useId();
  const findHint = useShortcutHint("mod+f");

  return (
    <>
      <header className="flex flex-col gap-4 border-b border-border pb-6">
        <div className="flex flex-col gap-1.5">
          <h1
            ref={titleRef}
            id={titleId}
            tabIndex={-1}
            className="font-display text-2xl font-bold tracking-[-0.02em] text-balance outline-hidden"
          >
            Help Center
          </h1>
          <p className="max-w-[60ch] text-sm leading-relaxed text-muted-foreground">
            Guides and keyboard shortcuts for Zeke Desktop. Press{" "}
            <kbd className="inline-flex items-center rounded-sm border border-border bg-secondary px-1.5 py-0.5 font-mono text-xs font-medium text-foreground">
              {findHint.text}
            </kbd>{" "}
            to search.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {helpSuggestedQueries.map((term) => (
            <button
              key={term}
              type="button"
              onClick={() => onSelectQuery(term)}
              className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {term}
            </button>
          ))}
        </div>
      </header>

      <section aria-labelledby={quickTasksId} className="flex flex-col gap-3">
        <h2
          id={quickTasksId}
          className="text-base font-semibold tracking-[-0.015em] text-foreground"
        >
          Common tasks
        </h2>
        <div className="grid grid-cols-1 gap-x-6 border-y border-border sm:grid-cols-2">
          {helpQuickTasks.map((task) => (
            <button
              key={task.label}
              type="button"
              onClick={() => onJumpTo(task.topicId, task.sectionId)}
              className="group -mx-2 flex items-center justify-between gap-3 border-b border-border px-2 py-3 text-left transition-colors last:border-b-0 hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:nth-last-2:border-b-0"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">
                  {task.label}
                </span>
                <span className="block truncate text-xs text-muted-foreground">{task.hint}</span>
              </span>
              <ArrowRightIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
              />
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby={allTopicsId} className="flex flex-col gap-3">
        <h2
          id={allTopicsId}
          className="text-base font-semibold tracking-[-0.015em] text-foreground"
        >
          Browse by topic
        </h2>
        <div className="grid grid-cols-1 gap-x-8 divide-y divide-border border-y border-border sm:grid-cols-2 sm:divide-y-0">
          {helpTopics.map((item) => (
            <div
              key={item.id}
              className="flex flex-col gap-2 py-4 sm:border-b sm:border-border sm:last:border-b-0"
            >
              <button
                type="button"
                onClick={() => onJumpTo(item.id)}
                className="group flex items-center justify-between gap-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span className="text-heading font-semibold text-foreground group-hover:underline group-hover:underline-offset-4">
                  {item.title}
                </span>
                <ArrowRightIcon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                />
              </button>
              <p className="text-detail text-muted-foreground">{item.summary}</p>
              {item.sections.length > 0 ? (
                <div className="mt-0.5 flex flex-wrap gap-1.5">
                  {item.sections.map((section) => (
                    <button
                      key={section.id}
                      type="button"
                      onClick={() => onJumpTo(item.id, section.id)}
                      className="rounded-sm bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      {section.shortLabel}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

export function HelpSearchResults({
  titleId,
  titleRef,
  query,
  matches,
  onJumpTo,
  onClearSearch,
  onEmailSupport,
}: {
  titleId: string;
  titleRef: RefObject<HTMLHeadingElement | null>;
  query: string;
  matches: ReadonlyArray<HelpSearchMatch>;
  onJumpTo: (topicId: HelpTopicId, sectionId?: string) => void;
  onClearSearch: () => void;
  onEmailSupport: () => Promise<boolean>;
}) {
  const [mailFailedFor, setMailFailedFor] = useState<string | null>(null);
  const mailFailed = mailFailedFor === query;

  const handleEmail = async () => {
    setMailFailedFor(null);
    const opened = await onEmailSupport();
    if (!opened) {
      setMailFailedFor(query);
    }
  };

  return (
    <>
      <header className="flex flex-col gap-1.5">
        <h1
          ref={titleRef}
          id={titleId}
          tabIndex={-1}
          className="font-display text-2xl font-bold tracking-[-0.02em] text-balance outline-hidden"
        >
          Search results
        </h1>
        <p className="text-sm text-muted-foreground">
          {matches.length === 0
            ? `No matches for “${query}”.`
            : `${matches.length} ${matches.length === 1 ? "match" : "matches"} for “${query}”.`}
        </p>
      </header>

      {matches.length === 0 ? (
        <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5">
          <p className="text-sm leading-relaxed text-muted-foreground">
            Try another keyword like Slack, docs, notifications, guests, or shortcuts. You can also
            email our team directly.
          </p>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button variant="default" size="default" onClick={() => void handleEmail()}>
              <MailIcon aria-hidden="true" />
              Email support
            </Button>
            <Button variant="outline" size="default" onClick={onClearSearch}>
              Clear search
            </Button>
          </div>
          {mailFailed ? (
            <p role="status" className="text-xs text-muted-foreground">
              Could not open your mail app. Copy {SUPPORT_EMAIL} instead.
            </p>
          ) : null}
        </div>
      ) : (
        <ul className="flex flex-col divide-y divide-border border-y border-border">
          {matches.map((match) => (
            <li key={match.key}>
              <button
                type="button"
                onClick={() => onJumpTo(match.topic.id, match.sectionId)}
                className="group -mx-3 flex w-[calc(100%+1.5rem)] items-start justify-between gap-4 rounded-lg px-3 py-3.5 text-left transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <p className="text-sm font-semibold text-foreground">
                      {highlightHelpMatch(match.topic.title, query)}
                      {match.matchedHeading === undefined ? null : (
                        <span className="font-normal text-muted-foreground">
                          {" › "}
                          {highlightHelpMatch(match.matchedHeading, query)}
                        </span>
                      )}
                    </p>
                    {match.where === undefined ? null : (
                      <span className="rounded-sm bg-secondary px-1.5 py-0.5 text-xs font-medium text-secondary-foreground">
                        {match.where}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 line-clamp-2 text-detail text-muted-foreground">
                    {highlightHelpMatch(match.snippet, query)}
                  </p>
                </div>
                <ArrowRightIcon
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function HelpArticle({
  titleId,
  titleRef,
  topic,
  previousTopic,
  nextTopic,
  onSelectOverview,
  onSelectTopic,
  onJumpToSection,
}: {
  titleId: string;
  titleRef: RefObject<HTMLHeadingElement | null>;
  topic: HelpTopic;
  previousTopic: HelpTopic | undefined;
  nextTopic: HelpTopic | undefined;
  onSelectOverview: () => void;
  onSelectTopic: (id: HelpTopicId) => void;
  onJumpToSection: (sectionId: string) => void;
}) {
  return (
    <>
      <header className="flex flex-col gap-3 border-b border-border pb-6">
        <button
          type="button"
          onClick={onSelectOverview}
          className="flex h-6 items-center gap-1 self-start rounded-sm text-detail text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-3.5 shrink-0" />
          All topics
        </button>
        <div className="flex flex-col gap-1.5">
          <h1
            ref={titleRef}
            id={titleId}
            tabIndex={-1}
            className="font-display text-2xl font-bold tracking-[-0.02em] text-balance outline-hidden"
          >
            {topic.title}
          </h1>
          <p className="max-w-[62ch] text-sm leading-relaxed text-muted-foreground">
            {topic.summary}
          </p>
        </div>
        {topic.sections.length > 1 ? (
          <nav aria-label="On this page" className="flex flex-wrap items-center gap-1.5 pt-1">
            {topic.sections.map((section) => (
              <button
                key={section.id}
                type="button"
                onClick={() => onJumpToSection(section.id)}
                className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {section.shortLabel}
              </button>
            ))}
          </nav>
        ) : null}
      </header>

      {topic.sections.map((section) => (
        <section
          key={section.id}
          id={`help-sec-${section.id}`}
          aria-labelledby={`help-sec-title-${section.id}`}
          className="flex scroll-mt-6 flex-col gap-3"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2
              id={`help-sec-title-${section.id}`}
              tabIndex={-1}
              className="text-base font-semibold tracking-[-0.015em] text-foreground outline-hidden"
            >
              {section.heading}
            </h2>
            {section.where === undefined ? null : (
              <span className="rounded-sm bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
                {section.where}
              </span>
            )}
          </div>

          <p className="max-w-[65ch] text-sm leading-relaxed text-foreground">
            {renderHelpRichText(section.summary)}
          </p>

          {section.steps === undefined ? null : (
            <ol className="mt-0.5 flex flex-col gap-2">
              {section.steps.map((step, index) => (
                <li
                  key={step}
                  className="flex items-start gap-3 text-sm leading-relaxed text-foreground"
                >
                  <span
                    aria-hidden="true"
                    className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-medium text-secondary-foreground tabular-nums"
                  >
                    {index + 1}
                  </span>
                  <span className="max-w-[60ch]">{renderHelpRichText(step)}</span>
                </li>
              ))}
            </ol>
          )}

          {section.points === undefined ? null : (
            <dl className="mt-0.5 divide-y divide-border border-y border-border">
              {section.points.map((point) => (
                <div
                  key={point.label}
                  className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[148px_1fr] sm:gap-4"
                >
                  <dt className="text-detail font-medium text-foreground">{point.label}</dt>
                  <dd className="text-detail text-muted-foreground">
                    {renderHelpRichText(point.detail)}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {section.note === undefined ? null : (
            <div className="mt-0.5 flex items-start gap-2.5 rounded-lg border border-border bg-notice px-4 py-3 text-detail text-foreground">
              <InfoIcon
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
              />
              <p className="min-w-0 flex-1">{renderHelpRichText(section.note)}</p>
            </div>
          )}
        </section>
      ))}

      {topic.shortcutGroups === undefined ? null : (
        <ShortcutReference groups={topic.shortcutGroups} />
      )}

      <TopicPager previous={previousTopic} next={nextTopic} onSelectTopic={onSelectTopic} />
    </>
  );
}

function ShortcutReference({ groups }: { groups: ReadonlyArray<HelpShortcutGroup> }) {
  return (
    <div className="flex flex-col gap-7">
      {groups.map((group) => (
        <section
          key={group.id}
          aria-labelledby={`help-keys-${group.id}`}
          className="flex flex-col gap-2.5"
        >
          <h2
            id={`help-keys-${group.id}`}
            className="text-base font-semibold tracking-[-0.015em] text-foreground"
          >
            {group.heading}
          </h2>
          <div className="divide-y divide-border border-y border-border">
            {group.items.map((item) => (
              <div key={item.label} className="flex items-center justify-between gap-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-foreground">{item.label}</p>
                  {item.note === undefined ? null : (
                    <p className="text-xs text-muted-foreground">{item.note}</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {item.keys.map((key, idx) => (
                    <kbd
                      key={`${key}-${idx}`}
                      className="inline-flex min-w-[22px] items-center justify-center rounded-sm border border-border bg-secondary px-1.5 py-0.5 font-mono text-xs font-medium text-foreground shadow-[0_1px_0_var(--border)]"
                    >
                      {key}
                    </kbd>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function TopicPager({
  previous,
  next,
  onSelectTopic,
}: {
  previous: HelpTopic | undefined;
  next: HelpTopic | undefined;
  onSelectTopic: (id: HelpTopicId) => void;
}) {
  if (previous === undefined && next === undefined) {
    return null;
  }
  return (
    <nav
      aria-label="Guide navigation"
      className="flex items-center justify-between gap-4 border-t border-border pt-5"
    >
      {previous === undefined ? (
        <span />
      ) : (
        <button
          type="button"
          onClick={() => onSelectTopic(previous.id)}
          className="group flex items-center gap-2 rounded-sm py-1 text-left text-detail text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <ArrowLeftIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 transition-transform duration-150 group-hover:-translate-x-0.5"
          />
          <span>{previous.title}</span>
        </button>
      )}
      {next === undefined ? (
        <span />
      ) : (
        <button
          type="button"
          onClick={() => onSelectTopic(next.id)}
          className="group flex items-center gap-2 rounded-sm py-1 text-right text-detail font-medium text-foreground transition-colors hover:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <span>{next.title}</span>
          <ArrowRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5"
          />
        </button>
      )}
    </nav>
  );
}

export function HelpSupportCard({
  buildLabel,
  resetKey,
  onEmailSupport,
}: {
  buildLabel: string | null;
  resetKey: string;
  onEmailSupport: () => Promise<boolean>;
}) {
  const headingId = useId();
  const [copied, setCopied] = useState(false);
  const [mailFailedFor, setMailFailedFor] = useState<string | null>(null);
  const mailFailed = mailFailedFor === resetKey;

  useEffect(() => {
    if (!copied) {
      return undefined;
    }
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleEmail = async () => {
    setMailFailedFor(null);
    const opened = await onEmailSupport();
    if (!opened) {
      setMailFailedFor(resetKey);
    }
  };

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(SUPPORT_EMAIL);
      setCopied(true);
      setMailFailedFor(null);
    } catch {
      // Clipboard may be unavailable in restricted contexts; email button stays available.
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5"
    >
      <div className="flex flex-col gap-1">
        <h2 id={headingId} className="text-base font-semibold tracking-[-0.01em] text-foreground">
          Help &amp; support
        </h2>
        <p className="max-w-[58ch] text-detail text-muted-foreground">
          Need help or spotted a bug? Email{" "}
          <span className="font-medium text-foreground">{SUPPORT_EMAIL}</span>. Do not include
          passwords, API keys, or tokens.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <Button variant="default" size="default" onClick={() => void handleEmail()}>
          <MailIcon aria-hidden="true" />
          Email support
        </Button>
        <Button variant="outline" size="default" onClick={() => void copyEmail()}>
          {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
          {copied ? "Copied email" : "Copy email"}
        </Button>
        <span aria-live="polite" className="sr-only">
          {copied ? `${SUPPORT_EMAIL} copied to clipboard` : ""}
        </span>
      </div>

      {mailFailed ? (
        <p role="status" className="text-xs text-muted-foreground">
          Could not open your mail app. Copy {SUPPORT_EMAIL} instead.
        </p>
      ) : null}

      {buildLabel === null ? null : (
        <p className="text-xs text-muted-foreground">
          Adds {buildLabel} to the email draft. Does not include workspace data.
        </p>
      )}
    </section>
  );
}
