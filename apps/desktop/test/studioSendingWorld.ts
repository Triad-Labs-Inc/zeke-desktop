import { markdownToDoc } from "@zeke/doc-format/markdown";
import {
  ChannelList,
  DocDetails,
  DocList,
  Message,
  SpaceList,
  type StudioScope,
} from "@zeke/shared";
import { DateTime, Effect, Schema } from "effect";
import {
  type OutgoingMessage,
  type StudioNotices,
  type StudioSending,
  WorkspaceSendFailed,
} from "../src/main/studio/StudioSending.ts";
import {
  type StudioWorkspaceService,
  WorkspaceReadFailed,
} from "../src/main/studio/StudioWorkspace.ts";
import { fakeDoc } from "./fakeDocs.ts";
import { fakeSpaceSummary } from "./fakeSpaces.ts";
import { noStudioWorkspace } from "./studioStoreTestHelpers.ts";

/** A workspace that agents send messages to, in memory, with the person as `acct-a`. */

export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const ids = {
  launch: uuid(1),
  priyaDm: uuid(2),
  engLeads: uuid(3),
  partners: uuid(4),
  notJoined: uuid(5),
  archived: uuid(6),
  synced: uuid(7),
  newDm: uuid(8),
  leftDm: uuid(9),
  parent: uuid(20),
  reply: uuid(21),
  elsewhere: uuid(22),
  inNewDm: uuid(23),
  /** In the person's Personal. */
  diary: uuid(30),
  /** A Space, and a doc in it. */
  research: uuid(31),
  principles: uuid(32),
} as const;

export const person = (userId: string, name: string, isInWorkspace = true) => ({
  userId,
  name,
  image: null,
  isInWorkspace,
});
const me = person("acct-a", "Ada");

const channel = (id: string, name: string, more: Readonly<Record<string, unknown>> = {}) => ({
  _tag: "Channel",
  id,
  name,
  visibility: "public",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 6,
  ...more,
});
export const conversation = (
  id: string,
  other: ReturnType<typeof person>,
  more: Readonly<Record<string, unknown>> = {},
) => ({
  _tag: "Conversation",
  id,
  people: [me, other],
  lastEntryAt: null,
  isNotes: false,
  ...more,
});

const replyIn = (parentMessageId: string, alsoInChannel: boolean) => ({
  parentMessageId,
  parentSequence: 1,
  parentExcerpt: "When do we ship?",
  parentExcerptCut: false,
  alsoInChannel,
  thread: { replyCount: 1, lastReplyAt: "2026-01-02T10:24:00.000Z", lastReplySequence: 2 },
});

const decodeList = Schema.decodeUnknownSync(ChannelList);
const decodeMessage = Schema.decodeUnknownSync(Message);

const spaces = Schema.decodeUnknownSync(SpaceList)({
  _tag: "SpaceList",
  spaces: [fakeSpaceSummary(ids.research, "Research")],
});
const docs = Schema.decodeUnknownSync(DocList)({
  _tag: "DocList",
  docs: [
    fakeDoc(ids.diary, "Diary", { kind: "doc", spaceId: null }),
    fakeDoc(ids.principles, "Principles", { kind: "doc", spaceId: ids.research }),
  ],
  folders: [],
});
const diary = Schema.decodeUnknownSync(DocDetails)({
  ...fakeDoc(ids.diary, "Diary", { kind: "doc", spaceId: null }),
  _tag: "DocDetails",
  ownerImage: null,
  entries: [],
  publicLink: null,
});

const messageOf = (
  id: string,
  channelId: string,
  text: string,
  more: Readonly<Record<string, unknown>> = {},
) =>
  decodeMessage({
    _tag: "Message",
    id,
    channelId,
    sequence: 1,
    clientMessageId: id,
    author: { _tag: "Person", userId: "priya", name: "Priya Raman", image: null },
    text,
    createdAt: "2026-01-02T10:24:00.000Z",
    event: null,
    thread: null,
    reply: null,
    ...more,
  });

export const makeSendingWorld = () => {
  const state = {
    agentSendSupported: true,
    channels: [
      channel(ids.launch, "launch"),
      channel(ids.engLeads, "eng-leads", { visibility: "private", memberCount: 3 }),
      channel(ids.partners, "partners", { slack: { channelName: "partners", shared: true } }),
      channel(ids.notJoined, "random", { isInChannel: false }),
      channel(ids.archived, "old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
      channel(ids.synced, "synced", { slack: { channelName: "synced" } }),
    ],
    conversations: [
      conversation(ids.priyaDm, person("priya", "Priya Raman")),
      conversation(ids.leftDm, person("sam", "Sam", false)),
    ],
    /** What the server does with the next sends; `lost` saves one and never answers. */
    next: [] as Array<WorkspaceSendFailed | "lost">,
    hold: undefined as Promise<void> | undefined,
    /** Runs whenever the places to send to are read, before the answer. */
    onList: undefined as Effect.Effect<void> | undefined,
    /** Why the people of the workspace can't be read. */
    membersFail: undefined as "unreachable" | "signed_out" | undefined,
    /** Why the server says neither what arrived nor who shares a channel. */
    readsFail: undefined as "unknown" | "signed_out" | "refused" | undefined,
    /** The companies that share a channel, and when that last changed. */
    companies: ["Northwind"] as ReadonlyArray<string | null>,
    sharedChangedAt: null as string | null,
    /** Whether so many others wrote since that a page holds none of the person's messages. */
    isBuried: false,
    /** A direct message the server has that the list does not show. */
    unlistedDm: undefined as ReturnType<typeof conversation> | undefined,
  };
  const messages = new Map<string, Message>();
  const tries: Array<OutgoingMessage> = [];
  const opened: Array<string> = [];
  const notices: Array<Parameters<StudioNotices["Service"]["show"]>[1]> = [];

  const theirs = [
    messageOf(ids.parent, ids.launch, "When do we ship?"),
    messageOf(ids.reply, ids.launch, "Soon", {
      reply: replyIn(ids.parent, false),
    }),
    messageOf(ids.elsewhere, ids.engLeads, "The secret plan"),
    messageOf(ids.inNewDm, ids.newDm, "Are you around?"),
  ];

  const list = () =>
    decodeList({
      _tag: "ChannelList",
      channels: state.channels,
      conversations: state.conversations,
      unlistedConversationIds: [],
      ...(state.agentSendSupported ? { agentSendSupported: true } : {}),
    });
  const notFound = Effect.fail(new WorkspaceReadFailed({ reason: "not_found" }));
  const sentIn = (channelId: string, parentId: string | null) =>
    (state.isBuried ? [] : [...messages.values()])
      .filter(
        (each) =>
          each.channelId === channelId && (each.reply?.parentMessageId ?? null) === parentId,
      )
      .map((each) => ({ ...each, position: each.sequence }));

  const workspace: StudioWorkspaceService = {
    ...noStudioWorkspace,
    channels: () => Effect.sync(list),
    messages: (_scope, channelId) =>
      Effect.sync(() => ({
        messages: [
          ...theirs
            .filter((each) => each.channelId === channelId && each.reply === null)
            .map((each) => ({ ...each, position: each.sequence })),
          ...sentIn(channelId, null),
        ],
        hasMore: false,
      })),
    replies: (_scope, _channelId, parentId) => {
      const parent = theirs.find(({ id }) => id === parentId);
      return parent === undefined
        ? notFound
        : Effect.succeed({
            parent,
            replies: sentIn(parent.channelId, parentId),
            hasMore: false,
          });
    },
    search: () =>
      Effect.succeed({
        _tag: "SearchResults",
        tab: "messages" as const,
        hits: [],
        nextCursor: null,
      }),
    spaces: () => Effect.succeed(spaces),
    docs: () => Effect.succeed(docs),
    doc: (_scope, docId) => (docId === ids.diary ? Effect.succeed(diary) : notFound),
    docState: (_scope, docId) =>
      docId === ids.diary ? Effect.succeed(markdownToDoc("Dear diary")!.update) : notFound,
    members: () =>
      state.membersFail !== undefined
        ? Effect.fail(new WorkspaceReadFailed({ reason: state.membersFail }))
        : Effect.succeed({
            _tag: "MemberList" as const,
            members: [
              ["acct-a", "Ada"],
              ["priya", "Priya Raman"],
              ["maya", "Maya"],
              ["hidden", "Not Yours"],
            ].map(([userId = "", name = ""]) => ({
              _tag: "Member" as const,
              userId,
              name,
              email: `${userId}@test.invalid`,
              image: null,
              role: "member" as const,
              accessEndsAt: null,
              joinedAt: DateTime.makeUnsafe(0),
            })),
          }),
  };

  const refused = Effect.fail(
    new WorkspaceSendFailed({ reason: "refused", message: "You can’t post there." }),
  );
  const readable = <A>(read: () => A) =>
    Effect.suspend(() =>
      state.readsFail === undefined
        ? Effect.succeed(read())
        : Effect.fail(new WorkspaceSendFailed({ reason: state.readsFail, message: "No answer." })),
    );
  const maya = person("maya", "Maya");
  const sending: StudioSending["Service"] = {
    channels: () => Effect.suspend(() => state.onList ?? Effect.void).pipe(Effect.map(list)),
    findDm: (_scope: StudioScope, userId) =>
      userId === "maya"
        ? Effect.sync(
            () =>
              (state.unlistedDm === undefined
                ? list()
                : decodeList({
                    _tag: "ChannelList",
                    channels: [],
                    conversations: [state.unlistedDm],
                    unlistedConversationIds: [],
                  })
              ).conversations.find(({ id }) => id === ids.newDm) ?? null,
          )
        : refused,
    openDm: (_scope, userId) =>
      userId === "maya"
        ? Effect.sync(() => {
            opened.push(userId);
            if (!state.conversations.some(({ id }) => id === ids.newDm)) {
              state.conversations.push(conversation(ids.newDm, maya));
            }
            return list().conversations.find(({ id }) => id === ids.newDm)!;
          })
        : refused,
    companiesIn: () =>
      readable(() => ({ companies: state.companies, changedAt: state.sharedChangedAt })),
    findSent: (_scope, channelId, clientMessageId) =>
      readable(() => {
        const found = messages.get(clientMessageId);
        return found?.channelId === channelId ? found : null;
      }),
    send: (_scope, message) =>
      Effect.gen(function* () {
        tries.push(message);
        if (state.hold !== undefined) yield* Effect.promise(() => state.hold!);
        const next = state.next.shift();
        if (next instanceof WorkspaceSendFailed) return yield* next;
        const before = messages.get(message.clientMessageId);
        const saved =
          before ??
          messageOf(uuid(100 + messages.size), message.channelId, message.text, {
            clientMessageId: message.clientMessageId,
            author: { _tag: "Person", userId: "acct-a", name: "Ada", image: null },
            ...(message.sentByAgent === null ? {} : { sentByAgent: message.sentByAgent }),
            reply:
              message.parentMessageId === null
                ? null
                : replyIn(message.parentMessageId, message.alsoInChannel),
          });
        messages.set(message.clientMessageId, saved);
        if (next === "lost") {
          return yield* new WorkspaceSendFailed({ reason: "unknown", message: "No answer." });
        }
        return saved;
      }),
  };
  return {
    state,
    workspace,
    sending,
    notices: {
      show: (_scope, notice) =>
        Effect.sync(() => {
          notices.push(notice);
        }),
    } satisfies StudioNotices["Service"],
    /** Every try to send that reached the server. */
    tries,
    /** The people a direct message was opened with. */
    opened,
    shown: notices,
    /** What the server holds, in order. */
    sent: () => [...messages.values()],
  };
};
export type SendingWorld = ReturnType<typeof makeSendingWorld>;
