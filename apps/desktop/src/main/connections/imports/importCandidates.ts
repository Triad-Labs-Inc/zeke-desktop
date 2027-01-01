import type { ConnectionServer } from "@zeke/shared";
import { Predicate } from "effect";
import { createHash } from "node:crypto";
import type {
  ConnectionImportCandidate,
  ConnectionImportLeftOut,
  ConnectionImportNeed,
  ConnectionImportSource,
} from "../../../connectionImportsIpc.ts";
import type { FoundServer } from "./agentSetups.ts";
import { type DescribedServer, isExactlyAt, isSameSetup } from "./importedServer.ts";
import { inEffect } from "./inEffect.ts";

/** Puts what was found in the agents' setups together for review: one candidate for each app. */

/** What other parts of Connections know, and this one must not decide by itself. */
export interface ImportKnowledge {
  /** Zeke's directory. */
  readonly listedApps: ReadonlyArray<{
    readonly appId: string;
    readonly url: string;
    /** Set up there, it is the same app, and stays there. */
    readonly readOnlyUrl?: string;
  }>;
}

export interface KnownConnection {
  readonly connectionId: string;
  readonly server: ConnectionServer;
  readonly workspaceIds: ReadonlyArray<string>;
}

export interface FoundCandidate {
  readonly candidate: ConnectionImportCandidate;
  /** What `import` would create; `null` while something is missing. */
  readonly server: ConnectionServer | null;
}

export const sourceOf = (server: FoundServer): ConnectionImportSource => ({
  provider: server.provider,
  level: server.level,
  projectId: server.projectId,
  codebaseId: server.codebaseId,
  file: server.file,
  name: server.name ?? "Unnamed",
  isOff: server.isOff === true,
});

const needsOf = ({ server, leftOut, complete }: DescribedServer): Array<ConnectionImportNeed> => {
  const needs: Array<ConnectionImportNeed> = [
    Predicate.isTagged(server, "remote") ? "sign_in" : "trust",
  ];
  if (leftOut.some(({ kind }) => kind === "environment_value")) needs.push("environment");
  if (complete === null) {
    const isFolderMissing = Predicate.isTagged(server, "local") && server.folder === null;
    const isPartMissing = leftOut.some(
      ({ kind, name }) =>
        ["argument", "command", "address_part", "reference"].includes(kind) ||
        (kind === "environment_value" && name === null),
    );
    if (isPartMissing) needs.push("values");
    if (isFolderMissing) needs.push("folder");
  }
  return needs;
};

type Described = FoundServer & { readonly described: DescribedServer };

/**
 * The same with its whole address, query too, when that is one Zeke lists: then nothing in it is
 * the person's. One with more in its query than the listed address stays as it is.
 */
const atListedAddress = (
  described: DescribedServer,
  addresses: ReadonlyArray<string>,
): DescribedServer => {
  const url = addresses.find((one) => isExactlyAt(described, one));
  if (url === undefined) return described;
  const leftOut = described.leftOut.filter(({ kind }) => kind !== "address_part");
  const server = { _tag: "remote" as const, url };
  return { ...described, server, complete: server, leftOut };
};

const keyOf = ({ described, mark }: Described): string => described.setup ?? mark;

/** A project, or `null` for Personal. */
type Place = string | null;

interface Placed extends Described {
  /** Projects where a server that is off everywhere else is on. */
  readonly onIn: ReadonlyArray<Place>;
  /** Projects where it is off, or where its name stands for another server. */
  readonly notIn: ReadonlyArray<Place>;
  /** Of all the entries under its name, which decide that together. */
  readonly marks: ReadonlyArray<string>;
}

/**
 * Counts in what its agent does with the other entries under the same name (`namesakes`, itself
 * among them and in the agent's order); `null` when the agent never gets to this one, or may not
 * for all that could be read.
 */
const placed = (found: Described, namesakes: ReadonlyArray<FoundServer>): Placed | null => {
  const inFolder = (codebaseId: string | null) =>
    inEffect(
      namesakes.filter((one) => one.codebaseId === null || one.codebaseId === codebaseId),
    ).get(found.nameMark);
  const own = inFolder(found.codebaseId);
  if (own?.server?.mark !== found.mark || own.isOff === null) return null;
  const { isOff } = own;
  const isOn = new Map<Place, boolean>();
  for (const { codebaseId, projectId } of namesakes) {
    if (codebaseId === null) continue;
    const there = inFolder(codebaseId);
    if (found.level === "project") {
      // A connection is for a whole project, so off in another of its folders keeps one out that is
      // on, and so does not knowing. Another server under its name there doesn't: that folder is
      // like one that has none. One that is off itself is offered as that.
      if (!isOff && projectId === found.projectId && there?.isOff !== false) {
        isOn.set(projectId, false);
      }
    } else {
      const described = there?.server?.described ?? null;
      const isSame =
        there?.server !== undefined &&
        there.server !== null &&
        described !== null &&
        keyOf({ ...there.server, described }) === keyOf(found) &&
        // With the same address, say, but a transport that can't come in, while this one can.
        described.blockedBy.every((one) => found.described.blockedBy.includes(one));
      // In each folder of the project, or it could come back in one of them.
      isOn.set(projectId, isSame && there.isOff === false && isOn.get(projectId) !== false);
    }
  }
  const projectsWhere = (wanted: boolean) =>
    [...isOn].flatMap(([projectId, one]) => (one === wanted ? [projectId] : []));
  return {
    ...found,
    isOff,
    onIn: isOff ? projectsWhere(true) : [],
    notIn: projectsWhere(false),
    marks: namesakes.map(({ mark }) => mark),
  };
};

const said = ({ kind, name }: ConnectionImportLeftOut): string => `${kind} ${name}`;

const problemsOf = ({ described }: Described): number =>
  (described.complete === null ? 1_000 : 0) + described.blockedBy.length;

export const importCandidatesOf = (input: {
  readonly servers: ReadonlyArray<FoundServer>;
  readonly connections: ReadonlyArray<KnownConnection>;
  readonly workspaceId: string;
  /** All the projects that were looked in. */
  readonly projectIds: ReadonlyArray<string>;
  readonly knowledge: ImportKnowledge;
}): ReadonlyArray<FoundCandidate> => {
  const { connections, knowledge, servers, workspaceId } = input;
  const listed = knowledge.listedApps.flatMap(({ appId, url, readOnlyUrl }) => [
    { appId, url, isReadOnly: false },
    ...(readOnlyUrl === undefined ? [] : [{ appId, url: readOnlyUrl, isReadOnly: true }]),
  ]);
  const addresses = listed.map(({ url }) => url);
  const namesakesOf = Map.groupBy(servers, ({ provider, nameMark }) => `${provider} ${nameMark}`);
  const groups = new Map<string, [Placed, ...Array<Placed>]>();
  for (const found of servers) {
    if (found.described === null) continue;
    const described = atListedAddress(found.described, addresses);
    const namesakes = namesakesOf.get(`${found.provider} ${found.nameMark}`) ?? [];
    const one = placed({ ...found, described }, namesakes);
    if (one === null) continue;
    // No connection can be for Personal alone. It still counts for the person's own, as a namesake.
    if (found.level === "project" && found.projectId === null) continue;
    const key = keyOf(one);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [one]);
    else group.push(one);
  }

  return [...groups.values()].map((group): FoundCandidate => {
    // One that is off or can't come in says nothing about the others, nor opens them to more.
    const inUse = group.filter(
      ({ isOff, onIn, described }) =>
        (isOff !== true || onIn.length > 0) && described.blockedBy.length === 0,
    );
    const counting = inUse.length === 0 ? group : inUse;
    // The copy that can come in; of several the first, which is the person's own.
    const best = counting.reduce((one, other) =>
      problemsOf(other) < problemsOf(one) ? other : one,
    );
    const { server, complete } = best.described;
    // Also what another copy had, as a header can be what kept the app to reading there.
    const others = new Map(
      counting.flatMap(({ described }) => described.leftOut.map((one) => [said(one), one])),
    );
    for (const one of best.described.leftOut) others.delete(said(one));
    const leftOut = [...best.described.leftOut, ...others.values()];
    const existing = connections.find((one) => isSameSetup(best.described, one.server));
    // Connecting goes to the listed address, so nothing that only looks like it will do.
    const app = listed.find(({ url }) => isExactlyAt(best.described, url));
    const isForAll = counting.some(
      ({ level, isOff }) => level === "user" && (isOff !== true || inUse.length === 0),
    );
    const named = new Set(
      counting.flatMap(({ projectId, onIn }) => (projectId === null ? onIn : [projectId])),
    );
    // Its own copy in another folder of the project doesn't take back that it is off in one.
    const isInUseBeside = (one: Placed, id: Place) =>
      inUse.some(
        ({ provider, nameMark, level, projectId, onIn, notIn: notInThere }) =>
          (provider !== one.provider || nameMark !== one.nameMark) &&
          !notInThere.includes(id) &&
          ((level === "project" && projectId === id) || onIn.includes(id)),
      );
    const notIn = new Set(
      group.flatMap((one) => one.notIn.filter((id) => !isInUseBeside(one, id))),
    );
    // A list never has Personal in it, and `null` always has.
    const projectIds = !isForAll
      ? [...named].filter((id) => id !== null).filter((id) => !notIn.has(id))
      : notIn.size === 0
        ? null
        : input.projectIds.filter((id) => !notIn.has(id));
    const blockedBy =
      projectIds?.length === 0
        ? [
            // A copy that can't come in says more of why not than that this one doesn't count.
            ...new Set(group.flatMap(({ described }) => described.blockedBy)),
            "off_in_projects" as const,
          ]
        : best.described.blockedBy;
    return {
      server: complete,
      candidate: {
        candidateId: createHash("sha256")
          .update(JSON.stringify([group.map(({ mark, marks }) => [mark, marks]), projectIds]))
          .digest("hex"),
        name: best.name ?? group.find(({ name }) => name !== null)?.name ?? "Unnamed",
        sources: group.map(sourceOf),
        projectIds,
        server,
        leftOut,
        needs: needsOf({ ...best.described, leftOut }),
        blockedBy,
        existing:
          existing === undefined
            ? null
            : {
                connectionId: existing.connectionId,
                isInWorkspace: existing.workspaceIds.includes(workspaceId),
              },
        appId: app?.appId ?? null,
        isReadOnly: app?.isReadOnly === true,
        canImport: complete !== null && blockedBy.length === 0 && existing === undefined,
      },
    };
  });
};
