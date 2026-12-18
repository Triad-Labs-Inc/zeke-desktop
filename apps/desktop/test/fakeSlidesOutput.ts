import type {
  SlidesPresenterEnded,
  SlidesPresenterStart,
  SlidesPresenterZekeApi,
} from "../src/slidesPresenterIpc.ts";
import type {
  SlidesExportAnswer,
  SlidesExportFormat,
  SlidesOutput,
} from "../src/renderer/lib/slidesOutput.ts";
import { createWindowSlidesOutput } from "../src/renderer/lib/windowSlidesOutput.ts";

/**
 * The window's presenter view calls, without a main process: whether a
 * second display is there is set by the test, which also ends presenter
 * view as the main process would.
 */
export const fakePresenterApi = (
  options: {
    readonly offered?: boolean;
    /** Each start answers only once the test calls `answerStart`. */
    readonly holdStarts?: boolean;
  } = {},
) => {
  let offered = options.offered ?? false;
  const heldAnswers: Array<() => void> = [];
  const offeredListeners = new Set<(offered: boolean) => void>();
  const endedListeners = new Set<(ended: SlidesPresenterEnded) => void>();
  const started: Array<SlidesPresenterStart> = [];
  /** The presentations the window asked to end, in order. */
  const endedIds: Array<number> = [];
  const api: SlidesPresenterZekeApi = {
    isPresenterViewOffered: async () => offered,
    onPresenterViewOfferedChanged: (listener) => {
      offeredListeners.add(listener);
      return () => offeredListeners.delete(listener);
    },
    startPresenterView: async (request) => {
      started.push(request);
      const presentationId = started.length;
      if (options.holdStarts === true) {
        await new Promise<void>((resolve) => heldAnswers.push(resolve));
      }
      return offered
        ? { ok: true, presentationId }
        : { ok: false, message: "Presenter view needs a second display." };
    },
    endPresenterView: async (presentationId) => {
      endedIds.push(presentationId);
    },
    onPresenterViewEnded: (listener) => {
      endedListeners.add(listener);
      return () => endedListeners.delete(listener);
    },
  };
  return {
    api,
    started,
    endedIds,
    /** Answers the oldest start still held. */
    answerStart: () => heldAnswers.shift()?.(),
    setOffered(next: boolean) {
      offered = next;
      for (const listener of offeredListeners) listener(next);
    },
    /** Ends presentation `presentationId`, the latest started by default, at a slide. */
    end(at: Omit<SlidesPresenterEnded, "presentationId">, presentationId = started.length) {
      for (const listener of endedListeners) listener({ ...at, presentationId });
    },
    listenerCount: () => offeredListeners.size + endedListeners.size,
  };
};

/** A `SlidesOutput` for the editor's tests; export answers with `exportDeck`. */
export const fakeSlidesOutput = (
  options: {
    readonly presenter?: SlidesPresenterZekeApi;
    readonly exportDeck?: (format: SlidesExportFormat) => Promise<SlidesExportAnswer>;
  } = {},
): SlidesOutput =>
  createWindowSlidesOutput({
    presenter: options.presenter,
    exportDeck:
      options.exportDeck ??
      (async () => ({ ok: false, message: "Export is not part of this test." })),
  });
