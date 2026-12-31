import { type ConnectionToolGroup, connectionToolGroups } from "@zeke/shared/connectionRules";

/**
 * What a question about a connected app's tool is bound to, kept as the approval's
 * `technicalDetails`. Main writes it and the window reads it, so the card shows the very call
 * that a yes lets through.
 */

export interface ConnectionApprovalDetails {
  readonly connection: {
    readonly id: string;
    /** The entry in Zeke's directory, or `null`. */
    readonly appId: string | null;
    readonly name: string;
    /** Who the app says is signed in: two accounts of one app look the same without it. */
    readonly accountLabel: string | null;
  };
  readonly tool: {
    readonly name: string;
    readonly title: string;
    readonly group: ConnectionToolGroup;
    readonly fingerprint: string;
  };
  readonly argumentsHash: string;
  /** `null` when there is too much to show; `argumentsBytes` then says how much. */
  readonly arguments: Readonly<Record<string, unknown>> | null;
  readonly argumentsBytes: number;
  /** Full access would have gone ahead, had the person agreed that it covers apps. */
  readonly needsFullAccessConsent: boolean;
  /** Whether "Allow this for the thread" may be offered. */
  readonly canAllowForThread: boolean;
}

const kind = "connection_tool";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

export const connectionApprovalRecord = (
  details: ConnectionApprovalDetails,
): Readonly<Record<string, unknown>> => ({ kind, ...details });

/** `null` for every other approval, and for one this version can't read. */
export const connectionApprovalOf = (
  technicalDetails: Readonly<Record<string, unknown>> | null,
): ConnectionApprovalDetails | null => {
  if (technicalDetails?.kind !== kind) return null;
  const { connection, tool, argumentsHash, argumentsBytes } = technicalDetails;
  if (!isRecord(connection) || !isRecord(tool)) return null;
  const group = connectionToolGroups.find((each) => each === tool.group);
  if (
    !isText(connection.id) ||
    !isTextOrNull(connection.appId) ||
    !isText(connection.name) ||
    !isTextOrNull(connection.accountLabel) ||
    !isText(tool.name) ||
    !isText(tool.title) ||
    !isText(tool.fingerprint) ||
    group === undefined ||
    !isText(argumentsHash) ||
    typeof argumentsBytes !== "number"
  ) {
    return null;
  }
  return {
    connection: {
      id: connection.id,
      appId: connection.appId,
      name: connection.name,
      accountLabel: connection.accountLabel,
    },
    tool: { name: tool.name, title: tool.title, group, fingerprint: tool.fingerprint },
    argumentsHash,
    arguments: isRecord(technicalDetails.arguments) ? technicalDetails.arguments : null,
    argumentsBytes,
    needsFullAccessConsent: technicalDetails.needsFullAccessConsent === true,
    canAllowForThread: technicalDetails.canAllowForThread === true,
  };
};
