import type { SpacesViewEncoded, StudioScope } from "@zeke/shared";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  StudioPublishAnswer,
  StudioPublishedCopy,
  StudioPublishFailureReason,
  StudioPublishZekeApi,
} from "../../studioPublishIpc.ts";
import { studioPublishNotices } from "../../studioPublishKinds.ts";
import { makeClientRequestId } from "./studioStoreTypes.ts";

/**
 * The publish dialog's steps, the same for every kind of Studio document:
 * choose a Space and a title, publish (Cancel), then published, or failed
 * with Try again.
 *
 * One request id stands for one publish the person means: made when the
 * dialog opens, kept through a Cancel and a failure Try again can retry
 * (so the server answers the same document, never a second one), and made
 * anew when the Space or the title changes, or when an answer ends that
 * publish for sure: published, or any failure Try again cannot retry
 * (`canTryAgain`). The main process may have sent that id, or one it
 * minted in its place, and forgets its kept id on a sure answer: sent
 * again, the id could answer a copy made earlier, of other content.
 * Closing the dialog drops it; it opens with a new one. When a publish of
 * the file into a Space ended
 * without a sure answer (the server unreachable, or Cancel), the main
 * process keeps its request id and sends that one instead, whatever the
 * window's, until the server answers for sure (`studioPublish.ts`).
 */

export type StudioPublishStep =
  | { readonly step: "choose"; readonly notice: string | null }
  | { readonly step: "publishing"; readonly cancelling: boolean }
  | {
      readonly step: "failed";
      readonly reason: StudioPublishFailureReason;
      readonly message: string;
    }
  | { readonly step: "published"; readonly copy: StudioPublishedCopy };

export interface StudioPublishState {
  readonly spaceId: string | null;
  readonly title: string;
  readonly requestId: string;
  readonly current: StudioPublishStep;
}

export type StudioPublishAction =
  | { readonly type: "choose-space"; readonly spaceId: string; readonly requestId: string }
  | { readonly type: "edit-title"; readonly title: string; readonly requestId: string }
  | { readonly type: "start" }
  | { readonly type: "cancelling" }
  | {
      readonly type: "answered";
      readonly answer: StudioPublishAnswer;
      /** A fresh id, for the next publish when this answer ends this one for sure. */
      readonly requestId: string;
    }
  | { readonly type: "back" };

export const initialStudioPublishState = (
  title: string,
  spaceId: string | null,
  requestId: string,
): StudioPublishState => ({
  spaceId,
  title,
  requestId,
  current: { step: "choose", notice: null },
});

/**
 * Whether Try again can send the same publish again as it is: only after
 * the network or the server failed (`StudioPublishFailureReason`). Any
 * other reason needs a change first, made from Back.
 */
export const canTryAgain = (reason: StudioPublishFailureReason) =>
  reason === "unreachable" || reason === "failed";

const isBusy = (state: StudioPublishState) => state.current.step === "publishing";

export const studioPublishReducer = (
  state: StudioPublishState,
  action: StudioPublishAction,
): StudioPublishState => {
  switch (action.type) {
    case "choose-space":
      return isBusy(state) || state.spaceId === action.spaceId
        ? state
        : {
            ...state,
            spaceId: action.spaceId,
            requestId: action.requestId,
            current: { step: "choose", notice: null },
          };
    case "edit-title":
      return isBusy(state) || state.title === action.title
        ? state
        : {
            ...state,
            title: action.title,
            requestId: action.requestId,
            current: { step: "choose", notice: null },
          };
    case "start":
      return isBusy(state) || state.spaceId === null
        ? state
        : { ...state, current: { step: "publishing", cancelling: false } };
    case "cancelling":
      return isBusy(state)
        ? { ...state, current: { step: "publishing", cancelling: true } }
        : state;
    case "answered": {
      if (!isBusy(state)) {
        return state;
      }
      const { answer } = action;
      if (answer.status === "published") {
        return {
          ...state,
          requestId: action.requestId,
          current: { step: "published", copy: answer.copy },
        };
      }
      if (answer.status === "cancelled") {
        return { ...state, current: { step: "choose", notice: studioPublishNotices.cancelled } };
      }
      return {
        ...state,
        requestId: canTryAgain(answer.reason) ? state.requestId : action.requestId,
        current: { step: "failed", reason: answer.reason, message: answer.message },
      };
    }
    case "back":
      return state.current.step === "failed"
        ? { ...state, current: { step: "choose", notice: null } }
        : state;
  }
  // A new action fails to compile here until it is handled above.
  return action satisfies never;
};

/** A Space of the Studio workspace, as the publish dialog lists it. */
export interface StudioPublishTarget {
  readonly id: string;
  readonly name: string;
  readonly memberCount: number;
  /** The person's role in it: only `edit` can take a copy. */
  readonly role: "edit" | "comment" | "view";
}

/**
 * The Spaces of the Studio scope's workspace, the ones where the person can
 * edit first, each by name: the others are listed too, dimmed, so nobody
 * wonders where a Space went (board E29). `undefined` while the list is not
 * loaded for that workspace.
 */
export const publishSpacesFor = (
  view: SpacesViewEncoded | undefined,
  scope: StudioScope | null,
): ReadonlyArray<StudioPublishTarget> | undefined => {
  const workspace = view?.workspace ?? null;
  if (
    scope === null ||
    workspace === null ||
    workspace.accountId !== scope.accountId ||
    workspace.workspaceId !== scope.workspaceId
  ) {
    return undefined;
  }
  if (workspace.status !== "loaded" && workspace.spaces.length === 0) {
    return undefined;
  }
  return workspace.spaces
    .map((space) => ({
      id: space.id,
      name: space.name,
      memberCount: space.memberCount,
      role: space.role,
    }))
    .toSorted(
      (a, b) =>
        Number(b.role === "edit") - Number(a.role === "edit") || a.name.localeCompare(b.name),
    );
};

/** Whether the person can publish into `space`. */
export const canPublishInto = (space: StudioPublishTarget) => space.role === "edit";

export type StudioPublishApi = Pick<
  StudioPublishZekeApi,
  "publishStudioDocument" | "cancelStudioPublish"
>;

/** The content a file is shown with, where publishing sends no other (`StudioPublishRequest`). */
export interface StudioShownContent {
  readonly sha256: string;
  /** Shows the newest content instead; ends once it is shown, or could not be read. */
  readonly refresh: () => Promise<void>;
}

export interface StudioPublishController {
  readonly state: StudioPublishState;
  /** The file changed, and its new content is still loading: Back waits for it. */
  readonly refreshing: boolean;
  readonly chooseSpace: (spaceId: string) => void;
  readonly editTitle: (title: string) => void;
  /** Publishes, or on Try again publishes again under the same request id. */
  readonly publish: () => void;
  readonly cancel: () => void;
  /** From a failure back to choosing, keeping the request id until something changes. */
  readonly back: () => void;
}

/**
 * The dialog's state and actions for publishing `fileId`. Mount it when the
 * dialog opens and unmount it when it closes, so each opening has a request
 * id of its own.
 */
export function useStudioPublish(options: {
  readonly api: StudioPublishApi;
  readonly fileId: string;
  readonly title: string;
  readonly spaceId: string | null;
  readonly expectedScope: StudioScope | null;
  readonly content?: StudioShownContent | undefined;
  readonly onPublished?: (copy: StudioPublishedCopy) => void;
  readonly newRequestId?: () => string;
}): StudioPublishController {
  const newRequestId = options.newRequestId ?? makeClientRequestId;
  const [state, dispatch] = useReducer(studioPublishReducer, undefined, () =>
    initialStudioPublishState(options.title, options.spaceId, newRequestId()),
  );
  const latest = useRef({ state, options });
  useEffect(() => {
    latest.current = { state, options };
  });
  // What the person has seen: as the dialog opened, and again once told that it changed.
  const seen = useRef({ title: options.title, sha256: options.content?.sha256 });
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Closed while it runs: nothing would show its answer, so it stops.
      const { state: last, options: current } = latest.current;
      if (last.current.step === "publishing") {
        void current.api.cancelStudioPublish({ requestId: last.requestId }).catch(() => false);
      }
    };
  }, []);

  const publish = useCallback(() => {
    const { state: now, options: current } = latest.current;
    if (now.spaceId === null || now.current.step === "publishing") {
      return;
    }
    dispatch({ type: "start" });
    const request = {
      requestId: now.requestId,
      fileId: current.fileId,
      spaceId: now.spaceId,
      title: now.title,
      ...(current.expectedScope === null ? {} : { expectedScope: current.expectedScope }),
      ...(seen.current.sha256 === undefined ? {} : { contentSha256: seen.current.sha256 }),
    };
    current.api.publishStudioDocument(request).then(
      (answer) => {
        if (!mounted.current) {
          return;
        }
        dispatch({ type: "answered", answer, requestId: newRequestId() });
        const { content } = latest.current.options;
        if (answer.status === "failed" && answer.reason === "changed" && content !== undefined) {
          // Asked for here: a file edited on disk may bring no news of a new version.
          setRefreshing(true);
          const refreshed = () => {
            if (mounted.current) setRefreshing(false);
          };
          content.refresh().then(refreshed, refreshed);
        }
        if (answer.status === "published") {
          latest.current.options.onPublished?.(answer.copy);
        }
      },
      () => {
        if (mounted.current) {
          dispatch({
            type: "answered",
            answer: {
              status: "failed",
              reason: "failed",
              message: studioPublishNotices.failed,
            },
            requestId: newRequestId(),
          });
        }
      },
    );
  }, [newRequestId]);

  const cancel = useCallback(() => {
    const { state: now, options: current } = latest.current;
    if (now.current.step !== "publishing") {
      return;
    }
    dispatch({ type: "cancelling" });
    void current.api.cancelStudioPublish({ requestId: now.requestId }).catch(() => false);
  }, []);

  return {
    state,
    refreshing,
    chooseSpace: useCallback(
      (spaceId: string) => dispatch({ type: "choose-space", spaceId, requestId: newRequestId() }),
      [newRequestId],
    ),
    editTitle: useCallback(
      (title: string) => dispatch({ type: "edit-title", title, requestId: newRequestId() }),
      [newRequestId],
    ),
    publish,
    cancel,
    back: useCallback(() => {
      if (refreshing) {
        return;
      }
      // As last drawn: content that arrives after this is not seen yet, and is refused again.
      const { state: now, options: current } = latest.current;
      dispatch({ type: "back" });
      if (now.current.step === "failed" && now.current.reason === "changed") {
        // A name the person never touched follows the file's title.
        if (now.title === seen.current.title) {
          dispatch({ type: "edit-title", title: current.title, requestId: newRequestId() });
        }
        seen.current = { title: current.title, sha256: current.content?.sha256 };
      }
    }, [newRequestId, refreshing]),
  };
}

/** When a copy was published, as people read it: "18 Dec 2026, 14:05". */
export const publishedWhen = (publishedAt: string, locale?: string) => {
  const date = new Date(publishedAt);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(locale, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
};

/** The day a copy was published, as its Studio document says it: "17 Dec". */
export const publishedDay = (publishedAt: string, locale?: string) => {
  const date = new Date(publishedAt);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(locale, { day: "numeric", month: "short" });
};
