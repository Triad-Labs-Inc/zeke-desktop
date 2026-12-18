import type { SlidesPresenterZekeApi } from "../../slidesPresenterIpc.ts";
import type {
  SlidesExportAnswer,
  SlidesExportFormat,
  SlidesOutput,
  SlidesOutputSnapshot,
} from "./slidesOutput.ts";

/** Whether the host is busy with an export, and every change of it. */
export interface SlidesExportBusy {
  readonly get: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * A `SlidesOutput` for a deck in this window: presenter view through the
 * main process, export through `exportDeck`, both supplied by the host,
 * which also says when it is busy exporting. It follows whether presenter
 * view is offered, and the host's busy state, only while something listens.
 */
export const createWindowSlidesOutput = (options: {
  /** The window's presenter view calls; `undefined` where there are none. */
  readonly presenter: SlidesPresenterZekeApi | undefined;
  readonly exportDeck: (format: SlidesExportFormat) => Promise<SlidesExportAnswer>;
  readonly busy: SlidesExportBusy;
}): SlidesOutput => {
  const { presenter, busy } = options;
  let offered = false;
  let snapshot: SlidesOutputSnapshot = { presenterViewOffered: false, exporting: busy.get() };
  const listeners = new Set<() => void>();
  let stopFollowing: (() => void) | null = null;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const follow = () => {
    let current = true;
    const stopBusy = busy.subscribe(notify);
    const stopOffered =
      presenter?.onPresenterViewOfferedChanged((next) => {
        offered = next;
        notify();
      }) ?? (() => undefined);
    void presenter?.isPresenterViewOffered().then((next) => {
      if (current) {
        offered = next;
        notify();
      }
    });
    stopFollowing = () => {
      current = false;
      stopBusy();
      stopOffered();
    };
  };

  return {
    // A new object only when something changed, as `useSyncExternalStore` needs.
    getSnapshot: () => {
      const exporting = busy.get();
      if (snapshot.presenterViewOffered !== offered || snapshot.exporting !== exporting) {
        snapshot = { presenterViewOffered: offered, exporting };
      }
      return snapshot;
    },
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
    endPresenterView: () => {
      void presenter?.endPresenterView();
    },
    onPresenterViewEnded: (listener) => presenter?.onPresenterViewEnded(listener) ?? (() => {}),
    exportDeck: options.exportDeck,
  };
};
