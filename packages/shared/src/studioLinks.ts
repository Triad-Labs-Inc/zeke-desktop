import { desktopLinkScheme } from "./desktopSignIn.ts";
import { uuidPattern } from "./uuids.ts";

/**
 * Links to a Studio thread or project:
 * `zeke-desktop://studio/threads/<id>` and `zeke-desktop://studio/projects/<id>`.
 *
 * Studio's chats live only on this computer, so these are the app's own links
 * (`desktopSignIn.ts`) and never `https` ones: following one asks no server,
 * and leaves no ID in a server's log. A link holds one random ID and nothing
 * else (no title, account, workspace or folder), so it says nothing to whoever
 * it is pasted to. It grants nothing either: whoever reads one looks the ID up
 * in the account and workspace they are already in, and one that is not there
 * is as unknown as one that never existed.
 *
 * This file imports nothing but constants, so the window can use it.
 */

export type StudioLinkTarget =
  | { readonly kind: "thread"; readonly id: string }
  | { readonly kind: "project"; readonly id: string };

const pathOfKind = { thread: "threads", project: "projects" } as const;

/** The link to `target`, or `undefined` when its ID is not a uuid. `scheme` is the running build's. */
export const studioLinkOf = (
  target: StudioLinkTarget,
  scheme: string = desktopLinkScheme.installed,
): string | undefined =>
  uuidPattern.test(target.id)
    ? `${scheme}://studio/${pathOfKind[target.kind]}/${target.id.toLowerCase()}`
    : undefined;

const schemes = Object.values(desktopLinkScheme).join("|");
const uuid = uuidPattern.source.slice(1, -1);
const linkPattern = new RegExp(`^(?:${schemes})://studio/(threads|projects)/(${uuid})$`, "i");

/**
 * What `link` points at, its ID lowercased: exactly one of the links above, of
 * either build, with nothing before or after it. Anything else is `undefined`.
 */
export const readStudioLink = (link: string): StudioLinkTarget | undefined => {
  const [, path, id] = linkPattern.exec(link) ?? [];
  if (path === undefined || id === undefined) {
    return undefined;
  }
  const kind = path.toLowerCase() === pathOfKind.thread ? "thread" : "project";
  return { kind, id: id.toLowerCase() };
};

/**
 * The ID in what someone gave as a thread or project: a link of that kind, also
 * in Markdown, or the ID itself. `undefined` for a link of any other kind. Still only a claim:
 * look it up before believing it.
 */
export const readStudioReference = (
  kind: StudioLinkTarget["kind"],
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
