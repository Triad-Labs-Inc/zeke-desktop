import {
  type AgentDocPlace,
  type AgentWorkspace,
  createDocAsAgent,
  Database,
  type DocAccess,
  openDocCallAsAgent,
} from "@zeke/db";
import {
  editNotes,
  maxNamedInEdit,
  refusedOpLines,
  sameAsBefore,
} from "@zeke/shared/agentSpaceEditing";
import { docLabel, personalPlace, spaceNounOf } from "@zeke/shared/agentSpaceReading";
import { cleanAgentText } from "@zeke/shared/agentText";
import type { DocAgentOp } from "@zeke/shared/Server";
import { docLinkOf } from "@zeke/shared/docPermalinks";
import {
  canEditWithDocRole,
  type DocKind,
  isPersonalDoc,
  newestDocFormatVersionOf,
} from "@zeke/shared/docRules";
import { Clock, type Context, Effect } from "effect";
import { captureMemberEvent } from "../analytics/Analytics.ts";
import type { DocEditAnswer } from "../docAgentEditing.ts";
import type { DocRooms } from "../DocRooms.ts";
import type { Docs } from "../Docs.ts";
import type { AgentAsked } from "../docs/docRoomAgentKinds.ts";
import type { Rooms } from "../Rooms.ts";
import { tellDocsChanged } from "../tellRooms.ts";
import { databaseFailures, queryTimeout } from "../Workspaces.ts";
import type { AgentReads } from "./agentReads.ts";
import { noWorkspace, readToolOf, refuseCall, writeRefusals } from "./agentTool.ts";
import { agentLabelOf } from "./appIdentity.ts";

/**
 * All that a tool may write in Spaces and in Personal (`agentTool.ts` hands it over), as the
 * person: through the doc's room, as Studio's agents do, so that a change
 * shows at once, names the agent and can be undone. Each takes what the access
 * layer checked in this very call, and `@zeke/db` checks it once more in the
 * transaction before the write (`agentSpaceWrites.ts` there).
 */

/** What an edit needs of the server beside the database. */
export type AgentWriteServices = Docs | DocRooms | Rooms;

type PlainOp = Readonly<Record<string, unknown>>;

export interface ItemToCreate {
  readonly kind: DocKind;
  readonly title: string;
  readonly folderId: string | null;
}

export interface AgentEdit {
  /** All the tool was given, for a repeat to be told from another change. */
  readonly input: unknown;
  readonly ops: ReadonlyArray<PlainOp>;
  /** IDs, as they were read, of what the operations change without naming it. */
  readonly alsoRead?: ReadonlyArray<string> | undefined;
  /** Of the pages of a workbook. */
  readonly versions?: ReadonlyArray<string> | undefined;
  readonly rename?: { readonly from: string; readonly to: string } | undefined;
}

/** An agent's changes to a doc within this long are one run: one entry, and one Undo. */
const runMillis = 15 * 60 * 1000;

/** The same for the same call with the same arguments, whatever order its keys came in. */
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : typeof value === "object" && value !== null
      ? Object.entries(value)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, each]) => [key, canonical(each)])
      : (value ?? null);

/**
 * A uuid of its own for each call of a connection, and the same one for a call
 * sent again. It is how a repeat is found, so nothing has to remember the
 * agent's own ids; and nobody else's call can have it.
 */
const repeatSafeId = (...parts: ReadonlyArray<unknown>) =>
  Effect.promise(async () => {
    const text = new TextEncoder().encode(JSON.stringify(parts.map(canonical)));
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", text)).slice(0, 16);
    // Version 8 is for uuids an app makes its own way.
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  });

const nothingChanged = (message: string) => refuseCall(`Nothing was changed. ${message}`);

const opsKeyOf = {
  doc: "ops",
  slides: "slideOps",
  sheets: "sheetOps",
  whiteboard: "boardOps",
} as const satisfies Record<DocKind, string>;

const partsToRead = {
  doc: "`blocks`",
  slides: "`slides`",
  sheets: "`sheet` and `range`",
  whiteboard: "`itemIds`",
} as const satisfies Record<DocKind, string>;

type Refused = Extract<DocEditAnswer, { readonly problems: unknown }>;
type Edited = Exclude<DocEditAnswer, Refused>;

/** Why the room did not take the change, and how to go on. */
const refused = (kind: DocKind, { problems }: Refused, renameIndex: number | null) => {
  const lines = refusedOpLines(
    problems.map((problem) =>
      problem.index !== null && problem.index === renameIndex
        ? { ...problem, index: null, op: null, message: `rename: ${problem.message}` }
        : problem,
    ),
    opsKeyOf[kind],
  );
  const isStale = problems.some(({ code }) => code === "version_conflict");
  return nothingChanged(
    [
      ...lines,
      ...(isStale
        ? [
            `Read it again with ${readToolOf[kind]} and ${partsToRead[kind]}. If your change still makes sense then, send it anew with the IDs${kind === "sheets" ? " and versions" : ""} of that answer, and keep what others wrote.`,
          ]
        : []),
    ].join(" "),
  );
};

/** Loaded with the first edit: both bring the document formats, which are large. */
const loadEditing = Effect.promise(() =>
  Promise.all([import("../docAgentEditing.ts"), import("@zeke/doc-format/spaceVersions")]),
);

type VersionedId = typeof import("@zeke/doc-format/spaceVersions").versionedId;

/** What the agent is told of its change, with the IDs to go on with. */
const told = (kind: DocKind, edited: Edited, versionedId: VersionedId) => {
  if (kind === "sheets") {
    const ids = "ids" in edited ? edited.ids : {};
    return {
      ...(Object.keys(ids).length === 0 ? {} : { ids }),
      notes: [
        edited.runId === null
          ? sameAsBefore.sheets
          : "To change these cells again, read them again first.",
      ],
    };
  }
  const { written } = edited;
  const now = new Map(written.map(({ id, mark }) => [id, versionedId(id, mark)]));
  const notes = editNotes(kind, edited);
  return {
    changed:
      "ids" in edited
        ? written.slice(0, maxNamedInEdit).map(({ id }) => cleanAgentText(now.get(id) ?? id))
        : edited.written.slice(0, maxNamedInEdit).map(({ id, wasId, start }) => ({
            id: cleanAgentText(now.get(id) ?? id),
            ...(wasId === undefined ? {} : { wasId: cleanAgentText(wasId) }),
            start: cleanAgentText(start),
          })),
    // The names are the agent's own.
    ...("ids" in edited && Object.keys(edited.ids).length > 0
      ? {
          ids: Object.fromEntries(
            Object.entries(edited.ids).map(([name, id]) => [name, now.get(id) ?? id]),
          ),
        }
      : {}),
    ...(notes.length === 0 ? {} : { notes }),
  };
};

const gone = (noun: string) =>
  nothingChanged(`The person can't open that ${noun} any more, or it is deleted.`);

const failuresOf = (workspace: AgentWorkspace, noun: string) => ({
  ...databaseFailures,
  ...writeRefusals(workspace.connection, "edit"),
  NotAWorkspaceMember: noWorkspace,
  DocNotFound: () => gone(noun),
  InvalidWorkspaceRequest: () =>
    nothingChanged(`That ${noun} holds something this version of Zeke can't read.`),
  DocAgentCallIdTaken: () => nothingChanged("Send it again with another `callId`."),
  NoDocAccess: () => gone(noun),
  DocRoleNotAllowed: () => nothingChanged(mayOnlyRead(noun)),
  DocPlaceChanged: () =>
    nothingChanged(
      `That ${noun} was moved to another place meanwhile. list_space_items says where it is now: check that it is still the right place, then send the change again.`,
    ),
  DocAgentRunFull: () =>
    nothingChanged(
      `You changed as much of that ${noun} as the person can undo at once. Go on in a quarter of an hour.`,
    ),
});

const mayNotAdd =
  "The person can read that Space but not add to it, so you can't either. Someone who manages it can let them.";

const mayOnlyRead = (noun: string) =>
  `The person can read that ${noun} but not edit it, so you can't either. Someone who manages its Space can let them.`;

/** What to ask of the room: plain operations, and what the agent had read of the parts in them. */
const askedOf = (
  kind: DocKind,
  { ops, alsoRead, versions: sheetVersions, rename }: AgentEdit,
  now: { readonly title: string; readonly update: Uint8Array },
) =>
  Effect.gen(function* () {
    const [{ editAsAgent, unreadableDoc }, versions] = yield* loadEditing;
    const { maxSheetRangesRead, readSheetVersions, readVersionedOps, versionedId } = versions;
    const asked = yield* Effect.try({
      try: (): AgentAsked | null => {
        // What agents are shown of a title is cleaned, and never empty.
        const isSameTitle =
          rename !== undefined && [now.title, docLabel(now)].includes(rename.from);
        const seen = {
          title: rename === undefined ? null : isSameTitle ? now.title : rename.from,
          stateVector: null,
          isVersioned: true,
        };
        const title = rename === undefined ? {} : { title: rename.to };
        if (kind === "sheets") {
          const parts = readSheetVersions(now.update, ops, sheetVersions ?? []);
          if (parts === null) return null;
          return { sheetOps: ops, ...title, seen: { ...seen, parts } };
        }
        const read = readVersionedOps(kind, now, ops, alsoRead);
        switch (kind) {
          case "slides":
            return { slideOps: read.ops, ...title, seen: { ...seen, parts: read.seen } };
          case "whiteboard":
            return { boardOps: read.ops, ...title, seen: { ...seen, items: read.seen } };
          case "doc":
            return {
              ops: [
                // `editDoc.ts` takes no other operation than these.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
                ...(read.ops as ReadonlyArray<DocAgentOp>),
                ...(rename === undefined ? [] : [{ op: "set_title" as const, title: rename.to }]),
              ],
              seen: { ...seen, blocks: read.seen },
            };
        }
        return kind satisfies never;
      },
      // Never the cause: it could hold what people wrote.
      catch: () => unreadableDoc,
    });
    if (asked === null) {
      return yield* nothingChanged(
        `\`versions\` can be of at most ${maxSheetRangesRead} ranges in one call. Read fewer and larger ranges, or change less at once.`,
      );
    }
    return { asked, editAsAgent, versionedId };
  });

export interface AgentSpaceWritesDeps {
  readonly database: Database["Service"];
  readonly services: Context.Context<AgentWriteServices>;
}

export const makeAgentSpaceWrites = (
  { database, origin, services }: AgentSpaceWritesDeps & { readonly origin: string },
  reads: AgentReads,
) => {
  /** Without `runOn`, whose timeout would end a write while it is committed. */
  const run = Effect.provideService(Database, database);
  const waitAtMost = queryTimeout;

  return {
    /** Changes a doc of any kind; the same call again answers what it did the first time. */
    edit: (workspace: AgentWorkspace, access: DocAccess, callId: string, edit: AgentEdit) =>
      Effect.gen(function* () {
        const { docKind: kind, spaceId, docId } = access;
        const noun = spaceNounOf[kind];
        // Checked again under the locks; here first, so nothing is read for a role that can't.
        if (!canEditWithDocRole(access.docRole)) {
          return yield* nothingChanged(mayOnlyRead(noun));
        }
        if (spaceId === null && !isPersonalDoc(access)) {
          return yield* gone(noun);
        }
        if (edit.ops.length === 0 && edit.rename === undefined) {
          return yield* nothingChanged(
            `Say what to change in \`${opsKeyOf[kind]}\`, or give \`rename\`.`,
          );
        }
        const { row, title, formatVersion, update } = yield* reads.spaceDoc(workspace, access);
        if (formatVersion > newestDocFormatVersionOf(kind)) {
          return yield* nothingChanged(
            `A newer version of Zeke made that ${noun}, and this one can't change it yet.`,
          );
        }
        if (update === null) {
          return yield* nothingChanged(
            `Only an old copy of that ${noun} is left here. Tell the person to open it in Zeke.`,
          );
        }
        const { connection } = workspace;
        const { asked, editAsAgent, versionedId } = yield* askedOf(kind, edit, { title, update });
        const id = yield* repeatSafeId("edit", connection.id, docId, callId, edit.input);
        const turn = Math.floor((yield* Clock.currentTimeMillis) / runMillis);
        // Once the room may have made it, the end of the call no longer stops the rest, or the
        // change would be in the doc with no run on record and no Undo.
        const answer = yield* Effect.uninterruptible(
          editAsAgent(
            access,
            { callId: id, asked },
            run(
              openDocCallAsAgent(workspace, access, {
                callId: id,
                turn,
                agent: agentLabelOf(connection.app),
                spaceId,
                waitAtMost,
              }),
            ),
          ),
        ).pipe(Effect.catchTag("AgentEditDoneBefore", () => Effect.succeed(null)));
        if (answer === null) {
          return {
            [noun]: { id: row.id, title: docLabel({ title }), url: row.url },
            ...(kind === "sheets" ? {} : { changed: [] }),
            notes: [
              `You made this very change before, so nothing was changed now. Others may have changed the ${noun} since: ${readToolOf[kind]} says how it is now.`,
            ],
          };
        }
        if ("problems" in answer) {
          return yield* refused(kind, answer, kind === "doc" ? edit.ops.length : null);
        }
        return {
          [noun]: { id: row.id, title: docLabel(answer), url: row.url },
          ...told(kind, answer, versionedId),
        };
      }).pipe(
        Effect.catchTags(failuresOf(workspace, spaceNounOf[access.docKind])),
        Effect.provideContext(services),
      ),

    /** Makes an empty doc in a Space or in Personal; the same call again answers the one it made. */
    create: (workspace: AgentWorkspace, place: AgentDocPlace, callId: string, item: ItemToCreate) =>
      Effect.gen(function* () {
        const { member, connection } = workspace;
        if (place === "personal" && item.folderId !== null) {
          return yield* refuseCall(
            "Nothing was made. You can't use folders in Personal: leave `folder` out.",
          );
        }
        if (place !== "personal" && !canEditWithDocRole(place.spaceRole)) {
          return yield* refuseCall(`Nothing was made. ${mayNotAdd}`);
        }
        // Personal is one in each workspace, and a call that is not of the same one is another.
        const placeId =
          place === "personal" ? [personalPlace.id, member.workspaceId] : place.spaceId;
        const id = yield* repeatSafeId("create", connection.id, placeId, callId, item);
        const { doc } = yield* Effect.uninterruptible(
          run(createDocAsAgent(workspace, place, { ...item, id, waitAtMost })).pipe(
            Effect.tap(({ doc: made, affectedUserIds }) =>
              affectedUserIds.length === 0
                ? Effect.void
                : Effect.andThen(
                    tellDocsChanged(member.workspaceId, affectedUserIds),
                    captureMemberEvent(member, "doc_created", {
                      doc_kind: made.kind,
                      in_space: place !== "personal",
                      seeded: false,
                    }),
                  ),
            ),
          ),
        );
        return {
          id: doc.id,
          kind: doc.kind,
          title: docLabel(doc),
          spaceId: doc.spaceId ?? personalPlace.id,
          url: docLinkOf(origin, { workspaceId: member.workspaceId, docId: doc.id }),
        };
      }).pipe(
        Effect.catchTags({
          ...databaseFailures,
          ...writeRefusals(workspace.connection, "edit"),
          NotAWorkspaceMember: noWorkspace,
          NoSpaceAccess: () =>
            refuseCall(
              "Nothing was made. The person is not in that Space any more, or it is deleted.",
            ),
          SpaceRoleNotAllowed: () => refuseCall(`Nothing was made. ${mayNotAdd}`),
          SpaceFolderNotFound: () =>
            refuseCall(
              "Nothing was made. That Space has no folder with that ID. list_spaces gives the folders of each.",
            ),
          AgentDocMadeBefore: () =>
            refuseCall(
              "That very call made it already, and it can't be opened now: it was deleted or moved since. Nothing more was made. To make another, use a new `callId`.",
            ),
          DocTitleNotValid: () =>
            refuseCall("Nothing was made. Zeke does not take that title: give a shorter one."),
        }),
        Effect.provideContext(services),
      ),
  };
};

export type AgentSpaceWrites = ReturnType<typeof makeAgentSpaceWrites>;
