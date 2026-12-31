// The only way into the database. Export operations, never tables: every
// operation that touches workspace data checks the workspace itself (AGENTS.md
// design decision 1), so the raw tables in `schema.ts` stay private to this
// package. So does the Drizzle client: `makeDatabase` keeps it in a private
// map, and `drizzleOf` and `toDatabaseError` in `Database.ts` are for this
// package's operations and are not exported here. `makeAuthDatabase` hands
// Better Auth its own storage as an opaque Layer over the auth tables only.
//
// The isolation check is `findWorkspaceMember` in `workspaces.ts`, and it is
// the only way to get a `WorkspaceMember`, whose class is not exported. An
// operation that touches a workspace's data takes a `WorkspaceMember`, never
// a bare workspace id. The one deliberate exception is the two invite
// operations that start from a code, `findInviteByCodeHash` and
// `acceptInvite` in `invites.ts`: the person is not a member yet, and the
// code itself is the capability.
//
// The channel check is `findChannelAccess` in `channels.ts`, built on a
// `WorkspaceMember`, and it is the only way to get a `ChannelAccess`, whose
// class is not exported either. An operation on one channel's data (its
// people in `channels.ts`, its messages in `messages.ts`, its threads
// in `threads.ts` and what each person has seen of them in
// `threadReads.ts`) takes a
// `ChannelAccess`, never a bare channel id.
//
// The doc check is `findDocAccess` in `docs.ts`, built on a
// `WorkspaceMember`, and it is the only way to get a `DocAccess`, whose
// class is not exported either. An operation on one doc (`docs.ts`,
// `docReads.ts`, `docSharing.ts`) takes a `DocAccess`; `deleteDoc` takes
// the `WorkspaceMember`, since an owner or admin may delete a Shared doc
// they have no role on. A person's doc folders (`docFolders.ts`) take
// their `WorkspaceMember` and reach only their own.
//
// The Space check is `findSpaceAccess` in `spaces.ts`, built on a
// `WorkspaceMember`, and it is the only way to get a `SpaceAccess`, whose
// class is not exported either. Every Space operation takes a `SpaceAccess`,
// never a bare space id. Arranging a doc (`arranging.ts`) takes its
// `DocAccess`, and in a Space checks the Space again under its lock.
//
// A doc's readable copy (`docProjection.ts`) is read with a `DocAccess`.
// `projectDocBlocks` writes it for nobody: the doc projection queue's
// consumer calls it with the workspace and doc ids its own doc room
// stored and confirmed, never ids from a request, and it writes only that
// doc's rows in that workspace, under the lock of its `docs` row. It also
// keeps the doc's versions (`docVersions.ts`), which are read with a
// `DocAccess` and never written back over the live doc.
//
// A doc's public link (`docPublicLinks.ts`) is turned on and off with a
// `DocAccess`. Reading a doc by its link's token (`readPublicDocByToken`,
// `readPublicDocBlocksByToken`) takes the token alone, which is the
// capability, as an invite code is, and answers only what the public page
// shows: never the owner, the workspace, the access list or comments.
//
// A doc's images (`docImages.ts`) and link previews (`docLinkPreviews.ts`)
// are added with an editor's `DocAccess` and read with any `DocAccess`, or
// with a public link's token alone, as the public page is. The images'
// sweep acts for nobody on ids from our own rows.
//
// A conversation (`conversations.ts`) is a channel row of another kind: an
// operation on one takes a `ChannelAccess` too, and the ones that start or
// find one take the asker's `WorkspaceMember`.
//
// The routing notes of live delivery (`routingNotes.ts`) are read with the
// acting person's `WorkspaceMember` or `ChannelAccess`, which scopes them to
// that workspace.
//
// A workspace's Slack connection (`slackConnections.ts`) is read and
// changed with a `WorkspaceMember`, except the steps that act from our own
// rows on a capability or a signed Slack event: spending an OAuth state and
// holding what Slack gave (the state is the capability), finding a finish
// code's workspace (keyed by the session's user id), marking tokens revoked
// or the app uninstalled (a signed event's team), marking one account's
// token dead (matched by that token), queueing the callback's token, the
// attempts' sweep and the revocation queue. Its header lists them. So are
// the people read from Slack (`slackPeople.ts`), except saving a person from
// a signed Slack event, and the steps of reading them (`slackPeopleReads.ts`),
// which act for nobody on a connected workspace's own rows; each header
// lists them. So are the Slack channels (`slackChannels.ts`), except the
// channel events, and the steps of reading them (`slackChannelReads.ts`),
// and the links
// (`slackLinks.ts`), except `findLinkedChannel`, the only way to a
// `LinkedChannel`, built for a signed Slack event from an active link of a
// workspace connected to its team. Auto-sync (`slackAutoSync.ts`) links,
// lists its workspaces and finishes its removals for nobody, by workspace
// and row ids read from our rows; its switch, its list and an admin's
// decisions take the `WorkspaceMember`. The Zeke Sync bot's membership of
// linked channels (`slackBotMembership.ts`) acts for nobody by ids from
// our rows, except `canInviteSlackBot`, which takes the inviter's
// `WorkspaceMember`. A member's icon token for the bot's posts
// (`slackIcons.ts`) is made with their `WorkspaceMember`, and read back
// for nobody by the token alone, the capability of a public address. The
// messages of a
// linked channel that come from Slack (`slackMessages.ts`) are written with
// a `LinkedChannel`; the Slack events waiting for that work
// (`slackInbox.ts`) are stored for a signed event's team and then handled
// for nobody, by their row ids. The rewrite of a Slack person's messages
// after their match changed (`slackAuthors.ts`) acts for nobody, on people
// our own writes flagged. A link's history copy (`slackHistory.ts`) is run a
// step at a time for nobody, by the id of our own copy row, with a
// `LinkedChannel` built only from an active link of a connected workspace.
// A Slack file left in Slack is downloaded (`slackFileDownloads.ts`) with
// the person's `ChannelAccess`; the connected accounts whose tokens read
// it are chosen from our rows through that file's own active link.
//
// A person's push devices (`pushDevices.ts`) are registered and removed
// with the user id of the session, like the account's notification
// settings. The push consumer removes a dead token, and reads who a
// message or a reaction notifies, for nobody, by the ids its own routes
// queued after a committed write, reading every membership, setting and
// device again from our rows; so do the reads of who a doc comment or a
// public link notifies (`docPushes.ts`), the doc's roles included. A
// person's app badge (`badgeCounts.ts`) is read for the session's user,
// or for the recipients those reads found.
//
// Who may do what is decided by the functions in
// `@zeke/shared/workspacePermissions`, which every operation on members,
// invites, channels or messages asks: a write inside its transaction,
// against the role it just locked.
//
// `@zeke/db/testing` (`testing.ts`) is a separate entry for tests only.
//
// Add an export only when code outside the package needs it, and add its
// name to `test/exports.test.ts`.
export { Database, DatabaseError, isDeterministicDatabaseError, makeDatabase } from "./Database.ts";
export { localDatabase, localDatabaseUrl } from "./localDatabase.ts";
export { checkDatabase } from "./checkDatabase.ts";
export { findAnalyticsEnabled, saveAnalyticsEnabled } from "./analyticsPreferences.ts";
export { setChannelFavorite } from "./channelFavorites.ts";
export {
  findNotificationSettings,
  type SavedNotificationSettings,
  saveNotificationSettings,
  setChannelNotify,
} from "./notificationSettings.ts";
export { listBadgeCounts } from "./badgeCounts.ts";
export {
  deletePushDeviceByToken,
  hasPushDevice,
  listPushRecipientsForMessage,
  listPushRecipientsForReaction,
  maxPushDevicesPerUser,
  type PushDeviceTarget,
  type PushMessage,
  type PushRecipient,
  readPushBadge,
  readPushRecipientForSavedReminder,
  readShownBadge,
  recordSentBadges,
  registerPushDevice,
  unregisterPushDevice,
} from "./pushDevices.ts";
export {
  listPushRecipientsForDocComment,
  type PushDocComment,
  type PushDocPublicLink,
  readPushRecipientForDocPublicLink,
} from "./docPushes.ts";
export { makeAuthDatabase } from "./authDatabase.ts";
export {
  type AgentChoice,
  AgentAccessChanged,
  agentAccessSeen,
  AgentMayNot,
  agentPlacesSeen,
  type AgentConnection,
  type AgentWorkspace,
  allowAgentMore,
  AgentWorkspaceNotAllowed,
  ConnectedAgentsTurnedOff,
  endAgentConnection,
  findAgentConnection,
  findAgentConnectionByToken,
  findAgentConnectionToApp,
  findAgentWorkspace,
  listAgentConnections,
  listOpenAgentConversations,
  listWorkspacesForAgent,
  listWorkspacesOfAgent,
  NoAgentConnection,
  noteAgentConnectionUsed,
  readConnectedAgentsSetting,
  saveAgentConnection,
  setAgentConnectionAccess,
  setAgentConnectionWorkspaces,
  setAgentConversationOpen,
  setConnectedAgentsEnabled,
  undoNewAgentConnection,
  type WorkspaceForAgent,
} from "./agentConnections.ts";
export { sendMessageAsAgent } from "./agentMessages.ts";
export {
  type AgentChannel,
  type AgentConversation,
  type AgentMessageSearch,
  findAgentChannel,
  listAgentConversations,
  listPeopleForAgent,
  readNamesForAgent,
  searchMessagesForAgent,
} from "./agentReach.ts";
export {
  type AgentDocPlace,
  type AgentSpaceDoc,
  countSpaceDocsForAgent,
  getSpaceDocForAgent,
  hasDocCopy,
  listOpenDocCommentIds,
  listSpaceDocsForAgent,
} from "./agentSpaces.ts";
export {
  AgentDocMadeBefore,
  AgentEditDoneBefore,
  createDocAsAgent,
  openDocCallAsAgent,
  sweepAgentWritesDone,
} from "./agentSpaceWrites.ts";
export {
  findOAuthClient,
  type OAuthClientRow,
  sweepOAuthTokens,
  sweepUnapprovedOAuthClients,
} from "./oauthClients.ts";
export { findSessionByToken, type VerifiedSession } from "./sessions.ts";
export {
  createDocFolder,
  type DocFolder,
  DocFolderNameNotValid,
  DocFolderNotFound,
  deleteDocFolder,
  renameDocFolder,
} from "./docFolders.ts";
export {
  arrangeDoc,
  arrangeDocFolder,
  arrangeSpace,
  arrangeSpaceFolder,
  type DocArranged,
  moveDocToSpaceFolder,
} from "./arranging.ts";
export { DocPlaceChanged, type PlacedRef } from "./placeOrder.ts";
export type { SpaceFolder } from "./spaceFolderRows.ts";
export {
  type ArrangedFor,
  createSpaceFolder,
  type DeletedSpaceFolder,
  deleteSpaceFolder,
  renameSpaceFolder,
  type SpaceFolderChanged,
  SpaceFolderNotFound,
} from "./spaceFolders.ts";
export {
  createDoc,
  type DeletedDoc,
  type DocAccess,
  type DocFormatRaised,
  DocNotShareable,
  DocRoleNotAllowed,
  DocShareTargetInvalid,
  DocTitleNotValid,
  deleteDoc,
  findDocAccess,
  findDocAccesses,
  findDocAccessForUser,
  getDoc,
  moveDocToFolder,
  NoDocAccess,
  raiseDocFormat,
  renameDoc,
  type RenamedDoc,
} from "./docs.ts";
export {
  type DocAccessEntry,
  type DocDetails,
  type DocDetailsOptions,
  type DocList,
  type DocPublicLinkDetails,
  type DocEditor,
  type DocSummary,
  listDocAudienceUserIds,
  listDocs,
} from "./docReads.ts";
export {
  type DocBlock,
  type DocBlockInput,
  type DocChange,
  type DocProjectionResult,
  docBlockIdMaxLength,
  docBlockTextMaxLength,
  docShrinkGuardMinBlocks,
  docShrinkGuardMinKeepRatio,
  isDocShrinkBlocked,
  listDocBlocks,
  listDocChanges,
  projectDocBlocks,
} from "./docProjection.ts";
export {
  type DocMadePrivate,
  type DocShared,
  type DocShareTarget,
  type DocSharingChanged,
  makeDocPrivate,
  shareDoc,
  unshareDoc,
} from "./docSharing.ts";
export {
  createSpace,
  type DeletedSpace,
  deleteSpace,
  findSpaceAccess,
  findSpaceAccessForUser,
  getSpace,
  listSpaces,
  NoSpaceAccess,
  type SpaceAccess,
  type SpaceCreated,
  SpaceDescriptionNotValid,
  type SpaceDetails,
  SpaceLastEditor,
  type SpaceMemberDetails,
  SpaceMemberTargetInvalid,
  SpaceNameNotValid,
  SpaceRoleNotAllowed,
  type SpaceSummary,
  type SpaceUpdated,
  updateSpace,
} from "./spaces.ts";
export {
  type SpaceAfterDeparture,
  type SpaceEditorPromoted,
  sweepSpacesWithoutEditor,
} from "./spaceSettling.ts";
export {
  leaveSpace,
  type LeftSpace,
  removeSpaceMember,
  setSpaceMember,
  type SpaceMemberRemoved,
  type SpaceMemberSet,
  type SpaceMembershipChanged,
} from "./spaceMembers.ts";
export {
  createDocInSpace,
  type DocCreatedInSpace,
  type DocMovedToSpace,
  listSpaceDocs,
  moveDocToSpace,
} from "./spaceDocs.ts";
export {
  dropAbandonedSpacePublishes,
  dropSpacePublish,
  dropUnfinishedSpacePublish,
  finishSpacePublish,
  spacePublishAbandonedAfterMs,
  SpacePublishDropped,
  type SpacePublishFinished,
  SpacePublishImageMissing,
  type SpacePublishRequestDrop,
  SpacePublishRequestReused,
  type SpacePublishStarted,
  startSpacePublish,
  sweepAbandonedSpacePublishes,
} from "./spacePublishes.ts";
export {
  listStagedPublishImageIds,
  markStagedPublishImageReady,
  markStagedPublishImagesRemoving,
  type SpacePublishImageStaging,
  SpacePublishImagesTooMany,
  stageSpacePublishImage,
  type StagedPublishImage,
} from "./spacePublishImages.ts";
export {
  type DocAgentCallDone,
  DocAgentCallIdTaken,
  type DocAgentCallOpened,
  type DocAgentCallRecord,
  type DocAgentDocRead,
  type DocAgentPerson,
  type DocAgentRunDetailRow,
  DocAgentRunFull,
  DocAgentRunNotFound,
  type DocAgentRunRow,
  type DocAgentUndoDone,
  type DocAgentUndoInput,
  type DocAgentWorkSettled,
  dropDocAgentCalls,
  getDocAgentRun,
  listDocAgentRuns,
  openDocAgentCall,
  readDocAgentCall,
  readDocAgentPeople,
  readDocAgentUndo,
  settleDocAgentWork,
} from "./docAgentRuns.ts";
export {
  DocVersionNotFound,
  type DocVersionDetailRow,
  type DocVersionSummaryRow,
  getDocVersion,
  listDocVersions,
} from "./docVersions.ts";
export { postDocCard } from "./docCards.ts";
export {
  cloneDocImagesForCopy,
  createDocImage,
  deleteRemovedDocImages,
  type DocImageClone,
  type DocImageCreated,
  DocImageNotFound,
  DocImageNotValid,
  type DocImageRow,
  type DocImagesCloned,
  docImageRemovalGraceMinutes,
  docImageStoringMinutes,
  findDocImage,
  findPublicDocImage,
  listRemovingDocImages,
  markDocImageReady,
  markDocImagesReady,
  markDocImagesRemoving,
  markOrphanDocImagesRemoving,
  markStaleStoringDocImagesRemoving,
  type RemovingDocImage,
} from "./docImages.ts";
export {
  attachDocLinkPreview,
  copyDocLinkPreviews,
  type DocLinkPreviewAttached,
  DocLinkPreviewLimitReached,
  DocLinkPreviewNotFound,
  type DocLinkPreviewPage,
  type DocLinkPreviewsCopied,
  type DocLinkPreviewWork,
  findDocLinkPreviewPage,
  findDocLinkPreviewWork,
  findPublicDocLinkPreviewPage,
  listDocLinkPreviewPages,
  listDocLinkPreviewPagesForUrls,
  listPublicDocLinkPreviewPages,
} from "./docLinkPreviews.ts";
export {
  createDocComment,
  DocCommentBodyNotValid,
  type DocCommentCreated,
  DocCommentLimitReached,
  DocCommentNotFound,
  DocCommentQuoteNotValid,
  DocCommentTargetNotValid,
  type DocCommentReplied,
  type DocCommentReplyRow,
  type DocCommentRow,
  type DocCommentWritten,
  listDocComments,
  replyToDocComment,
  setDocCommentResolved,
} from "./docComments.ts";
export type { DocSharedEvent } from "./schema.ts";
export {
  type DocRoleNow,
  type DocRoleOnDoc,
  type DocRolesOnDoc,
  type DocRolesRead,
  type DocRolesWithSpace,
  listDocIdsForWorkspaceMember,
  listDocIdsSharedWithChannel,
  readDocRolesForUsers,
  readDocRolesOfUser,
  readDocRolesOnDocs,
} from "./docLiveAccess.ts";
export {
  addChannelMember,
  type ChannelAccess,
  ChannelArchived,
  type ChannelMemberDetails,
  ChannelMemberNotFound,
  ChannelNameInUse,
  ChannelSyncedWithSlack,
  type ChannelListOptions,
  type ChannelOfMember,
  createChannel,
  findChannelAccess,
  findChannelAccesses,
  findChannelAccessForUser,
  joinChannel,
  leaveChannel,
  listChannelMembers,
  listChannelsOf,
  listPublicChannels,
  NoChannelAccess,
  removeChannelMember,
  renameChannel,
} from "./channels.ts";
export {
  type ChannelDetailsChange,
  setChannelArchived,
  setChannelDescription,
} from "./channelMutations.ts";
export {
  addConversationPeople,
  type ConversationCandidateDetails,
  type ConversationDirectory,
  ConversationHistoryTooLong,
  type ConversationLastEntryPreviewDetails,
  ConversationNotAllowed,
  type ConversationOfMember,
  type ConversationPersonDetails,
  type ConversationSlackDetails,
  type ConversationSlackPersonDetails,
  ConversationTooLarge,
  findConversation,
  hideConversation,
  listConversationCandidates,
  listConversationDirectory,
  listConversationsOf,
  listUnlistedConversationIds,
  type PeopleAddedToConversation,
  startConversation,
  type StartedConversation,
} from "./conversations.ts";
export {
  acceptInvite,
  type CreatedWorkspaceEmailInvites,
  createWorkspaceEmailInvites,
  createWorkspaceInvite,
  EmailInviteLimitReached,
  type EmailInviteRecipient,
  type EmailWorkspaceInviteDetails,
  findInviteByCodeHash,
  InviteNotValid,
  listLiveWorkspaceInvites,
  type ResentWorkspaceInvite,
  regenerateWorkspaceInvite,
  resendWorkspaceInvite,
  revokeFailedEmailInvites,
  revokeWorkspaceInvite,
  type WorkspaceInviteDetails,
  WorkspaceInviteNotFound,
} from "./invites.ts";
export {
  type CreatedSlackInvite,
  type CreatedWorkspaceSlackInvites,
  createWorkspaceSlackInvites,
  type PlannedWorkspaceSlackInvites,
  planWorkspaceSlackInvites,
  type SlackInviteRecipient,
  type SlackInviteSelection,
} from "./slack/slackInvites.ts";
export type {
  ChannelMessage,
  ChannelMessageEvent,
  ChannelMessageMentions,
  ChannelMessagePage,
  ChannelMessageReaction,
  MessageReplyDetails,
  SlackAuthorDetails,
  ThreadReplierDetails,
  ThreadSummaryDetails,
} from "./messageRows.ts";
export {
  type ChangedMessagesPage,
  type ChannelSequenceOfMember,
  ConversationPersonGone,
  findSentMessage,
  listChannelSequences,
  listMessagesAfter,
  listMessagesBefore,
  listMessagesChangedAfter,
  type PageBy,
  type ReplyTo,
  sendMessage,
  type SentMessage,
} from "./messages.ts";
export {
  EditEmptiesMessage,
  EditedMessageNotFound,
  type EditedMessage,
  editMessage,
  MessageNotEditable,
} from "./messageEdits.ts";
export {
  type DeleteInSlackFirst,
  type DeletedMessage,
  DeletedMessageNotFound,
  deleteMessage,
  type MessageDeleteOutcome,
  MessageNotDeletable,
  type ModeratorSlackDelete,
} from "./messageDeletes.ts";
export {
  MessageNotReactable,
  ReactedMessageNotFound,
  ReactionEmojiUnknown,
  ReactionLimitReached,
  type ReactionSet,
  setReaction,
} from "./messageReactions.ts";
export {
  listPinnedMessages,
  type PinChange,
  type PinDetails,
  PinEntryNotPinnable,
  PinLimitExceeded,
  PinMessageNotFound,
  type PinnedMessageDetails,
  type PinnedMessagesCursor,
  type PinnedMessagesPage,
  type PinnedMessagesQuery,
  pinMessage,
  unpinMessage,
} from "./pins.ts";
export {
  deleteMessageDraft,
  listMessageDrafts,
  type MessageDraftDetails,
  MessageDraftInOtherBox,
  MessageDraftLimitExceeded,
  MessageDraftPlaceNotWritable,
  type MessageDraftSweepScope,
  type MessageDraftToSave,
  saveMessageDraft,
  sweepMessageDrafts,
} from "./messageDrafts.ts";
export {
  claimDueSavedReminders,
  releaseClaimedSavedReminder,
  type ClaimedSavedReminder,
  countDueSavedItems,
  deleteSavedItem,
  isSavedItemsCursor,
  listSavedItems,
  type SavedDocCardDetails,
  type SavedItemCountsDetails,
  type SavedItemDetails,
  SavedItemNotFound,
  type SavedItemPatch,
  type SavedItemsCursor,
  type SavedItemsDue,
  type SavedItemsPage,
  type SavedItemsQuery,
  SavedMessageNotFound,
  SavedReminderRefused,
  saveMessage,
  unsaveMessage,
  updateSavedItem,
} from "./savedItems.ts";
export { type MentionRowsWritten, TooManyMentions } from "./mentions.ts";
export {
  claimLinkPreviewPages,
  findLinkPreviewPicture,
  findLinkPreviewWork,
  finishLinkPreviews,
  LinkPreviewMessageNotFound,
  LinkPreviewNotRemovable,
  type LinkPreviewPlace,
  type LinkPreviewsFinished,
  type LinkPreviewsSet,
  type LinkPreviewWork,
  linkPreviewPagesBeingRead,
  linkPreviewPagesPerSweep,
  type LinkPreviewPagesSwept,
  saveLinkPreviewPage,
  setLinkPreviewRemoved,
  setWorkspaceLinkPreviews,
  sweepLinkPreviewPages,
  type WorkspaceLinkPreviewsSet,
} from "./linkPreviews.ts";
export {
  admitLinkPreviewUserFetch,
  type LinkPreviewUserFetch,
  type LinkPreviewUserLimit,
  pruneLinkPreviewUserReads,
} from "./linkPreviewUserReads.ts";
export { type LinkPreviewDetails } from "./linkPreviewRows.ts";
export { type LinkPreviewContent, type StoredLinkPreview } from "./schema.ts";
export {
  FileWritesUsedUp,
  findOwnFileState,
  findOwnUpload,
  findReadableFile,
  type OwnFileState,
  type FileObjects,
  forgetFiles,
  forgetUploadIds,
  listFilesToForget,
  markFileReady,
  markFilesOfDeletedRemoving,
  markSlackCopiesOfDeletedRemoving,
  markUnsentFilesRemoving,
  MessageFileNotFound,
  MessageFileNotReady,
  type MessageFileDetails,
  type FileMedia,
  type OwnUpload,
  type ReadableFile,
  type SweepScope,
  recordPiece,
  recordPreview,
  recordUploadId,
  startFileUpload,
  startPieceWrite,
  startPreviewWrite,
  startRemovingUnsentUploadsOf,
  startRemovingUpload,
  unsentFileLifetimeHours,
  UploadLimitReached,
} from "./messageFiles.ts";
export {
  type ChannelUnreadPosition,
  markChannelRead,
  markChannelUnread,
  UnreadMessageNotFound,
} from "./readPositions.ts";
export {
  claimSlackTokensToRevoke,
  type ClaimedSlackRevoke,
  disconnectOwnSlackAccount,
  disconnectSlackWorkspace,
  type EncryptedSlackToken,
  endSlackConnectAttempt,
  findReadySlackBotOfTeam,
  findSlackAccountToken,
  findSlackEmojiReader,
  findSlackBotToken,
  findSlackConnectFinish,
  findSlackConnection,
  finishSlackConnect,
  holdSlackConnectResult,
  markSlackAccountDead,
  markSlackAppUninstalled,
  markSlackBotDead,
  markSlackTokensRevoked,
  queueSlackTokenRevoke,
  releaseSlackBotsOfDisconnected,
  settleSlackTokenRevoke,
  SlackAccountInUse,
  SlackAttemptsWaiting,
  SlackAccountOnOtherTeam,
  type SlackBotGrant,
  type SlackConnectionDetails,
  SlackFinishNotFound,
  SlackNotConnectedHere,
  SlackTeamInUse,
  SlackWorkspaceOnOtherTeam,
  slackRevokeGiveUpDays,
  type SlackTokenToRevoke,
  type SpentSlackAttempt,
  spendSlackConnectState,
  startSlackConnectAttempt,
  sweepSlackConnectAttempts,
} from "./slack/slackConnections.ts";
export {
  matchSlackPerson,
  saveSlackPersonFromEvent,
  SlackMatchMemberMissing,
  SlackMemberMatched,
  SlackPeopleNotConnected,
  type SlackPersonInput,
  type SlackPersonChoice,
  SlackPersonMissing,
} from "./slack/slackPeople.ts";
export { matchJoinedSlackMember } from "./slack/slackPeopleMatches.ts";
export { type SlackPersonRow } from "./slack/slackPeopleRows.ts";
export {
  findSlackPeopleSummary,
  listSlackPeople,
  type SlackPeopleCursor,
  type SlackPeopleListing,
  type SlackPeopleSummary,
} from "./slack/slackPeopleTabs.ts";
export {
  claimSlackPeopleRead,
  knownSlackCompanyNames,
  listDueSlackPeopleReads,
  listSlackReadTokens,
  pauseSlackPeopleRead,
  releaseSlackPeopleRead,
  requestSlackPeopleRefresh,
  saveSlackPeoplePage,
  type SlackPeopleLease,
  type SlackReadToken,
} from "./slack/slackPeopleReads.ts";
export {
  applySlackChannelEvent,
  countSlackChannels,
  findSlackChannelRow,
  listSlackChannels,
  slackChannelHasConnectedMember,
  type SlackChannelEvent,
  type SlackChannelEventOutcome,
  type SlackChannelInput,
  type SlackChannelRow,
  type SlackChannelsCursor,
  SlackChannelsNotConnected,
  type SlackLinkAttention,
} from "./slack/slackChannels.ts";
export {
  canInviteSlackBot,
  findSlackBotReader,
  findSlackBotTarget,
  listSlackBotTargets,
  listSlackBotTargetsDue,
  markSlackBotJoined,
  markSlackBotNotInChannel,
  markSlackBotJoinFailed,
  markSlackBotTried,
  saveSlackBotChannels,
  slackBotCheckStart,
  type SlackBotJoinFailure,
  type SlackBotTarget,
} from "./slack/slackBotMembership.ts";
export { ensureSlackIcon, findSlackIconPicture } from "./slack/slackIcons.ts";
export {
  claimSlackChannelsRead,
  dropSlackChannelsPersonRead,
  endSlackChannelsRead,
  listDueSlackChannelsReads,
  nextSlackChannelsPersonRead,
  pauseSlackChannelsRead,
  releaseSlackChannelsRead,
  requestSlackChannelsRefresh,
  saveSlackChannelsListPage,
  saveSlackChannelsMemberPage,
  saveSlackChannelsPersonPage,
  skipSlackChannelsMember,
  type SlackChannelsLease,
  type SlackChannelsPageSaved,
  type SlackChannelsPersonPageSaved,
  type SlackChannelsPersonRead,
} from "./slack/slackChannelReads.ts";
export { saveSlackChannelSeen, startSlackChannelSeen } from "./slack/slackChannelSeen.ts";
export {
  findSlackAutoSync,
  listSlackAutoSyncWorkspaces,
  pruneSlackAutoSyncNotes,
  setSlackAutoSync,
  settleSlackAutoSync,
  SlackAutoSyncKept,
  type SlackAutoSyncMade,
  SlackAutoSyncMissing,
  SlackChannelNameNotValid,
  SlackLinkWidensAccess,
} from "./slack/slackAutoSync.ts";
export {
  type HeldSlackChannelAction,
  listSlackAutoSyncChannels,
  resolveHeldSlackChannel,
} from "./slack/slackAutoSyncHeld.ts";
export {
  continueSlackAutoSyncRemoval,
  listSlackAutoSyncRemovals,
  type SlackAutoSyncUndone,
  undoSlackAutoSync,
} from "./slack/slackAutoSyncRemoval.ts";
export { endsAutoSyncUndo, type SlackAutoSyncRowState } from "./slack/slackAutoSyncRows.ts";
export {
  followSlackAutoSyncMembers,
  type SlackAutoSyncMembersFollowed,
} from "./slack/slackAutoSyncMembers.ts";
export {
  emptyChannelBoundary,
  findLinkedChannel,
  findSlackLinkToRead,
  type LinkedChannel,
  linkSlackChannel,
  listSlackLinkChoices,
  listSlackLinksToRead,
  markSlackLinkBoundaryFailed,
  pauseSlackLinkBoundaryReads,
  saveSlackLinkBoundary,
  type SlackLinkToRead,
  SlackChannelMissing,
  type SlackLinkChoice,
  type SlackLinkMade,
  SlackLinkMissing,
  SlackLinkNotPrivate,
  SlackLinkNotPublic,
  SlackLinkTaken,
  type SlackLinkTarget,
  unlinkSlackChannel,
} from "./slack/slackLinks.ts";
export {
  claimSlackInboxRows,
  slackInboxRowsWaiting,
  listStuckSlackInboxRows,
  pauseSlackMethod,
  pruneSlackInbox,
  settleSlackInboxRow,
  slackInboxMaxAttempts,
  type SlackInboxOutcome,
  type SlackInboxRow,
  type SlackInboxSettled,
  slackPauseLeft,
  storeSlackEvent,
} from "./slack/slackInbox.ts";
export {
  listSlackAuthorsDue,
  rewriteSlackAuthors,
  type SlackAuthorsChannel,
  type SlackAuthorsPass,
  slackAuthorsBatchRows,
} from "./slack/slackAuthors.ts";
export { copyLowerTs, type SlackHistoryStatus } from "./historyBand.ts";
export {
  clearSlackLiveReadWaiting,
  type ClosedLinkFailure,
  failSlackHistoryCopy,
  giveUpSlackHistoryCopy,
  markSlackHistoryWaiting,
  noteSlackLiveReadWaiting,
  slackLiveReadWaiting,
  findSlackAuthors,
  findSlackHistoryCopy,
  holdSlackEventForHistory,
  listSlackMessagesToPickUp,
  listStuckSlackHistoryCopies,
  saveSlackExpiredParent,
  saveSlackHistoryStep,
  saveSlackPickedUp,
  type SlackExpiredParentOutcome,
  type SlackPickupOutcome,
  type SlackHistoryCopy,
  type SlackHistoryHoldOutcome,
  type SlackHistoryMessage,
  type SlackHistoryStartOutcome,
  type SlackHistoryStepOutcome,
  type SlackHistoryThread,
  slackHistoryReadsThread,
  startSlackHistoryCopy,
  type UnstartedSlackHistoryCopy,
  type UntoldSlackHistoryRows,
} from "./slack/slackHistory.ts";
export {
  claimSlackFiles,
  finishSlackFileCopy,
  findSlackFileHolders,
  findSlackFileLink,
  slackFilesDueIn,
  listStuckSlackFiles,
  recordSlackFileUpload,
  removeSlackFileCopy,
  settleSlackFile,
  type SlackFileCopy,
  type SlackFileCopyStart,
  type SlackFileFinished,
  type SlackFileHolder,
  type SlackFileInput,
  slackFileMaxAttempts,
  type SlackFilePlace,
  type SlackFileSettle,
  type SlackFileSettled,
  startSlackFileCopy,
} from "./slack/slackFiles.ts";
export {
  findSlackAuthorReader,
  findSlackFileToDownload,
  type SlackFileToDownload,
} from "./slack/slackFileDownloads.ts";
export {
  deleteSlackMessage,
  dropSlackFiles,
  editSlackMessage,
  setSlackLinkPreviews,
  type SlackPreviewsOutcome,
  findSlackAuthor,
  findSlackMessages,
  findSlackPeopleNamed,
  findSlackPersonPicture,
  isSlackTs,
  isSlackTsAfter,
  listSlackChannelReaders,
  recordSkippedSlackMessage,
  saveSlackApp,
  saveUnreadSlackPerson,
  markSlackPersonReadTried,
  sendSlackMessage,
  setSlackReaction,
  type SlackAppInput,
  type SlackAuthorRef,
  type SlackChannelReader,
  type SlackDeleteOutcome,
  type SlackEditOutcome,
  type SlackFilesDropped,
  type SlackMapped,
  namedMaxPeople,
  type SlackPersonNamed,
  type SlackReactionOutcome,
  SlackLinkChanged,
  SlackPersonGone,
  type SlackSendOutcome,
  type SlackSkipOutcome,
  type SlackWritePlace,
} from "./slack/slackMessages.ts";
export {
  adoptSlackPost,
  claimSlackJobForUploads,
  claimSlackJobs,
  findSlackJobAuthorName,
  findSlackJobLink,
  findSlackJobToken,
  findSlackMentionPeople,
  findSlackMentionedSlackPeople,
  isSlackEditEcho,
  isSlackReactionEcho,
  listSlackPostsOut,
  listStuckSlackJobs,
  mapSlackPost,
  markSlackFilesShared,
  pruneSlackJobs,
  readSlackJobFacts,
  recordSlackUpload,
  retrySlackJobs,
  nextWaitingSlackPost,
  saveLostPostProgress,
  slackMessageOfTs,
  settleSlackJob,
  SlackAccountNeeded,
  SlackBotPostOff,
  type SlackJob,
  type SlackJobFacts,
  type SlackJobFile,
  type SlackJobToken,
  slackJobMaxAttempts,
  type SlackJobOutcome,
  type SlackJobSettled,
  slackJobsWaiting,
  type SlackJobsRetried,
  type SlackMentionPerson,
  type SlackMentionedSlackPerson,
  type SlackPoster,
  type SlackPostOut,
  SlackTextTooLong,
  startSlackPosting,
} from "./slack/slackOutbound.ts";
export {
  claimSlackReadMark,
  holdSlackReadMark,
  listLostSlackReadMarks,
  postponeSlackReadMark,
  readSlackReadMarkFacts,
  refuseSlackReadMarks,
  saveSlackReadMark,
  type SlackReadMarkClaim,
  type SlackReadMarkFacts,
  type SlackReadMarkKey,
  slackReadMarkWindow,
} from "./slack/slackReadMarks.ts";
export {
  listSlackReadCandidates,
  markChannelReadFromSlack,
  type SlackReadCandidate,
} from "./slack/slackReadsFromSlack.ts";
export { markThreadRead, setThreadFollow, type ThreadSeen } from "./threadReads.ts";
export {
  type FollowedThreadDetails,
  type FollowedThreadPage,
  type FollowedThreadReplyDetails,
  type FollowedThreadsCursor,
  type FollowedThreadsQuery,
  listFollowedThreads,
} from "./followedThreads.ts";
export type { PlaceDetails, ThreadPreviewDetails, ThreadReplyDetails } from "./threadRowParts.ts";
export {
  countInboxUnread,
  type InboxCursor,
  inboxCursorItemKey,
  type InboxDocCommentDetails,
  type InboxAskedKinds,
  type InboxDocPublicLinkDetails,
  type InboxItemDetails,
  type InboxPageDetails,
  type InboxPlaceDetails,
  type InboxQuery,
  listWorkspaceInbox,
} from "./inbox.ts";
export {
  isSearchCursorOf,
  type SearchChannelHitDetails,
  type SearchCursorDetails,
  type SearchDocHitDetails,
  type SearchFileHitDetails,
  type SearchHitDetails,
  type SearchMessageHitDetails,
  type SearchPersonHitDetails,
  type SearchResultsDetails,
  searchWorkspace,
  type WorkspaceSearchQuery,
} from "./search.ts";
export {
  InboxItemNotFound,
  type InboxItemMarked,
  type InboxItemToRead,
  InboxMemberGone,
  markAllInboxRead,
  markInboxItemRead,
} from "./inboxReads.ts";
export { markDocCommentInboxItemRead } from "./inboxDocComments.ts";
export { markDocPublicLinkInboxItemRead } from "./inboxDocPublicLinks.ts";
export {
  type DocPublicLinkChanged,
  listWorkspacePublicDocLinks,
  type PublicDoc,
  type PublicDocBlockRow,
  PublicDocLinkNotFound,
  PublicDocLinksDisabled,
  readPublicDocBlocksByToken,
  readPublicDocByToken,
  revokeWorkspacePublicDocLink,
  setDocPublicLink,
  setWorkspacePublicDocLinks,
  type WorkspacePublicDocLinkRevoked,
  type WorkspacePublicDocLinkRow,
  type WorkspacePublicDocLinksRead,
  type WorkspacePublicDocLinksSet,
} from "./docPublicLinks.ts";
export {
  listThreadReplies,
  ParentMessageNotFound,
  ReplyNotAllowed,
  type ThreadPageOfChannel,
} from "./threads.ts";
export {
  changeMemberRole,
  leaveWorkspace,
  listWorkspaceMembers,
  removeWorkspaceMember,
  setGuestAccessEnd,
  type WorkspaceDeparture,
  type WorkspaceMemberDetails,
  WorkspaceMemberNotFound,
} from "./members.ts";
export {
  findRoutingNote,
  listRoutingNotes,
  listRoutingNotesInWorkspace,
  listRoutingNotesOfChannel,
  type RoutingNote,
  type RoutingNotesRead,
} from "./routingNotes.ts";
export {
  createWorkspace,
  findWorkspaceMember,
  InvalidGuestAccessEnd,
  listWorkspacesOf,
  NotAWorkspaceMember,
  renameWorkspace,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";
export { type DeletedWorkspace, deleteWorkspace } from "./deleteWorkspace.ts";
export {
  clearWorkspaceIcon,
  findWorkspaceIcon,
  setWorkspaceIcon,
  setWorkspaceIconFromSlack,
  type WorkspaceIconChanged,
  type WorkspaceIconRow,
} from "./workspaceIcons.ts";
export {
  CustomEmojiGone,
  type CustomEmojiImageFacts,
  CustomEmojiLimit,
  CustomEmojiNameInUse,
  type CustomEmojiRow,
  customEmojiStoringMinutes,
  failCustomEmojiStore,
  findCustomEmoji,
  findCustomEmojiImage,
  forgetCustomEmoji,
  listCustomEmoji,
  listRemovingCustomEmoji,
  markCustomEmojiStored,
  markStaleCustomEmojiRemoving,
  mayRemoveCustomEmoji,
  startCustomEmoji,
  startRemovingCustomEmoji,
} from "./customEmoji.ts";
export {
  claimSlackEmojiItems,
  findSlackEmojiImport,
  finishSlackEmojiImport,
  listStuckSlackEmojiImports,
  releaseSlackEmojiItems,
  settleSlackEmojiItem,
  type SlackEmojiClaim,
  type SlackEmojiImportRow,
  type SlackEmojiImportStarted,
  type SlackEmojiItem,
  type SlackEmojiItemStart,
  slackEmojiImportStuckMinutes,
  slackEmojiItemLeaseSeconds,
  startSlackEmojiImport,
  startSlackEmojiItem,
} from "./slack/slackEmojiImports.ts";
export {
  planSlackEmojiImport,
  type SlackEmojiEntry,
  type SlackEmojiPlan,
} from "./slack/slackEmojiPlan.ts";
export {
  readWorkspaceStorage,
  StoragePoolFull,
  type WorkspaceStorageUse,
} from "./workspaceStorage.ts";
export {
  deleteExpiredMessages,
  estimateChannelRetention,
  estimateWorkspaceRetention,
  type ExpiredMessagesDeleted,
  listRetentionDueChannels,
  type RetentionEstimate,
  type RetentionPlace,
  setChannelMessageRetention,
  setWorkspaceMessageRetention,
  type WorkspaceMessageRetentionSet,
} from "./messageRetention.ts";
export {
  setSlackAllowDmSync,
  SlackDmAccountMissing,
  SlackDmMissingScopes,
  SlackDmNotConnected,
  SlackDmRemovalInProgress,
  type SlackDmSyncDetails,
  SlackDmSyncNotAllowed,
  startSlackDmSync,
  stopSlackDmSync,
} from "./slack/slackDmSync.ts";
export {
  resumeChannelSlackDmSync,
  type ResumedChannelSlackDm,
  stopChannelSlackDmSync,
  type StoppedChannelSlackDm,
} from "./slack/slackDmLinkControl.ts";
export {
  type ActiveDmSyncer,
  claimSlackDmDiscovery,
  finishSlackDmDiscovery,
  linkDiscoveredSlackDm,
  type LinkedDiscoveredSlackDm,
  listActiveDmSyncersBySlackIds,
  listDueSlackDmDiscoveries,
  listKnownSlackPeopleByIds,
  listMemberKnownDmChannelIds,
  markSlackDmPermissionRevoked,
  releaseSlackDmDiscovery,
  saveSlackDmDiscoveryCursor,
  type SlackDmDiscoveryLease,
} from "./slack/slackDmDiscovery.ts";
export {
  continueSlackDmMerge,
  listSlackDmMerges,
  type MergedSlackDm,
} from "./slack/slackDmMerge.ts";
export {
  listWorkspacesWithPendingDmPromotion,
  promoteMatchedSlackPeople,
  type PromotedSlackPeopleResult,
} from "./slack/slackDmPromotion.ts";
export {
  continueSlackDmRemoval,
  listSlackDmRemovals,
  type RemovedDmChannelChange,
} from "./slack/slackDmRemoval.ts";
export {
  createSlackSharedChannelLink,
  type PreparedSlackSharedChannel,
  prepareSlackSharedChannel,
  resolveSlackSharedInvite,
  setSlackAllowSharedChannels,
  type SlackSharedChannelLinkMade,
  SlackSharedMissingScopes,
  SlackSharedNotConnected,
  SlackSharedNotEnabled,
} from "./slack/slackSharedChannels.ts";
export {
  type ChannelSlackPeoplePage,
  type ChannelSlackPersonDetails,
  type ListChannelSlackPeopleOptions,
  listChannelSlackPeople,
} from "./slack/slackChannelPeople.ts";
export {
  type ChannelCompaniesDetails,
  listChannelCompanies,
} from "./slack/slackChannelCompanies.ts";
export type { SlackSharedInviteDetails } from "./slack/slackSharedInviteRows.ts";
export {
  readWhiteboardCards,
  type WhiteboardCardDetails,
  type WhiteboardCardQuery,
  type WhiteboardDocCardDetails,
  type WhiteboardMessageCardDetails,
} from "./whiteboardCards.ts";
