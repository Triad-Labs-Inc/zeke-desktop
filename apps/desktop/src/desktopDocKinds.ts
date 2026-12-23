import { type DocKind, withDocKinds } from "@zeke/shared/docRules";

/**
 * The document kinds this build opens and makes. Main asks every route
 * that lists, searches or opens docs with them
 * (`main/serverApi/docKindsRoutes.ts`), so the server shows a kind only to
 * builds that name it: an older one, or the phone, never sees a kind it
 * cannot open.
 */
export const creatableDocKinds = [
  "doc",
  "slides",
  "sheets",
  "whiteboard",
] as const satisfies ReadonlyArray<DocKind>;

/** A kind of document this build makes (a Space's New menu). */
export type CreatableDocKind = (typeof creatableDocKinds)[number];

export const desktopDocKinds: ReadonlyArray<DocKind> = creatableDocKinds;

/** `path` (a route or a socket address) asking for {@link desktopDocKinds}. */
export const withDesktopDocKinds = (path: string) => withDocKinds(path, desktopDocKinds);
