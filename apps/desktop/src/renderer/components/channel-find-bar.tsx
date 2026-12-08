import { searchMaxQueryLength } from "@zeke/shared/searchQuery";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, useEffect } from "react";
import { scopeLabel } from "../lib/inChannelFind.ts";
import type { ChannelFind } from "../lib/useChannelFind.ts";
import { Button } from "./ui/button.tsx";

/**
 * The find bar under the channel's header, one row on a hairline: where
 * it looks (`in:#design`), the box, "5 of 5" (it starts at the newest
 * match, at the bottom), Older (↑, Enter) and Newer (↓, Shift+Enter),
 * "Search the workspace" and Close (×, Escape). State and keys are
 * `useChannelFind`'s.
 */
export function ChannelFindBar({ find }: { find: ChannelFind }) {
  const { input } = find;
  // Typing starts at once.
  useEffect(() => {
    input.current?.focus();
  }, [input]);
  const where = find.scope.isConversation ? find.scope.name : `#${find.scope.name}`;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) find.newer();
      else find.older();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      find.close();
    }
  };
  const none = find.count === 0;
  return (
    <div
      role="search"
      aria-label={`Find in ${where}`}
      className="flex h-10 shrink-0 items-center gap-2 border-b px-6"
    >
      <span
        data-find-scope=""
        className="flex h-6 max-w-48 shrink-0 items-center truncate rounded-[5px] border border-border bg-muted px-2 font-mono text-[11px]/[14px] text-muted-foreground"
      >
        {scopeLabel(find.scope)}
      </span>
      <input
        ref={input}
        type="search"
        aria-label={`Find in ${where}`}
        placeholder={`Find in ${where}…`}
        value={find.query}
        maxLength={searchMaxQueryLength}
        onChange={(event) => find.setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        className="h-7 min-w-0 flex-1 bg-transparent text-sm/5 outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
      />
      <span
        role="status"
        aria-label={find.counter === "" ? undefined : `Match ${find.counter}`}
        className="shrink-0 text-xs/4 text-muted-foreground tabular-nums"
      >
        {find.counter}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Older match"
        aria-keyshortcuts="Enter"
        disabled={none}
        onClick={find.older}
        className="text-muted-foreground"
      >
        <ChevronUpIcon aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Newer match"
        aria-keyshortcuts="Shift+Enter"
        disabled={none}
        onClick={find.newer}
        className="text-muted-foreground"
      >
        <ChevronDownIcon aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        size="md"
        onClick={find.searchWorkspace}
        className="shrink-0 text-xs/4 text-muted-foreground"
      >
        Search the workspace
        <span aria-hidden="true">↗</span>
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Close find"
        aria-keyshortcuts="Escape"
        onClick={find.close}
        className="text-muted-foreground"
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}
