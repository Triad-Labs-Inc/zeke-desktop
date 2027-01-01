import {
  canonicalJsonStringify,
  type ConnectionCatalog,
  connectionLimits,
  type ConnectionRules,
  connectionRuleOf,
  type ConnectionToolGroup,
  connectionToolIdentity,
  type ConnectionToolState,
  GatewayTool,
} from "@zeke/shared";
import { Schema } from "effect";
import { createHash } from "node:crypto";

/**
 * What an agent sees of the tools of connected apps: their names, and which are listed.
 *
 * A name is only ever looked up, never taken apart: an app chooses its tools' names, and
 * one could be made to read like another app's.
 */

/** A tool as the app describes it now, classified from its MCP annotations. */
export interface OfferedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly group: ConnectionToolGroup;
}

/** A tool as it was when the person last looked at it or connected the app. */
export interface ReviewedTool {
  readonly name: string;
  readonly title: string;
  readonly group: ConnectionToolGroup;
  readonly fingerprint: string;
}

export interface NamedConnection {
  readonly connectionId: string;
  /** The entry in Zeke's directory, or `null`. */
  readonly appId: string | null;
  readonly name: string;
  readonly accountLabel: string | null;
  readonly tools: ReadonlyArray<ReviewedTool>;
}

export interface NamedTool<Connection extends NamedConnection = NamedConnection> {
  /** The name agents call it by. */
  readonly agentName: string;
  readonly connection: Connection;
  readonly tool: ReviewedTool;
}

/**
 * Agents put the server's name before a tool's, and the longest way to do that,
 * `mcp__zeke_gateway__`, takes 19 characters (Claude Code, Codex). The name with it must
 * stay within the 64 that model providers take, or an agent cuts or drops the tool.
 */
export const maxAgentToolNameLength = 64 - "mcp__zeke_gateway__".length;
const maxSlugLength = 20;
const markLength = 8;

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

export const fingerprintOfTool = (tool: OfferedTool): string =>
  hashOf(connectionToolIdentity(tool));

/** Legacy 3-field fingerprint before classified `group` became part of tool identity. */
export const legacyFingerprintOfTool = (
  tool: Pick<OfferedTool, "name" | "description" | "inputSchema">,
): string => hashOf(canonicalJsonStringify([tool.name, tool.description, tool.inputSchema]));

const slugOf = ({ appId, name }: NamedConnection): string =>
  (appId ?? name)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .slice(0, maxSlugLength)
    .replace(/^_+|_+$/gu, "")
    // Gemini takes no name that starts with a digit.
    .replace(/^(?=\d)/u, "_") || "app";

/**
 * Goes by the connection and the tool alone, and always ends in a mark of the two. An agent that
 * goes on with an old thread still knows names from before: one must never come to mean another
 * account, whatever was connected or disconnected since.
 */
const agentNameOf = (connection: NamedConnection, tool: ReviewedTool): string => {
  const mark = hashOf(JSON.stringify([connection.connectionId, tool.name])).slice(0, markLength);
  const plain = `${slugOf(connection)}_${tool.name.replace(/[^a-zA-Z0-9_-]/gu, "_")}`;
  return `${plain.slice(0, maxAgentToolNameLength - markLength - 1)}_${mark}`;
};

/**
 * Names every tool, by the name agents call it by. Marks are short, so two tools can come to the
 * same name: then neither has one, as a call could reach the other. `onClash` hears of each such name.
 */
export const nameConnectionTools = <Connection extends NamedConnection>(
  connections: ReadonlyArray<Connection>,
  onClash?: (agentName: string) => void,
): ReadonlyMap<string, NamedTool<Connection>> => {
  const named = Map.groupBy(
    connections.flatMap((connection) =>
      connection.tools
        // A rule for a tool of that name can't be saved, so its Block would be lost.
        .filter(({ name }) => name !== "__proto__")
        .map((tool) => ({ agentName: agentNameOf(connection, tool), connection, tool })),
    ),
    ({ agentName }) => agentName,
  );
  const names = new Map<string, NamedTool<Connection>>();
  for (const [agentName, [tool, other]] of named) {
    if (tool !== undefined && other === undefined) names.set(agentName, tool);
    else onClash?.(agentName);
  }
  return names;
};

/** Whether a tool the app offers now is one that was looked at, just as it is. */
export const toolStateOf = (
  offered: OfferedTool,
  reviewed: ReviewedTool | undefined,
): ConnectionToolState =>
  reviewed === undefined
    ? "new"
    : reviewed.fingerprint === fingerprintOfTool(offered)
      ? "known"
      : "changed";

export const isStillOffered = (offered: ReadonlyArray<OfferedTool>, tool: ReviewedTool): boolean =>
  offered.some((now) => now.name === tool.name && toolStateOf(now, tool) === "known");

const maxSchemaDepth = 64;
/** What OpenAI refuses beside the `type` of a tool's schema, and Anthropic in part. */
const refusedAtRoot = ["oneOf", "anyOf", "allOf", "not", "enum", "const"];

const isObject = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRemote = (ref: unknown): boolean => typeof ref === "string" && !ref.startsWith("#");

/**
 * Whether agents can take this schema. A provider refuses the whole request over one it
 * can't read, so a single bad tool would end the run.
 */
const isUsableSchema = (schema: Readonly<Record<string, unknown>>): boolean => {
  const { type, properties = {}, required = [] } = schema;
  if (
    type !== "object" ||
    refusedAtRoot.some((key) => Object.hasOwn(schema, key)) ||
    !isObject(properties) ||
    !Array.isArray(required) ||
    !required.every((name) => typeof name === "string")
  ) {
    return false;
  }
  const open: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: schema, depth: 0 },
  ];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const { value, depth } = next;
    if (typeof value !== "object" || value === null) continue;
    if (depth > maxSchemaDepth) return false;
    // Nothing may be fetched to read a schema. A property by such a name holds no string.
    if ("$ref" in value && isRemote(value.$ref)) return false;
    if ("$dynamicRef" in value && isRemote(value.$dynamicRef)) return false;
    for (const item of Object.values(value)) open.push({ value: item, depth: depth + 1 });
  }
  return Buffer.byteLength(JSON.stringify(schema), "utf8") <= connectionLimits.maxToolSchemaBytes;
};

/** By the schema itself, which stays the same object for as long as the app's list does. */
const usableSchemas = new WeakMap<object, boolean>();

const isKnownUsable = (schema: OfferedTool["inputSchema"]): boolean => {
  const known = usableSchemas.get(schema) ?? isUsableSchema(schema);
  usableSchemas.set(schema, known);
  return known;
};

/** Settings shows the others as tools that agents can't use, and no thread is given them. */
export const canAgentsTake = (
  tool: Pick<OfferedTool, "name" | "description" | "inputSchema">,
): boolean =>
  tool.name.length <= connectionLimits.maxToolNameLength &&
  tool.description.length <= connectionLimits.maxToolDescriptionLength &&
  isKnownUsable(tool.inputSchema);

/** An app that may be used in the thread, with what it offers now. */
export interface UsableConnection {
  readonly connectionId: string;
  readonly rules: ConnectionRules;
  readonly offered: ReadonlyArray<OfferedTool>;
}

const isGatewayTool = Schema.is(GatewayTool);

/** Two accounts of one app are told apart by the description alone. */
const describe = ({ connection }: NamedTool, description: string, isAppTwice: boolean): string =>
  (isAppTwice
    ? `[${[connection.name, connection.accountLabel].filter(Boolean).join(", ")}] ${description}`
    : description
  ).slice(0, connectionLimits.maxToolDescriptionLength);

/**
 * The tools a thread is given: each that was looked at, is unchanged, isn't blocked, and an
 * agent can take. Over the limit there are none, and `notice` says so, as agents given a
 * part of an app's tools go wrong without knowing why.
 */
export const listConnectionTools = (
  names: ReadonlyMap<string, NamedTool>,
  usable: ReadonlyArray<UsableConnection>,
): ConnectionCatalog => {
  const usableById = new Map(
    usable.map(({ connectionId, rules, offered }) => [
      connectionId,
      {
        rules,
        offered: new Map(
          offered
            .slice(0, connectionLimits.maxToolsPerConnection)
            .map((tool) => [tool.name, tool] as const),
        ),
      },
    ]),
  );
  const slugs = new Map<string, Set<string>>();
  for (const { connection } of names.values()) {
    const slug = slugOf(connection);
    slugs.set(slug, (slugs.get(slug) ?? new Set()).add(connection.connectionId));
  }
  const tools = Array.from(names.values()).flatMap((named): ReadonlyArray<GatewayTool> => {
    const connection = usableById.get(named.connection.connectionId);
    const offered = connection?.offered.get(named.tool.name);
    if (
      connection === undefined ||
      offered === undefined ||
      toolStateOf(offered, named.tool) !== "known" ||
      connectionRuleOf(connection.rules, offered) === "block" ||
      !canAgentsTake(offered)
    ) {
      return [];
    }
    const isAppTwice = (slugs.get(slugOf(named.connection))?.size ?? 0) > 1;
    const tool = {
      name: named.agentName,
      description: describe(named, offered.description, isAppTwice),
      inputSchema: offered.inputSchema,
    };
    return isGatewayTool(tool) ? [tool] : [];
  });
  return tools.length > connectionLimits.maxToolsPerThread
    ? {
        tools: [],
        notice: `These apps offer ${tools.length} tools. A thread can hold ${connectionLimits.maxToolsPerThread}.`,
      }
    : { tools, notice: null };
};
