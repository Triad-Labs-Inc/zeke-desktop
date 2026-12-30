import type { StudioActivityItem } from "@zeke/shared";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { Fragment, memo, type ReactNode, useId, useMemo, useState } from "react";
import { areSameProps } from "../../lib/sameProps.ts";
import { type StudioReadThread, studioReadThreadsOf } from "../../lib/studioReadThreads.ts";
import { studioThreadCountWords } from "../../lib/studioThreadTree.ts";
import { StudioReferenceLink } from "./studio-reference.tsx";

/** How many threads a line names; more are folded away behind their number. */
const maxNamed = 3;
const lineClass = "min-w-0 text-detail wrap-anywhere text-muted-foreground";

/** One of `among`, with its project where another there has its title. */
function ThreadName({
  thread: { chatId, title },
  among,
}: {
  readonly thread: StudioReadThread;
  readonly among: ReadonlyArray<StudioReadThread>;
}) {
  const isAlone = among.every((other) => other.chatId === chatId || other.title !== title);
  return (
    <StudioReferenceLink
      target={{ kind: "thread", id: chatId }}
      look={isAlone ? "plain" : "project"}
    >
      <bdi>{title === "" ? "a thread" : title}</bdi>
    </StudioReferenceLink>
  );
}

/** A line whose `words` unfold the threads they stand for. */
function FoldedThreads({
  before,
  words,
  threads,
}: {
  readonly before: string;
  readonly words: ReactNode;
  readonly threads: ReadonlyArray<StudioReadThread>;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className={lineClass}>
        {before}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          onClick={() => setOpen((value) => !value)}
          className="rounded-xs text-left hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {words}
          <Chevron aria-hidden="true" className="ml-0.5 inline size-3 align-[-0.1em]" />
        </button>
      </p>
      {open ? (
        <ul id={listId} className="flex max-h-56 flex-col gap-1 overflow-y-auto pl-4">
          {threads.map((thread) => (
            <li key={thread.chatId} className={lineClass}>
              <ThreadName thread={thread} among={threads} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const Named = ({ threads }: { readonly threads: ReadonlyArray<StudioReadThread> }) =>
  threads.map((thread, index) => (
    <Fragment key={thread.chatId}>
      {index === 0 ? null : index === threads.length - 1 ? " and " : ", "}
      <ThreadName thread={thread} among={threads} />
    </Fragment>
  ));

function NamedLine({
  verb,
  threads,
}: {
  readonly verb: string;
  readonly threads: ReadonlyArray<StudioReadThread>;
}) {
  if (threads.length > maxNamed) {
    return (
      <FoldedThreads
        before={`${verb} `}
        words={studioThreadCountWords(threads.length)}
        threads={threads}
      />
    );
  }
  return threads.length === 0 ? null : (
    <p className={lineClass}>
      {verb} <Named threads={threads} />
    </p>
  );
}

/**
 * Which other threads an agent read or answered, under the steps it did so in:
 * always in sight, since the person may not expect it, and never with what was said there.
 */
export const StudioReadThreadsLines = memo(function StudioReadThreadsLines({
  items,
}: {
  readonly items: ReadonlyArray<StudioActivityItem>;
}) {
  const others = useMemo(() => studioReadThreadsOf(items), [items]);
  if (others === null) return null;
  const { read, looked, answered, foundNone } = others;
  return (
    <div data-studio-read-threads="" className="-my-1 flex min-w-0 flex-col gap-1 pl-5">
      {looked.map(({ inside, threads }) => {
        const place =
          inside === null ? null : (
            <>
              {" in "}
              <bdi>{inside}</bdi>
            </>
          );
        return threads.length === 1 ? (
          <p key={inside} className={lineClass}>
            Looked through <Named threads={threads} />
            {place}
          </p>
        ) : (
          <FoldedThreads
            key={inside}
            before="Looked through "
            words={
              <>
                {studioThreadCountWords(threads.length)}
                {place}
              </>
            }
            threads={threads}
          />
        );
      })}
      <NamedLine verb="Read" threads={read} />
      <NamedLine verb="Answered" threads={answered} />
      {foundNone ? <p className={lineClass}>Looked for other threads and found none</p> : null}
    </div>
  );
}, areSameProps);
