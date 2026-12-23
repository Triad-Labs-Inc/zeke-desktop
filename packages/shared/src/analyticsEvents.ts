/**
 * Product analytics contracts shared by the desktop app, the mobile app and
 * the server. Every event goes to PostHog under a pseudonymous `distinct_id`
 * (the user's opaque id) and, when it belongs to a workspace, the
 * `workspace` group (the workspace's opaque id).
 *
 * Properties carry metadata only: kinds, counts, durations, roles and flags.
 * Never add a property that can hold what a person typed or named: an email,
 * a display name, a message, a doc's text, a workspace or channel name, a
 * prompt, a file name or a secret. `analyticsSanitize.ts` drops such keys
 * as a second line of defence, not as permission to send them.
 *
 * Effect-free and ES2022, so the mobile app (Hermes) can bundle it.
 */

/**
 * Where the Worker serves its PostHog reverse proxy (`apps/server/src/analytics/ingestProxy.ts`).
 * Clients send to `<server origin>/ingest` so ad blockers and strict
 * networks that block PostHog's own hosts still let product analytics through.
 */
export const postHogIngestPathPrefix = "/ingest";

/** The PostHog group type every workspace-scoped event joins. */
export const analyticsWorkspaceGroupType = "workspace";

export type AnalyticsPlatform =
  "desktop-mac" | "desktop-win" | "desktop-linux" | "mobile-ios" | "mobile-android" | "server";

export type AnalyticsEnvironment = "development" | "production";

export type AnalyticsWorkspaceRole = "owner" | "admin" | "member" | "guest";

export type AnalyticsDocKind = "doc" | "slides" | "sheets" | "whiteboard";

export type AnalyticsConversationKind = "channel" | "dm" | "group-dm";

export type AnalyticsStudioHarness = "claude-code" | "codex" | "antigravity" | "opencode" | "pi";

/**
 * Properties attached to every event a client sends (PostHog "super
 * properties"). The server sets `platform: "server"` on its own events.
 */
export interface AnalyticsSuperProperties {
  readonly platform: AnalyticsPlatform;
  readonly app_version?: string;
  readonly environment?: AnalyticsEnvironment;
  readonly workspace_role?: AnalyticsWorkspaceRole;
  readonly os_version?: string;
  readonly locale?: string;
}

type NoProperties = Readonly<Record<string, never>>;

/**
 * Every product analytics event and its properties. Event names are
 * `object_verb` in snake_case, PostHog's convention.
 */
export interface AnalyticsEventMap {
  readonly app_opened: { readonly cold_start?: boolean };
  /** `screen` is a route template such as `/workspaces/:id/channels/:id`, never a raw URL. */
  readonly screen_viewed: { readonly screen: string };
  readonly user_signed_in: { readonly method: "google" };
  readonly user_signed_out: NoProperties;
  readonly account_switched: { readonly account_count?: number };
  readonly workspace_created: NoProperties;
  readonly workspace_switched: { readonly workspace_count?: number };
  readonly channel_created: {
    readonly visibility: "public" | "private";
    readonly has_description?: boolean;
  };
  readonly message_sent: {
    readonly conversation_kind: AnalyticsConversationKind;
    readonly file_count?: number;
    readonly has_mentions?: boolean;
    readonly in_thread?: boolean;
    readonly sent_offline?: boolean;
  };
  readonly thread_replied: { readonly conversation_kind: AnalyticsConversationKind };
  readonly doc_created: {
    readonly doc_kind: AnalyticsDocKind;
    readonly in_space: boolean;
    readonly seeded?: boolean;
  };
  readonly doc_opened: { readonly doc_kind: AnalyticsDocKind; readonly in_space?: boolean };
  readonly space_created: { readonly member_count?: number };
  readonly invite_created: {
    readonly role: AnalyticsWorkspaceRole;
    readonly guest_access_ends?: boolean;
    readonly for_slack_person?: boolean;
  };
  readonly invite_accepted: { readonly already_member: boolean };
  readonly slack_connected: { readonly bot_approved: boolean };
  readonly slack_disconnected: { readonly scope: "workspace" | "account" };
  readonly studio_run_started: { readonly harness: AnalyticsStudioHarness };
  readonly studio_run_completed: {
    readonly harness: AnalyticsStudioHarness;
    readonly duration_ms: number;
  };
  readonly studio_run_failed: {
    readonly harness: AnalyticsStudioHarness;
    readonly duration_ms?: number;
    /** A fixed category such as `"timeout"` or `"harness-exited"`, never a raw error message. */
    readonly failure_kind?: string;
  };
  readonly telemetry_preference_changed: { readonly enabled: boolean };
}

export type AnalyticsEventName = keyof AnalyticsEventMap;

const eventNameSet: { readonly [Name in AnalyticsEventName]: true } = {
  app_opened: true,
  screen_viewed: true,
  user_signed_in: true,
  user_signed_out: true,
  account_switched: true,
  workspace_created: true,
  workspace_switched: true,
  channel_created: true,
  message_sent: true,
  thread_replied: true,
  doc_created: true,
  doc_opened: true,
  space_created: true,
  invite_created: true,
  invite_accepted: true,
  slack_connected: true,
  slack_disconnected: true,
  studio_run_started: true,
  studio_run_completed: true,
  studio_run_failed: true,
  telemetry_preference_changed: true,
};

/** Whether `name` is a known product analytics event, for names received at run time. */
export const isAnalyticsEventName = (name: string): name is AnalyticsEventName =>
  Object.hasOwn(eventNameSet, name);
