import {
  readSpaceDocPage,
  readSpaceSheetsPage,
  readSpaceSlidesPage,
  readSpaceWhiteboardPage,
} from "@zeke/doc-format/spaceReading";
import {
  type Channel,
  type Conversation,
  type Message,
  messagePageMaxLimit,
  type StudioScope,
  type zekeListChannelsTool,
  type zekeListSpaceItemsTool,
  type zekeListSpacesTool,
  zekeMessagePageSize,
  type zekeReadChannelTool,
  type zekeReadSpaceDocTool,
  type zekeReadSpaceSheetsTool,
  type zekeReadSpaceSlidesTool,
  type zekeReadSpaceWhiteboardTool,
  type zekeSearchChannelMessagesTool,
  zekeSearchPageSize,
  type ZekeToolResponse,
  zekeToolTimeoutMillis,
} from "@zeke/shared";
import {
  docLabel,
  docsForAgents,
  namesPersonal,
  personalPlace,
  personalRow,
  spaceDocIdOf,
  spaceItemRow,
  spaceLabel,
  spaceNounOf,
  spaceRow,
} from "@zeke/shared/agentSpaceReading";
import { cleanThreadLabel } from "@zeke/shared/agentText";
import {
  type AgentPlace,
  channelLabel,
  channelRow,
  conversationsIn,
  decodeSearchCursor,
  dmLabel,
  hitsMention,
  joinedChannels,
  messageHitsIn,
  pageOf,
  placeRow,
  readMessages,
  readNewerMessages,
  readReplies,
  readSearchHits,
  referredTo,
  workspaceTextNotice,
} from "@zeke/shared/agentWorkspaceReading";
import { type DocKind, isPersonalDoc, newestDocFormatVersionOf } from "@zeke/shared/docRules";
import { parseA1Range } from "@zeke/shared/studioSheets";
import { DateTime, Effect } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioPrivateRead } from "./store/studioWorkspaceSendOps.ts";
import { type DmGrantLookup, dmsOpenTo } from "./studioDmGrants.ts";
import type { SpaceDocViews } from "./studioSpaceDocViews.ts";
import type { StudioSpaceEditingService } from "./studioSpaceEditing.ts";
import type { StudioWorkspaceService, WorkspaceReadFailed } from "./StudioWorkspace.ts";

/**
 * How agents read the workspace's channels, tagged direct messages, Spaces and Personal.
 *
 * Studio lets these tools through in every permission mode, so all rules are here:
 *
 * - A channel is readable only while the person is in it. The server lets most
 *   members read a public channel without joining, so its answer to a read is no
 *   proof: each call first asks for the person's own list ({@link openPlace}).
 * - A direct message is readable only in the thread where they tagged it
 *   (`studioDmGrants.ts`), whatever the permission mode.
 * - Of documents, only what is in a Space the person is in or in their Personal is listed or
 *   read, never one that was only shared with them.
 * - What is said in a private place, an item in Personal too, is noted before it is told
 *   ({@link noteRead}).
 * - What is not there gets one answer, whether it is gone, private, another
 *   workspace's, or never was.
 * - What people wrote only goes into string fields, cleaned (`cleanAgentText`),
 *   under a notice that it is information.
 */

const no = (refusal: ZekeToolResponse) => ({ ok: false, refusal }) as const;

/** What `read` makes of a document, or the answer for one this version can't read. */
const readable = <A>(kind: DocKind, read: () => A) =>
  Effect.try({ try: read, catch: () => null }).pipe(
    Effect.map((value) => ({ ok: true, value }) as const),
    Effect.orElseSucceed(
      () =>
        ({
          ok: false,
          refusal: refuse(
            "not_allowed",
            `That ${spaceNounOf[kind]} holds something this version of Zeke can't read.`,
          ),
        }) as const,
    ),
  );

const refuse = (
  error: Extract<ZekeToolResponse, { ok: false }>["error"],
  message: string,
): ZekeToolResponse => ({ ok: false, error, message });

const placeNotFound = refuse(
  "not_found",
  "The person is in no channel or direct message with that ID or name. zeke_list_channels lists what you can read.",
);
const messageNotFound = refuse("not_found", "There is no message with that ID there.");
const spaceNotFound = refuse("not_found", "The person is in no Space with that ID.");
const notInSpaces = (kind: DocKind) =>
  refuse(
    "not_found",
    `There is no ${spaceNounOf[kind]} with that ID in the person's Personal or the Spaces they are in.`,
  );
export const dmNotOpened =
  "Only the person can open a direct message to you, by tagging it with @ in this thread themselves. Tagging someone who is in it only names them. No permission mode changes this, and a thread another thread started, or one that only reads, can't be given any. If you need it, ask the person to tag it.";
const badCursor = refuse(
  "invalid_payload",
  "Pass `cursor` exactly as the answer before gave it in `next`. If it still fails, start again without it.",
);
const stopped = refuse(
  "storage_error",
  "This run is no longer waiting for the answer, so nothing was read.",
);
const tooSlow = refuse("storage_error", "The workspace took too long to answer. Try again.");

const answer = (data: Readonly<Record<string, unknown>>): ZekeToolResponse => ({
  ok: true,
  data: { notice: workspaceTextNotice, ...data },
});

/**
 * How many pages one answer goes through for what is newer. The server's hold every reply, so a
 * busy thread can fill one with nothing the channel's own list shows.
 */
const maxNewerPages = 5;

/** Of the time an agent waits, what is left for handing it the answer. */
const answerMarginMillis = 1_000;

export interface WorkspaceReadingDeps extends DmGrantLookup {
  readonly workspace: StudioWorkspaceService;
  readonly store: DmGrantLookup["store"] & Pick<StudioStoreService, "notePrivateRead">;
  /** What is read of an item is what may be changed there (`studioSpaceEditing.ts`). */
  readonly views: SpaceDocViews;
  readonly spaceLost: StudioSpaceEditingService["spaceLost"];
}

/** Who asks; `ZekeToolCall` has more. */
interface Caller {
  readonly scope: StudioScope;
  readonly chatId: string;
  readonly runId: string;
  readonly deadlineAt: number;
  readonly canStillAct: () => boolean;
}

type Failure = WorkspaceReadFailed | StudioStoreError;
type Answer<E> = Effect.Effect<ZekeToolResponse, E>;

interface ReadPlace {
  readonly id: string;
  readonly kind: StudioPrivateRead["kind"];
  /** Not everyone in the workspace can read it. */
  readonly isPrivate: boolean;
  /** What the person is told was read: "# eng-leads", "DM with Priya", or "notes" for their own. */
  readonly readAs: string;
}

/** A channel or direct message the caller may read now. */
interface Place extends AgentPlace, Omit<ReadPlace, "kind"> {}

const channelPlace = (channel: Channel): Place => ({
  id: channel.id,
  kind: "channel",
  name: channelLabel(channel),
  isPrivate: channel.visibility === "private",
  readAs: `# ${cleanThreadLabel(channel.name, "channel")}`,
});
const dmPlace = (conversation: Conversation, viewerId: string): Place => ({
  id: conversation.id,
  kind: "dm",
  name: dmLabel(conversation, viewerId),
  isPrivate: true,
  readAs: conversation.isNotes ? "notes" : dmLabel(conversation, viewerId),
});

/**
 * The one gate in front of what was said anywhere: the place `reference` names, if
 * the person is in it at this moment and, for a direct message, opened it to this thread.
 */
const openPlace = (
  deps: WorkspaceReadingDeps,
  { scope, chatId, runId }: Caller,
  reference: string,
): Effect.Effect<
  | { readonly ok: true; readonly place: Place }
  | { readonly ok: false; readonly refusal: ZekeToolResponse },
  Failure
> =>
  Effect.gen(function* () {
    const named = referredTo(reference, ["channel", "dm"]);
    if (named === undefined) return { ok: false, refusal: placeNotFound };
    const id = named.toLowerCase();
    const list = yield* deps.workspace.channels(scope);
    const joined = joinedChannels(list);
    const channel =
      joined.find((each) => each.id === id) ??
      joined.find((each) => each.name.toLowerCase() === id.replace(/^#\s*/u, ""));
    if (channel !== undefined) return { ok: true, place: channelPlace(channel) };
    const conversation = conversationsIn(list).find((each) => each.id === id);
    if (conversation === undefined) return { ok: false, refusal: placeNotFound };
    const opened = yield* dmsOpenTo(deps, scope, { chatId, runId });
    return opened.has(conversation.id)
      ? { ok: true, place: dmPlace(conversation, scope.accountId) }
      : { ok: false, refusal: refuse("not_allowed", dmNotOpened) };
  });

/**
 * Before a word of a private place is told: from then on the thread asks the person before
 * it sends anything elsewhere (`studioWorkspaceSending.ts`).
 */
const noteRead = (
  { store }: WorkspaceReadingDeps,
  { scope, chatId }: Caller,
  { id, kind, isPrivate, readAs }: ReadPlace,
) =>
  isPrivate
    ? store.notePrivateRead(scope, { chatId, placeId: id, kind, label: readAs })
    : Effect.void;

const readWith: Readonly<Record<DocKind, string>> = {
  doc: "zeke_read_space_doc reads a doc",
  whiteboard: "zeke_read_space_whiteboard reads a whiteboard",
  slides: "zeke_read_space_slides reads a deck",
  sheets: "zeke_read_space_sheets reads a workbook",
};

/** Answers for a failed read, and in time: past that the agent has stopped waiting. */
const answering =
  <Args, Call extends Caller>(
    handler: (caller: Call, args: Args) => Answer<Failure>,
    notFound: ZekeToolResponse,
  ) =>
  (caller: Call, args: Args): Answer<StudioStoreError> =>
    handler(caller, args).pipe(
      Effect.catchTag("WorkspaceReadFailed", ({ reason }) =>
        Effect.succeed(
          reason === "not_found"
            ? notFound
            : reason === "invalid"
              ? refuse(
                  "invalid_payload",
                  "The workspace did not take this request. Change its arguments: the same ones will be refused again.",
                )
              : reason === "signed_out"
                ? refuse(
                    "storage_error",
                    "Zeke could not read the workspace: the person has to sign in to this account again. Tell them.",
                  )
                : refuse("storage_error", "Zeke could not reach the workspace. Try again."),
        ),
      ),
      Effect.timeoutOrElse({
        duration: Math.min(
          zekeToolTimeoutMillis,
          Math.max(0, caller.deadlineAt - Date.now() - answerMarginMillis),
        ),
        orElse: () => Effect.succeed(tooSlow),
      }),
      // What was read for a run that has ended is told to nobody.
      Effect.map((response) => (caller.canStillAct() ? response : stopped)),
    );

export const makeStudioWorkspaceReading = (deps: WorkspaceReadingDeps) => {
  const { workspace } = deps;

  const listChannels = (
    { scope, chatId, runId }: Caller,
    args: typeof zekeListChannelsTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const list = yield* workspace.channels(scope);
      const opened = yield* dmsOpenTo(deps, scope, { chatId, runId });
      const page = pageOf(
        [
          ...joinedChannels(list).map(channelRow),
          ...conversationsIn(list)
            .filter(({ id }) => opened.has(id))
            .map((conversation) => placeRow(dmPlace(conversation, scope.accountId))),
        ],
        args,
      );
      return page === undefined ? badCursor : answer({ channels: page.shown, ...page.next });
    });

  const readThread = (
    { scope }: Caller,
    place: Place,
    { thread, before, limit = zekeMessagePageSize.usual }: { thread: string } & ReadArgs,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const page = yield* workspace
        .replies(scope, place.id, thread, { limit, ...(before === undefined ? {} : { before }) })
        .pipe(
          Effect.catchIf(
            ({ reason }) => reason === "not_found",
            () => Effect.succeed(null),
          ),
        );
      if (page === null || page.parent.channelId !== place.id) return messageNotFound;
      return answer(readReplies(place, page));
    });

  /**
   * The messages of a channel's own list after a position. The server's pages after one hold
   * the threads' replies too, which its pages before one leave out, so those are passed over.
   * `reached` is where the next page goes on: every message up to there is here or was passed over.
   */
  const newerMessages = (
    { scope, canStillAct }: Caller,
    channelId: string,
    after: number,
    limit: number,
  ) =>
    Effect.gen(function* () {
      const messages: Array<Message & { readonly position: number }> = [];
      let reached = after;
      let hasMore = true;
      for (let page = 0; page < maxNewerPages && hasMore && messages.length < limit; page += 1) {
        if (!canStillAct()) return null;
        const next = yield* workspace.messages(scope, channelId, {
          limit: messagePageMaxLimit,
          afterPosition: reached,
        });
        messages.push(
          ...next.messages.filter(({ reply }) => reply === null || reply.alsoInChannel),
        );
        const last = next.messages.at(-1)?.position;
        hasMore = next.hasMore && last !== undefined;
        reached = last ?? reached;
      }
      return { messages, hasMore, reached };
    });

  const readChannel = (
    caller: Caller,
    { channel, thread, ...args }: typeof zekeReadChannelTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const { before, after, limit = zekeMessagePageSize.usual } = args;
      if (after !== undefined && (before !== undefined || thread !== undefined)) {
        return refuse("invalid_payload", "Pass `after` alone, without `before` or `thread`.");
      }
      const gate = yield* openPlace(deps, caller, channel);
      if (!gate.ok) return gate.refusal;
      const { place } = gate;
      if (!caller.canStillAct()) return stopped;
      yield* noteRead(deps, caller, place);
      if (thread !== undefined) return yield* readThread(caller, place, { thread, ...args });

      if (after !== undefined) {
        const newer = yield* newerMessages(caller, place.id, after, limit);
        if (newer === null) return stopped;
        return answer(readNewerMessages(place, newer, limit));
      }
      const page = yield* workspace.messages(caller.scope, place.id, {
        limit,
        ...(before === undefined ? {} : { beforePosition: before }),
      });
      return answer(readMessages(place, page, before));
    });

  const searchMessages = (
    caller: Caller,
    {
      channel,
      query,
      limit = zekeSearchPageSize.usual,
      cursor,
    }: typeof zekeSearchChannelMessagesTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const from = cursor === undefined ? undefined : decodeSearchCursor(cursor);
      if (from === null) return badCursor;
      const gate = yield* openPlace(deps, caller, channel);
      if (!gate.ok) return gate.refusal;
      const { place } = gate;
      if (!caller.canStillAct()) return stopped;
      yield* noteRead(deps, caller, place);
      const { hits, nextCursor } = yield* workspace.search(caller.scope, {
        tab: "messages",
        q: query,
        channelId: place.id,
        limit,
        ...(from === undefined ? {} : { cursor: from }),
      });
      const found = messageHitsIn(place, hits);
      const names = hitsMention(found)
        ? yield* workspace.members(caller.scope).pipe(
            Effect.map(({ members }) => new Map(members.map((each) => [each.userId, each.name]))),
            Effect.orElseSucceed(() => new Map<string, string>()),
          )
        : new Map<string, string>();
      return answer(readSearchHits(place, found, nextCursor, names));
    });

  /** The person's Spaces, and what is in them and in Personal, as of now. */
  const readSpaces = (scope: StudioScope) =>
    Effect.gen(function* () {
      const [{ spaces }, { docs }] = yield* Effect.all(
        [workspace.spaces(scope), workspace.docs(scope)],
        { concurrency: 2 },
      );
      return { spaces, docs: docsForAgents(docs, spaces) };
    });

  const listSpaces = (
    { scope }: Caller,
    args: typeof zekeListSpacesTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const { spaces, docs } = yield* readSpaces(scope);
      const held = Map.groupBy(docs, ({ spaceId }) => spaceId);
      const page = pageOf(
        [
          personalRow(held.get(null)?.length ?? 0),
          ...spaces.map((space) => spaceRow(space, held.get(space.id)?.length ?? 0)),
        ],
        args,
      );
      return page === undefined ? badCursor : answer({ spaces: page.shown, ...page.next });
    });

  const listSpaceItems = (
    caller: Caller,
    { space: reference, ...args }: typeof zekeListSpaceItemsTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const { scope } = caller;
      const { spaces, docs } = yield* readSpaces(scope);
      const isPersonal = reference !== undefined && namesPersonal(reference);
      const id =
        reference === undefined ? undefined : referredTo(reference, ["space"])?.toLowerCase();
      const space = spaces.find((each) => each.id === id);
      if (reference !== undefined && !isPersonal && space === undefined) {
        if (id !== undefined && caller.canStillAct()) {
          yield* deps.spaceLost(caller, { spaceId: id });
        }
        return spaceNotFound;
      }
      const page = pageOf(
        docs
          .filter(({ spaceId }) =>
            isPersonal ? spaceId === null : space === undefined || spaceId === space.id,
          )
          .toSorted(
            (a, b) => DateTime.toEpochMillis(b.editedAt) - DateTime.toEpochMillis(a.editedAt),
          ),
        args,
      );
      if (page === undefined) return badCursor;
      if (!caller.canStillAct()) return stopped;
      // A title is the person's own words too, so a page that shows one of Personal is a read of it.
      yield* noteRead(deps, caller, {
        id: personalPlace.id,
        kind: "doc",
        isPrivate: page.shown.some(isPersonalDoc),
        readAs: "the titles of items",
      });
      return answer({
        ...(isPersonal
          ? { space: personalPlace }
          : space === undefined
            ? {}
            : { space: { id: space.id, name: spaceLabel(space) } }),
        items: page.shown.map((doc) =>
          spaceItemRow(doc, spaces, scope.workspaceId, workspace.origin),
        ),
        ...page.next,
      });
    });

  /** One of a `kind` in a Space or in Personal, as it is now, with all of its Yjs document. */
  const openSpaceItem = (caller: Caller, kind: DocKind, reference: string) =>
    Effect.gen(function* () {
      const { scope, chatId } = caller;
      const docId = spaceDocIdOf(workspace.origin, scope, reference);
      if (docId === undefined) return no(notInSpaces(kind));
      const [details, { spaces }] = yield* Effect.all(
        [
          workspace.doc(scope, docId).pipe(
            Effect.catchIf(
              ({ reason }) => reason === "not_found",
              () => Effect.succeed(null),
            ),
          ),
          workspace.spaces(scope),
        ],
        { concurrency: 2 },
      );
      const doc =
        details === null ? undefined : docsForAgents([{ ...details, _tag: "Doc" }], spaces)[0];
      if (doc === undefined) {
        const lostSpaceId = deps.views.now()({ scope, chatId }, docId)?.spaceId ?? null;
        if (
          lostSpaceId !== null &&
          spaces.every(({ id }) => id !== lostSpaceId) &&
          caller.canStillAct()
        ) {
          yield* deps.spaceLost(caller, { spaceId: lostSpaceId, docId });
        }
        return no(notInSpaces(kind));
      }
      if (doc.kind !== kind) {
        return no(
          refuse(
            "not_allowed",
            `That is of kind \`${doc.kind}\`, not \`${kind}\`: ${readWith[doc.kind]}.`,
          ),
        );
      }
      if (doc.formatVersion > newestDocFormatVersionOf(kind)) {
        return no(
          refuse(
            "not_allowed",
            `A newer version of Zeke made that ${spaceNounOf[kind]}, and this one can't read it. Tell the person to update Zeke.`,
          ),
        );
      }
      if (!caller.canStillAct()) return no(stopped);
      yield* noteRead(deps, caller, {
        id: doc.id,
        kind: "doc",
        isPrivate: isPersonalDoc(doc),
        readAs: docLabel(doc),
      });
      const update = yield* workspace.docState(scope, docId);
      const row = spaceItemRow(doc, spaces, scope.workspaceId, workspace.origin);
      return { ok: true, doc, update, row } as const;
    });

  const readSpaceDoc = (
    caller: Caller,
    { doc: reference, ...asked }: typeof zekeReadSpaceDocTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const opened = yield* openSpaceItem(caller, "doc", reference);
      if (!opened.ok) return opened.refusal;
      const { doc, update, row } = opened;
      const { spaceId, title } = doc;
      const read = yield* readable("doc", () => readSpaceDocPage({ title, update }, asked));
      if (!read.ok) return read.refusal;
      if (!caller.canStillAct()) return stopped;
      const { data, shown } = read.value;
      deps.views.read(caller, doc.id, { spaceId, title, update, ...shown });
      return answer({ doc: row, ...data });
    });

  const readSpaceWhiteboard = (
    caller: Caller,
    { whiteboard: reference, ...asked }: typeof zekeReadSpaceWhiteboardTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const opened = yield* openSpaceItem(caller, "whiteboard", reference);
      if (!opened.ok) return opened.refusal;
      const { doc, update, row } = opened;
      const { spaceId, title } = doc;
      const read = yield* readable("whiteboard", () =>
        readSpaceWhiteboardPage({ title, update }, asked),
      );
      if (!read.ok) return read.refusal;
      if (!caller.canStillAct()) return stopped;
      const { data, shown } = read.value;
      deps.views.read(caller, doc.id, { spaceId, title, update, ...shown });
      return answer({ whiteboard: row, ...data });
    });

  const readSpaceSlides = (
    caller: Caller,
    { deck: reference, ...asked }: typeof zekeReadSpaceSlidesTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      const opened = yield* openSpaceItem(caller, "slides", reference);
      if (!opened.ok) return opened.refusal;
      const { doc, update, row } = opened;
      const { spaceId, title } = doc;
      const read = yield* readable("slides", () => readSpaceSlidesPage(update, asked));
      if (!read.ok) return read.refusal;
      if (!caller.canStillAct()) return stopped;
      const { data, shown } = read.value;
      deps.views.read(caller, doc.id, { spaceId, title, update, ...shown });
      return answer({ deck: row, ...data });
    });

  const readSpaceSheets = (
    caller: Caller,
    { workbook: reference, ...asked }: typeof zekeReadSpaceSheetsTool.args.Type,
  ): Answer<Failure> =>
    Effect.gen(function* () {
      if (asked.range !== undefined && parseA1Range(asked.range) === null) {
        return refuse("invalid_payload", "`range` is not a range of cells, such as B2:D20.");
      }
      const opened = yield* openSpaceItem(caller, "sheets", reference);
      if (!opened.ok) return opened.refusal;
      const { doc, update, row } = opened;
      const { spaceId, title } = doc;
      const read = yield* readable("sheets", () => readSpaceSheetsPage(update, asked));
      if (!read.ok) return read.refusal;
      if (!caller.canStillAct()) return stopped;
      if (read.value === null) {
        return refuse(
          "not_found",
          "There is no sheet with that ID or name in the workbook. Read it without `sheet` for what there is.",
        );
      }
      const { data, shown } = read.value;
      deps.views.read(caller, doc.id, { spaceId, title, update, ...shown });
      return answer({ workbook: row, ...data });
    });

  return {
    listChannels: answering(listChannels, placeNotFound),
    readChannel: answering(readChannel, placeNotFound),
    searchMessages: answering(searchMessages, placeNotFound),
    listSpaces: answering(listSpaces, spaceNotFound),
    listSpaceItems: answering(listSpaceItems, spaceNotFound),
    readSpaceDoc: answering(readSpaceDoc, notInSpaces("doc")),
    readSpaceSlides: answering(readSpaceSlides, notInSpaces("slides")),
    readSpaceSheets: answering(readSpaceSheets, notInSpaces("sheets")),
    readSpaceWhiteboard: answering(readSpaceWhiteboard, notInSpaces("whiteboard")),
  };
};

type ReadArgs = Pick<typeof zekeReadChannelTool.args.Type, "before" | "limit">;
