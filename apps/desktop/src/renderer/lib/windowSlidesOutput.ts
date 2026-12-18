import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import type {
  SlidesExportAnswer,
  SlidesExportFormat,
  SlidesOutput,
  SlidesOutputSnapshot,
} from "./slidesOutput.ts";

/**
 * A `SlidesOutput` for a deck in this window: presenter view through the
 * main process, export through `exportDeck`, both supplied by the host. It
 * follows whether presenter view is offered only while something listens.
 */
export const createWindowSlidesOutput = (options: {
  /** The window's presenter view calls; `undefined` where there are none. */
  readonly presenter: SlidesPresenterZekeApi | undefined;
  readonly exportDeck: (format: SlidesExportFormat) => Promise<SlidesExportAnswer>;
}): SlidesOutput => {
  const { presenter } = options;
  let snapshot: SlidesOutputSnapshot = { presenterViewOffered: false };
  const listeners = new Set<() => void>();
  let stopFollowing: (() => void) | null = null;

  const update = (offered: boolean) => {
    if (snapshot.presenterViewOffered !== offered) {
      snapshot = { presenterViewOffered: offered };
      for (const listener of listeners) {
        listener();
      }
    }
  };

  const follow = () => {
    if (presenter === undefined) {
      return;
    }
    let current = true;
    const stop = presenter.onPresenterViewOfferedChanged(update);
    void presenter.isPresenterViewOffered().then((offered) => {
      if (current) {
        update(offered);
      }
    });
    stopFollowing = () => {
      current = false;
      stop();
    };
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        follow();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopFollowing?.();
          stopFollowing = null;
        }
      };
    },
    startPresenterView: async (presentation) =>
      presenter === undefined
        ? { ok: false, message: "Presenter view is not available here." }
        : presenter.startPresenterView(presentation),
    endPresenterView: (presentationId) => {
      void presenter?.endPresenterView(presentationId);
    },
    onPresenterViewEnded: (listener) => presenter?.onPresenterViewEnded(listener) ?? (() => {}),
    exportDeck: options.exportDeck,
  };
};
