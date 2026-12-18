/**
 * What to tell the person once a rescue copy ("Save as a new private
 * deck") opens, by the new doc's id: some of its pictures could not be
 * kept. A small store outside React, because the page that saved the copy
 * gives way to the copy's own page, which shows it until dismissed.
 */
export const savedCopyNotices = (() => {
  let notices: ReadonlyMap<string, string> = new Map();
  const listeners = new Set<() => void>();
  const publish = (next: ReadonlyMap<string, string>) => {
    notices = next;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    of: (docId: string): string | null => notices.get(docId) ?? null,
    show: (docId: string, notice: string) => {
      if (notices.get(docId) !== notice) {
        publish(new Map([...notices, [docId, notice]]));
      }
    },
    dismiss: (docId: string) => {
      if (notices.has(docId)) {
        const next = new Map(notices);
        next.delete(docId);
        publish(next);
      }
    },
    /** Forgets every notice (tests). */
    reset: () => {
      if (notices.size > 0) {
        publish(new Map());
      }
    },
  };
})();
