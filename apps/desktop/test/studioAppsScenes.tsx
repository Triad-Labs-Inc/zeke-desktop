import type {
  StudioApproval,
  StudioChat,
  StudioMessage,
  StudioPermissionMode,
  StudioProvider,
  StudioRun,
} from "@zeke/shared";
import type { ConnectionToolGroup } from "@zeke/shared/connectionRules";
import { topLevelStudioChatPlace } from "@zeke/shared/studioState";
import {
  type ConnectionApprovalDetails,
  connectionApprovalRecord,
} from "../src/connectionApproval.ts";
import type { ConnectionEncoded } from "../src/connectionsIpc.ts";
import type {
  StudioChatPage,
  StudioSnapshot,
  StudioThreadConnectionActivity,
  StudioThreadConnections,
  ThreadConnection,
} from "../src/studioIpc.ts";
import { fakeConnection, fakeTool, fingerprintOf } from "./fakeConnections.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount } from "./fakeZeke.tsx";

/** One Studio thread whose agent works with connected apps, for what the window shows of it. */

export const fernhill = { id: "w-fernhill", name: "Fernhill Labs", role: "owner" } as const;
export const appsScope = { accountId: adaAccount.id, workspaceId: fernhill.id };
export const chatId = "chat-charges";
export const runId = "run-charges";
const projectId = "project-checkout";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export const connected: ReadonlyArray<ConnectionEncoded> = [
  fakeConnection(),
  fakeConnection({
    connectionId: "connection-sentry",
    appId: "sentry",
    name: "Sentry",
    tools: [fakeTool("list_errors", "read"), fakeTool("get_error", "read")],
  }),
  fakeConnection({ connectionId: "connection-notion", appId: "notion", name: "Notion" }),
  fakeConnection({
    connectionId: "connection-stripe",
    appId: "stripe",
    name: "Stripe",
    status: "signed_out",
  }),
];

export const inThread = (
  { connectionId, appId, name, status }: ConnectionEncoded,
  more: Partial<ThreadConnection> = {},
): ThreadConnection => ({
  connectionId,
  appId,
  name,
  status,
  isOn: true,
  isOffAbove: false,
  isOutsideWorkspace: false,
  isOutsideProject: false,
  stillAsksInFullAccess: false,
  toolCount: 8,
  ...more,
});

export const threadApps = (
  more: Partial<StudioThreadConnections> = {},
): StudioThreadConnections => ({
  isReadOnly: false,
  connections: connected.map((one) => inThread(one, { isOn: one.name !== "Notion" })),
  activity: [],
  ...more,
});

export const makeRun = (more: Partial<StudioRun> = {}): StudioRun => ({
  runId,
  chatId,
  userMessageId: `ask-${more.runId ?? runId}`,
  assistantMessageId: `reply-${more.runId ?? runId}`,
  clientRequestId: `request-${more.runId ?? runId}`,
  requestHash: "hash",
  target: targetOf(),
  origin: "studio",
  parentRunId: null,
  recoveryOfRunId: null,
  providerSessionId: null,
  status: "waiting_approval",
  plan: null,
  errorCode: null,
  errorMessage: null,
  createdAt: minutesAgo(3),
  startedAt: minutesAgo(3),
  finishedAt: null,
  suspendedAt: null,
  ...more,
});

export const targetOf = (
  provider: StudioProvider = "claude-code",
  permissionMode: StudioPermissionMode = "allow_edits",
): StudioRun["target"] => ({
  providerInstanceId: `${provider}:default`,
  provider,
  model: provider === "codex" ? "gpt-5" : "claude-opus-5-6",
  options: { permissionMode, reasoningEffort: "medium" },
});

const writeUp = {
  team: "Payments",
  title: "Retrying a payment can charge a customer twice",
  description:
    "The retry handler builds a new idempotency key each time, so Stripe treats the retry as a second payment. Reuse the key from the first attempt.",
  priority: "High",
};

export const askToCreate = (
  more: Partial<StudioApproval> = {},
  details: Partial<ConnectionApprovalDetails> = {},
  tool: { readonly name: string; readonly title: string; readonly group: ConnectionToolGroup } = {
    name: "create_issue",
    title: "Create issue",
    group: "write",
  },
): StudioApproval => ({
  approvalId: "approval-create",
  runId,
  chatId,
  kind: "tool",
  title: `Linear: ${tool.title}`,
  plainSummary: "The agent wants to change something in Linear.",
  technicalDetails: connectionApprovalRecord({
    connection: {
      id: "connection-linear",
      appId: "linear",
      name: "Linear",
      accountLabel: "maya@fernhill.example",
    },
    tool: { ...tool, fingerprint: fingerprintOf(1) },
    argumentsHash: fingerprintOf(2),
    arguments: writeUp,
    argumentsBytes: 320,
    needsFullAccessConsent: false,
    canAllowForThread: tool.group !== "delete",
    ...details,
  }),
  targetPath: null,
  status: "pending",
  decision: null,
  decisionNote: null,
  requestedAt: minutesAgo(1),
  decidedAt: null,
  settledAt: null,
  ...more,
});

let entries = 0;
export const didInApp = (
  more: Partial<StudioThreadConnectionActivity> = {},
): StudioThreadConnectionActivity => {
  entries += 1;
  return {
    activityId: `activity-${entries}`,
    connectionId: "connection-linear",
    appName: "Linear",
    toolName: "create_issue",
    title: "Create issue",
    group: "write",
    outcome: "allowed",
    details: [],
    link: null,
    provider: "claude-code",
    chatId,
    runId,
    approvalId: null,
    startedAt: minutesAgo(2),
    finishedAt: minutesAgo(2),
    isBlockedNow: false,
    ...more,
  };
};

export interface AppsScene {
  readonly runs?: ReadonlyArray<StudioRun>;
  readonly approvals?: ReadonlyArray<StudioApproval>;
  readonly ask?: string;
  readonly reply?: string;
}

const messagesOf = (run: StudioRun, ask: string, reply: string): ReadonlyArray<StudioMessage> => {
  const base = {
    chatId,
    runId: run.runId,
    attachments: [],
    finalized: true,
    createdAt: run.createdAt,
    updatedAt: run.createdAt,
  };
  return [
    { ...base, messageId: run.userMessageId, role: "user", content: ask },
    { ...base, messageId: `reply-${run.runId}`, role: "assistant", content: reply },
  ];
};

/** The thread, as main gives it to the window. */
export const appsStudio = ({
  runs = [makeRun()],
  approvals = [],
  ask = "Write this up as an issue for the payments team, if they don’t have one already.",
  reply = "PAY-371 is about the button, not the charge, so this needs its own issue.",
}: AppsScene = {}): { readonly snapshot: StudioSnapshot; readonly page: StudioChatPage } => {
  const chat: StudioChat = {
    chatId,
    title: "Double charges in checkout",
    titleSource: "user",
    ...topLevelStudioChatPlace,
    projectId,
    codebaseId: null,
    executionMode: "project_only",
    worktreePath: null,
    worktreeBranch: null,
    status: "active",
    workDir: null,
    draftText: "",
    lastTarget: runs.at(-1)?.target ?? null,
    createdAt: minutesAgo(10),
    updatedAt: minutesAgo(1),
    deletedAt: null,
  };
  return {
    snapshot: {
      ...emptyStudioSnapshot(appsScope),
      scopeRevision: 1,
      chats: [
        {
          chat,
          activeRunStatus: runs.find(({ finishedAt }) => finishedAt === null)?.status ?? null,
          pendingApprovalCount: approvals.filter(({ status }) => status === "pending").length,
          hasInterruptedRun: false,
        },
      ],
      activeRuns: runs.filter(({ finishedAt }) => finishedAt === null),
      pendingApprovals: approvals.filter(({ status }) => status === "pending"),
      projects: [
        {
          projectId,
          name: "Checkout",
          instructions: "",
          tintIndex: 0,
          createdAt: minutesAgo(90),
          updatedAt: minutesAgo(90),
          archivedAt: null,
        },
      ],
    },
    page: {
      scope: appsScope,
      chatId,
      chatRevision: 1,
      chat,
      messages: runs.flatMap((run) => messagesOf(run, ask, reply)),
      runs,
      approvals,
      activities: {},
      handoffReceipts: {},
    },
  };
};
