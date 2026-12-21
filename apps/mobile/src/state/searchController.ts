import {
  emptySearchQuery,
  type ParsedSearchQuery,
  parseSearchQuery,
  type SearchFileType,
  type SearchSort,
  type SearchTab,
} from "@zeke/shared/searchQuery";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import {
  appendedHits,
  type ChannelNamesLoad,
  defaultSearchControls,
  type MobileSearchPlan,
  namedChannelsOf,
  needsPublicChannels,
  type PinnedAuthor,
  resolveChannel,
  resolvePerson,
  type SearchControls,
  type SearchFilterKey,
  searchFailureSentence,
  type SearchPersonName,
  type SearchScope,
  sameName,
  scopedSearchPlanOf,
  searchPeopleOf,
  tabNarrows,
  textWithAuthor,
  textWithHasFilter,
  textWithOperatorStarted,
  textWithoutFilter,
  textWithPinnedFilter,
} from "../lib/searchModel.ts";
import type { Channel, SearchCursor, SearchHit, WorkspaceRole } from "../lib/wire.ts";
import {
  sameBinding,
  type WorkspaceBinding,
  type WorkspaceController,
  type WorkspaceSnapshot,
} from "./workspaceController.ts";

/**
 * The Search screen's state: what the box holds, the tab and controls,
 * how `in:` and `from:` resolve, and the hits of the search they make.
 * Bound with the workspace like the chat controllers, and made fresh for
 * each Search screen.
 *
 * Nothing stale ever shows:
 *
 * - Typing waits `searchDebounceMs` before searching; submitting, a tab, a
 *   sort, a type or a filter searches at once.
 * - Every search takes a new `generation` and aborts the one before it
 *   (and its "Load more"), and an answer is kept only while its
 *   generation is current, so an older answer never paints over a newer
 *   query, tab or filter.
 * - Another workspace or account (or signing out) aborts everything and
 *   starts from an empty box; a new token for the same workspace keeps it.
 *
 * `in:` resolves against the person's channels and conversations, and
 * then, once, the public channels they may browse (never for a guest),
 * loaded only when the name is not in their lists. `from:` resolves
 * against the members and the people of their conversations; `me` is the
 * person; a name more than one person answers to waits for the person to
 * pick one (`pickAuthor`).
 */

export const searchDebounceMs = 300;

export interface SearchServices {
  readonly api: ApiClient;
  readonly workspace: Pick<WorkspaceController, "attach" | "getSnapshot" | "subscribe">;
  /** The person's role in the bound workspace, or `null` while unknown. */
  readonly workspaceRole: () => WorkspaceRole | null;
  readonly setTimer: SetTimer;
  readonly onSessionEnded: (accountId: string) => void;
}

export type SearchStatus =
  /** Nothing to search for yet. */
  | "idle"
  /** `in:` or `from:` waits for the lists it resolves against. */
  | "waiting"
  /** `in:` or `from:` names nothing, more than one person, or channels that could not load (`plan` says which). */
  | "blocked"
  | "loading"
  | "ready"
  | "error";

type PublicChannelsLoad = "idle" | "loading" | "loaded" | "failed";

export interface SearchSnapshot {
  /** What the box holds, operators included. */
  readonly text: string;
  /** The query the results are for: the box as last searched. */
  readonly query: ParsedSearchQuery;
  readonly controls: SearchControls;
  /** The channel a search opened from a channel looks in, or `null` for the whole workspace. */
  readonly scope: SearchScope | null;
  readonly plan: MobileSearchPlan;
  readonly status: SearchStatus;
  readonly hits: ReadonlyArray<SearchHit>;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  /** Why "Load more" failed, or `null`. */
  readonly moreProblem: string | null;
  /** Why the search failed, or `null`. */
  readonly problem: string | null;
}

const initialSnapshot: SearchSnapshot = {
  text: "",
  query: emptySearchQuery,
  controls: defaultSearchControls,
  scope: null,
  plan: { kind: "empty" },
  status: "idle",
  hits: [],
  hasMore: false,
  loadingMore: false,
  moreProblem: null,
  problem: null,
};

const statusOfPlan = (plan: MobileSearchPlan): SearchStatus => {
  switch (plan.kind) {
    case "empty":
      return "idle";
    case "pending":
      return "waiting";
    case "search":
      return "loading";
    default:
      return "blocked";
  }
};

interface LastWorkspaceLists {
  readonly status: WorkspaceSnapshot["status"];
  readonly accountId: string | null;
  readonly workspaceId: string | null;
  readonly channels: WorkspaceSnapshot["channels"];
  readonly conversations: WorkspaceSnapshot["conversations"];
  readonly hiddenConversations: WorkspaceSnapshot["hiddenConversations"];
  readonly members: WorkspaceSnapshot["members"];
}

const sameWorkspaceLists = (
  previous: LastWorkspaceLists | null,
  next: WorkspaceSnapshot,
): boolean =>
  previous !== null &&
  previous.status === next.status &&
  previous.accountId === next.accountId &&
  previous.workspaceId === next.workspaceId &&
  previous.channels === next.channels &&
  previous.conversations === next.conversations &&
  previous.hiddenConversations === next.hiddenConversations &&
  previous.members === next.members;

const listsOf = (lists: WorkspaceSnapshot): LastWorkspaceLists => ({
  status: lists.status,
  accountId: lists.accountId,
  workspaceId: lists.workspaceId,
  channels: lists.channels,
  conversations: lists.conversations,
  hiddenConversations: lists.hiddenConversations,
  members: lists.members,
});

export const createSearchController = (
  services: SearchServices,
  options: { readonly scope?: SearchScope | null } = {},
) => {
  const { api, workspace } = services;
  let snapshot: SearchSnapshot = { ...initialSnapshot, scope: options.scope ?? null };
  let binding: WorkspaceBinding | null = null;
  /** Grows with every search started or dropped: only the current one's answers count. */
  let generation = 0;
  /** Grows with every other workspace or account: the public channels' answer counts only in its own. */
  let bindGeneration = 0;
  /** The search shown or asked, by its plan's key; `null` while none. */
  let searchKey: string | null = null;
  let nextCursor: SearchCursor | null = null;
  let inFlight: AbortController | null = null;
  let moreInFlight: AbortController | null = null;
  let publicInFlight: AbortController | null = null;
  let cancelDebounce: (() => void) | null = null;
  /** The box's text as last searched. */
  let appliedText = "";
  let pinned: PinnedAuthor | null = null;
  let publicChannels: ReadonlyArray<Channel> = [];
  let publicLoad: PublicChannelsLoad = "idle";
  let lastLists: LastWorkspaceLists | null = null;
  let detach: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const update = (change: Partial<SearchSnapshot>) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) {
      listener();
    }
  };

  const failed = (bound: WorkspaceBinding, failure: ApiFailure) => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    }
    return searchFailureSentence(failure);
  };

  const stopDebounce = () => {
    cancelDebounce?.();
    cancelDebounce = null;
  };

  /** Aborts the search and its "Load more"; their answers no longer count. */
  const dropSearch = () => {
    generation += 1;
    inFlight?.abort();
    moreInFlight?.abort();
    inFlight = null;
    moreInFlight = null;
  };

  const startSearch = async (
    bound: WorkspaceBinding,
    query: ParsedSearchQuery,
    plan: Extract<MobileSearchPlan, { kind: "search" }>,
  ) => {
    dropSearch();
    const started = generation;
    const controller = new AbortController();
    inFlight = controller;
    searchKey = plan.key;
    nextCursor = null;
    update({
      query,
      plan,
      status: "loading",
      hits: [],
      hasMore: false,
      loadingMore: false,
      moreProblem: null,
      problem: null,
    });
    const result = await api.searchWorkspace(bound.token, bound.workspaceId, plan.options, {
      signal: controller.signal,
    });
    if (started !== generation) {
      return;
    }
    inFlight = null;
    if (!result.ok) {
      update({ status: "error", problem: failed(bound, result.error) });
      return;
    }
    nextCursor = result.value.nextCursor;
    update({
      status: "ready",
      hits: appendedHits([], result.value.hits),
      hasMore: nextCursor !== null,
    });
  };

  const loadPublicChannels = async (bound: WorkspaceBinding) => {
    const started = bindGeneration;
    publicInFlight?.abort();
    const controller = new AbortController();
    publicInFlight = controller;
    publicLoad = "loading";
    const result = await api.listPublicChannels(bound.token, bound.workspaceId, {
      signal: controller.signal,
    });
    if (started !== bindGeneration) {
      return;
    }
    publicInFlight = null;
    if (result.ok) {
      publicChannels = result.value.channels;
      publicLoad = "loaded";
    } else {
      failed(bound, result.error);
      publicLoad = "failed";
    }
    evaluate();
  };

  /**
   * Resolves the searched query against what the lists hold now and asks
   * for its search when that is new. Runs again whenever the lists change,
   * so a name that waited for them resolves once they come.
   */
  const evaluate = (force = false) => {
    const bound = binding;
    if (bound === null) {
      return;
    }
    const lists = workspace.getSnapshot();
    const sameWorkspaceListsState =
      lists.accountId === bound.accountId && lists.workspaceId === bound.workspaceId;
    const listsReady = lists.status === "ready" && sameWorkspaceListsState;
    const conversations = listsReady ? [...lists.conversations, ...lists.hiddenConversations] : [];
    const query = parseSearchQuery(appliedText);
    const named = namedChannelsOf(
      { channels: listsReady ? lists.channels : [], conversations, publicChannels },
      bound.accountId,
    );
    const role =
      services.workspaceRole() ??
      (listsReady
        ? (lists.members.find((member) => member.userId === bound.accountId)?.role ?? null)
        : null);
    const wantsPublic = needsPublicChannels(query.inChannel, named, role);
    // Channels and People ignore `in:`: no reason to load anything for it there.
    if (wantsPublic && listsReady && publicLoad === "idle" && tabNarrows(snapshot.controls.tab)) {
      void loadPublicChannels(bound);
    }
    const load: ChannelNamesLoad =
      !listsReady || (wantsPublic && (publicLoad === "idle" || publicLoad === "loading"))
        ? "loading"
        : wantsPublic && publicLoad === "failed"
          ? "unreachable"
          : "loaded";
    const people: ReadonlyArray<SearchPersonName> = searchPeopleOf(
      listsReady ? lists.members : [],
      conversations,
    );
    const channel = resolveChannel(query.inChannel, named, load);
    const person = resolvePerson(query.fromPerson, people, bound.accountId, !listsReady, pinned);
    const plan = scopedSearchPlanOf(query, snapshot.controls, channel, person, snapshot.scope);
    // While the same workspace temporarily reloads its lists (for instance on
    // a token refresh), keep the settled search and its loaded pages intact
    // rather than flashing empty and re-running once the lists return.
    if (
      !force &&
      !listsReady &&
      sameWorkspaceListsState &&
      lists.status === "loading" &&
      plan.kind === "pending" &&
      searchKey !== null
    ) {
      return;
    }
    if (plan.kind === "search") {
      if (plan.key !== searchKey || force) {
        void startSearch(bound, query, plan);
      } else if (JSON.stringify(query) !== JSON.stringify(snapshot.query)) {
        // Another spelling of the same search (`from:@ada`, `from:@Ada`): the chips follow the box.
        update({ query });
      }
      return;
    }
    const status = statusOfPlan(plan);
    if (
      searchKey === null &&
      status === snapshot.status &&
      JSON.stringify(plan) === JSON.stringify(snapshot.plan) &&
      JSON.stringify(query) === JSON.stringify(snapshot.query)
    ) {
      return;
    }
    dropSearch();
    searchKey = null;
    nextCursor = null;
    update({
      query,
      plan,
      status,
      hits: [],
      hasMore: false,
      loadingMore: false,
      moreProblem: null,
      problem: null,
    });
  };

  /** Searches the box's text now. A `from:` that no longer names the picked person drops the pick. */
  const apply = (force = false) => {
    stopDebounce();
    appliedText = snapshot.text;
    const { fromPerson } = parseSearchQuery(appliedText);
    if (pinned !== null && (fromPerson === null || !sameName(pinned.name, fromPerson))) {
      pinned = null;
    }
    evaluate(force);
  };

  /** Shows `text` in the box and searches it now. */
  const setTextNow = (text: string) => {
    update({ text });
    apply();
  };

  /** Starts over from an empty box; `scope` is the channel it looks in after (none in another workspace). */
  const reset = (scope: SearchScope | null) => {
    bindGeneration += 1;
    stopDebounce();
    dropSearch();
    publicInFlight?.abort();
    publicInFlight = null;
    searchKey = null;
    nextCursor = null;
    appliedText = "";
    pinned = null;
    publicChannels = [];
    publicLoad = "idle";
    lastLists = null;
    snapshot = { ...initialSnapshot, scope };
    for (const listener of listeners) {
      listener();
    }
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    const wasUnbound = binding === null;
    const sameWorkspace =
      binding !== null &&
      next !== null &&
      binding.accountId === next.accountId &&
      binding.workspaceId === next.workspaceId;
    binding = next;
    if (next === null || (!sameWorkspace && !wasUnbound)) {
      reset(null);
    } else if (wasUnbound && snapshot.text.trim() !== "") {
      // Keep anything typed before the workspace finished connecting and run it now.
      appliedText = snapshot.text;
    }
    evaluate();
  };

  const setControls = (change: Partial<SearchControls>) => {
    update({ controls: { ...snapshot.controls, ...change } });
    apply();
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start: () => {
      if (detach === null) {
        detach = workspace.attach({ bind, heard: () => undefined, liveStatus: () => undefined });
        lastLists = listsOf(workspace.getSnapshot());
        unsubscribe = workspace.subscribe(() => {
          const nextLists = workspace.getSnapshot();
          if (sameWorkspaceLists(lastLists, nextLists)) {
            return;
          }
          lastLists = listsOf(nextLists);
          evaluate();
        });
      }
    },

    stop: () => {
      detach?.();
      unsubscribe?.();
      detach = null;
      unsubscribe = null;
      binding = null;
      reset(options.scope ?? null);
    },

    /** The box changed: searched once typing pauses; an empty box clears at once. */
    setText: (text: string) => {
      update({ text });
      stopDebounce();
      if (binding === null) {
        return;
      }
      if (text.trim() === "") {
        apply();
        return;
      }
      cancelDebounce = services.setTimer(() => {
        cancelDebounce = null;
        apply();
      }, searchDebounceMs);
    },

    /** The keyboard's Search: now, without waiting; a failed search is asked again. */
    submit: () => {
      apply(snapshot.status === "error");
    },

    /** Empties the box and the results. */
    clear: () => {
      pinned = null;
      setTextNow("");
    },

    setTab: (tab: SearchTab) => {
      if (tab !== snapshot.controls.tab) {
        setControls({ tab });
      }
    },

    setSort: (sort: SearchSort) => {
      if (sort !== snapshot.controls.sort) {
        setControls({ sort });
      }
    },

    setFileType: (fileType: SearchFileType) => {
      if (fileType !== snapshot.controls.fileType) {
        setControls({ fileType });
      }
    },

    /** Takes one operator off the box and searches without it. */
    removeFilter: (key: SearchFilterKey) => {
      if (key === "from") {
        pinned = null;
      }
      setTextNow(textWithoutFilter(snapshot.text, key));
    },

    /** Turns `is:pinned` on or off: pinned messages only, with words or alone. */
    setPinnedFilter: (on: boolean) => {
      setTextNow(textWithPinnedFilter(snapshot.text, on));
    },

    /**
     * Takes the channel's scope off and searches the whole workspace with
     * the same words and filters ("Search all of …").
     */
    clearScope: () => {
      if (snapshot.scope !== null) {
        update({ scope: null });
        apply();
      }
    },

    /** Turns `has:file` or `has:link` on or off. */
    setHasFilter: (key: "hasFile" | "hasLink", on: boolean) => {
      setTextNow(textWithHasFilter(snapshot.text, key, on));
    },

    /** Starts an `in:#` or `from:@` at the end of the box, for the person to type the name. */
    startOperator: (operator: "in" | "from") => {
      update({ text: textWithOperatorStarted(snapshot.text, operator) });
    },

    /** Searches messages from `person`, picked among the people a `from:` name matched. */
    pickAuthor: (person: SearchPersonName) => {
      const rewritten = textWithAuthor(snapshot.text, person.name);
      const writtenName = parseSearchQuery(rewritten).fromPerson ?? person.name;
      pinned = { name: writtenName, userId: person.userId };
      setTextNow(rewritten);
    },

    /** Asks for the same search again (Try again). */
    retry: () => {
      apply(true);
    },

    /** Tries the public channels again, after they could not load. */
    retryPublicChannels: () => {
      if (publicLoad === "failed") {
        publicLoad = "idle";
        evaluate();
      }
    },

    /** The next page, appended, each hit once (Load more). */
    loadMore: async () => {
      const bound = binding;
      const plan = snapshot.plan;
      const cursor = nextCursor;
      if (
        bound === null ||
        plan.kind !== "search" ||
        snapshot.status !== "ready" ||
        cursor === null ||
        snapshot.loadingMore
      ) {
        return;
      }
      const started = generation;
      const controller = new AbortController();
      moreInFlight = controller;
      update({ loadingMore: true, moreProblem: null });
      const result = await api.searchWorkspace(
        bound.token,
        bound.workspaceId,
        { ...plan.options, cursor },
        { signal: controller.signal },
      );
      if (started !== generation) {
        return;
      }
      moreInFlight = null;
      if (!result.ok) {
        update({ loadingMore: false, moreProblem: failed(bound, result.error) });
        return;
      }
      nextCursor = result.value.nextCursor;
      update({
        loadingMore: false,
        hits: appendedHits(snapshot.hits, result.value.hits),
        hasMore: nextCursor !== null,
      });
    },
  };
};

export type SearchController = ReturnType<typeof createSearchController>;
