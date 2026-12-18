import { type DocKind, withDocKinds } from "@zeke/shared/docRules";

/**
 * The document kinds this build opens: prose docs and workbooks. Every
 * route that lists, searches or opens docs is asked with them
 * (`docKindsQueryName`), so the server shows this build workbooks while
 * older builds and the phone, which name no kinds, never see one. Decks
 * join once this build has an editor for them.
 */
export const desktopDocKinds: ReadonlyArray<DocKind> = ["doc", "sheets"];

/** `path` (a route or a socket address) asking for {@link desktopDocKinds}. */
export const withDesktopDocKinds = (path: string) => withDocKinds(path, desktopDocKinds);
