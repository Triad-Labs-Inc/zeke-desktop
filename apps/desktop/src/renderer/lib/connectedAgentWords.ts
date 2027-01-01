import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import type {
  ConnectedAgentDetailsEncoded,
  ConnectedAgentEncoded,
} from "../../connectedAgentsIpc.ts";
import { formatDay } from "./days.ts";

/** The words of Settings › Connected agents. */

type Agent = ConnectedAgentEncoded;

const minute = 60_000;
const hour = 60 * minute;

const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0);

/** "4 min ago", "Yesterday", "3 weeks ago", then the day; `null` is "Not used yet". */
export const lastUsedWords = (lastUsedAt: string | null, now: number): string => {
  if (lastUsedAt === null) {
    return "Not used yet";
  }
  const then = new Date(lastUsedAt).getTime();
  const elapsed = now - then;
  if (elapsed < minute) {
    return "Just now";
  }
  if (elapsed < hour) {
    return `${Math.floor(elapsed / minute)} min ago`;
  }
  // Rounded, since a day the clocks change is not 24 hours.
  const days = Math.round((midnight(now) - midnight(then)) / (24 * hour));
  if (days === 0) {
    const hours = Math.floor(elapsed / hour);
    return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  }
  if (days === 1) {
    return "Yesterday";
  }
  if (days < 7) {
    return `${days} days ago`;
  }
  const weeks = Math.floor(days / 7);
  return weeks === 1 ? "1 week ago" : weeks < 9 ? `${weeks} weeks ago` : formatDay(lastUsedAt);
};

const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });
const dayYearFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
});

/** "30 December", with the year once it is another one. */
export const dayWords = (at: string, now: number): string => {
  const then = new Date(at);
  const sameYear = then.getFullYear() === new Date(now).getFullYear();
  return (sameYear ? dayFormat : dayYearFormat).format(then);
};

/** "Connected on 30 December". */
export const connectedOnWords = (connectedAt: string, now: number): string =>
  `Connected on ${dayWords(connectedAt, now)}`;

/** "used 4 min ago", for the middle of a line. */
export const usedWords = (lastUsedAt: string | null, now: number): string => {
  const used = lastUsedWords(lastUsedAt, now);
  const lower = `${used[0]?.toLowerCase()}${used.slice(1)}`;
  return lastUsedAt === null ? lower : `used ${lower}`;
};

/** "Connected on 30 December · used 4 min ago". */
export const connectedWords = (agent: Agent, now: number): string =>
  `${connectedOnWords(agent.connectedAt, now)} · ${usedWords(agent.lastUsedAt, now)}`;

export const abilityWords = ({ canSend, canEdit }: Agent): string =>
  canSend
    ? canEdit
      ? "Reads, sends and edits"
      : "Reads and sends"
    : canEdit
      ? "Reads and edits"
      : "Reads";

/** Where it was allowed until agents were turned off and on again: it waits for the person there. */
export const waitingWorkspaces = (agent: Agent) =>
  agent.workspaces.filter((workspace) => workspace.mustAllowAgain && !workspace.turnedOff);

/** Where it would work if an admin had not turned connected agents off. */
export const turnedOffWorkspaces = (agent: Agent) =>
  agent.workspaces.filter(
    (workspace) => workspace.turnedOff && (workspace.allowed || workspace.mustAllowAgain),
  );

const working = (agent: Agent) =>
  agent.workspaces.filter((workspace) => workspace.allowed && !workspace.turnedOff);

/** The list's column: one name, a count, or all of them. */
export const placesInShort = (agent: Agent): string => {
  const places = working(agent);
  const [first] = places;
  return first === undefined
    ? "Nowhere now"
    : agent.allWorkspaces
      ? "All workspaces"
      : places.length === 1
        ? first.name
        : `${places.length} workspaces`;
};

const listed = (names: ReadonlyArray<string>, most: number): string => {
  const shown = names.slice(0, most);
  const more = names.length - shown.length;
  return more > 0
    ? `${shown.join(", ")} and ${more} more`
    : shown.length < 2
      ? (shown[0] ?? "")
      : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

export const placesInFull = (agent: Agent): string =>
  agent.allWorkspaces
    ? "All your workspaces, and any you join later"
    : working(agent).length === 0
      ? "None right now"
      : listed(
          working(agent).map((workspace) => workspace.name),
          3,
        );

/** "Jonah Park, in Fernhill Labs"; the workspace is left out when they are in several. */
export const openDmWords = (
  agent: Agent,
  dms: ConnectedAgentDetailsEncoded["dms"],
  viewerId: string,
): string => {
  const open = dms.flatMap(({ workspaceId, conversations }) =>
    conversations
      .filter((conversation) => conversation.isOpen)
      .map((conversation) => ({ workspaceId, title: conversationTitleOf(conversation, viewerId) })),
  );
  const [first] = open;
  if (first === undefined) {
    return "None. It reads only the ones you turn on.";
  }
  const names = listed(
    open.map((dm) => dm.title),
    2,
  );
  const place = agent.workspaces.find((workspace) => workspace.id === first.workspaceId);
  return place !== undefined && open.every((dm) => dm.workspaceId === place.id)
    ? `${names}, in ${place.name}`
    : names;
};

/** What Zeke knows of an app it does not know by name; `null` for one it does. */
export const notVerifiedWords = ({ verified }: Agent): string | null =>
  verified.kind === "known"
    ? null
    : verified.kind === "published"
      ? `Not verified. ${verified.host} says this app is its own. Zeke hasn't checked it.`
      : "Not verified. This app gave its own name, and Zeke hasn't checked it.";

/** Board 9's question, by how many people have an agent working there. */
export const turnOffWords = (people: number, workspaceName: string): string =>
  `${people === 1 ? "1 person uses one" : `${people} people use one`} in ${workspaceName}. All of them stop working here now. If you turn this on again, people have to allow this workspace again.`;
