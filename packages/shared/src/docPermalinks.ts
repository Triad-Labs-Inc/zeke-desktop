import { plainPathOn } from "./messagePermalinks.ts";
import { uuidPattern } from "./uuids.ts";

/**
 * The link to one doc, deck, sheet or whiteboard:
 * `<server origin>/workspaces/<workspaceId>/docs/<docId>`, read by the same
 * strict rule as a message's (`messagePermalinks.ts`). Its ids are only a
 * place to look: the server decides who may open what they name.
 */

export interface DocLinkTarget {
  readonly workspaceId: string;
  readonly docId: string;
}

/** The link to doc `target` on the server at `origin`; `undefined` when an id is not a uuid. */
export const docLinkOf = (
  origin: string,
  { workspaceId, docId }: DocLinkTarget,
): string | undefined =>
  uuidPattern.test(workspaceId) && uuidPattern.test(docId)
    ? `${origin}/workspaces/${workspaceId.toLowerCase()}/docs/${docId.toLowerCase()}`
    : undefined;

const uuid = uuidPattern.source.slice(1, -1);
const pathPattern = new RegExp(`^/workspaces/(${uuid})/docs/(${uuid})$`, "i");

/** Where `link` points when it is a doc link on the server at `origin`, ids lowercased. */
export const readDocLink = (link: string, origin: string): DocLinkTarget | undefined => {
  const [, workspaceId, docId] = pathPattern.exec(plainPathOn(link, origin) ?? "") ?? [];
  return workspaceId === undefined || docId === undefined
    ? undefined
    : { workspaceId: workspaceId.toLowerCase(), docId: docId.toLowerCase() };
};
