/**
 * What a file held that its document does not, for that document's page to
 * say once, when it is first opened, however long after. Kept in the
 * window's own `localStorage`, by the document's id and without the file's
 * name, so it outlives a restart; storage that is blocked or full keeps
 * them for this run only.
 */
const keyOf = (accountId: string, workspaceId: string) =>
  `zeke.addedFileNotes.${accountId}.${workspaceId}`;

/** The most kept in a workspace: the oldest go first. */
const mostKept = 100;

export const addedFileNotes = (() => {
  const inMemory = new Map<string, string>();
  const listeners = new Set<() => void>();
  const read = (key: string): ReadonlyArray<readonly [docId: string, note: string]> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(inMemory.get(key) ?? window.localStorage.getItem(key) ?? "[]");
    } catch {
      return [];
    }
    return Array.isArray(parsed)
      ? parsed.flatMap((each: unknown) =>
          Array.isArray(each) && typeof each[0] === "string" && typeof each[1] === "string"
            ? [[each[0], each[1]] as const]
            : [],
        )
      : [];
  };
  const write = (key: string, notes: ReadonlyArray<readonly [string, string]>) => {
    const raw = JSON.stringify(notes.slice(-mostKept));
    try {
      if (notes.length === 0) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, raw);
      inMemory.delete(key);
    } catch {
      inMemory.set(key, raw);
    }
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    of: (accountId: string, workspaceId: string, docId: string): string | null =>
      read(keyOf(accountId, workspaceId)).find(([id]) => id === docId)?.[1] ?? null,
    keep: (accountId: string, workspaceId: string, docId: string, note: string) => {
      const key = keyOf(accountId, workspaceId);
      write(key, [...read(key).filter(([id]) => id !== docId), [docId, note]]);
    },
    forget: (accountId: string, workspaceId: string, docId: string) => {
      const key = keyOf(accountId, workspaceId);
      write(
        key,
        read(key).filter(([id]) => id !== docId),
      );
    },
  };
})();
