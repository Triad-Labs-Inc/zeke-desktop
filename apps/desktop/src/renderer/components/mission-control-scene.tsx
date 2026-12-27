import type { FollowedThreadsViewEncoded, InboxViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { missionSceneOf } from "../lib/missionScene.ts";
import { noCaptureClass } from "../lib/noCapture.ts";
import { sameStudioScope } from "../lib/studioStoreTypes.ts";
import { useStudioStore } from "../lib/studioStore.ts";
import { studioThreadForestOf } from "../lib/studioThreadTree.ts";
import { followedThreadsOf } from "../lib/useFollowedThreads.ts";
import { inboxOf } from "../lib/useInbox.ts";
import type { AccountWorkspace } from "../lib/workspaces.ts";
import { cn } from "../lib/utils.ts";
import { MissionSceneArt, MissionSignature } from "./mission-scene-art.tsx";

interface MissionControlSceneProps {
  readonly entry: AccountWorkspace | undefined;
  readonly unread: UnreadViewEncoded | undefined;
  readonly threads: FollowedThreadsViewEncoded | undefined;
  readonly inbox: InboxViewEncoded | undefined;
}

/**
 * Covers the window while macOS's Mission Control is open: the app
 * blurred past reading, Zeke's name, a headline and a character. A
 * picture over the app and nothing more: the app stays mounted beneath,
 * keeps the focus and all it holds, and screen readers never meet the
 * cover.
 */
export function MissionControlScene({
  open,
  ...facts
}: MissionControlSceneProps & { readonly open: boolean }) {
  return open ? createPortal(<Cover {...facts} />, document.body) : null;
}

const fadeIn = "transition-opacity duration-150 motion-reduce:transition-none starting:opacity-0";

function Cover({ entry, unread, threads, inbox }: MissionControlSceneProps) {
  const cover = useRef<HTMLDivElement>(null);
  // Dialogs, menus and viewers are in the browser's top layer, above any
  // z-index: only what joins it after them covers them. A manual popover
  // takes no focus and closes none of them.
  useLayoutEffect(() => {
    cover.current?.showPopover?.();
  }, []);
  const here =
    entry === undefined ? null : { accountId: entry.accountId, workspaceId: entry.workspace.id };
  const studio = useStudioStore((s) =>
    here !== null && s.snapshotLoaded && sameStudioScope(s.scope, here)
      ? studioThreadForestOf(s)
      : undefined,
  );
  const runs = useStudioStore((s) => s.activeRuns);
  const scene =
    here === null
      ? null
      : missionSceneOf({
          ...here,
          unread,
          threads: followedThreadsOf(threads, entry),
          inbox: inboxOf(inbox, entry),
          studio,
          runs,
        });
  return (
    <div
      ref={cover}
      popover="manual"
      aria-hidden="true"
      data-testid="mission-control-scene"
      data-scene={scene?.kind}
      className={cn(
        noCaptureClass,
        "pointer-events-none fixed inset-0 m-0 size-full max-h-none max-w-none overflow-hidden border-0 p-0",
        // Whole from the first frame: fading in, it would let messages through.
        "bg-background/70 backdrop-blur-xl",
      )}
    >
      <div className={fadeIn}>
        <MissionSignature />
      </div>
      {scene === null ? null : (
        <div className={fadeIn}>
          <MissionSceneArt scene={scene} />
        </div>
      )}
    </div>
  );
}
