import {
  type AgentChannel,
  type AgentConnection,
  type AgentConversation,
  type AgentDocPlace,
  type AgentWorkspace,
  type AgentWorkspaceNotAllowed,
  type Database,
  type DocAccess,
  findAgentChannel,
  findAgentWorkspace,
  findDocAccess,
  findSpaceAccess,
  type NoAgentConnection,
  noteAgentConnectionUsed,
} from "@zeke/db";
import {
  namesPersonal,
  personalPlace,
  spaceDocIdOf,
  spaceNounOf,
} from "@zeke/shared/agentSpaceReading";
import {
  type AgentPlace,
  channelLabel,
  dmLabel,
  referredTo,
  workspaceTextNotice,
} from "@zeke/shared/agentWorkspaceReading";
import { type DocKind, docKinds, isPersonalDoc } from "@zeke/shared/docRules";
import type { WorkspacesUnavailable } from "@zeke/shared/Server";
import { type Duration, Effect, Schema } from "effect";
import { z } from "zod";
import { databaseFailures, runOn } from "../Workspaces.ts";
import type { AgentReads } from "./agentReads.ts";
import {
  type AgentSendingDeps,
  type SentByAgent,
  sendWith,
  type TextToSend,
  wasSentBefore,
} from "./agentSending.ts";
import type { AgentEdit, AgentSpaceWrites, ItemToCreate } from "./agentSpaceWrites.ts";
import { appIdentityOf } from "./appIdentity.ts";

/**
 * The one way a tool of the MCP server comes to be. A tool says what it needs
 * and names; each call then goes through {@link AgentTool.call}, which reads
 * the connection's workspace, what it may do and what the call names again, and
 * hands the tool those, never an id. A tool file can import nothing else that
 * reaches the workspace (`.oxlintrc.json`), and the server takes only an
 * {@link AgentTool} (`agentMcpServer.ts`).
 */

/** `read` changes nothing; the other two are what the person can turn off. */
export type AgentNeed = "read" | "send" | "edit";

/** MCP's hints, which the agent's app uses to decide when to ask the person. */
export interface AgentToolHints {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

const readHints: AgentToolHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** An answer that is no result: the agent reads `message` as it is. */
export class AgentToolRefusal extends Schema.TaggedError<AgentToolRefusal>()("AgentToolRefusal", {
  message: Schema.String,
  /** What the person would have to turn on first. */
  missing: Schema.optionalKey(Schema.Literals(["send", "edit"])),
}) {}

/** Who calls, and how the person finds them in Settings. */
export interface CallingAgent {
  readonly connection: AgentConnection;
  readonly database: Database["Service"];
  /** Of the links to docs this server gives. */
  readonly origin: string;
  readonly reads: AgentReads;
  readonly sending: AgentSendingDeps;
  readonly spaceWrites: AgentSpaceWrites;
  /** Another limit than ours, for tests. */
  readonly callTimeout?: Duration.Input;
}

/** A channel, or a DM opened to this agent, and the name it is shown by. */
export interface ReachedChannel {
  readonly channel: AgentChannel;
  readonly place: AgentPlace;
}

/** What a tool can name besides its workspace. */
interface Named {
  readonly channel: ReachedChannel;
  /** A Space, or the person's Personal. */
  readonly space: AgentDocPlace;
}
type Names = { readonly [Name in keyof Named]?: "required" | "optional" } & {
  /** A doc of this kind in a Space or in Personal, which a call names by what agents call that kind. */
  readonly doc?: DocKind;
};
type Reached<N extends Names> = {
  readonly [Name in keyof N & keyof Named]: N[Name] extends "required"
    ? Named[Name]
    : Named[Name] | undefined;
} & (N extends { readonly doc: DocKind } ? { readonly doc: DocAccess } : unknown);

type ToolFailure = AgentToolRefusal | WorkspacesUnavailable | NoAgentConnection;
type ToolAnswer = Effect.Effect<Readonly<Record<string, unknown>>, ToolFailure>;

/** Only a tool that says it sends, or edits, is given a way to. */
type Doing<Need extends AgentNeed> = Need extends "send"
  ? {
      /** Sends `message` once, however often the agent repeats this call with its `callId`. */
      readonly send: (
        channel: ReachedChannel,
        message: TextToSend,
      ) => Effect.Effect<SentByAgent, ToolFailure>;
    }
  : Need extends "edit"
    ? {
        /** Both are done once, however often the agent repeats this call with its `callId`. */
        readonly create: (place: AgentDocPlace, item: ItemToCreate) => ToolAnswer;
        readonly edit: (doc: DocAccess, change: AgentEdit) => ToolAnswer;
      }
    : unknown;

/** What a tool says of itself. One that only reads has no say in its hints. */
type Declaration = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
} & (
  | { readonly needs: "read" }
  | {
      readonly needs: "send" | "edit";
      readonly hints: Omit<AgentToolHints, "readOnlyHint">;
    }
);

interface AgentToolResult {
  readonly text: string;
  readonly isError: boolean;
  /** What the person would have to turn on for this call. */
  readonly missing?: "send" | "edit";
}

/** Text an agent gives, never longer than its use needs. */
export const givenText = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine((text) => !text.includes("\u0000"), "It holds a character Zeke does not take.");

const workspaceField = {
  workspace: givenText(100).describe("The workspace's ID, from list_workspaces."),
};
const channelField = givenText(200).describe(
  "A channel's ID or name, or an opened DM's ID, from list_channels.",
);
const spaceField = givenText(200).describe(
  `The Space's ID, from list_spaces, or \`${personalPlace.id}\` for the person's Personal.`,
);
const docField = (kind: DocKind) =>
  givenText(500).describe(`The ${spaceNounOf[kind]}'s ID or link, from list_space_items.`);

const callIdFields = {
  read: {},
  send: {
    callId: givenText(100)
      .optional()
      .describe(
        "A new ID of yours for this one message, such as a UUID. If you get no answer, make the same call again with the same `callId`: the message is never sent twice.",
      ),
  },
  // Never left out: it is what makes `idempotentHint` true.
  edit: {
    callId: givenText(100).describe(
      "A new ID of yours for this one call, such as a UUID. If you get no answer, make the very same call again with the same `callId`: it is never done twice.",
    ),
  },
} as const satisfies Record<AgentNeed, z.ZodRawShape>;

/** Where the person changes what this agent may do. */
export const settingsOf = (connection: AgentConnection) =>
  `Settings › Connected agents › ${appIdentityOf(connection.app).name}`;

/** For every answer where a DM could be what the agent looks for. */
export const closedDmsHint = (connection: AgentConnection) =>
  `You can't read the person's DMs unless they opened one to you. To open one, they go to ${settingsOf(connection)} in Zeke.`;

const refuse = (message: string) => Effect.fail(new AgentToolRefusal({ message }));

export const noWorkspace = () =>
  refuse(
    "There is no workspace with that ID, or the person is not in it. list_workspaces gives the ones you can use.",
  );
const workspaceRefusals = (connection: AgentConnection) => ({
  AgentWorkspaceNotAllowed: ({ mustAllowAgain }: AgentWorkspaceNotAllowed) =>
    refuse(
      mustAllowAgain
        ? `Connected agents were turned off and on again in that workspace, so the person has to allow you there again. To do that, they go to ${settingsOf(connection)} in Zeke and press Allow.`
        : `That is not one of the workspaces picked for this agent. To add it, the person goes to ${settingsOf(connection)} in Zeke.`,
    ),
  ConnectedAgentsTurnedOff: () =>
    // Not which: the person may never have picked it for this agent.
    refuse("An admin turned off connected agents in that workspace, so you can't use it."),
});

const findWorkspace = ({ connection, database }: CallingAgent, workspaceId: string) =>
  runOn(database)(findAgentWorkspace(connection, workspaceId)).pipe(
    Effect.catchTags({
      ...databaseFailures,
      ...workspaceRefusals(connection),
      NotAWorkspaceMember: noWorkspace,
    }),
  );

/**
 * The same words for a channel the person left, one of another workspace, a
 * DM that is not open and one that never was.
 */
const noChannel = (connection: AgentConnection) => () =>
  refuse(
    `The person is in no channel with that ID or name. list_channels gives the ones you can use. ${closedDmsHint(connection)}`,
  );

const findChannel = ({ database }: CallingAgent, workspace: AgentWorkspace, idOrName: string) => {
  const notFound = noChannel(workspace.connection);
  return runOn(database)(
    findAgentChannel(workspace, idOrName.trim().replace(/^#\s*/u, "").toLowerCase()),
  ).pipe(
    Effect.map((channel): ReachedChannel => {
      const { channelId, userId } = channel.access;
      return {
        channel,
        place:
          channel.kind === "channel"
            ? { id: channelId, kind: "channel", name: channelLabel(channel) }
            : {
                id: channelId,
                kind: "dm",
                name: dmLabel(channel.conversation, userId),
              },
      };
    }),
    Effect.catchTags({
      ...databaseFailures,
      NoChannelAccess: notFound,
      NotAWorkspaceMember: notFound,
    }),
  );
};

const noSuchSpace = () =>
  refuse(
    `The person is in no Space with that ID. list_spaces gives the ones you can read, and \`${personalPlace.id}\` is the person's Personal.`,
  );

const findSpace = (
  { database }: CallingAgent,
  { member }: AgentWorkspace,
  reference: string,
): Effect.Effect<AgentDocPlace, AgentToolRefusal | WorkspacesUnavailable> => {
  // The workspace was checked, and Personal is the person's in it.
  if (namesPersonal(reference)) return Effect.succeed("personal");
  return runOn(database)(findSpaceAccess(member, referredTo(reference, ["space"]) ?? "")).pipe(
    Effect.catchTags({
      ...databaseFailures,
      NoSpaceAccess: noSuchSpace,
      NotAWorkspaceMember: noSuchSpace,
    }),
  );
};

export const readToolOf = {
  doc: "read_doc",
  slides: "read_slides",
  sheets: "read_sheets",
  whiteboard: "read_whiteboard",
} as const satisfies Record<DocKind, string>;

const findSpaceDoc = (
  { database, origin }: CallingAgent,
  { member }: AgentWorkspace,
  kind: DocKind,
  reference: string,
) => {
  // The same words for one that is deleted, of another workspace or of a
  // Space the person is not in, and for one somebody shared with them.
  const notFound = () =>
    refuse(
      `There is no ${spaceNounOf[kind]} with that ID or link in the person's Personal or the Spaces they are in, or it can't be opened. list_space_items gives what you can read. What others shared with the person outside of Spaces is closed to you.`,
    );
  return runOn(database)(
    findDocAccess(member, spaceDocIdOf(origin, member, reference) ?? "", { kinds: docKinds }),
  ).pipe(
    Effect.catchTags({
      ...databaseFailures,
      NoDocAccess: notFound,
      NotAWorkspaceMember: notFound,
    }),
    Effect.flatMap((access) => {
      // In a Space, only being in it gives a role (`docReads.ts`).
      if (access.spaceId === null && !isPersonalDoc(access)) {
        return notFound();
      }
      return access.docKind === kind
        ? Effect.succeed(access)
        : refuse(
            `That is a ${spaceNounOf[access.docKind]}, not a ${spaceNounOf[kind]}: ${readToolOf[access.docKind]} reads it.`,
          );
    }),
  );
};

/** Whether the person lets this connection do what a tool needs, as saved now. */
const mayDo: Readonly<Record<AgentNeed, (connection: AgentConnection) => boolean>> = {
  read: () => true,
  send: ({ canSend }) => canSend,
  edit: ({ canEdit }) => canEdit,
};
const lacking = {
  send: { done: "Not sent.", can: "send messages", switchedOnBy: "Send messages" },
  edit: {
    done: "Nothing was done.",
    can: "edit Spaces and Personal",
    switchedOnBy: "Create and edit in Spaces and Personal",
  },
} as const;

const mayNot = (connection: AgentConnection, need: "send" | "edit") => {
  const { done, can, switchedOnBy } = lacking[need];
  return Effect.fail(
    new AgentToolRefusal({
      message: `${done} ${appIdentityOf(connection.app).name} can't ${can} yet. To let it, the person opens Zeke, goes to ${settingsOf(connection)} and turns on ${switchedOnBy}.`,
      missing: need,
    }),
  );
};

/**
 * Before a tool of `need` does anything.
 *
 * What this and the other checks read may change before the tool goes on. A read may then still
 * answer. A write must check the switch and the place again in its own transaction, with the
 * rows locked (`agentConnections.ts` has the order of the locks).
 */
const checkNeed = ({ connection }: AgentWorkspace, need: AgentNeed) =>
  need === "read" || mayDo[need](connection) ? Effect.void : mayNot(connection, need);

/** For a write that found, under its locks, that the agent may not do it any more. */
export const writeRefusals = (connection: AgentConnection, need: "send" | "edit") => ({
  ...workspaceRefusals(connection),
  AgentMayNot: () => mayNot(connection, need),
});

const inItsWords = ({ message: reason }: { readonly message: string }) =>
  refuse(`Not sent. ${reason}`);
const noThread = () =>
  refuse(
    "Not sent. There is no message with that ID in this channel that starts a thread. For a reply, `thread` is the ID of the message its thread starts with.",
  );

const sendFrom =
  (agent: CallingAgent, workspace: AgentWorkspace, callId: string) =>
  (reached: ReachedChannel, message: TextToSend): Effect.Effect<SentByAgent, ToolFailure> =>
    Effect.gen(function* () {
      const { connection } = workspace;
      // A repeat of a call that sent its message sends nothing, and is told so whatever the limit.
      const mayTry =
        (yield* agent.sending.allowsSend(connection.id)) ||
        (yield* runOn(agent.database)(wasSentBefore(workspace, reached, callId)).pipe(
          Effect.catchTags({ ...databaseFailures, NoChannelAccess: noChannel(connection) }),
        ));
      if (!mayTry) {
        return yield* refuse(
          `Not sent now: you sent too many messages in a minute. Wait a minute before you send more. If this one repeats a call, keep its callId "${callId}".`,
        );
      }
      return yield* sendWith(agent.sending, workspace, reached, callId, message).pipe(
        Effect.catchTags({
          ...writeRefusals(connection, "send"),
          // They left the workspace, or the channel, during the call.
          WorkspaceNotFound: noWorkspace,
          ChannelNotFound: noChannel(connection),
          MessageNotFound: noThread,
          ReplyNotAllowed: noThread,
          ChannelArchived: inItsWords,
          ConversationPersonGone: inItsWords,
          InvalidWorkspaceRequest: inItsWords,
          SlackTextTooLong: inItsWords,
          SlackAccountNeeded: () =>
            refuse(
              "Not sent. This channel is also in Slack, so the person has to connect their Slack in Zeke before anything can be written in it as them.",
            ),
          WorkspaceActionNotAllowed: inItsWords,
          FileNotFound: inItsWords,
          FileNotReady: inItsWords,
        }),
      );
    });

const writeFrom = (
  { spaceWrites }: CallingAgent,
  workspace: AgentWorkspace,
  callId: string,
): Doing<"edit"> => ({
  create: (place, item) => spaceWrites.create(workspace, place, callId, item),
  edit: (doc, change) => spaceWrites.edit(workspace, doc, callId, change),
});

/** What the agent does when nobody can say whether its call was done. */
const afterNoAnswer = (need: AgentNeed, callId: string) =>
  need === "read"
    ? "Try again."
    : need === "send"
      ? `The message may have been sent. Make the same call again with callId "${callId}": it is never sent twice.`
      : `It may have been done. Make the very same call again with callId "${callId}": it is never done twice.`;

/** Longer than any read should take, and shorter than apps wait. */
const callTimeout = "20 seconds";

/** Many times a full page. Nothing people can write should go past it, and an app could not take it. */
const maxAnswerLength = 500_000;

/** A tool, ready to be offered. Only this file makes one. */
class AgentTool {
  declare private readonly brand: never;

  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly needs: AgentNeed;
  readonly hints: AgentToolHints;
  readonly input: z.ZodObject;
  private readonly answer: (agent: CallingAgent, input: unknown, callId: string) => ToolAnswer;

  constructor(declaration: Declaration, input: z.ZodObject, answer: AgentTool["answer"]) {
    this.name = declaration.name;
    this.title = declaration.title;
    this.description = declaration.description;
    this.needs = declaration.needs;
    this.hints =
      declaration.needs === "read" ? readHints : { ...declaration.hints, readOnlyHint: false };
    this.input = input;
    this.answer = answer;
    Object.freeze(this);
  }

  /**
   * One call, from its checks to what the agent reads. Fails only when the
   * connection has ended meanwhile, which is the transport's to answer.
   */
  call(agent: CallingAgent, input: unknown): Effect.Effect<AgentToolResult, NoAgentConnection> {
    const noted = runOn(agent.database)(noteAgentConnectionUsed(agent.connection)).pipe(
      Effect.catchTags(databaseFailures),
      Effect.ignore,
    );
    const given: unknown = Reflect.get(Object(input), "callId");
    const callId = typeof given === "string" ? given : crypto.randomUUID();
    const next = afterNoAnswer(this.needs, callId);
    return Effect.all([this.answer(agent, input, callId), noted], { concurrency: 2 }).pipe(
      Effect.flatMap(([data]) => {
        const text = JSON.stringify({ notice: workspaceTextNotice, ...data });
        return text.length > maxAnswerLength
          ? refuse("That is too much for one answer. Ask for a smaller part of it.")
          : Effect.succeed({ text, isError: false });
      }),
      Effect.timeoutOrElse({
        duration: agent.callTimeout ?? callTimeout,
        orElse: () => refuse(`Zeke took too long to answer. ${next}`),
      }),
      Effect.catchTags({
        AgentToolRefusal: ({ message, missing }) =>
          Effect.succeed({
            text: message,
            isError: true,
            ...(missing === undefined ? {} : { missing }),
          }),
        WorkspacesUnavailable: () =>
          Effect.succeed({ text: `Zeke could not answer now. ${next}`, isError: true }),
      }),
      Effect.catchDefect(() =>
        // A fixed sentence, never the cause: it could hold what people wrote.
        Effect.logWarning("A connected agent's tool failed.").pipe(
          Effect.as({
            text:
              this.needs === "read"
                ? "Zeke could not answer this call."
                : `Zeke could not answer this call. ${next}`,
            isError: true,
          }),
        ),
      ),
    );
  }
}

export type { AgentConversation, AgentReads, AgentTool };

/** What a call names something by: no tool may take one of these for its own. */
const reservedNames = ["workspace", "channel", "space", "callId", ...Object.values(spaceNounOf)];

const asNamed = (field: z.ZodType<string>, how: "required" | "optional") =>
  how === "required" ? field : field.optional();

/** A tool of one workspace, which every call of it must name. */
export const defineAgentTool = <
  Input extends z.ZodRawShape,
  Need extends AgentNeed,
  N extends Names = {},
>(
  declaration: Declaration & {
    readonly needs: Need;
    /** What a call names besides the workspace: checked, then given to `run`. */
    readonly names?: N;
    readonly input: Input;
    readonly run: (
      call: {
        readonly workspace: AgentWorkspace;
        readonly reads: AgentReads;
      } & Reached<N> &
        Doing<Need>,
      input: z.output<z.ZodObject<Input>>,
    ) => ToolAnswer;
  },
): AgentTool => {
  const own = z.object(declaration.input);
  const names: Names = declaration.names ?? {};
  const docName = names.doc === undefined ? undefined : spaceNounOf[names.doc];
  const naming: Readonly<Record<string, z.ZodType<string | undefined>>> = {
    ...workspaceField,
    ...(names.channel === undefined ? {} : { channel: asNamed(channelField, names.channel) }),
    ...(names.space === undefined ? {} : { space: asNamed(spaceField, names.space) }),
    ...(names.doc === undefined ? {} : { [spaceNounOf[names.doc]]: docField(names.doc) }),
  };
  if (reservedNames.some((name) => Object.hasOwn(declaration.input, name))) {
    throw new Error(`${declaration.name} takes a place, a doc or a call's id from here alone.`);
  }
  return new AgentTool(
    declaration,
    z.strictObject({
      ...declaration.input,
      ...naming,
      ...callIdFields[declaration.needs],
    }),
    (agent, input, callId) =>
      Effect.gen(function* () {
        const given = z.object(naming).parse(input);
        const workspace = yield* findWorkspace(agent, given["workspace"] ?? "");
        yield* checkNeed(workspace, declaration.needs);
        const { channel, space } = given;
        const doc = docName === undefined ? undefined : given[docName];
        const reached = {
          ...(declaration.needs === "send" ? { send: sendFrom(agent, workspace, callId) } : {}),
          ...(declaration.needs === "edit" ? writeFrom(agent, workspace, callId) : {}),
          channel:
            channel === undefined ? undefined : yield* findChannel(agent, workspace, channel),
          space: space === undefined ? undefined : yield* findSpace(agent, workspace, space),
          doc:
            names.doc === undefined || doc === undefined
              ? undefined
              : yield* findSpaceDoc(agent, workspace, names.doc, doc),
        };
        return yield* declaration.run(
          // `naming` refuses a call without what `names` requires.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
          { workspace, reads: agent.reads, ...(reached as unknown as Reached<N> & Doing<Need>) },
          own.parse(input),
        );
      }),
  );
};

/** A tool of the connection itself, of no workspace. It can only read. */
export const defineConnectionTool = (
  declaration: Omit<Declaration, "needs" | "hints"> & {
    readonly run: (call: {
      readonly connection: AgentConnection;
      readonly reads: AgentReads;
    }) => ToolAnswer;
  },
): AgentTool =>
  new AgentTool({ ...declaration, needs: "read" }, z.strictObject({}), (agent) =>
    declaration.run({ connection: agent.connection, reads: agent.reads }),
  );

/** For a tool to refuse what it was asked, in words for the agent. */
export const refuseCall = refuse;
