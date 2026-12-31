import {
  type AgentChannel,
  type AgentConnection,
  type AgentConversation,
  type AgentWorkspace,
  type Database,
  type DocAccess,
  findAgentChannel,
  findAgentWorkspace,
  findDocAccess,
  findSpaceAccess,
  type NoAgentConnection,
  noteAgentConnectionUsed,
  type SpaceAccess,
} from "@zeke/db";
import { spaceDocIdOf, spaceNounOf } from "@zeke/shared/agentSpaceReading";
import {
  type AgentPlace,
  channelLabel,
  dmLabel,
  referredTo,
  workspaceTextNotice,
} from "@zeke/shared/agentWorkspaceReading";
import { type DocKind, docKinds } from "@zeke/shared/docRules";
import type { WorkspacesUnavailable } from "@zeke/shared/Server";
import { type Duration, Effect, Schema } from "effect";
import { z } from "zod";
import { databaseFailures, runOn } from "../Workspaces.ts";
import type { AgentReads } from "./agentReads.ts";
import type { AgentSpaceWrites } from "./agentSpaceWrites.ts";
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
}) {}

/** Who calls, and how the person finds them in Settings. */
export interface CallingAgent {
  readonly connection: AgentConnection;
  readonly database: Database["Service"];
  /** Of the links to docs this server gives. */
  readonly origin: string;
  readonly reads: AgentReads;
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
  readonly space: SpaceAccess;
}
type Names = { readonly [Name in keyof Named]?: "required" | "optional" } & {
  /** A doc of this kind in a Space, which a call names by what agents call that kind. */
  readonly doc?: DocKind;
};
type Reached<N extends Names> = {
  readonly [Name in keyof N & keyof Named]: N[Name] extends "required"
    ? Named[Name]
    : Named[Name] | undefined;
} & (N extends { readonly doc: DocKind } ? { readonly doc: DocAccess } : unknown);

type ToolAnswer = Effect.Effect<
  Readonly<Record<string, unknown>>,
  AgentToolRefusal | WorkspacesUnavailable | NoAgentConnection
>;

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
const spaceField = givenText(200).describe("The Space's ID, from list_spaces.");
const docField = (kind: DocKind) =>
  givenText(500).describe(`The ${spaceNounOf[kind]}'s ID or link, from list_space_items.`);

/** Where the person changes what this agent may do. */
export const settingsOf = (connection: AgentConnection) =>
  `Settings › Connected agents › ${appIdentityOf(connection.app).name}`;

/** For every answer where a DM could be what the agent looks for. */
export const closedDmsHint = (connection: AgentConnection) =>
  `You can't read the person's DMs unless they opened one to you. To open one, they go to ${settingsOf(connection)} in Zeke.`;

const refuse = (message: string) => Effect.fail(new AgentToolRefusal({ message }));

const switchedOnBy = { send: "Send messages", edit: "Create and edit in Spaces" } as const;

const mayNotYet = (connection: AgentConnection, need: Exclude<AgentNeed, "read">) =>
  refuse(
    `Nothing was done: this agent may not do that yet. To let it, the person goes to ${settingsOf(connection)} in Zeke and turns on ${switchedOnBy[need]}.`,
  );

const workspaceRefusals = (connection: AgentConnection) => ({
  NotAWorkspaceMember: () =>
    refuse(
      "There is no workspace with that ID, or the person is not in it. list_workspaces gives the ones you can use.",
    ),
  AgentWorkspaceNotAllowed: () =>
    refuse(
      `That is not one of the workspaces picked for this agent. To add it, the person goes to ${settingsOf(connection)} in Zeke.`,
    ),
  ConnectedAgentsTurnedOff: () =>
    // Not which: the person may never have picked it for this agent.
    refuse("An admin turned off connected agents in that workspace, so you can't use it."),
});

/** For a write that found, under its locks, that the agent may not do it any more. */
export const writeRefusals = (connection: AgentConnection, need: Exclude<AgentNeed, "read">) => ({
  ...workspaceRefusals(connection),
  AgentMayNot: () => mayNotYet(connection, need),
});

const findWorkspace = ({ connection, database }: CallingAgent, workspaceId: string) =>
  runOn(database)(findAgentWorkspace(connection, workspaceId)).pipe(
    Effect.catchTags({
      ...databaseFailures,
      ...workspaceRefusals(connection),
    }),
  );

const findChannel = ({ database }: CallingAgent, workspace: AgentWorkspace, idOrName: string) => {
  // The same words for a channel the person left, one of another workspace,
  // a DM that is not open and one that never was.
  const notFound = () =>
    refuse(
      `The person is in no channel with that ID or name. list_channels gives the ones you can read. ${closedDmsHint(workspace.connection)}`,
    );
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
  refuse("The person is in no Space with that ID. list_spaces gives the ones you can read.");

const findSpace = ({ database }: CallingAgent, { member }: AgentWorkspace, reference: string) => {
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
  // Space the person is not in, and for one they can open outside of Spaces.
  const notFound = () =>
    refuse(
      `There is no ${spaceNounOf[kind]} with that ID or link in the Spaces the person is in, or it can't be opened. list_space_items gives what you can read. Documents outside of Spaces are closed to you, even the person's own.`,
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
      if (access.spaceId === null) {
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

/**
 * Before a tool of `need` does anything. The browser's own way to ask for more goes here too.
 *
 * What this and the other checks read may change before the tool goes on. A read may then still
 * answer. A write must check the switch and the place again in its own transaction, with the
 * rows locked (`agentConnections.ts` has the order of the locks).
 */
const checkNeed = ({ connection }: AgentWorkspace, need: AgentNeed) =>
  need === "read" || mayDo[need](connection) ? Effect.void : mayNotYet(connection, need);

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
  private readonly answer: (
    agent: CallingAgent,
    input: unknown,
  ) => Effect.Effect<
    Readonly<Record<string, unknown>>,
    AgentToolRefusal | WorkspacesUnavailable | NoAgentConnection
  >;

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
    // A write may have been done before its answer was lost.
    const tryAgain =
      this.needs === "read" || !this.hints.idempotentHint
        ? "Try again."
        : "It may be done or not: send the very same call again, and it is not done twice.";
    const noted = runOn(agent.database)(noteAgentConnectionUsed(agent.connection)).pipe(
      Effect.catchTags(databaseFailures),
      Effect.ignore,
    );
    return Effect.all([this.answer(agent, input), noted], { concurrency: 2 }).pipe(
      Effect.flatMap(([data]) => {
        const text = JSON.stringify({ notice: workspaceTextNotice, ...data });
        return text.length > maxAnswerLength
          ? refuse("That is too much for one answer. Ask for a smaller part of it.")
          : Effect.succeed({ text, isError: false });
      }),
      Effect.timeoutOrElse({
        duration: agent.callTimeout ?? callTimeout,
        orElse: () => refuse(`Zeke took too long to answer. ${tryAgain}`),
      }),
      Effect.catchTags({
        AgentToolRefusal: ({ message }) => Effect.succeed({ text: message, isError: true }),
        WorkspacesUnavailable: () =>
          Effect.succeed({ text: `Zeke could not answer now. ${tryAgain}`, isError: true }),
      }),
      Effect.catchDefect(() =>
        // A fixed sentence, never the cause: it could hold what people wrote.
        Effect.logWarning("A connected agent's tool failed.").pipe(
          Effect.as({
            text: `Zeke could not answer this call.${this.needs === "read" ? "" : ` ${tryAgain}`}`,
            isError: true,
          }),
        ),
      ),
    );
  }
}

export type { AgentConversation, AgentReads, AgentTool };

/** What a call names something by: no tool may take one of these for its own. */
const reservedNames = ["workspace", "channel", "space", ...Object.values(spaceNounOf)];

const asNamed = (field: z.ZodType<string>, how: "required" | "optional") =>
  how === "required" ? field : field.optional();

/** A tool of one workspace, which every call of it must name. */
export const defineAgentTool = <Input extends z.ZodRawShape, N extends Names = {}>(
  declaration: Declaration & {
    /** What a call names besides the workspace: checked, then given to `run`. */
    readonly names?: N;
    readonly input: Input;
    readonly run: (
      call: {
        readonly workspace: AgentWorkspace;
        readonly reads: AgentReads;
        readonly spaceWrites: AgentSpaceWrites;
      } & Reached<N>,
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
    throw new Error(`${declaration.name} takes a place or a doc by \`names\` alone.`);
  }
  return new AgentTool(
    declaration,
    z.strictObject({ ...declaration.input, ...naming }),
    (agent, input) =>
      Effect.gen(function* () {
        const given = z.object(naming).parse(input);
        const workspace = yield* findWorkspace(agent, given["workspace"] ?? "");
        yield* checkNeed(workspace, declaration.needs);
        const { channel, space } = given;
        const doc = docName === undefined ? undefined : given[docName];
        const reached = {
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
          {
            workspace,
            reads: agent.reads,
            spaceWrites: agent.spaceWrites,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
            ...(reached as unknown as Reached<N>),
          },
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
    }) => ReturnType<AgentTool["answer"]>;
  },
): AgentTool =>
  new AgentTool({ ...declaration, needs: "read" }, z.strictObject({}), (agent) =>
    declaration.run({ connection: agent.connection, reads: agent.reads }),
  );

/** For a tool to refuse what it was asked, in words for the agent. */
export const refuseCall = refuse;
