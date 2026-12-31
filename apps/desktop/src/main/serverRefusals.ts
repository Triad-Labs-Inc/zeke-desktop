import {
  archivedChannelRefusal,
  ChannelArchived,
  ChannelNameTaken,
  ConnectedAgentNotFound,
  ConnectedAgentWorkspaceChanged,
  CustomEmojiImageRefused,
  CustomEmojiLimitReached,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  DocActionNotAllowed,
  DocCommentNotFound,
  DocFolderNotFound,
  DocImageNotFound,
  DocLinkPreviewNotFound,
  DocNotFound,
  DocPlaceChanged,
  DocAgentChangeTooLarge,
  DocAgentRunNotFound,
  DocVersionNotFound,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  DownloadingTooFast,
  ChannelNotFound,
  ConversationPersonGone,
  FileNotFound,
  FileNotReady,
  FileTypeBlocked,
  StoragePoolFull,
  InvalidWorkspaceRequest,
  InviteNotFound,
  EmailInvitesDisabled,
  TooManyEmailInvites,
  EmailInviteSendFailed,
  emailInviteTryLaterMessage,
  MemberNotFound,
  MessageNotFound,
  MessageNotPinnable,
  messageNotPinnableRefusal,
  PinLimitReached,
  pinLimitRefusal,
  ReactingTooFast,
  MessageDraftLimitReached,
  messageDraftLimitRefusal,
  SavedItemNotFound,
  savedItemNotFoundRefusal,
  refusalStatuses,
  ReplyNotAllowed,
  SlackFileTryLater,
  SlackFileUnreachable,
  SlackAccountNeeded,
  SlackAlreadyConnected,
  SlackAutoSyncKept,
  SlackAutoSyncNotFound,
  SlackChannelNotFound,
  SlackConnectNotFound,
  SlackDmScopesMissing,
  SlackDmSyncDisabled,
  SlackDmSyncRemoving,
  SlackLinkNotFound,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  SlackLinkWidensAccess,
  SlackMatchTaken,
  SlackNotConnected,
  SlackNotSetUp,
  SlackOtherTeam,
  SlackPersonNotFound,
  SlackSharedChannelFailed,
  SpaceActionNotAllowed,
  SpaceFolderNotFound,
  SpaceLastEditor,
  SpaceMemberNotAddable,
  SpaceNotFound,
  SlackSharedChannelInvalidEmail,
  SlackSharedChannelPlanRequired,
  SlackSharedChannelRestricted,
  SlackSharedChannelsDisabled,
  SlackSharedChannelsScopesMissing,
  SlackSharedChannelTryLater,
  SlackTeamTaken,
  SlackTextTooLong,
  SlackTooManyAttempts,
  TooManyFileWrites,
  TooManyOpenUploads,
  TooManyReactions,
  TooManyUploads,
  WorkspaceActionNotAllowed,
  WorkspaceIconNotFound,
  WorkspaceIconRefused,
  WorkspaceNotFound,
} from "@zeke/shared";
import {
  slackAccountNeededRefusal,
  slackTextTooLongMessage,
} from "@zeke/shared/workspacePermissions";
import { Option, Schema } from "effect";

/**
 * Our server's refusals as `ServerApi.ts` makes them, and what it reads
 * of their bodies. Our
 * server answers every refusal with the failure's tag in a JSON body
 * (`routeFailures` in the server's `jsonRoutes.ts`). Only the tag is
 * read, plus the server's sentence on `WorkspaceActionNotAllowed`
 * (`refusalSentence`), `SlackAccountNeeded` (`slackAccountSentence`), and
 * `EmailInviteSendFailed`, and the count on `SlackLinkWidensAccess`:
 * the window has its own sentences for the rest.
 */

const RefusalBody = Schema.Struct({ _tag: Schema.String });

/** The tag of a refusal's body, if it has one. */
export const refusalTagOf = (body: unknown) =>
  Option.getOrUndefined(
    Option.map(Schema.decodeUnknownOption(RefusalBody)(body), ({ _tag: tag }) => tag),
  );

/** Whether `status` is one our server refuses with, so its body is read. */
export const isRefusalStatus = (status: number) =>
  Object.values<number>(refusalStatuses).includes(status);

/**
 * The sentence our server sent with a `WorkspaceActionNotAllowed`, when it
 * sent one: the conversation rules say why in plain words for people ("A
 * conversation holds at most 9 people."), which the window shows as it is.
 * `undefined` for a refusal without one; the caller then uses its own.
 *
 * The refusals `ServerApi.ts` makes carry the server's sentence in
 * `message` only when they read one from the answer ({@link withSentence}),
 * and an empty `message` otherwise, which no answer of our server has.
 */
export const refusalSentence = (failure: WorkspaceActionNotAllowed) =>
  failure.message === "" ? undefined : failure.message;

/** The longest refusal sentence kept; a longer one is not our server's, and is dropped. */
const refusalSentenceMaxLength = 300;

/** How many people a refused "Link to #name" would let newly see a private channel's history. */
const WidensAccessBody = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const RefusalMessageBody = Schema.Struct({
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(refusalSentenceMaxLength)),
});

/**
 * `refusal`, with the sentence of its body when it is the
 * `WorkspaceActionNotAllowed` our server sent with one (see
 * {@link refusalSentence}), a `SlackAccountNeeded` whose sentence is not
 * the usual one (`slackPostedAsYouRefusal`: an edit or a delete of a
 * message posted to Slack as its author, whose account is gone; see
 * {@link slackAccountSentence}), an `EmailInviteSendFailed` carrying the
 * delivery refusal sentence, or a `SlackLinkWidensAccess` with the count
 * of its body.
 */
export const withSentence = <Failure>(refusal: Failure, body: unknown) => {
  if (refusal instanceof SlackLinkWidensAccess) {
    const widened = Schema.decodeUnknownOption(WidensAccessBody)(body);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed (`refusal` is one), with the count its body says
    return (
      Option.isSome(widened)
        ? new SlackLinkWidensAccess({ message: "", count: widened.value.count })
        : refusal
    ) as typeof refusal;
  }
  if (
    !(refusal instanceof WorkspaceActionNotAllowed) &&
    !(refusal instanceof SlackAccountNeeded) &&
    !(refusal instanceof EmailInviteSendFailed)
  ) {
    return refusal;
  }
  const sentence = Schema.decodeUnknownOption(RefusalMessageBody)(body);
  if (Option.isNone(sentence)) {
    return refusal;
  }
  if (refusal instanceof EmailInviteSendFailed) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with the server's sentence
    return new EmailInviteSendFailed({ message: sentence.value.message }) as typeof refusal;
  }
  if (refusal instanceof SlackAccountNeeded) {
    if (sentence.value.message === slackAccountNeededRefusal) {
      return refusal;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed (`refusal` is one), with the server's sentence
    return new SlackAccountNeeded({ message: sentence.value.message }) as typeof refusal;
  }
  return new WorkspaceActionNotAllowed({ message: sentence.value.message });
};

/**
 * The sentence our server sent with a `SlackAccountNeeded` when it is not
 * the usual one (`slackAccountNeededRefusal`), which the window shows as
 * it is; `undefined` for the usual one.
 */
export const slackAccountSentence = (failure: SlackAccountNeeded) =>
  failure.message === slackAccountNeededRefusal ? undefined : failure.message;

const RetryAfterBody = Schema.Struct({
  retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/**
 * The `SlackFileTryLater` our server sent, with the wait of its body
 * (`retryAfterSeconds`), so the window can say how long; `refusal`, the
 * shared value, when the body has none it reads.
 */
export const withRetryAfter = (refusal: SlackFileTryLater, body: unknown): SlackFileTryLater => {
  const wait = Schema.decodeUnknownOption(RetryAfterBody)(body);
  return Option.isSome(wait)
    ? new SlackFileTryLater({
        message: refusal.message,
        retryAfterSeconds: wait.value.retryAfterSeconds,
      })
    : refusal;
};

/**
 * Our server's refusals, one value each. A call lists the ones its route
 * can answer, and a refusal fails with the one whose tag is in its body
 * (see `failureFor` in `serverApi/transport.ts`).
 */
// Without the server's sentence: see {@link refusalSentence}.
export const notAllowed = new WorkspaceActionNotAllowed({ message: "" });
export const invalidRequest = new InvalidWorkspaceRequest({ message: "Not a valid request." });
export const noSuchWorkspace = new WorkspaceNotFound({ message: "No such workspace." });
/** The doc routes' one answer for a doc that is not there for the person (`DocNotFound`). */
export const noSuchDoc = new DocNotFound({ message: "No such doc." });
/** The folder routes' one answer for a folder that is not the person's (`DocFolderNotFound`). */
export const noSuchDocFolder = new DocFolderNotFound({ message: "No such folder." });
/** What is arranged, or the item to put it after, is not in that place any more (`DocPlaceChanged`). */
export const docPlaceChanged = new DocPlaceChanged({ message: "This changed in the meantime." });
/** The comment routes' one answer for a comment that is not on the doc (`DocCommentNotFound`). */
export const noSuchDocComment = new DocCommentNotFound({ message: "No such comment." });
/** The version routes' one answer for a version that is not on the doc (`DocVersionNotFound`). */
export const noSuchDocVersion = new DocVersionNotFound({ message: "No such version." });
/** The agent run routes' one answer for a run that is not kept on the doc (`DocAgentRunNotFound`). */
export const noSuchDocAgentRun = new DocAgentRunNotFound({ message: "No such run." });
/** The doc has no room for an agent's change, or for what an Undo brings back (`DocAgentChangeTooLarge`). */
export const docAgentChangeTooLarge = new DocAgentChangeTooLarge({ message: "No room for it." });
/** The image routes' one answer for an image that is not one of the doc's (`DocImageNotFound`). */
export const noSuchDocImage = new DocImageNotFound({ message: "No such image." });
/**
 * The link preview routes' one answer for a page the doc does not list,
 * a picture it has not, or previews turned off (`DocLinkPreviewNotFound`).
 */
export const noSuchDocLinkPreview = new DocLinkPreviewNotFound({
  message: "No such link preview.",
});
/** The Space routes' one answer for a Space the person is not in (`SpaceNotFound`). */
export const noSuchSpace = new SpaceNotFound({ message: "No such Space." });
/** The person is in the Space, but their role does not allow this (`SpaceActionNotAllowed`). */
export const spaceNotAllowed = new SpaceActionNotAllowed({
  message: "Not allowed in this Space.",
});
/** The Space has no such folder (`SpaceFolderNotFound`). */
export const noSuchSpaceFolder = new SpaceFolderNotFound({ message: "No such folder." });
/** The change would leave the Space with nobody who can edit it (`SpaceLastEditor`). */
export const spaceLastEditor = new SpaceLastEditor({ message: "A Space needs an editor." });
/** The person cannot be added to the Space: not a member of its workspace, say (`SpaceMemberNotAddable`). */
export const spaceMemberNotAddable = new SpaceMemberNotAddable({
  message: "This person cannot be added to this Space.",
});
/** The person sees the doc, but their role does not allow this (`DocActionNotAllowed`). */
export const docNotAllowed = new DocActionNotAllowed({ message: "Not allowed on this doc." });
/** The workspace's owner or admins turned public links off (`PublicDocLinksDisabled`). */
export const publicDocLinksDisabled = new PublicDocLinksDisabled({
  message: "Public links are off.",
});
/** Settings' one answer for a doc without a public link to turn off (`PublicDocLinkNotFound`). */
export const noSuchPublicDocLink = new PublicDocLinkNotFound({ message: "No such public link." });
/** Only reading a workspace's picture answers it: the workspace has none now. */
export const noWorkspaceIcon = new WorkspaceIconNotFound({ message: "No picture." });
/**
 * Only setting a workspace's picture answers it: the bytes are not one it
 * may have. Its `reason` is read from the body ({@link withIconReason}).
 */
export const workspaceIconRefused = new WorkspaceIconRefused({
  message: "Not a workspace picture.",
  reason: "not-an-image",
});
export const noSuchMember = new MemberNotFound({ message: "No such member." });
export const noSuchInvite = new InviteNotFound({ message: "No such invite." });
export const emailInvitesDisabled = new EmailInvitesDisabled({
  message: "Email invites are not set up on this server.",
});
export const tooManyEmailInvites = new TooManyEmailInvites({
  message: emailInviteTryLaterMessage,
});
export const emailInviteSendFailed = new EmailInviteSendFailed({
  message: emailInviteTryLaterMessage,
});
export const noSuchChannel = new ChannelNotFound({ message: "No such channel." });

/** A connection that ended, or is not this person's (`ConnectedAgentNotFound`). */
export const noSuchConnectedAgent = new ConnectedAgentNotFound({ message: "Not connected." });
/** A workspace named was turned off, or must be allowed again (`ConnectedAgentWorkspaceChanged`). */
export const connectedAgentWorkspaceChanged = new ConnectedAgentWorkspaceChanged({
  message: "This changed in the meantime.",
});

/** Only a send answers it: the other person of a one-to-one left the workspace. */
export const personGone = new ConversationPersonGone({ message: "This person left." });

/** A send, edit, or reaction in an archived channel (read-only). */
export const channelArchived = new ChannelArchived({ message: archivedChannelRefusal });

/** Only a reply's send and a thread's read answer it: no such message to reply to. */
export const noSuchMessage = new MessageNotFound({ message: "No such message." });

/** A pin past the most a channel keeps pinned. */
export const pinLimitReached = new PinLimitReached({ message: pinLimitRefusal });

/** A pin of a history line or a Slack link's line. */
export const messageNotPinnable = new MessageNotPinnable({ message: messageNotPinnableRefusal });

/** A draft past the most a person keeps in a workspace. */
export const messageDraftLimitReached = new MessageDraftLimitReached({
  message: messageDraftLimitRefusal,
});

/** A saved item that is not the person's, or whose message they can no longer read. */
export const noSuchSavedItem = new SavedItemNotFound({ message: savedItemNotFoundRefusal });

/** Only a reply's send answers it: the message it replies to cannot have a thread. */
export const cannotReply = new ReplyNotAllowed({ message: "This message cannot be replied to." });

/**
 * A write in a channel synced with Slack, from someone whose own Slack
 * account is not connected there: the send, edit, delete, reaction and
 * Try again of what did not reach Slack answer it.
 */
export const slackAccountNeeded = new SlackAccountNeeded({ message: slackAccountNeededRefusal });

/** Only a send and an edit answer it: past Slack's 4,000 characters in a channel synced with Slack. */
export const slackTextTooLong = new SlackTextTooLong({ message: slackTextTooLongMessage });

/** Only a reaction answers it: the message carries the most different emoji already. */
export const tooManyReactions = new TooManyReactions({
  message: "This message has the most different reactions it can carry.",
});

/** Only a reaction answers it: the person made too many reaction requests in a short while (429). */
export const reactingTooFast = new ReactingTooFast({
  message: "You are reacting too fast. Try again in a moment.",
});

/** Only creating and renaming a channel answer it: another channel has the name. */
export const nameTaken = new ChannelNameTaken({ message: "Another channel has this name." });

/**
 * Only the file routes and a send with files answer it: no such file of
 * the person's here (another's, another channel's, one removed or swept).
 */
export const noSuchFile = new FileNotFound({ message: "No such file." });

/** Only a Slack file's download answers it: nobody connected to Slack can reach the file. */
export const slackFileUnreachable = new SlackFileUnreachable({
  message: "Nobody can reach this file in Slack.",
});

/** Only a Slack file's download answers it: too many starts, or the file already on its way. */
export const downloadingTooFast = new DownloadingTooFast({
  message: "You are downloading too fast.",
});

/** Only a Slack file's download answers it: Slack asked to wait. */
export const slackFileTryLater = new SlackFileTryLater({
  message: "Slack asked to wait.",
  retryAfterSeconds: 60,
});

/** Only the file routes and a send with files answer it: the upload is at another step. */
export const fileNotReady = new FileNotReady({ message: "This file is not at that step." });

/**
 * Only starting an upload (by its name) and its first piece (by its
 * bytes) answer it: the file is a program or an installer.
 */
export const fileTypeBlocked = new FileTypeBlocked({ message: "Programs can't be sent." });

/**
 * Only starting an upload answers it: the workspace's file storage cannot
 * take the file. The window says so in its own words, with the
 * workspace's name (`storagePoolFullSentence`).
 */
export const storagePoolFull = new StoragePoolFull({ message: "The file storage is full." });

/** Only starting an upload answers it: too many started in a minute. */
export const tooManyUploads = new TooManyUploads({ message: "Too many uploads." });

/** Only starting an upload answers it: too many uploads open, not sent or removed yet. */
export const tooManyOpenUploads = new TooManyOpenUploads({ message: "Too many open uploads." });

/**
 * Only a piece or a preview answers it: the upload's pieces, or its
 * preview, were stored too many times.
 */
export const tooManyFileWrites = new TooManyFileWrites({
  message: "Too many writes of this file.",
});

/** Only the Slack routes answer it: the server has no Slack app set up. */
export const slackNotSetUp = new SlackNotSetUp({ message: "Slack is not set up on this server." });

/** Only finishing a Slack connection answers it: the code is unknown, used, expired or another's. */
export const slackConnectNotFound = new SlackConnectNotFound({ message: "No such Slack code." });

/** Only finishing a Slack connection answers it: that Slack workspace is another's. */
export const slackTeamTaken = new SlackTeamTaken({ message: "That Slack workspace is taken." });

/** Only finishing a Slack connection answers it: this workspace has another Slack workspace. */
export const slackAlreadyConnected = new SlackAlreadyConnected({
  message: "This workspace has another Slack workspace.",
});

/** Only starting a Slack connection answers it: too many approved attempts wait to finish. */
export const slackTooManyAttempts = new SlackTooManyAttempts({
  message: "Too many Slack connections wait to finish.",
});

/** Only connecting one's own account and Refresh answer it: Slack is not connected here. */
export const slackNotConnected = new SlackNotConnected({ message: "Slack is not connected." });

/** Only finishing one's own account answers it: the account is of another Slack workspace. */
export const slackOtherTeam = new SlackOtherTeam({ message: "Another Slack workspace." });

/** Only matching answers it: no such Slack person to match. */
export const slackPersonNotFound = new SlackPersonNotFound({ message: "No such person." });

/** Only matching answers it: that member is matched to another Slack person. */
export const slackMatchTaken = new SlackMatchTaken({ message: "That member is matched." });

/** Only linking answers it: no such Slack channel to link now. */
export const slackChannelNotFound = new SlackChannelNotFound({ message: "No such Slack channel." });

/** Only linking answers it: either side is linked already. */
export const slackLinkTaken = new SlackLinkTaken({ message: "That channel is linked already." });

/** Only linking answers it: a private Slack channel to a public Zeke channel. */
export const slackLinkNotPrivate = new SlackLinkNotPrivate({ message: "Not a private channel." });

/** Only auto-sync's "Link to #name" answers it: a public Slack channel to a private Zeke channel. */
export const slackLinkNotPublic = new SlackLinkNotPublic({ message: "Not a public channel." });

/** Only auto-sync's decisions answer it: no such held or auto-synced channel. */
export const slackAutoSyncNotFound = new SlackAutoSyncNotFound({
  message: "No such channel to decide for.",
});

/**
 * Only auto-sync's "Link to #name" answers it: people would newly see a held
 * private channel's history, unconfirmed. Its `count` is read from the
 * body ({@link withSentence}); 0 when the body says none.
 */
export const slackLinkWidensAccess = new SlackLinkWidensAccess({ message: "", count: 0 });

/** Only auto-sync's Undo answers it: someone wrote in the channel from Zeke. */
export const slackAutoSyncKept = new SlackAutoSyncKept({ message: "The channel stays." });

/** Only unlinking answers it: no such link. */
export const slackLinkNotFound = new SlackLinkNotFound({ message: "No such link." });

/** An owner or admin turned off Slack DM sync for this workspace. */
export const slackDmSyncDisabled = new SlackDmSyncDisabled({
  message: "Direct message sync is turned off for this workspace.",
});

/** The person's connected Slack account has not granted the DM scopes yet. */
export const slackDmScopesMissing = new SlackDmScopesMissing({
  message: "Reconnect Slack to grant direct message access.",
});

/** Previous Slack DM copies are still being removed for this person. */
export const slackDmSyncRemoving = new SlackDmSyncRemoving({
  message: "Still removing your earlier Slack direct message copies.",
});

/** Shared channels (Slack Connect) are turned off for this workspace. */
export const slackSharedChannelsDisabled = new SlackSharedChannelsDisabled({
  message: "Turn on shared channels in Settings › Slack first.",
});

/** The Zeke Sync bot is not approved or lacks the required Slack Connect scopes. */
export const slackSharedChannelsScopesMissing = new SlackSharedChannelsScopesMissing({
  message: "Approve Zeke Sync with shared-channel permissions in Settings › Slack first.",
});

/** Slack Connect shared channels require a paid Slack plan. */
export const slackSharedChannelPlanRequired = new SlackSharedChannelPlanRequired({
  message: "Slack Connect shared channels require a paid Slack plan.",
});

/** Slack policy or workspace restrictions refused creating or sharing the channel. */
export const slackSharedChannelRestricted = new SlackSharedChannelRestricted({
  message:
    "Slack did not allow creating or sharing this channel. Check your Slack workspace's Slack Connect permissions.",
});

/** Slack refused the external invite email address (invalid or same workspace). */
export const slackSharedChannelInvalidEmail = new SlackSharedChannelInvalidEmail({
  message: "",
});

/** Slack rate-limited creating or inviting the shared channel. */
export const slackSharedChannelTryLater = new SlackSharedChannelTryLater({
  message: "Slack asked Zeke to slow down. Try again in a moment.",
});

/** Slack refused creating or sharing the channel for another reason. */
export const slackSharedChannelFailed = new SlackSharedChannelFailed({
  message: "",
});

/**
 * `refusal`, with the server's own plain sentence when it is one of the
 * shared-channel refusals whose message distinguishes causes (Zeke vs Slack
 * name clash, same-workspace vs invalid email, invalid channel name vs other
 * failure). Used only by `createSlackSharedChannel`.
 */
export const withSharedChannelSentence = <Failure>(refusal: Failure, body: unknown): Failure => {
  if (
    !(refusal instanceof SlackSharedChannelInvalidEmail) &&
    !(refusal instanceof SlackSharedChannelFailed) &&
    !(refusal instanceof ChannelNameTaken)
  ) {
    return refusal;
  }
  const sentence = Schema.decodeUnknownOption(RefusalMessageBody)(body);
  if (Option.isNone(sentence)) {
    return refusal;
  }
  if (refusal instanceof SlackSharedChannelInvalidEmail) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with the server's sentence
    return new SlackSharedChannelInvalidEmail({ message: sentence.value.message }) as Failure;
  }
  if (refusal instanceof SlackSharedChannelFailed) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with the server's sentence
    return new SlackSharedChannelFailed({ message: sentence.value.message }) as Failure;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with the server's sentence
  return new ChannelNameTaken({ message: sentence.value.message }) as Failure;
};

/** Only the custom emoji routes answer it: no such emoji of the workspace (gone, never there). */
export const customEmojiNotFound = new CustomEmojiNotFound({ message: "No such emoji." });

/** Only adding an emoji answers it: another emoji has the name (an alias counts). */
export const customEmojiNameTaken = new CustomEmojiNameTaken({ message: "The name is taken." });

/** Only adding an emoji answers it: the workspace has the most emoji it may have. */
export const customEmojiLimitReached = new CustomEmojiLimitReached({
  message: "The workspace has the most emoji.",
});

/**
 * Only adding an emoji answers it: the bytes are not an image an emoji may
 * be. Its `reason` is read from the body ({@link withEmojiDetails}).
 */
export const customEmojiImageRefused = new CustomEmojiImageRefused({
  message: "Not an emoji's image.",
  reason: "not-an-image",
});

/**
 * Only starting an import of Slack's emoji answers it: the person's own
 * Slack account cannot read them. Its `reason` is read from the body
 * ({@link withEmojiDetails}).
 */
export const slackEmojiScopeMissing = new SlackEmojiScopeMissing({
  message: "Slack's emoji cannot be read.",
  reason: "scope",
});

/** Only starting an import of Slack's emoji answers it: Slack asked to wait (429). */
export const slackEmojiTryLater = new SlackEmojiTryLater({
  message: "Slack asked to wait.",
  retryAfterSeconds: 60,
});

const ImageRefusedBody = Schema.Struct({
  reason: CustomEmojiImageRefused.fields.reason,
});

const ScopeMissingBody = Schema.Struct({
  reason: SlackEmojiScopeMissing.fields.reason,
});

/**
 * `refusal`, with the `reason` its body says when it is a
 * `CustomEmojiImageRefused` or a `SlackEmojiScopeMissing`; any other
 * refusal as it is.
 */
export const withEmojiDetails = <Failure>(refusal: Failure, body: unknown): Failure => {
  if (refusal instanceof CustomEmojiImageRefused) {
    const read = Schema.decodeUnknownOption(ImageRefusedBody)(body);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with its body's reason
    return (
      Option.isSome(read)
        ? new CustomEmojiImageRefused({ message: refusal.message, reason: read.value.reason })
        : refusal
    ) as Failure;
  }
  if (refusal instanceof SlackEmojiScopeMissing) {
    const read = Schema.decodeUnknownOption(ScopeMissingBody)(body);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with its body's reason
    return (
      Option.isSome(read)
        ? new SlackEmojiScopeMissing({ message: refusal.message, reason: read.value.reason })
        : refusal
    ) as Failure;
  }
  return refusal;
};

const IconRefusedBody = Schema.Struct({
  reason: WorkspaceIconRefused.fields.reason,
});

/** `refusal`, with the `reason` its body says when it is a `WorkspaceIconRefused`; any other as it is. */
export const withIconReason = <Failure>(refusal: Failure, body: unknown): Failure => {
  if (!(refusal instanceof WorkspaceIconRefused)) {
    return refusal;
  }
  const read = Schema.decodeUnknownOption(IconRefusedBody)(body);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with its body's reason
  return (
    Option.isSome(read)
      ? new WorkspaceIconRefused({ message: refusal.message, reason: read.value.reason })
      : refusal
  ) as Failure;
};

/** What every route under a workspace can refuse with: a role that may not, or a bad request. */
export const notAllowedOrInvalid = [notAllowed, invalidRequest] as const;

/**
 * `refusal`, with the server's own sentence when it is the
 * `InvalidWorkspaceRequest` a publish into a Space answered, so the
 * publish can tell a document over the size limit from any other refusal
 * (`studioPublish.ts`). Used only by `publishToSpace`.
 */
export const withPublishRefusalSentence = <Failure>(refusal: Failure, body: unknown): Failure => {
  if (!(refusal instanceof InvalidWorkspaceRequest)) {
    return refusal;
  }
  const sentence = Schema.decodeUnknownOption(RefusalMessageBody)(body);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the very refusal the call listed, with the server's sentence
  return (
    Option.isSome(sentence)
      ? new InvalidWorkspaceRequest({ message: sentence.value.message })
      : refusal
  ) as Failure;
};
