import { type SearchSort, searchMaxQueryLength, searchPageSize } from "@zeke/shared/searchQuery";
import { useEffect, useRef, useState } from "react";
import {
  asksAnything,
  type ChannelSearchFilters,
  type ChannelSearchResults,
  isMessageHit,
  noFilters,
  searchDelayMillis,
} from "./channelSearch.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * Search inside one channel's whole history (the Search drawer): the
 * words, the filters and the order, and the results the server answered,
 * read a moment after the last change (`searchDelayMillis`). Only the
 * answer to the latest ask is shown. `channelId` `null` (the drawer
 * closed) asks nothing.
 */
export function useChannelSearch(entry: AccountWorkspace, channelId: string | null) {
  const accountId = entry.accountId;
  const workspaceId = entry.workspace.id;
  const scopeKey = JSON.stringify([accountId, workspaceId, channelId]);
  const [lastScope, setLastScope] = useState(scopeKey);
  const [text, setText] = useState("");
  const [filters, setFilters] = useState<ChannelSearchFilters>(noFilters);
  const [sort, setSort] = useState<SearchSort>("newest");
  // The latest answer, with the scope and ask it answers (`scope`, `key`).
  const [answered, setAnswered] = useState<{
    readonly scope: string;
    readonly key: string;
    readonly results: ChannelSearchResults;
  } | null>(null);
  const asked = useRef(0);

  if (lastScope !== scopeKey) {
    setLastScope(scopeKey);
    setText("");
    setFilters(noFilters);
    setSort("newest");
    setAnswered(null);
  }

  const effectiveText = lastScope === scopeKey ? text : "";
  const effectiveFilters = lastScope === scopeKey ? filters : noFilters;
  const effectiveSort = lastScope === scopeKey ? sort : "newest";
  const q = effectiveText.trim().slice(0, searchMaxQueryLength);
  const anything = channelId !== null && asksAnything(q, effectiveFilters);
  const fromId = effectiveFilters.from?.userId;
  const { hasFile, hasLink, pinned } = effectiveFilters;
  const askKey = JSON.stringify([
    accountId,
    workspaceId,
    channelId,
    q,
    fromId ?? null,
    hasFile,
    hasLink,
    pinned,
    effectiveSort,
  ]);

  useEffect(() => {
    asked.current += 1;
    const ask = asked.current;
    const timer = setTimeout(() => {
      if (channelId === null || !anything) {
        return;
      }
      void window.zeke
        .searchWorkspace(accountId, workspaceId, {
          tab: "messages",
          channelId,
          sort: effectiveSort,
          limit: searchPageSize,
          ...(q === "" ? {} : { q }),
          ...(fromId === undefined ? {} : { authorUserId: fromId }),
          ...(hasFile ? { hasFile: true } : {}),
          ...(hasLink ? { hasLink: true } : {}),
          ...(pinned ? { pinned: true } : {}),
        })
        .then(
          (answer): ChannelSearchResults =>
            answer.status === "loaded"
              ? {
                  status: "loaded",
                  hits: answer.results.hits.filter(isMessageHit),
                  more: answer.results.nextCursor !== null,
                }
              : { status: "error", message: answer.message },
          (): ChannelSearchResults => ({
            status: "error",
            message: "Zeke could not run that search. Try again in a moment.",
          }),
        )
        .then((results) => {
          if (asked.current === ask) {
            setAnswered({ scope: scopeKey, key: askKey, results });
          }
        });
    }, searchDelayMillis);
    return () => clearTimeout(timer);
  }, [
    scopeKey,
    askKey,
    accountId,
    workspaceId,
    channelId,
    anything,
    q,
    fromId,
    hasFile,
    hasLink,
    pinned,
    effectiveSort,
  ]);

  // Nothing asked shows nothing; while a newer ask in the same channel is out,
  // its last results stay (never emptied between keys, never from another
  // channel or workspace), else "Searching…".
  const results: ChannelSearchResults = !anything
    ? { status: "idle" }
    : answered !== null &&
        answered.scope === scopeKey &&
        (answered.key === askKey || answered.results.status === "loaded")
      ? answered.results
      : { status: "loading" };

  return {
    text: effectiveText,
    setText,
    filters: effectiveFilters,
    setFilters,
    sort: effectiveSort,
    setSort,
    results,
    /** The words to hand to the workspace's search, without the drawer's filters. */
    query: q,
  };
}
