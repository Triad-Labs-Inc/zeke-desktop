import type { DocKind } from "@zeke/shared/docRules";
import { createContext, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { DocSessionState } from "../../docsIpc.ts";
import type { StudioPrivateCopyZekeApi } from "../../studioPrivateCopyIpc.ts";
import { studioPrivateCopyKindOf, studioPrivateCopyNotices } from "../../studioPrivateCopyKinds.ts";
import { studioNameWithoutExtension } from "../../studioPublishKinds.ts";
import { isEnded } from "./docCapabilities.ts";

/**
 * "Take a private copy" of an open Space document, for any kind Studio can
 * hold (`studioPrivateCopyKinds.ts`), as board E30 draws it: the person
 * confirms and names the copy, the page gives its Yjs copy's whole state,
 * main saves it into Studio's library under that name, and the page says
 * so with a way to open it there. Nothing is written to the document or its room,
 * so nobody else can tell a copy was taken.
 */

/** Opens a Studio library file in Studio: provided where a Space document can be copied. */
export const OpenStudioFileContext = createContext<((fileId: string) => void) | null>(null);

/**
 * Whether a copy can be taken now: anyone who can view the document can,
 * once it is open and readable, with something in it. Never while it is
 * opening, once access ended or it was deleted, or in a format this app
 * cannot read.
 */
export const canTakePrivateCopyOf = (
  docKind: DocKind,
  state: DocSessionState | null,
  hasContent: boolean,
): boolean =>
  studioPrivateCopyKindOf(docKind) !== undefined &&
  state !== null &&
  state.status !== "connecting" &&
  !isEnded(state) &&
  !state.unsupportedFormat &&
  hasContent;

export type PrivateCopyStatus =
  | { readonly step: "idle" }
  | { readonly step: "confirming" }
  | { readonly step: "saving" }
  | {
      readonly step: "saved";
      readonly fileId: string;
      /** The copy's name in Studio, without Studio's own extension. */
      readonly displayName: string;
    }
  | { readonly step: "failed"; readonly message: string; readonly canTryAgain: boolean };

export interface PrivateCopySource {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
  readonly docKind: DocKind;
  readonly title: string;
  readonly spaceId: string | null;
  readonly spaceName: string | null;
}

export interface PrivateCopyController {
  readonly status: PrivateCopyStatus;
  /** The kind's noun, for the page's words. */
  readonly noun: string;
  /** Asks to confirm and name the copy first; ignored while one saves. */
  readonly ask: () => void;
  /**
   * Saves a copy of `state()`, the document's whole Yjs state now, named
   * `copyTitle` in Studio (the last name asked, or the document's title,
   * when left out, as Try again does); ignored while one saves.
   */
  readonly take: (copyTitle?: string) => void;
  readonly dismiss: () => void;
}

/**
 * A page's private copy: what it says, and Take (again, after a failure).
 * `state` is read when the person asks, so the copy is what they see then.
 */
export function usePrivateCopy(
  source: PrivateCopySource,
  state: () => Uint8Array | null,
  api: Pick<StudioPrivateCopyZekeApi, "takeStudioPrivateCopy"> = window.zeke,
): PrivateCopyController {
  const [status, setStatus] = useState<PrivateCopyStatus>({ step: "idle" });
  const saving = useRef(false);
  const lastCopyTitle = useRef<string | undefined>(undefined);
  const noun = studioPrivateCopyKindOf(source.docKind)?.noun ?? "document";
  // `take` stays the same function, so what it is handed to does not render again.
  const latest = useRef({ source, state, api, noun });
  useLayoutEffect(() => {
    latest.current = { source, state, api, noun };
  });
  const take = useCallback((copyTitle?: string) => {
    if (saving.current) {
      return;
    }
    if (copyTitle !== undefined) {
      lastCopyTitle.current = copyTitle;
    }
    const chosen = lastCopyTitle.current?.trim();
    const now = latest.current;
    const bytes = now.state();
    if (bytes === null) {
      setStatus({
        step: "failed",
        message: studioPrivateCopyNotices.notCopyable(now.noun),
        canTryAgain: false,
      });
      return;
    }
    saving.current = true;
    setStatus({ step: "saving" });
    now.api
      .takeStudioPrivateCopy({
        expectedScope: { accountId: now.source.accountId, workspaceId: now.source.workspaceId },
        docId: now.source.docId,
        docKind: now.source.docKind,
        title: now.source.title,
        ...(chosen === undefined || chosen === "" ? {} : { copyTitle: chosen }),
        spaceId: now.source.spaceId,
        spaceName: now.source.spaceName ?? "",
        state: bytes,
      })
      .then(
        (answer) =>
          setStatus(
            answer.status === "saved"
              ? {
                  step: "saved",
                  fileId: answer.fileId,
                  displayName: studioNameWithoutExtension(answer.displayName),
                }
              : {
                  step: "failed",
                  message: answer.message,
                  canTryAgain: answer.reason === "failed",
                },
          ),
        () =>
          setStatus({
            step: "failed",
            message: studioPrivateCopyNotices.failed,
            canTryAgain: true,
          }),
      )
      .finally(() => {
        saving.current = false;
      });
  }, []);
  const ask = useCallback(() => {
    if (!saving.current) {
      setStatus({ step: "confirming" });
    }
  }, []);
  const dismiss = useCallback(() => setStatus({ step: "idle" }), []);
  return { status, noun, ask, take, dismiss };
}
