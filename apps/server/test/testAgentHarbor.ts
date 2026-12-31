import { assert } from "@effect/vitest";
import {
  addChannelMember,
  agentPlacesSeen,
  createChannel,
  createDocInSpace,
  createSpace,
  createWorkspace,
  findAgentWorkspace,
  findChannelAccess,
  findSpaceAccess,
  findWorkspaceMember,
  listWorkspacesForAgent,
  removeChannelMember,
  sendMessage,
  setAgentConnectionAccess,
  setAgentConversationOpen,
  startConversation,
} from "@zeke/db";
import { addWorkspaceMemberForTests } from "@zeke/db/testing";
import { buildDocSchema } from "@zeke/doc-format";
import { deckToYjsUpdate } from "@zeke/doc-format/deck";
import { docToYjsUpdate } from "@zeke/doc-format/docSeed";
import { emptyStudioBoardBody, studioBoardToYDoc } from "@zeke/doc-format/whiteboardFile";
import { workbookToYjsUpdate } from "@zeke/doc-format/workbook";
import type { DocAccessRole, DocKind } from "@zeke/shared/docRules";
import { defaultStudioSlideTheme } from "@zeke/shared/studioSlides";
import { Effect, Option } from "effect";
import * as Y from "yjs";
import type { DocRoomSnapshot } from "../src/docs/docRoomCore.ts";
import { callTool, listOf } from "./testAgentCalls.ts";
import { makeAda } from "./testAgentSignIn.ts";
import { createSignedInUser, deleteUser } from "./testBetterAuth.ts";

/** What the tests of a connected agent's tools share: a workspace, and calls to `/mcp` in it. */

const schema = buildDocSchema();

/** A prose doc of these ProseMirror blocks. */
export const proseOf = (...blocks: ReadonlyArray<object>) =>
  docToYjsUpdate(schema.nodeFromJSON({ type: "doc", content: blocks }));
export const paragraph = (text: string, commentId?: string) => ({
  type: "paragraph",
  content: [
    {
      type: "text",
      text,
      ...(commentId === undefined ? {} : { marks: [{ type: "comment", attrs: { commentId } }] }),
    },
  ],
});

export const deckOf = (...texts: ReadonlyArray<string>) =>
  deckToYjsUpdate({
    schemaVersion: 2,
    width: 1280,
    height: 720,
    theme: defaultStudioSlideTheme,
    slides: texts.map((text, at) => ({
      id: `slide-${at + 1}`,
      title: `Slide ${at + 1}`,
      elements: [
        {
          id: `text-${at + 1}`,
          kind: "text" as const,
          x: 0,
          y: 0,
          width: 400,
          height: 80,
          paragraphs: [{ runs: [{ text }] }],
        },
      ],
    })),
  });

/** A workbook of these sheets, each with what is typed in its cells. */
export const workbookOf = (sheets: Readonly<Record<string, Readonly<Record<string, string>>>>) =>
  workbookToYjsUpdate({
    schemaVersion: 1,
    sheets: Object.entries(sheets).map(([name, cells], index) => ({
      sheetId: name.toLowerCase(),
      name,
      index,
      cells: Object.fromEntries(Object.entries(cells).map(([cell, input]) => [cell, { input }])),
    })),
    charts: [],
  });

export const boardOf = (...texts: ReadonlyArray<string>) =>
  Y.encodeStateAsUpdate(
    studioBoardToYDoc({
      ...emptyStudioBoardBody,
      items: texts.map((text, at) => ({
        id: `note-${at + 1}`,
        type: "sticky" as const,
        order: `a${String(at).padStart(5, "0")}b`,
        box: [(at % 50) * 200, Math.floor(at / 50) * 200, 148, 148] as const,
        color: "yellow" as const,
        text,
      })),
    }),
  );

const writers: Readonly<Record<DocKind, (text: string) => Uint8Array>> = {
  doc: (text) => proseOf(paragraph(text)),
  slides: (text) => deckOf(text),
  sheets: (text) => workbookOf({ Costs: { A1: text } }),
  whiteboard: (text) => boardOf(text),
};
/** One of `kind` that says `text`. */
export const saying = (kind: DocKind, text: string) => writers[kind](text);

/** An ID for one call, as an agent makes one up. */
export const newCallId = () => `call-${crypto.randomUUID().slice(0, 8)}`;

/** A call of each tool that needs a workspace. A new tool has to be added here. */
export const callsOf = (
  { launch, docs }: Pick<Harbor["ids"], "launch" | "docs">,
  channel: string,
): Readonly<Record<string, object>> => ({
  list_channels: {},
  list_members: {},
  search_messages: { query: "secret" },
  read_channel: { channel },
  send_message: { channel, text: "The check passed" },
  list_spaces: {},
  list_space_items: { space: launch },
  read_doc: { doc: docs.doc },
  read_slides: { deck: docs.slides },
  read_sheets: { workbook: docs.sheets },
  read_whiteboard: { whiteboard: docs.whiteboard },
  create_item: { space: launch, kind: "doc", title: "New", callId: newCallId() },
  edit_doc: {
    doc: docs.doc,
    ops: [{ op: "insert_blocks", after: null, markdown: "New" }],
    callId: newCallId(),
  },
  edit_slides: {
    deck: docs.slides,
    slideOps: [{ op: "add_slide", title: "New" }],
    callId: newCallId(),
  },
  edit_sheets: {
    workbook: docs.sheets,
    sheetOps: [{ op: "add_sheet", name: "New" }],
    callId: newCallId(),
  },
  edit_whiteboard: {
    whiteboard: docs.whiteboard,
    boardOps: [{ op: "add_sticky", text: "New" }],
    callId: newCallId(),
  },
});

/**
 * Harbor is Bob's, and Ada is in it. She is in #general and #plans, was taken
 * out of #lost and never joined the public #never; she has a DM with Bob and
 * one with Bob and Cy. Elsewhere is Bob's alone. In each, someone said a
 * "secret". She can edit in the Space Launch, where one of each kind of doc
 * says a "secret" as well. Her agent may use Harbor and Fernhill, not Marlow,
 * send there, and write in Spaces only with `edit`.
 */
export const makeHarbor = (
  role: "member" | "guest" = "member",
  { send = true, edit = false }: { readonly send?: boolean; readonly edit?: boolean } = {},
) =>
  Effect.gen(function* () {
    const t = yield* makeAda;
    const { db } = t;
    const bob = yield* createSignedInUser(t.betterAuth, "Bob");
    const cy = yield* createSignedInUser(t.betterAuth, "Cy");
    const adaId = t.ada.user.id;
    const bobId = bob.user.id;
    const harbor = (yield* db(createWorkspace({ name: "Harbor", userId: bobId }))).id;
    const elsewhere = (yield* db(createWorkspace({ name: "Elsewhere", userId: bobId }))).id;
    yield* db(addWorkspaceMemberForTests({ workspaceId: harbor, userId: adaId, role }));
    yield* db(
      addWorkspaceMemberForTests({ workspaceId: harbor, userId: cy.user.id, role: "member" }),
    );
    const memberOf = (userId: string, workspaceId = harbor) =>
      db(findWorkspaceMember({ workspaceId, userId }));
    const accessOf = (userId: string, channelId: string, workspaceId = harbor) =>
      Effect.flatMap(memberOf(userId, workspaceId), (member) =>
        db(findChannelAccess(member, channelId)),
      );
    const say = (
      channelId: string,
      text: string,
      options: {
        readonly thread?: string;
        readonly workspaceId?: string;
        readonly sentByAgent?: string;
        readonly from?: string;
      } = {},
    ) =>
      Effect.gen(function* () {
        const access = yield* accessOf(options.from ?? bobId, channelId, options.workspaceId);
        const { message } = yield* db(
          sendMessage(access, {
            clientMessageId: crypto.randomUUID(),
            text,
            reply:
              options.thread === undefined
                ? null
                : { parentMessageId: options.thread, alsoInChannel: false },
            ...(options.sentByAgent === undefined ? {} : { sentByAgent: options.sentByAgent }),
          }),
        );
        return message.id;
      });
    const open = (name: string, visibility: "public" | "private", workspaceId = harbor) =>
      Effect.gen(function* () {
        const owner = yield* memberOf(bobId, workspaceId);
        return (yield* db(createChannel(owner, { name, visibility }))).id;
      });
    const invite = (channelId: string, userId = adaId) =>
      Effect.flatMap(accessOf(bobId, channelId), (access) => db(addChannelMember(access, userId)));
    const removeFrom = (channelId: string, userId = adaId) =>
      Effect.flatMap(accessOf(bobId, channelId), (access) =>
        db(removeChannelMember(access, userId)),
      );

    const plans = yield* open("plans", "private");
    yield* invite(plans);
    const lost = yield* open("lost", "public");
    yield* invite(lost);
    const never = yield* open("never", "public");
    const far = yield* open("far", "public", elsewhere);
    const bobInHarbor = yield* memberOf(bobId);
    const dm = (yield* db(startConversation(bobInHarbor, [adaId]))).conversation.id;
    // A guest may not share one with Cy, whom they share no channel with.
    const others = role === "guest" ? [adaId] : [adaId, cy.user.id];
    const group = (yield* db(startConversation(bobInHarbor, others))).conversation.id;
    const said = {
      plans: yield* say(plans, "secret in plans"),
      lost: yield* say(lost, "secret in lost"),
      never: yield* say(never, "secret in never"),
      dm: yield* say(dm, "secret in the DM"),
      group: yield* say(group, "secret in the group"),
      far: yield* say(far, "secret in far", { workspaceId: elsewhere }),
    };
    yield* removeFrom(lost);

    const spaceOf = (userId: string, spaceId: string) =>
      Effect.gen(function* () {
        for (const workspaceId of [harbor, elsewhere]) {
          const access = yield* memberOf(userId, workspaceId).pipe(
            Effect.flatMap((member) => db(findSpaceAccess(member, spaceId))),
            Effect.option,
          );
          if (Option.isSome(access)) return access.value;
        }
        return yield* Effect.die("They are not in that Space.");
      });
    /** A Space of Bob's, with whoever else can do `role` there. */
    const makeSpace = (
      name: string,
      userIds: ReadonlyArray<string>,
      options: { readonly role?: DocAccessRole; readonly workspaceId?: string } = {},
    ) =>
      Effect.gen(function* () {
        const owner = yield* memberOf(bobId, options.workspaceId);
        const members = { userIds, role: options.role ?? "edit" };
        return (yield* db(createSpace(owner, { name, members }))).space.id;
      });
    /** Has the room of a doc hold `update`. */
    const fillRoom = (
      doc: { readonly id: string; readonly kind: DocKind },
      update: Uint8Array,
      more: Partial<DocRoomSnapshot> = {},
    ) => {
      t.rooms.snapshots.set(doc.id, {
        workspaceId: harbor,
        docId: doc.id,
        kind: doc.kind,
        formatVersion: 1,
        update,
        updatedAt: Date.now(),
        ...more,
      });
    };
    /** Bob's doc in a Space he can edit in. */
    const addDoc = (
      spaceId: string,
      kind: DocKind,
      title: string,
      options: { readonly update?: Uint8Array; readonly folderId?: string } = {},
    ) =>
      Effect.gen(function* () {
        const space = yield* spaceOf(bobId, spaceId);
        const { folderId = null } = options;
        const { doc } = yield* db(createDocInSpace(space, { title, kind, folderId }));
        fillRoom(doc, options.update ?? saying(kind, `secret in ${title}`), {
          workspaceId: space.workspaceId,
        });
        return doc.id;
      });
    const launch = yield* makeSpace("Launch", [adaId]);
    const docs = {
      doc: yield* addDoc(launch, "doc", "Notes"),
      slides: yield* addDoc(launch, "slides", "Pitch"),
      sheets: yield* addDoc(launch, "sheets", "Costs"),
      whiteboard: yield* addDoc(launch, "whiteboard", "Ideas"),
    };

    const clientId = yield* t.register;
    const { access: token } = yield* t.connect(clientId, {
      workspaces: [harbor, t.fernhill],
      send,
      edit,
    });
    const connection = yield* t.connectionTo(clientId);
    assert.isDefined(connection);
    const call = (name: string, input: object, workspace = harbor) =>
      callTool(t, token, name, { workspace, ...input });
    /** The words of every hit of a search. */
    const found = (input: object) =>
      Effect.map(call("search_messages", input), ({ data }) =>
        listOf(data["messages"]).map(({ excerpt }) => excerpt),
      );
    const setOpen = (channelId: string, isOpen: boolean) =>
      Effect.gen(function* () {
        const workspace = yield* db(findAgentWorkspace(connection, harbor));
        const access = yield* db(findChannelAccess(workspace.member, channelId));
        yield* db(setAgentConversationOpen(workspace, access, isOpen));
      });
    /** Turns sending or editing on from a screen that is up to date. */
    const turnOn = (access: { readonly canSend?: true; readonly canEdit?: true }) =>
      Effect.gen(function* () {
        const shown = yield* db(listWorkspacesForAgent({ userId: adaId, connection }));
        const placesSeen = agentPlacesSeen(connection, shown);
        yield* db(setAgentConnectionAccess(connection, { ...access, placesSeen }));
      });
    return {
      ...t,
      ids: { harbor, elsewhere, plans, lost, never, far, dm, group, launch, docs },
      said,
      adaId,
      bob,
      bobId,
      cyId: cy.user.id,
      clientId,
      token,
      connection,
      memberOf,
      accessOf,
      say,
      invite,
      removeFrom,
      call,
      found,
      setOpen,
      turnOn,
      spaceOf,
      makeSpace,
      fillRoom,
      addDoc,
      cleanUp: Effect.gen(function* () {
        yield* deleteUser(t.betterAuth, bobId);
        yield* deleteUser(t.betterAuth, cy.user.id);
        yield* t.cleanUp;
      }),
    };
  });

export type Harbor = Effect.Success<ReturnType<typeof makeHarbor>>;
