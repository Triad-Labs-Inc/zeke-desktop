import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import type {
  SlidesExportAnswer,
  SlidesExportFormat,
  SlidesOutput,
  SlidesOutputSnapshot,
} from "./slidesOutput.ts";

/**
 * A `SlidesOutput` for a deck in this window: presenter view through the
 * main process (`window.zeke`), export through `exportDeck`, which the host
 * supplies. It follows whether presenter view is offered only while
 * something listens.
 */
export const createWindowSlidesOutput = (options: {
  /** The window's presenter view calls; `undefined` where there are none. */
  readonly presenter: SlidesPresenterZekeApi | undefined;
  readonly exportDeck: (format: SlidesExportFormat) => Promise<SlidesExportAnswer>;
}): SlidesOutput => {
  const { presenter } = options;
  let snapshot: SlidesOutputSnapshot = { presenterViewOffered: false, exporting: false };
  const listeners = new Set<() => void>();
  let stopFollowing: (() => void) | null = null;

  const update = (next: Partial<SlidesOutputSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) {
      listener();
    }
  };

  const follow = () => {
    if (presenter === undefined) {
      return;
    }
    let current = true;
    const stop = presenter.onPresenterViewOfferedChanged((offered) => {
      update({ presenterViewOffered: offered });
    });
    void presenter.isPresenterViewOffered().then((offered) => {
      if (current) {
        update({ presenterViewOffered: offered });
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
    startPresenterView: async (presentation) => {
      if (presenter === undefined) {
        return "Presenter view is not available here.";
      }
      const answer = await presenter.startPresenterView(presentation);
      return answer.ok ? null : answer.message;
    },
    endPresenterView: () => {
      void presenter?.endPresenterView();
    },
    onPresenterViewEnded: (listener) => presenter?.onPresenterViewEnded(listener) ?? (() => {}),
    exportDeck: async (format) => {
      update({ exporting: true });
      try {
        return await options.exportDeck(format);
      } finally {
        update({ exporting: false });
      }
    },
  };
};
