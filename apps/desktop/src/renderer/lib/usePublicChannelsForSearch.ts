import { canBrowseChannels } from "@zeke/shared/workspacePermissions";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type ChannelNamesLoad, type NamedChannel, sameName } from "./searchResults.ts";
import type { ChannelsController, WorkspaceChannels } from "./useChannels.ts";
import type { AccountWorkspace } from "./workspaces.ts";

export interface PublicChannelsForSearch {
  /** Whether the channel names needed to resolve `in:` are loaded, loading, or unreachable. */
  readonly load: ChannelNamesLoad;
  /** Whether the `+ in:` picker is currently loading public channels. */
  readonly menuLoading: boolean;
  /** Loads public channels when the `+ in:` menu opens, if missing and not already loading. */
  readonly loadForMenu: () => void;
  /** Retries loading public channels after an error. */
  readonly retry: () => void;
}

/**
 * Loads the workspace's browsable public channels on demand for `in:` filter
 * resolution and the `+ in:` menu: automatically once per search opening when
 * `in:` names a channel not in the person's own list, and never for a guest
 * (who may only search channels they are in).
 */
export function usePublicChannelsForSearch(
  channels: ChannelsController,
  entry: AccountWorkspace,
  shown: WorkspaceChannels | undefined,
  inChannel: string | null,
  namedChannels: ReadonlyArray<NamedChannel>,
): PublicChannelsForSearch {
  const canBrowse = canBrowseChannels(entry.workspace.role);
  const browse = shown?.browse ?? null;
  const browseMissing =
    canBrowse && shown !== undefined && (browse === null || browse.status === "unreachable");
  const inChannelListed =
    inChannel === null || namedChannels.some((named) => sameName(named.name, inChannel));
  const [phase, setPhase] = useState<"idle" | "asking" | "answered">("idle");
  const autoAsked = useRef(false);
  const latestAsk = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ask = () => {
    autoAsked.current = true;
    latestAsk.current += 1;
    const id = latestAsk.current;
    setPhase("asking");
    void channels
      .act(() => window.zeke.browseChannels(entry.accountId, entry.workspace.id))
      .finally(() => {
        if (mounted.current && latestAsk.current === id) {
          setPhase("answered");
        }
      });
  };

  const askAutomatically = useEffectEvent(ask);
  const needsAutoLoad = !inChannelListed && browseMissing;
  useEffect(() => {
    if (needsAutoLoad && !autoAsked.current) {
      askAutomatically();
    }
  }, [needsAutoLoad]);

  const browseLoading =
    canBrowse &&
    (phase === "asking" || browse?.status === "loading" || (needsAutoLoad && phase === "idle"));
  const load: ChannelNamesLoad =
    shown === undefined || shown.status === "loading" || browseLoading
      ? "loading"
      : browseMissing
        ? "unreachable"
        : "loaded";
  const menuLoading = canBrowse && (phase === "asking" || browse?.status === "loading");

  return {
    load,
    menuLoading,
    loadForMenu: () => {
      if (browseMissing && phase !== "asking") {
        ask();
      }
    },
    retry: ask,
  };
}
