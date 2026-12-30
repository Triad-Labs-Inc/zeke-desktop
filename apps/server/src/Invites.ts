import {
  acceptInvite,
  createWorkspaceEmailInvites,
  createWorkspaceInvite,
  createWorkspaceSlackInvites,
  type Database,
  type EmailWorkspaceInviteDetails,
  findInviteByCodeHash,
  listLiveWorkspaceInvites,
  planWorkspaceSlackInvites,
  regenerateWorkspaceInvite,
  resendWorkspaceInvite,
  revokeFailedEmailInvites,
  revokeWorkspaceInvite,
  type WorkspaceInviteDetails,
  type WorkspaceMember,
  type WorkspaceOfMember,
} from "@zeke/db";
import {
  canCreateInvite,
  canManageInvites,
  EmailInvitesDisabled,
  EmailInviteSendFailed,
  emailInviteTryLaterMessage,
  type GrantableRole,
  InviteNotFound,
  invitePageLink,
  type InvalidWorkspaceRequest,
  normalizeInviteEmail,
  SlackPersonNotFound,
  TooManyEmailInvites,
  type WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import type { SignedInUser } from "./Auth.ts";
import { Email, type EmailSendErrorKind } from "./email/Email.ts";
import { renderInviteEmail, workspaceInviteIdempotencyKey } from "./email/inviteEmailTemplate.ts";
import { deadInviteSentence } from "./inviteCodes.ts";
import { generateOneTimeValue, hashOneTimeValue } from "./oneTimeValues.ts";
import {
  databaseFailures,
  invalidGuestAccessEnd,
  runOn,
  workspaceActionNotAllowed,
  writeFailures,
} from "./Workspaces.ts";

/**
 * The one answer for a link asked for a Slack person who is not one of the
 * workspace's Members tab: unknown, another workspace's, off the roster or
 * not an id. The same as the match route's, and never told apart.
 */
const slackPersonNotFound = new SlackPersonNotFound({ message: "No such person from Slack." });

/**
 * The one answer for a code that is unknown, expired, revoked or used up,
 * and for a link to revoke that is not live. Every such answer is this
 * value, so the bodies are identical byte for byte. The invite page says the
 * same sentence.
 */
export const inviteNotFound = new InviteNotFound({
  message: deadInviteSentence,
});

/**
 * The answer of every invite call on a server without a database. Only the
 * preview, which needs no sign-in and names no workspace, shows it: the
 * other routes stop earlier, at sign-in or at `Workspaces.memberOf`.
 */
const invitesUnavailable = new WorkspacesUnavailable({
  message: "Invites are not available on this server right now.",
});

const emailInvitesDisabled = new EmailInvitesDisabled({
  message: "Email invites are not set up on this server.",
});

const tooManyEmailInvites = new TooManyEmailInvites({
  message: emailInviteTryLaterMessage,
});

/** Maps a provider-agnostic {@link EmailSendErrorKind} to plain-language invite copy. */
const emailSendErrorMessage: Readonly<Record<EmailSendErrorKind, string>> = {
  suppressed: "This address can't receive invite emails.",
  "invalid-recipient": "Not a valid email address.",
  "rate-limited": emailInviteTryLaterMessage,
  unavailable: emailInviteTryLaterMessage,
};

/** Max concurrent PostHog email API calls per batch request (stays under Workers' 6-connection limit). */
const emailSendConcurrency = 5;

/** Outcome of sending a batch of email invites. */
export interface EmailInvitesBatchOutcome {
  readonly sent: ReadonlyArray<EmailWorkspaceInviteDetails>;
  readonly alreadyMembers: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{ readonly email: string; readonly message: string }>;
}

/** Outcome of sending a batch of email invites to Slack roster people. */
export interface SlackInvitesBatchOutcome {
  readonly sent: ReadonlyArray<EmailWorkspaceInviteDetails>;
  readonly alreadyMembers: ReadonlyArray<string>;
  readonly noEmail: ReadonlyArray<string>;
  readonly duplicateEmail: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<{
    readonly slackPersonId: string;
    readonly name: string;
    readonly message: string;
  }>;
}

/**
 * Invite links and email invites. The routes in `inviteRoutes.ts` use this
 * service; `Server.ts` picks the implementation, and tests provide their own.
 *
 * Creating, listing, sending, resending and revoking take the `WorkspaceMember`
 * from `Workspaces.memberOf`. Previewing and accepting start from the code,
 * which is the capability: see `invites.ts` in `@zeke/db`.
 */
export class Invites extends Context.Service<
  Invites,
  {
    /** Whether the server is configured to send email invites. */
    readonly emailEnabled: boolean;

    /**
     * Creates a link that gives `role`, and returns it with the whole link
     * to share, which only this answer ever holds.
     */
    readonly create: (
      member: WorkspaceMember,
      input: {
        readonly role: GrantableRole;
        readonly guestAccessEndsAt: Date | null;
        /** The Slack person of the Members tab it is made for (`createWorkspaceInvite`). */
        readonly slackPersonId?: string | null;
      },
    ) => Effect.Effect<
      { readonly invite: WorkspaceInviteDetails; readonly link: string },
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | InvalidWorkspaceRequest
      | SlackPersonNotFound
      | WorkspacesUnavailable
    >;

    /**
     * Creates and emails single-use 7-day invites to every recipient not
     * already an active workspace member. `admit(count)` checks the
     * workspace's rate-limit window after role, date and configuration checks.
     * Revokes any freshly created invite row whose email fails to send or is
     * interrupted mid-batch so no phantom live invite remains.
     */
    readonly sendByEmail: (
      member: WorkspaceMember,
      input: {
        readonly emails: ReadonlyArray<string>;
        readonly role: GrantableRole;
        readonly guestAccessEndsAt: Date | null;
      },
      admit: (count: number) => Effect.Effect<boolean>,
    ) => Effect.Effect<
      EmailInvitesBatchOutcome,
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | InvalidWorkspaceRequest
      | EmailInvitesDisabled
      | TooManyEmailInvites
      | WorkspacesUnavailable
    >;

    /**
     * Creates and emails single-use 7-day invites to requested Slack roster
     * people (with per-person roles and optional guest end dates) who are not
     * already active members and have a confirmed Slack email on file.
     * Revokes any freshly created invite row whose email fails to send or is
     * interrupted mid-batch so no phantom live invite remains.
     */
    readonly sendToSlackPeople: (
      member: WorkspaceMember,
      input: {
        readonly people: ReadonlyArray<{
          readonly slackPersonId: string;
          readonly role: GrantableRole;
          readonly guestAccessEndsAt: Date | null;
        }>;
      },
      admit: (count: number) => Effect.Effect<boolean>,
    ) => Effect.Effect<
      SlackInvitesBatchOutcome,
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | InvalidWorkspaceRequest
      | SlackPersonNotFound
      | EmailInvitesDisabled
      | TooManyEmailInvites
      | WorkspacesUnavailable
    >;

    /**
     * Manually resends a live email invite: revokes the old invite, creates a
     * fresh single-use 7-day invite, and emails the fresh link. If sending
     * fails or is interrupted, revokes the newly created invite row and fails
     * with `EmailInviteSendFailed`.
     */
    readonly resend: (
      member: WorkspaceMember,
      rawInviteId: string,
      admit: Effect.Effect<boolean>,
    ) => Effect.Effect<
      EmailWorkspaceInviteDetails,
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | InviteNotFound
      | EmailInvitesDisabled
      | TooManyEmailInvites
      | EmailInviteSendFailed
      | WorkspacesUnavailable
    >;

    /**
     * Swaps a live copyable link for a fresh one with the same role and
     * guest end date in one write (`regenerateWorkspaceInvite`), and returns
     * it with the whole link to share, like `create`.
     */
    readonly regenerate: (
      member: WorkspaceMember,
      rawInviteId: string,
    ) => Effect.Effect<
      { readonly invite: WorkspaceInviteDetails; readonly link: string },
      WorkspaceNotFound | WorkspaceActionNotAllowed | InviteNotFound | WorkspacesUnavailable
    >;

    /** The workspace's live links and email invites, for the owner and admins. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<
      ReadonlyArray<WorkspaceInviteDetails>,
      WorkspaceActionNotAllowed | WorkspacesUnavailable
    >;

    /** Revokes one live link of the workspace; answers the Slack person it was made for, if any. */
    readonly revoke: (
      member: WorkspaceMember,
      rawInviteId: string,
    ) => Effect.Effect<
      { readonly slackPersonId: string | null },
      WorkspaceNotFound | WorkspaceActionNotAllowed | InviteNotFound | WorkspacesUnavailable
    >;

    /** What a live code is for. Needs no sign-in. */
    readonly preview: (
      code: string,
    ) => Effect.Effect<
      { readonly workspaceName: string; readonly role: GrantableRole },
      InviteNotFound | WorkspacesUnavailable
    >;

    /**
     * The signed-in person accepts a code. A member of the invite's
     * workspace gets `alreadyMember: true` even for a dead code; see
     * `acceptInvite` in `@zeke/db`.
     */
    readonly accept: (
      user: SignedInUser,
      code: string,
    ) => Effect.Effect<
      {
        readonly workspace: WorkspaceOfMember;
        readonly alreadyMember: boolean;
        /** The Slack person a link spent now was made for, else `null`. */
        readonly slackPersonId: string | null;
      },
      InviteNotFound | WorkspacesUnavailable
    >;
  }
>()("@zeke/server/Invites") {
  /**
   * For a server without a database. Every call answers 503, saying that
   * invites are not available.
   */
  static readonly unavailable = Invites.of({
    emailEnabled: false,
    create: () => Effect.fail(invitesUnavailable),
    sendByEmail: () => Effect.fail(invitesUnavailable),
    sendToSlackPeople: () => Effect.fail(invitesUnavailable),
    resend: () => Effect.fail(invitesUnavailable),
    regenerate: () => Effect.fail(invitesUnavailable),
    list: () => Effect.fail(invitesUnavailable),
    revoke: () => Effect.fail(invitesUnavailable),
    preview: () => Effect.fail(invitesUnavailable),
    accept: () => Effect.fail(invitesUnavailable),
  });

  /**
   * For a server with a database, whose invite links start with
   * `publicOrigin` (see `publicOrigin.ts`), and optional transactional email
   * sender (`Email.disabled` when unconfigured).
   */
  static readonly fromDatabase = (
    database: Database["Service"],
    publicOrigin: string,
    email: Email["Service"] = Email.disabled,
  ) => {
    const run = runOn(database);

    const deliverInvite = (input: {
      readonly invite: EmailWorkspaceInviteDetails;
      readonly workspaceName: string;
      readonly inviterName: string | null;
      readonly code: string;
    }) => {
      const rendered = renderInviteEmail({
        workspaceName: input.workspaceName,
        inviterName: input.inviterName,
        role: input.invite.role,
        guestAccessEndsAt: input.invite.guestAccessEndsAt,
        link: invitePageLink(publicOrigin, input.code),
      });
      return email.send({
        templateKey: rendered.templateKey,
        to: input.invite.email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: workspaceInviteIdempotencyKey(input.invite.id),
        sensitive: true,
      });
    };

    const cleanUpFailed = (member: WorkspaceMember, inviteIds: ReadonlyArray<string>) =>
      inviteIds.length === 0
        ? Effect.void
        : run(revokeFailedEmailInvites(member, inviteIds)).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("Revoking failed email invite rows after send failure failed."),
            ),
          );

    const deliverCreatedEmailInvites = <TItem, TFailure>(input: {
      readonly member: WorkspaceMember;
      readonly items: ReadonlyArray<TItem>;
      readonly workspaceName: string;
      readonly inviterName: string | null;
      readonly inviteOf: (item: TItem) => EmailWorkspaceInviteDetails;
      readonly codeOf: (item: TItem) => string | undefined;
      readonly toFailure: (item: TItem, message: string) => TFailure;
    }) =>
      Effect.gen(function* () {
        const sentIds = new Set<string>();
        const allIds = input.items.map((item) => input.inviteOf(item).id);
        return yield* Effect.gen(function* () {
          const deliveryResults = yield* Effect.forEach(
            input.items,
            (item) => {
              const invite = input.inviteOf(item);
              const code = input.codeOf(item);
              if (code === undefined) {
                return Effect.die(new Error("Created email invite is missing its code."));
              }
              return deliverInvite({
                invite,
                workspaceName: input.workspaceName,
                inviterName: input.inviterName,
                code,
              }).pipe(
                Effect.tap(() => Effect.sync(() => void sentIds.add(invite.id))),
                Effect.as({ ok: true as const, invite }),
                Effect.catch((error) =>
                  Effect.succeed({
                    ok: false as const,
                    failure: input.toFailure(item, emailSendErrorMessage[error.kind]),
                  }),
                ),
              );
            },
            { concurrency: emailSendConcurrency },
          );

          const sent: Array<EmailWorkspaceInviteDetails> = [];
          const failed: Array<TFailure> = [];
          for (const result of deliveryResults) {
            if (result.ok) {
              sent.push(result.invite);
            } else {
              failed.push(result.failure);
            }
          }
          return { sent, failed };
        }).pipe(
          // Runs uninterruptibly after both normal completion (cleaning failed
          // rows) and interruption at any point during or right after delivery.
          Effect.ensuring(
            Effect.suspend(() =>
              cleanUpFailed(
                input.member,
                allIds.filter((id) => !sentIds.has(id)),
              ),
            ),
          ),
        );
      });

    return Invites.of({
      emailEnabled: email.enabled,

      create: (member, input) =>
        Effect.gen(function* () {
          const code = yield* generateOneTimeValue;
          const codeHash = yield* hashOneTimeValue(code);
          const invite = yield* run(createWorkspaceInvite(member, { ...input, codeHash }));
          return { invite, link: invitePageLink(publicOrigin, code) };
        }).pipe(
          Effect.catchTags({
            ...writeFailures,
            InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
            // One answer for any person not of this workspace's roster.
            SlackPersonMissing: () => Effect.fail(slackPersonNotFound),
          }),
        ),

      sendByEmail: (member, input, admit) =>
        Effect.gen(function* () {
          if (!canCreateInvite(member.role, input.role)) {
            return yield* workspaceActionNotAllowed;
          }
          if (
            input.guestAccessEndsAt !== null &&
            (input.role !== "guest" || input.guestAccessEndsAt.getTime() <= Date.now())
          ) {
            return yield* invalidGuestAccessEnd;
          }
          if (!email.enabled) {
            return yield* emailInvitesDisabled;
          }

          const uniqueEmails = [...new Set(input.emails.map(normalizeInviteEmail))];
          if (!(yield* admit(uniqueEmails.length))) {
            return yield* tooManyEmailInvites;
          }

          const codeByEmail = new Map<string, string>();
          const recipients: Array<{ readonly email: string; readonly codeHash: string }> = [];
          for (const address of uniqueEmails) {
            const code = yield* generateOneTimeValue;
            const codeHash = yield* hashOneTimeValue(code);
            codeByEmail.set(address, code);
            recipients.push({ email: address, codeHash });
          }

          const batch = yield* run(
            createWorkspaceEmailInvites(member, {
              role: input.role,
              guestAccessEndsAt: input.guestAccessEndsAt,
              recipients,
            }),
          ).pipe(
            Effect.catchTags({
              ...writeFailures,
              InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
              EmailInviteLimitReached: () => Effect.fail(tooManyEmailInvites),
            }),
          );

          const { sent, failed } = yield* deliverCreatedEmailInvites({
            member,
            items: batch.created,
            workspaceName: batch.workspaceName,
            inviterName: batch.inviterName,
            inviteOf: (invite) => invite,
            codeOf: (invite) => codeByEmail.get(invite.email),
            toFailure: (invite, message) => ({ email: invite.email, message }),
          });

          return {
            sent,
            alreadyMembers: batch.alreadyMembers,
            failed,
          };
        }),

      sendToSlackPeople: (member, input, admit) =>
        Effect.gen(function* () {
          if (!canManageInvites(member.role)) {
            return yield* workspaceActionNotAllowed;
          }
          if (!email.enabled) {
            return yield* emailInvitesDisabled;
          }

          // Preflight dedupe, roles, guest dates, roster membership, and sender
          // hourly cap read-only so neither a workspace denial nor a sender-cap
          // denial burns the other quota, and only the planned sendable set is
          // admitted and inserted.
          const plan = yield* run(planWorkspaceSlackInvites(member, { people: input.people })).pipe(
            Effect.catchTags({
              ...databaseFailures,
              WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
              InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
              SlackPersonMissing: () => Effect.fail(slackPersonNotFound),
              EmailInviteLimitReached: () => Effect.fail(tooManyEmailInvites),
            }),
          );
          if (plan.toSend.length === 0) {
            return {
              sent: [],
              alreadyMembers: plan.alreadyMembers,
              noEmail: plan.noEmail,
              duplicateEmail: plan.duplicateEmail,
              failed: [],
            };
          }
          if (!(yield* admit(plan.toSend.length))) {
            return yield* tooManyEmailInvites;
          }

          const codeBySlackPersonId = new Map<string, string>();
          const people: Array<{
            readonly slackPersonId: string;
            readonly role: GrantableRole;
            readonly guestAccessEndsAt: Date | null;
            readonly codeHash: string;
          }> = [];
          for (const item of plan.toSend) {
            const code = yield* generateOneTimeValue;
            const codeHash = yield* hashOneTimeValue(code);
            codeBySlackPersonId.set(item.slackPersonId, code);
            people.push({ ...item, codeHash });
          }

          const batch = yield* run(createWorkspaceSlackInvites(member, { people })).pipe(
            Effect.catchTags({
              ...writeFailures,
              InvalidGuestAccessEnd: () => Effect.fail(invalidGuestAccessEnd),
              SlackPersonMissing: () => Effect.fail(slackPersonNotFound),
              EmailInviteLimitReached: () => Effect.fail(tooManyEmailInvites),
            }),
          );

          const { sent, failed } = yield* deliverCreatedEmailInvites({
            member,
            items: batch.created,
            workspaceName: batch.workspaceName,
            inviterName: batch.inviterName,
            inviteOf: (entry) => entry.invite,
            codeOf: (entry) => codeBySlackPersonId.get(entry.slackPersonId),
            toFailure: (entry, message) => ({
              slackPersonId: entry.slackPersonId,
              name: entry.name,
              message,
            }),
          });

          return {
            sent,
            alreadyMembers: [...plan.alreadyMembers, ...batch.alreadyMembers],
            noEmail: [...plan.noEmail, ...batch.noEmail],
            duplicateEmail: [...plan.duplicateEmail, ...batch.duplicateEmail],
            failed,
          };
        }),

      resend: (member, rawInviteId, admit) =>
        Effect.gen(function* () {
          if (!canManageInvites(member.role)) {
            return yield* workspaceActionNotAllowed;
          }
          if (!email.enabled) {
            return yield* emailInvitesDisabled;
          }
          if (!(yield* admit)) {
            return yield* tooManyEmailInvites;
          }
          const code = yield* generateOneTimeValue;
          const codeHash = yield* hashOneTimeValue(code);
          const resent = yield* run(
            resendWorkspaceInvite(member, { inviteId: rawInviteId, codeHash }),
          ).pipe(
            Effect.catchTags({
              ...writeFailures,
              WorkspaceInviteNotFound: () => Effect.fail(inviteNotFound),
              EmailInviteLimitReached: () => Effect.fail(tooManyEmailInvites),
            }),
          );
          yield* deliverInvite({
            invite: resent.invite,
            workspaceName: resent.workspaceName,
            inviterName: resent.inviterName,
            code,
          }).pipe(
            Effect.onInterrupt(() => cleanUpFailed(member, [resent.invite.id])),
            Effect.catch((error) =>
              cleanUpFailed(member, [resent.invite.id]).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EmailInviteSendFailed({ message: emailSendErrorMessage[error.kind] }),
                  ),
                ),
              ),
            ),
          );
          return resent.invite;
        }),

      regenerate: (member, rawInviteId) =>
        Effect.gen(function* () {
          const code = yield* generateOneTimeValue;
          const codeHash = yield* hashOneTimeValue(code);
          const invite = yield* run(
            regenerateWorkspaceInvite(member, { inviteId: rawInviteId, codeHash }),
          );
          return { invite, link: invitePageLink(publicOrigin, code) };
        }).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceInviteNotFound: () => Effect.fail(inviteNotFound),
          }),
        ),

      list: (member) =>
        run(listLiveWorkspaceInvites(member)).pipe(
          Effect.catchTags({
            ...databaseFailures,
            WorkspaceRoleNotAllowed: () => Effect.fail(workspaceActionNotAllowed),
          }),
        ),

      revoke: (member, rawInviteId) =>
        run(revokeWorkspaceInvite(member, rawInviteId)).pipe(
          Effect.catchTags({
            ...writeFailures,
            WorkspaceInviteNotFound: () => Effect.fail(inviteNotFound),
          }),
        ),

      preview: (code) =>
        hashOneTimeValue(code).pipe(
          Effect.flatMap((codeHash) => run(findInviteByCodeHash(codeHash))),
          Effect.catchTags({
            ...databaseFailures,
            InviteNotValid: () => Effect.fail(inviteNotFound),
          }),
        ),

      accept: (user, code) =>
        hashOneTimeValue(code).pipe(
          Effect.flatMap((codeHash) => run(acceptInvite({ codeHash, userId: user.id }))),
          Effect.catchTags({
            ...databaseFailures,
            InviteNotValid: () => Effect.fail(inviteNotFound),
          }),
        ),
    });
  };
}
