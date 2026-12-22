import type { DocKind } from "@zeke/shared/docRules";
import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DocSessionState } from "../../docsIpc.ts";
import type { PrivateCopyCards, StudioPrivateCopyZekeApi } from "../../studioPrivateCopyIpc.ts";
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
  /** What a whiteboard's cards show is loading; nothing is saved yet. */
  | { readonly step: "loading"; readonly share: number }
  /** Some of it could not be: the person chooses whether to go on without it. */
  | { readonly step: "incomplete"; readonly failed: number }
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
  /** From `incomplete`: saves the copy without what could not be loaded. */
  readonly takeWithout: () => void;
  /** Also stops a copy that is still loading: nothing of it is kept. */
  readonly dismiss: () => void;
}

/** What a whiteboard's cards show, loaded for the copy; `failed` counts those that could not be. */
export type LoadCopyCards = (
  signal: AbortSignal,
  onProgress: (share: number) => void,
) => Promise<{ readonly content: PrivateCopyCards; readonly failed: number }>;

interface Taking {
  readonly source: PrivateCopySource;
  readonly copyTitle: string | undefined;
  readonly state: Uint8Array;
  readonly cards: PrivateCopyCards | undefined;
}

/**
 * A page's private copy: what it says, and Take (again, after a failure).
 * `state` is read when the person asks, so the copy is what they see then.
 * `cardsOf`, for a whiteboard, answers at the same moment how to load what
 * its cards show; `null` when it has none.
 */
export function usePrivateCopy(
  source: PrivateCopySource,
  state: () => Uint8Array | null,
  api: Pick<StudioPrivateCopyZekeApi, "takeStudioPrivateCopy"> = window.zeke,
  cardsOf: () => LoadCopyCards | null = noCards,
): PrivateCopyController {
  const [status, setStatus] = useState<PrivateCopyStatus>({ step: "idle" });
  const saving = useRef(false);
  const loading = useRef<AbortController | null>(null);
  const incomplete = useRef<Taking | null>(null);
  const lastCopyTitle = useRef<string | undefined>(undefined);
  const noun = studioPrivateCopyKindOf(source.docKind)?.noun ?? "document";
  // `take` stays the same function, so what it is handed to does not render again.
  const latest = useRef({ source, state, api, noun, cardsOf });
  useLayoutEffect(() => {
    latest.current = { source, state, api, noun, cardsOf };
  });
  const stopLoading = useCallback(() => {
    loading.current?.abort();
    loading.current = null;
    incomplete.current = null;
  }, []);
  // The page may close, or the workspace switch, while it loads.
  useEffect(() => stopLoading, [stopLoading]);
  const save = useCallback((taking: Taking) => {
    saving.current = true;
    setStatus({ step: "saving" });
    const { copyTitle, cards } = taking;
    latest.current.api
      .takeStudioPrivateCopy({
        expectedScope: {
          accountId: taking.source.accountId,
          workspaceId: taking.source.workspaceId,
        },
        docId: taking.source.docId,
        docKind: taking.source.docKind,
        title: taking.source.title,
        ...(copyTitle === undefined || copyTitle === "" ? {} : { copyTitle }),
        spaceId: taking.source.spaceId,
        spaceName: taking.source.spaceName ?? "",
        state: taking.state,
        ...(cards === undefined ? {} : { cards }),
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
  const take = useCallback(
    (copyTitle?: string) => {
      if (saving.current || loading.current !== null) {
        return;
      }
      if (copyTitle !== undefined) {
        lastCopyTitle.current = copyTitle;
      }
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
      const taking = {
        source: now.source,
        copyTitle: lastCopyTitle.current?.trim(),
        state: bytes,
        cards: undefined,
      };
      const load = now.cardsOf();
      if (load === null) {
        save(taking);
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      loading.current = controller;
      incomplete.current = null;
      setStatus({ step: "loading", share: 0 });
      load(signal, (share) => {
        if (!signal.aborted) setStatus({ step: "loading", share });
      }).then(
        ({ content, failed }) => {
          if (signal.aborted) return;
          loading.current = null;
          const loaded = { ...taking, cards: content };
          if (failed === 0) {
            save(loaded);
            return;
          }
          incomplete.current = loaded;
          setStatus({ step: "incomplete", failed });
        },
        () => {
          if (signal.aborted) return;
          loading.current = null;
          setStatus({
            step: "failed",
            message: studioPrivateCopyNotices.failed,
            canTryAgain: true,
          });
        },
      );
    },
    [save],
  );
  const takeWithout = useCallback(() => {
    const taking = incomplete.current;
    incomplete.current = null;
    if (taking !== null) save(taking);
  }, [save]);
  const ask = useCallback(() => {
    if (!saving.current && loading.current === null) {
      setStatus({ step: "confirming" });
    }
  }, []);
  const dismiss = useCallback(() => {
    stopLoading();
    setStatus({ step: "idle" });
  }, [stopLoading]);
  return { status, noun, ask, take, takeWithout, dismiss };
}

const noCards = () => null;
