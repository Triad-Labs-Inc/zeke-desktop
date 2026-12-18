import { type DocKind, withDocKinds } from "@zeke/shared/docRules";

/**
 * The document kinds this build opens and makes: prose docs and workbooks.
 * Main asks every route that lists, searches or opens docs with them
 * (`main/serverApi/docKindsRoutes.ts`), so the server shows this build
 * workbooks while older builds and the phone, which name no kinds, never
 * see one. Decks join once this build has an editor for them.
 */
export const creatableDocKinds = ["doc", "sheets"] as const satisfies ReadonlyArray<DocKind>;

/** A kind of document this build makes (a Space's New menu). */
export type CreatableDocKind = (typeof creatableDocKinds)[number];

export const desktopDocKinds: ReadonlyArray<DocKind> = creatableDocKinds;

/** `path` (a route or a socket address) asking for {@link desktopDocKinds}. */
export const withDesktopDocKinds = (path: string) => withDocKinds(path, desktopDocKinds);
