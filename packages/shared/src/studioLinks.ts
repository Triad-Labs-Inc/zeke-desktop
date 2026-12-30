import { desktopLinkScheme } from "./desktopSignIn.ts";
import { isTokenUserId } from "./mentionTokens.ts";
import { uuidPattern } from "./uuids.ts";

/**
 * Links to what a Studio message can name:
 * `zeke-desktop://studio/threads/<id>` and `zeke-desktop://studio/projects/<id>`,
 * which live only on this computer, and the workspace's own Spaces, their
 * documents, channels, direct messages and people.
 *
 * They are the app's own links (`desktopSignIn.ts`) and never `https` ones:
 * following one asks no server, and leaves no ID in a server's log. A link holds
 * one ID and nothing else (no title, account, workspace or folder), so it says
 * nothing to whoever it is pasted to. It grants nothing either: whoever reads one
 * looks the ID up in the account and workspace they are already in, and one that
 * is not there is as unknown as one that never existed.
 *
 * This file imports nothing but constants and `mentionTokens.ts`, which imports
 * nothing, so the window can use it.
 */

export const studioLinkKinds = [
  "thread",
  "project",
  "space",
  "doc",
  "channel",
  "dm",
  "person",
] as const;
export type StudioLinkKind = (typeof studioLinkKinds)[number];

/** `doc` is a Space's document of any kind; `dm` a direct message, `person` only who they are. */
export type StudioLinkTarget = {
  readonly [Kind in StudioLinkKind]: { readonly kind: Kind; readonly id: string };
}[StudioLinkKind];

export const studioLinkPaths = {
  thread: "threads",
  project: "projects",
  space: "spaces",
  doc: "docs",
  channel: "channels",
  dm: "dms",
  person: "people",
} as const satisfies Record<StudioLinkKind, string>;

/** `id` as a link of this kind holds it, or `undefined` when none can. */
const linkId = (kind: StudioLinkKind, id: string): string | undefined => {
  // A person's ID is no uuid, and its capitals count (`mentionTokens.ts`).
  if (kind === "person") return isTokenUserId(id) ? id : undefined;
  return uuidPattern.test(id) ? id.toLowerCase() : undefined;
};

/** The link to `target`, or `undefined` when its ID is not of its kind's shape. `scheme` is the running build's. */
export const studioLinkOf = (
  { kind, id }: StudioLinkTarget,
  scheme: string = desktopLinkScheme.installed,
): string | undefined => {
  const written = linkId(kind, id);
  return written === undefined
    ? undefined
    : `${scheme}://studio/${studioLinkPaths[kind]}/${written}`;
};

const schemes = Object.values(desktopLinkScheme).join("|");
const uuid = uuidPattern.source.slice(1, -1);
const uuidPaths = studioLinkKinds
  .filter((kind) => kind !== "person")
  .map((kind) => studioLinkPaths[kind])
  .join("|");

/** One whole link, as a pattern's source without groups to read; for patterns that ignore case. */
export const studioLinkSource = `(?:${schemes})://studio/(?:(?:${uuidPaths})/${uuid}|${studioLinkPaths.person}/[a-z0-9_-]{1,64})`;

const linkPattern = new RegExp(`^${studioLinkSource}$`, "i");

/**
 * What `link` points at, its ID as `studioLinkOf` writes it: exactly one of the
 * links above, of either build, with nothing before or after it. Anything else is
 * `undefined`.
 */
export const readStudioLink = (link: string): StudioLinkTarget | undefined => {
  if (!linkPattern.test(link)) return undefined;
  const [path, id] = link.split("/").slice(-2);
  const kind = studioLinkKinds.find((each) => studioLinkPaths[each] === path?.toLowerCase());
  const written = kind === undefined || id === undefined ? undefined : linkId(kind, id);
  return kind === undefined || written === undefined ? undefined : { kind, id: written };
};

/**
 * The ID in what someone gave as one of these: a link of that kind, also
 * in Markdown, or the ID itself. `undefined` for a link of any other kind. Still only a claim:
 * look it up before believing it.
 */
export const readStudioReference = (
  kind: StudioLinkKind,
  reference: string,
): string | undefined => {
  const given = reference.trim();
  const trimmed = /^\[.*\]\((\S+)\)$/su.exec(given)?.[1] ?? given;
  if (trimmed.includes("://")) {
    const target = readStudioLink(trimmed);
    return target?.kind === kind ? target.id : undefined;
  }
  return trimmed === "" ? undefined : trimmed;
};
