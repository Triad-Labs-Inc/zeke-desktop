import type {
  AccountsViewEncoded,
  AppearanceViewEncoded,
  AttachmentsViewEncoded,
  ChannelsViewEncoded,
  ComposerChoicesViewEncoded,
  CustomEmojiViewEncoded,
  DocsViewEncoded,
  FollowedThreadsViewEncoded,
  InboxViewEncoded,
  JoinViewEncoded,
  LiveViewEncoded,
  MacOptionsViewEncoded,
  TelemetryViewEncoded,
  MembersViewEncoded,
  MessageFilesViewEncoded,
  MessagesViewEncoded,
  NotificationSettingsViewEncoded,
  ReleaseNotesViewEncoded,
  SavedItemsViewEncoded,
  SlackViewEncoded,
  SpacesViewEncoded,
  UnreadViewEncoded,
  UpdatesViewEncoded,
  WorkspacesViewEncoded,
  WorkspaceStorageViewEncoded,
  OpenedPlace,
} from "@zeke/shared";
import { addedFilesHandedOver, type AddedFilesView } from "../addedFilesIpc.ts";
import { contextBridge, type IpcRendererEvent, ipcRenderer, webUtils } from "electron";
import type {
  DocAgentRunsChangedEvent,
  DocCommentsChangedEvent,
  DocSessionEvent,
} from "../docsIpc.ts";
import type { EditCommand } from "../editMenuIpc.ts";
import { fontFromArguments } from "../fontChoice.ts";
import { handedFilesMaxCount, IpcChannel, type ZekeApi } from "../ipc.ts";
import { connectionsNoticeChannel, type ConnectionsNotice } from "../connectionsIpc.ts";
import type { PinsChange } from "../pinsIpc.ts";
import { sidebarWidthFromArguments } from "../sidebarWidth.ts";
import { titleBarFromArguments } from "../titleBar.ts";
import { handedFilesOf } from "./handedFiles.ts";
import { createSlidesPresenterPreloadApi } from "./slidesPresenterBridge.ts";
import {
  createStudioPreloadApi,
  createStudioMachineLoadPreloadApi,
  createStudioPrivateCopyPreloadApi,
  createStudioPublishPreloadApi,
} from "./studioBridge.ts";
import { createStudioSavesPreloadApi } from "./studioSavesBridge.ts";
import type { BoardCardsChangedEvent } from "../whiteboardIpc.ts";
import { customEmojiMaxBytes } from "@zeke/shared/customEmojiNames";
import { workspaceIconMaxBytes } from "@zeke/shared/workspaceIcons";

// The window is sandboxed and isolated: this object is all it can reach.
const api: ZekeApi = {
  getAccounts: () => ipcRenderer.invoke(IpcChannel.getAccounts),
  startSignIn: () => ipcRenderer.invoke(IpcChannel.startSignIn),
  cancelSignIn: () => ipcRenderer.invoke(IpcChannel.cancelSignIn),
  pasteSignInCode: (code) => ipcRenderer.invoke(IpcChannel.pasteSignInCode, code),
  checkAccounts: () => ipcRenderer.invoke(IpcChannel.checkAccounts),
  signOut: (accountId) => ipcRenderer.invoke(IpcChannel.signOut, accountId),
  onAccountsChanged: (listener) => {
    // The main process sends the encoded AccountsView; the event itself
    // stays here, so the window cannot reach ipcRenderer through it.
    const handler = (_event: IpcRendererEvent, view: AccountsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.accountsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.accountsChanged, handler);
    };
  },
  getWorkspaces: () => ipcRenderer.invoke(IpcChannel.getWorkspaces),
  refreshWorkspaces: () => ipcRenderer.invoke(IpcChannel.refreshWorkspaces),
  // Several arguments travel as one object, which the main process decodes.
  createWorkspace: (accountId, name) =>
    ipcRenderer.invoke(IpcChannel.createWorkspace, { accountId, name }),
  renameWorkspace: (accountId, workspaceId, name) =>
    ipcRenderer.invoke(IpcChannel.renameWorkspace, { accountId, workspaceId, name }),
  deleteWorkspace: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.deleteWorkspace, { accountId, workspaceId }),
  setWorkspaceLinkPreviews: (accountId, workspaceId, on) =>
    ipcRenderer.invoke(IpcChannel.setWorkspaceLinkPreviews, { accountId, workspaceId, on }),
  setWorkspaceIcon: (accountId, workspaceId, file) =>
    // The same hand-over as an attachment's: its path, or a pasted image's bytes.
    handedFilesOf([file], (chosen) => webUtils.getPathForFile(chosen), workspaceIconMaxBytes).then(
      ([image]) =>
        ipcRenderer.invoke(IpcChannel.setWorkspaceIcon, { accountId, workspaceId, image }),
    ),
  removeWorkspaceIcon: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.removeWorkspaceIcon, { accountId, workspaceId }),
  selectWorkspace: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.selectWorkspace, { accountId, workspaceId }),
  selectAccount: (accountId) => ipcRenderer.invoke(IpcChannel.selectAccount, { accountId }),
  onWorkspacesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: WorkspacesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.workspacesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.workspacesChanged, handler);
    };
  },
  getMembers: () => ipcRenderer.invoke(IpcChannel.getMembers),
  refreshMembers: () => ipcRenderer.invoke(IpcChannel.refreshMembers),
  changeMemberRole: (accountId, workspaceId, userId, role) =>
    ipcRenderer.invoke(IpcChannel.changeMemberRole, { accountId, workspaceId, userId, role }),
  setGuestAccessEnd: (accountId, workspaceId, userId, endDay) =>
    ipcRenderer.invoke(IpcChannel.setGuestAccessEnd, { accountId, workspaceId, userId, endDay }),
  removeMember: (accountId, workspaceId, userId) =>
    ipcRenderer.invoke(IpcChannel.removeMember, { accountId, workspaceId, userId }),
  leaveWorkspace: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.leaveWorkspace, { accountId, workspaceId }),
  createInvite: (accountId, workspaceId, role, guestAccessEndDay, slackPersonId) =>
    ipcRenderer.invoke(IpcChannel.createInvite, {
      accountId,
      workspaceId,
      role,
      guestAccessEndDay,
      ...(slackPersonId === undefined ? {} : { slackPersonId }),
    }),
  sendEmailInvites: (accountId, workspaceId, emails, role, guestAccessEndDay) =>
    ipcRenderer.invoke(IpcChannel.sendEmailInvites, {
      accountId,
      workspaceId,
      emails,
      role,
      guestAccessEndDay,
    }),
  sendSlackInvites: (accountId, workspaceId, people) =>
    ipcRenderer.invoke(IpcChannel.sendSlackInvites, {
      accountId,
      workspaceId,
      people,
    }),
  resendInvite: (accountId, workspaceId, inviteId) =>
    ipcRenderer.invoke(IpcChannel.resendInvite, { accountId, workspaceId, inviteId }),
  regenerateInvite: (accountId, workspaceId, inviteId) =>
    ipcRenderer.invoke(IpcChannel.regenerateInvite, { accountId, workspaceId, inviteId }),
  revokeInvite: (accountId, workspaceId, inviteId) =>
    ipcRenderer.invoke(IpcChannel.revokeInvite, { accountId, workspaceId, inviteId }),
  copyInviteLink: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.copyInviteLink, { accountId, workspaceId }),
  dismissInviteLink: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.dismissInviteLink, { accountId, workspaceId }),
  onMembersChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: MembersViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.membersChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.membersChanged, handler);
    };
  },
  getSlack: () => ipcRenderer.invoke(IpcChannel.getSlack),
  refreshSlack: () => ipcRenderer.invoke(IpcChannel.refreshSlack),
  reloadSlack: () => ipcRenderer.invoke(IpcChannel.reloadSlack),
  connectSlack: (accountId, workspaceId, sharedChannels) =>
    ipcRenderer.invoke(
      IpcChannel.connectSlack,
      sharedChannels === true
        ? { accountId, workspaceId, sharedChannels: true }
        : { accountId, workspaceId },
    ),
  pasteSlackCode: (text, purpose) =>
    ipcRenderer.invoke(
      IpcChannel.pasteSlackCode,
      purpose === undefined ? { text } : { text, purpose },
    ),
  retrySlackConnect: () => ipcRenderer.invoke(IpcChannel.retrySlackConnect),
  cancelSlackConnect: () => ipcRenderer.invoke(IpcChannel.cancelSlackConnect),
  disconnectSlack: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.disconnectSlack, { accountId, workspaceId }),
  connectOwnSlack: (accountId, workspaceId, emoji, dms) =>
    ipcRenderer.invoke(IpcChannel.connectOwnSlack, {
      accountId,
      workspaceId,
      ...(emoji === true ? { emoji: true } : {}),
      ...(dms === true ? { dms: true } : {}),
    }),
  disconnectOwnSlack: (accountId, workspaceId, removeCopies) =>
    ipcRenderer.invoke(
      IpcChannel.disconnectOwnSlack,
      removeCopies === true
        ? { accountId, workspaceId, removeCopies: true }
        : { accountId, workspaceId },
    ),
  setSlackDmPolicy: (accountId, workspaceId, allowed) =>
    ipcRenderer.invoke(IpcChannel.setSlackDmPolicy, { accountId, workspaceId, allowed }),
  startSlackDmSync: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.startSlackDmSync, { accountId, workspaceId }),
  stopSlackDmSync: (accountId, workspaceId, removeCopies) =>
    ipcRenderer.invoke(IpcChannel.stopSlackDmSync, { accountId, workspaceId, removeCopies }),
  stopChannelSlackDmSync: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.stopChannelSlackDmSync, { accountId, workspaceId, channelId }),
  resumeChannelSlackDmSync: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.resumeChannelSlackDmSync, { accountId, workspaceId, channelId }),
  setSlackSharedChannels: (accountId, workspaceId, enabled) =>
    ipcRenderer.invoke(IpcChannel.setSlackSharedChannels, { accountId, workspaceId, enabled }),
  refreshSlackPeople: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.refreshSlackPeople, { accountId, workspaceId }),
  searchSlackPeople: (accountId, workspaceId, query, show) =>
    ipcRenderer.invoke(IpcChannel.searchSlackPeople, { accountId, workspaceId, query, show }),
  moreSlackPeople: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.moreSlackPeople, { accountId, workspaceId }),
  reportSlackPeopleShown: (accountId, workspaceId, shown) =>
    ipcRenderer.invoke(IpcChannel.reportSlackPeopleShown, { accountId, workspaceId, shown }),
  matchSlackPerson: (accountId, workspaceId, personId, choice) =>
    ipcRenderer.invoke(IpcChannel.matchSlackPerson, { accountId, workspaceId, personId, choice }),
  searchSlackChannels: (accountId, workspaceId, query) =>
    ipcRenderer.invoke(IpcChannel.searchSlackChannels, { accountId, workspaceId, query }),
  moreSlackChannels: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.moreSlackChannels, { accountId, workspaceId }),
  reportSlackChannelsShown: (accountId, workspaceId, shown) =>
    ipcRenderer.invoke(IpcChannel.reportSlackChannelsShown, { accountId, workspaceId, shown }),
  linkSlackChannel: (accountId, workspaceId, slackChannelId, target) =>
    ipcRenderer.invoke(IpcChannel.linkSlackChannel, {
      accountId,
      workspaceId,
      slackChannelId,
      target,
    }),
  addSlackBot: (accountId, workspaceId, slackChannelId, linkId) =>
    ipcRenderer.invoke(IpcChannel.addSlackBot, {
      accountId,
      workspaceId,
      slackChannelId,
      linkId,
    }),
  unlinkSlackChannel: (accountId, workspaceId, slackChannelId, linkId) =>
    ipcRenderer.invoke(IpcChannel.unlinkSlackChannel, {
      accountId,
      workspaceId,
      slackChannelId,
      linkId,
    }),
  loadSlackAutoSync: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.loadSlackAutoSync, { accountId, workspaceId }),
  reportSlackAutoSyncShown: (accountId, workspaceId, shown) =>
    ipcRenderer.invoke(IpcChannel.reportSlackAutoSyncShown, { accountId, workspaceId, shown }),
  setSlackAutoSync: (accountId, workspaceId, on) =>
    ipcRenderer.invoke(IpcChannel.setSlackAutoSync, { accountId, workspaceId, on }),
  decideSlackAutoSync: (accountId, workspaceId, slackChannelId, action) =>
    ipcRenderer.invoke(IpcChannel.decideSlackAutoSync, {
      accountId,
      workspaceId,
      slackChannelId,
      action,
    }),
  slackLinkChoices: (accountId, workspaceId, slackChannelId) =>
    ipcRenderer.invoke(IpcChannel.slackLinkChoices, { accountId, workspaceId, slackChannelId }),
  onSlackChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: SlackViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.slackChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.slackChanged, handler);
    };
  },
  getJoin: () => ipcRenderer.invoke(IpcChannel.getJoin),
  pasteInviteCode: (text) => ipcRenderer.invoke(IpcChannel.pasteInviteCode, text),
  retryInvite: () => ipcRenderer.invoke(IpcChannel.retryInvite),
  joinWorkspace: (accountId) => ipcRenderer.invoke(IpcChannel.joinWorkspace, accountId),
  dismissInvite: () => ipcRenderer.invoke(IpcChannel.dismissInvite),
  onJoinChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: JoinViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.joinChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.joinChanged, handler);
    };
  },
  getChannels: () => ipcRenderer.invoke(IpcChannel.getChannels),
  refreshChannels: () => ipcRenderer.invoke(IpcChannel.refreshChannels),
  selectChannel: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.selectChannel, { accountId, workspaceId, channelId }),
  viewChannel: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.viewChannel, { accountId, workspaceId, channelId }),
  createChannel: (accountId, workspaceId, name, visibility, description) =>
    ipcRenderer.invoke(IpcChannel.createChannel, {
      accountId,
      workspaceId,
      name,
      visibility,
      ...(description === undefined || description === null ? {} : { description }),
    }),
  createSharedChannel: (accountId, workspaceId, name, visibility, recipientEmail) =>
    ipcRenderer.invoke(IpcChannel.createSharedChannel, {
      accountId,
      workspaceId,
      name,
      visibility,
      recipientEmail,
    }),
  renameChannel: (accountId, workspaceId, channelId, name) =>
    ipcRenderer.invoke(IpcChannel.renameChannel, { accountId, workspaceId, channelId, name }),
  updateChannelDescription: (accountId, workspaceId, channelId, description) =>
    ipcRenderer.invoke(IpcChannel.setChannelDescription, {
      accountId,
      workspaceId,
      channelId,
      description,
    }),
  setChannelArchived: (accountId, workspaceId, channelId, archived) =>
    ipcRenderer.invoke(IpcChannel.setChannelArchived, {
      accountId,
      workspaceId,
      channelId,
      archived,
    }),
  browseChannels: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.browseChannels, { accountId, workspaceId }),
  joinChannel: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.joinChannel, { accountId, workspaceId, channelId }),
  leaveChannel: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.leaveChannel, { accountId, workspaceId, channelId }),
  loadChannelPeople: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.loadChannelPeople, { accountId, workspaceId, channelId }),
  loadChannelPeopleQuietly: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.loadChannelPeopleQuietly, { accountId, workspaceId, channelId }),
  searchChannelSlackPeople: (accountId, workspaceId, channelId, query) =>
    ipcRenderer.invoke(IpcChannel.searchChannelSlackPeople, {
      accountId,
      workspaceId,
      channelId,
      query,
    }),
  addToChannel: (accountId, workspaceId, channelId, userId) =>
    ipcRenderer.invoke(IpcChannel.addToChannel, { accountId, workspaceId, channelId, userId }),
  removeFromChannel: (accountId, workspaceId, channelId, userId) =>
    ipcRenderer.invoke(IpcChannel.removeFromChannel, { accountId, workspaceId, channelId, userId }),
  startConversation: (accountId, workspaceId, userIds) =>
    ipcRenderer.invoke(IpcChannel.startConversation, { accountId, workspaceId, userIds }),
  addConversationPeople: (accountId, workspaceId, channelId, userIds, history) =>
    ipcRenderer.invoke(IpcChannel.addConversationPeople, {
      accountId,
      workspaceId,
      channelId,
      userIds,
      history,
    }),
  hideConversation: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.hideConversation, { accountId, workspaceId, channelId }),
  setChannelFavorite: (accountId, workspaceId, channelId, favorite) =>
    ipcRenderer.invoke(IpcChannel.setChannelFavorite, {
      accountId,
      workspaceId,
      channelId,
      favorite,
    }),
  loadConversationCandidates: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.loadConversationCandidates, { accountId, workspaceId }),
  onChannelsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: ChannelsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.channelsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.channelsChanged, handler);
    };
  },
  getMessages: () => ipcRenderer.invoke(IpcChannel.getMessages),
  refreshMessages: () => ipcRenderer.invoke(IpcChannel.refreshMessages),
  loadOlderMessages: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.loadOlderMessages, { accountId, workspaceId, channelId }),
  sendMessage: (accountId, workspaceId, channelId, text, reply, draftId) =>
    ipcRenderer.invoke(IpcChannel.sendMessage, {
      accountId,
      workspaceId,
      channelId,
      text,
      reply: reply ?? null,
      draftId: draftId ?? null,
    }),
  openThread: (accountId, workspaceId, channelId, parentMessageId) =>
    ipcRenderer.invoke(IpcChannel.openThread, {
      accountId,
      workspaceId,
      channelId,
      parentMessageId,
    }),
  closeThread: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.closeThread, { accountId, workspaceId, channelId }),
  revealHandled: (accountId, workspaceId, channelId, id) =>
    ipcRenderer.invoke(IpcChannel.revealHandled, { accountId, workspaceId, channelId, id }),
  loadOlderReplies: (accountId, workspaceId, channelId, parentMessageId) =>
    ipcRenderer.invoke(IpcChannel.loadOlderReplies, {
      accountId,
      workspaceId,
      channelId,
      parentMessageId,
    }),
  retryUnsentMessage: (accountId, workspaceId, channelId, clientMessageId) =>
    ipcRenderer.invoke(IpcChannel.retryUnsentMessage, {
      accountId,
      workspaceId,
      channelId,
      clientMessageId,
    }),
  retryAllUnsent: (accountId, workspaceId, channelId) =>
    ipcRenderer.invoke(IpcChannel.retryAllUnsent, { accountId, workspaceId, channelId }),
  deleteUnsentMessage: (accountId, workspaceId, channelId, clientMessageId) =>
    ipcRenderer.invoke(IpcChannel.deleteUnsentMessage, {
      accountId,
      workspaceId,
      channelId,
      clientMessageId,
    }),
  deleteGoneUnsent: (accountId, clientMessageIds) =>
    ipcRenderer.invoke(IpcChannel.deleteGoneUnsent, { accountId, clientMessageIds }),
  editMessage: (accountId, workspaceId, channelId, messageId, text) =>
    ipcRenderer.invoke(IpcChannel.editMessage, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      text,
    }),
  retryMessageEdit: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.retryMessageEdit, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  cancelMessageEdit: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.cancelMessageEdit, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  deleteMessage: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.deleteMessage, { accountId, workspaceId, channelId, messageId }),
  retryMessageDelete: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.retryMessageDelete, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  setReaction: (accountId, workspaceId, channelId, messageId, emoji, on) =>
    ipcRenderer.invoke(IpcChannel.setReaction, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      emoji,
      on,
    }),
  retryReaction: (accountId, workspaceId, channelId, messageId, emoji) =>
    ipcRenderer.invoke(IpcChannel.retryReaction, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      emoji,
    }),
  removeLinkPreviews: (accountId, workspaceId, channelId, messageId, urls) =>
    ipcRenderer.invoke(IpcChannel.removeLinkPreviews, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      urls,
    }),
  showLinkPreviews: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.showLinkPreviews, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  retryLinkPreviewChange: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.retryLinkPreviewChange, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  dismissLinkPreviewFailure: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.dismissLinkPreviewFailure, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  dismissReactionFailure: (accountId, workspaceId, channelId, messageId, emoji) =>
    ipcRenderer.invoke(IpcChannel.dismissReactionFailure, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      emoji,
    }),
  cancelMessageDelete: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.cancelMessageDelete, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  openMessageLink: (url) => ipcRenderer.invoke(IpcChannel.openMessageLink, url),
  onPlaceOpened: (listener) => {
    const handler = (_event: IpcRendererEvent, place: OpenedPlace) => listener(place);
    ipcRenderer.on(IpcChannel.placeOpened, handler);
    return () => {
      ipcRenderer.off(IpcChannel.placeOpened, handler);
    };
  },
  openInSlack: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.openInSlack, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  openSlackFile: (accountId, workspaceId, channelId, messageId, position) =>
    ipcRenderer.invoke(IpcChannel.openSlackFile, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      position,
    }),
  retrySlackSync: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.retrySlackSync, {
      accountId,
      workspaceId,
      channelId,
      messageId,
    }),
  onMessagesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: MessagesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.messagesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.messagesChanged, handler);
    };
  },
  getLive: () => ipcRenderer.invoke(IpcChannel.getLive),
  refreshLive: (reason) => ipcRenderer.invoke(IpcChannel.refreshLive, reason),
  reportLiveUse: () => ipcRenderer.invoke(IpcChannel.reportLiveUse),
  reportTyping: (accountId, workspaceId, channelId, typing, parentMessageId) =>
    ipcRenderer.invoke(IpcChannel.reportTyping, {
      accountId,
      workspaceId,
      channelId,
      typing,
      parentMessageId: parentMessageId ?? null,
    }),
  onLiveChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: LiveViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.liveChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.liveChanged, handler);
    };
  },
  getUnread: () => ipcRenderer.invoke(IpcChannel.getUnread),
  reportShownPage: (page) => ipcRenderer.invoke(IpcChannel.reportShownPage, { page }),
  getFollowedThreads: () => ipcRenderer.invoke(IpcChannel.getFollowedThreads),
  refreshFollowedThreads: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.refreshFollowedThreads, { accountId, workspaceId }),
  setThreadsUnreadsOnly: (accountId, workspaceId, unreadsOnly) =>
    ipcRenderer.invoke(IpcChannel.setThreadsUnreadsOnly, { accountId, workspaceId, unreadsOnly }),
  loadMoreFollowedThreads: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.loadMoreFollowedThreads, { accountId, workspaceId }),
  setThreadFollow: (accountId, workspaceId, channelId, parentMessageId, following) =>
    ipcRenderer.invoke(IpcChannel.setThreadFollow, {
      accountId,
      workspaceId,
      channelId,
      parentMessageId,
      following,
    }),
  openFollowedThread: (accountId, workspaceId, channelId, parentMessageId) =>
    ipcRenderer.invoke(IpcChannel.openFollowedThread, {
      accountId,
      workspaceId,
      channelId,
      parentMessageId,
    }),
  revealThreadParent: (accountId, workspaceId, channelId, parentMessageId) =>
    ipcRenderer.invoke(IpcChannel.revealThreadParent, {
      accountId,
      workspaceId,
      channelId,
      parentMessageId,
    }),
  onFollowedThreadsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: FollowedThreadsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.followedThreadsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.followedThreadsChanged, handler);
    };
  },
  inbox: () => ipcRenderer.invoke(IpcChannel.getInbox),
  refreshInbox: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.refreshInbox, { accountId, workspaceId }),
  setInboxFilter: (accountId, workspaceId, filter) =>
    ipcRenderer.invoke(IpcChannel.setInboxFilter, { accountId, workspaceId, filter }),
  setInboxUnreadsOnly: (accountId, workspaceId, unreadsOnly) =>
    ipcRenderer.invoke(IpcChannel.setInboxUnreadsOnly, { accountId, workspaceId, unreadsOnly }),
  loadMoreInbox: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.loadMoreInbox, { accountId, workspaceId }),
  markInboxItemRead: (accountId, workspaceId, request) =>
    ipcRenderer.invoke(IpcChannel.markInboxItemRead, { accountId, workspaceId, request }),
  markAllInboxRead: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.markAllInboxRead, { accountId, workspaceId }),
  openInboxItem: (accountId, workspaceId, target) =>
    ipcRenderer.invoke(IpcChannel.openInboxItem, { accountId, workspaceId, target }),
  onInboxChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: InboxViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.inboxChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.inboxChanged, handler);
    };
  },
  searchWorkspace: (accountId, workspaceId, options) =>
    ipcRenderer.invoke(IpcChannel.searchWorkspace, { accountId, workspaceId, options }),
  openSearchResult: (accountId, workspaceId, target) =>
    ipcRenderer.invoke(IpcChannel.openSearchResult, { accountId, workspaceId, target }),
  stopOpeningSearchResult: () => ipcRenderer.invoke(IpcChannel.stopOpeningSearchResult),
  listChannelPins: (accountId, workspaceId, channelId, cursor) =>
    ipcRenderer.invoke(IpcChannel.listChannelPins, {
      accountId,
      workspaceId,
      channelId,
      ...(cursor === undefined ? {} : { cursor }),
    }),
  pinMessage: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.pinMessage, { accountId, workspaceId, channelId, messageId }),
  unpinMessage: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.unpinMessage, { accountId, workspaceId, channelId, messageId }),
  listConnectedAgents: (accountId) =>
    ipcRenderer.invoke(IpcChannel.listConnectedAgents, { accountId }),
  readConnectedAgent: (accountId, agentId) =>
    ipcRenderer.invoke(IpcChannel.readConnectedAgent, { accountId, agentId }),
  setConnectedAgentAccess: (accountId, agentId, access) =>
    ipcRenderer.invoke(IpcChannel.setConnectedAgentAccess, { accountId, agentId, access }),
  setConnectedAgentWorkspaces: (accountId, agentId, choice) =>
    ipcRenderer.invoke(IpcChannel.setConnectedAgentWorkspaces, { accountId, agentId, choice }),
  setConnectedAgentDm: (accountId, agentId, workspaceId, conversationId, isOpen) =>
    ipcRenderer.invoke(IpcChannel.setConnectedAgentDm, {
      accountId,
      agentId,
      workspaceId,
      conversationId,
      isOpen,
    }),
  disconnectConnectedAgent: (accountId, agentId) =>
    ipcRenderer.invoke(IpcChannel.disconnectConnectedAgent, { accountId, agentId }),
  readWorkspaceConnectedAgents: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.readWorkspaceConnectedAgents, { accountId, workspaceId }),
  setWorkspaceConnectedAgents: (accountId, workspaceId, change) =>
    ipcRenderer.invoke(IpcChannel.setWorkspaceConnectedAgents, { accountId, workspaceId, change }),
  getConnections: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.getConnections, { accountId, workspaceId }),
  getConnectionSuggestions: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.getConnectionSuggestions, { accountId, workspaceId }),
  startConnecting: (accountId, workspaceId, attemptId, target) =>
    ipcRenderer.invoke(IpcChannel.startConnecting, { accountId, workspaceId, attemptId, target }),
  openConnectingPage: (accountId, workspaceId, attemptId) =>
    ipcRenderer.invoke(IpcChannel.openConnectingPage, { accountId, workspaceId, attemptId }),
  cancelConnecting: (accountId, workspaceId, attemptId) =>
    ipcRenderer.invoke(IpcChannel.cancelConnecting, { accountId, workspaceId, attemptId }),
  addLinkedApp: (accountId, workspaceId, attemptId, choice) =>
    ipcRenderer.invoke(IpcChannel.addLinkedApp, { accountId, workspaceId, attemptId, choice }),
  setConnectionRule: (accountId, workspaceId, connectionId, change) =>
    ipcRenderer.invoke(IpcChannel.setConnectionRule, {
      accountId,
      workspaceId,
      connectionId,
      change,
    }),
  readConnection: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.readConnection, { accountId, workspaceId, connectionId }),
  setConnectionWorkspaces: (accountId, workspaceId, connectionId, workspaceIds) =>
    ipcRenderer.invoke(IpcChannel.setConnectionWorkspaces, {
      accountId,
      workspaceId,
      connectionId,
      workspaceIds,
    }),
  setConnectionOnInNewThreads: (accountId, workspaceId, connectionId, isOn) =>
    ipcRenderer.invoke(IpcChannel.setConnectionOnInNewThreads, {
      accountId,
      workspaceId,
      connectionId,
      isOn,
    }),
  setConnectionStillAsks: (accountId, workspaceId, connectionId, isOn) =>
    ipcRenderer.invoke(IpcChannel.setConnectionStillAsks, {
      accountId,
      workspaceId,
      connectionId,
      isOn,
    }),
  tryConnectionAgain: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.tryConnectionAgain, { accountId, workspaceId, connectionId }),
  disconnectConnection: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.disconnectConnection, { accountId, workspaceId, connectionId }),
  readConnectionActivity: (accountId, workspaceId, connectionId, before) =>
    ipcRenderer.invoke(IpcChannel.readConnectionActivity, {
      accountId,
      workspaceId,
      connectionId,
      before,
    }),
  clearConnectionActivity: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.clearConnectionActivity, {
      accountId,
      workspaceId,
      connectionId,
    }),
  getConnectionProjects: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.getConnectionProjects, { accountId, workspaceId }),
  setConnectionProjects: (accountId, workspaceId, connectionId, projectIds) =>
    ipcRenderer.invoke(IpcChannel.setConnectionProjects, {
      accountId,
      workspaceId,
      connectionId,
      projectIds,
    }),
  chooseLocalFolder: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.chooseLocalFolder, { accountId, workspaceId }),
  findLocalValues: (accountId, workspaceId, connectionId, names) =>
    ipcRenderer.invoke(IpcChannel.findLocalValues, { accountId, workspaceId, connectionId, names }),
  reviewLocalServer: (accountId, workspaceId, toReview) =>
    ipcRenderer.invoke(IpcChannel.reviewLocalServer, { accountId, workspaceId, toReview }),
  trustLocalServer: (accountId, workspaceId, reviewId, values) =>
    ipcRenderer.invoke(IpcChannel.trustLocalServer, { accountId, workspaceId, reviewId, values }),
  readLocalServer: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.readLocalServer, { accountId, workspaceId, connectionId }),
  stopLocalServerStart: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.stopLocalServerStart, { accountId, workspaceId, connectionId }),
  showLocalScript: (accountId, workspaceId, connectionId) =>
    ipcRenderer.invoke(IpcChannel.showLocalScript, { accountId, workspaceId, connectionId }),
  reviewAgentSetups: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.reviewAgentSetups, { accountId, workspaceId }),
  bringInFromAgents: (accountId, workspaceId, candidateIds) =>
    ipcRenderer.invoke(IpcChannel.bringInFromAgents, { accountId, workspaceId, candidateIds }),
  findOwnCopies: (accountId, workspaceId, place) =>
    ipcRenderer.invoke(IpcChannel.findOwnCopies, { accountId, workspaceId, place }),
  showAgentSetup: (accountId, workspaceId, file) =>
    ipcRenderer.invoke(IpcChannel.showAgentSetup, { accountId, workspaceId, file }),
  onConnectionsNotice: (listener) => {
    const handler = (_event: IpcRendererEvent, notice: ConnectionsNotice) => listener(notice);
    ipcRenderer.on(connectionsNoticeChannel, handler);
    return () => {
      ipcRenderer.off(connectionsNoticeChannel, handler);
    };
  },
  onPinsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, change: PinsChange) => listener(change);
    ipcRenderer.on(IpcChannel.pinsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.pinsChanged, handler);
    };
  },
  getDrafts: () => ipcRenderer.invoke(IpcChannel.getDrafts),
  keepDraft: (request) => ipcRenderer.invoke(IpcChannel.keepDraft, request),
  deleteDraft: (draft) => ipcRenderer.invoke(IpcChannel.deleteDraft, draft),
  openDraft: (box) => ipcRenderer.invoke(IpcChannel.openDraft, box),
  onDraftsChanged: (listener) => {
    const handler = (_event: unknown, change: Parameters<typeof listener>[0]) => listener(change);
    ipcRenderer.on(IpcChannel.draftsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.draftsChanged, handler);
    };
  },
  savedItems: () => ipcRenderer.invoke(IpcChannel.getSavedItems),
  refreshSavedItems: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.refreshSavedItems, { accountId, workspaceId }),
  setSavedItemsStatus: (accountId, workspaceId, status) =>
    ipcRenderer.invoke(IpcChannel.setSavedItemsStatus, { accountId, workspaceId, status }),
  setSavedItemsRemindersOnly: (accountId, workspaceId, remindersOnly) =>
    ipcRenderer.invoke(IpcChannel.setSavedItemsRemindersOnly, {
      accountId,
      workspaceId,
      remindersOnly,
    }),
  loadMoreSavedItems: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.loadMoreSavedItems, { accountId, workspaceId }),
  saveMessage: (accountId, workspaceId, channelId, messageId, remindAt) =>
    ipcRenderer.invoke(IpcChannel.saveMessage, {
      accountId,
      workspaceId,
      channelId,
      messageId,
      ...(remindAt === undefined ? {} : { remindAt }),
    }),
  unsaveMessage: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.unsaveMessage, { accountId, workspaceId, channelId, messageId }),
  updateSavedItem: (accountId, workspaceId, savedItemId, update) =>
    ipcRenderer.invoke(IpcChannel.updateSavedItem, {
      accountId,
      workspaceId,
      savedItemId,
      update,
    }),
  findSavedItem: (accountId, workspaceId, savedItemId) =>
    ipcRenderer.invoke(IpcChannel.findSavedItem, { accountId, workspaceId, savedItemId }),
  deleteSavedItem: (accountId, workspaceId, savedItemId) =>
    ipcRenderer.invoke(IpcChannel.deleteSavedItem, { accountId, workspaceId, savedItemId }),
  openSavedItem: (accountId, workspaceId, target) =>
    ipcRenderer.invoke(IpcChannel.openSavedItem, { accountId, workspaceId, target }),
  onSavedItemsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: SavedItemsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.savedItemsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.savedItemsChanged, handler);
    };
  },
  docs: () => ipcRenderer.invoke(IpcChannel.getDocs),
  refreshDocs: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.refreshDocs, { accountId, workspaceId }),
  createDoc: (accountId, workspaceId, request) =>
    ipcRenderer.invoke(IpcChannel.createDoc, { accountId, workspaceId, request }),
  renameDoc: (accountId, workspaceId, docId, title) =>
    ipcRenderer.invoke(IpcChannel.renameDoc, { accountId, workspaceId, docId, title }),
  moveDoc: (accountId, workspaceId, docId, folderId) =>
    ipcRenderer.invoke(IpcChannel.moveDoc, { accountId, workspaceId, docId, folderId }),
  setDocSpaceFolder: (accountId, workspaceId, docId, folderId, spaceId) =>
    ipcRenderer.invoke(IpcChannel.setDocSpaceFolder, {
      accountId,
      workspaceId,
      docId,
      folderId,
      spaceId,
    }),
  arrangeDoc: (accountId, workspaceId, docId, after, place) =>
    ipcRenderer.invoke(IpcChannel.arrangeDoc, { accountId, workspaceId, docId, after, place }),
  deleteDoc: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.deleteDoc, { accountId, workspaceId, docId }),
  createSpaceDoc: (accountId, workspaceId, spaceId, kind, folderId = null) =>
    ipcRenderer.invoke(IpcChannel.createSpaceDoc, {
      accountId,
      workspaceId,
      spaceId,
      folderId,
      ...(kind === undefined ? {} : { kind }),
    }),
  createDocFolder: (accountId, workspaceId, name) =>
    ipcRenderer.invoke(IpcChannel.createDocFolder, { accountId, workspaceId, name }),
  renameDocFolder: (accountId, workspaceId, folderId, name) =>
    ipcRenderer.invoke(IpcChannel.renameDocFolder, { accountId, workspaceId, folderId, name }),
  arrangeDocFolder: (accountId, workspaceId, folderId, after) =>
    ipcRenderer.invoke(IpcChannel.arrangeDocFolder, { accountId, workspaceId, folderId, after }),
  deleteDocFolder: (accountId, workspaceId, folderId) =>
    ipcRenderer.invoke(IpcChannel.deleteDocFolder, { accountId, workspaceId, folderId }),
  getDocDetails: (accountId, workspaceId, docId, options) =>
    ipcRenderer.invoke(IpcChannel.getDocDetails, {
      accountId,
      workspaceId,
      docId,
      channelMembers: options?.channelMembers === true,
    }),
  shareDoc: (accountId, workspaceId, docId, target, role) =>
    ipcRenderer.invoke(IpcChannel.shareDoc, { accountId, workspaceId, docId, target, role }),
  unshareDoc: (accountId, workspaceId, docId, target) =>
    ipcRenderer.invoke(IpcChannel.unshareDoc, { accountId, workspaceId, docId, target }),
  makeDocPrivate: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.makeDocPrivate, { accountId, workspaceId, docId }),
  moveDocToSpace: (accountId, workspaceId, docId, spaceId, folderId = null) =>
    ipcRenderer.invoke(IpcChannel.moveDocToSpace, {
      accountId,
      workspaceId,
      docId,
      spaceId,
      folderId,
    }),
  setDocPublicLink: (accountId, workspaceId, docId, enabled) =>
    ipcRenderer.invoke(IpcChannel.setDocPublicLink, { accountId, workspaceId, docId, enabled }),
  searchDocShareSlackPeople: (accountId, workspaceId, query) =>
    ipcRenderer.invoke(IpcChannel.searchDocShareSlackPeople, { accountId, workspaceId, query }),
  calculateWorkbook: (workbook) => ipcRenderer.invoke(IpcChannel.calculateWorkbook, workbook),
  exportWorkbookCopy: (request) => ipcRenderer.invoke(IpcChannel.exportWorkbookCopy, request),
  exportDeckCopy: (request) => ipcRenderer.invoke(IpcChannel.exportDeckCopy, request),
  downloadDoc: (request) => ipcRenderer.invoke(IpcChannel.downloadDoc, request),
  showDeckExport: (exportId) => ipcRenderer.invoke(IpcChannel.showDeckExport, exportId),
  readDeckPictures: (request) => ipcRenderer.invoke(IpcChannel.readDeckPictures, request),
  loadBoardCards: (request) => ipcRenderer.invoke(IpcChannel.loadBoardCards, request),
  loadBoardCardParts: (request) => ipcRenderer.invoke(IpcChannel.loadBoardCardParts, request),
  leaveBoardCards: (viewId) => ipcRenderer.invoke(IpcChannel.leaveBoardCards, { viewId }),
  readBoardLink: (workspaceId, link) =>
    ipcRenderer.invoke(IpcChannel.readBoardLink, { workspaceId, link }),
  duplicateWhiteboard: (request) => ipcRenderer.invoke(IpcChannel.duplicateWhiteboard, request),
  saveBoardPicture: (request) => ipcRenderer.invoke(IpcChannel.saveBoardPicture, request),
  openDoc: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.openDoc, { accountId, workspaceId, docId }),
  closeDoc: (sessionId) => ipcRenderer.invoke(IpcChannel.closeDoc, { sessionId }),
  // `send`, never a synchronous send: typing never waits on the main process.
  sendDocUpdate: (sessionId, update) =>
    ipcRenderer.send(IpcChannel.sendDocUpdate, { sessionId, update }),
  sendDocCursor: (sessionId, place) =>
    ipcRenderer.send(IpcChannel.sendDocCursor, { sessionId, place }),
  saveUnsentDocCopy: (accountId, workspaceId, docId, title) =>
    ipcRenderer.invoke(IpcChannel.saveUnsentDocCopy, { accountId, workspaceId, docId, title }),
  discardUnsentDocUpdates: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.discardUnsentDocUpdates, { accountId, workspaceId, docId }),
  listDocComments: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.listDocComments, { accountId, workspaceId, docId }),
  createDocComment: (accountId, workspaceId, docId, input) =>
    ipcRenderer.invoke(IpcChannel.createDocComment, { accountId, workspaceId, docId, input }),
  replyToDocComment: (accountId, workspaceId, docId, commentId, input) =>
    ipcRenderer.invoke(IpcChannel.replyToDocComment, {
      accountId,
      workspaceId,
      docId,
      commentId,
      input,
    }),
  setDocCommentResolved: (accountId, workspaceId, docId, commentId, resolved) =>
    ipcRenderer.invoke(IpcChannel.setDocCommentResolved, {
      accountId,
      workspaceId,
      docId,
      commentId,
      resolved,
    }),
  listDocAgentRuns: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.listDocAgentRuns, { accountId, workspaceId, docId }),
  getDocAgentRun: (accountId, workspaceId, docId, runId) =>
    ipcRenderer.invoke(IpcChannel.getDocAgentRun, { accountId, workspaceId, docId, runId }),
  undoDocAgentRun: (accountId, workspaceId, docId, runId) =>
    ipcRenderer.invoke(IpcChannel.undoDocAgentRun, { accountId, workspaceId, docId, runId }),
  listDocVersions: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.listDocVersions, { accountId, workspaceId, docId }),
  getDocVersion: (accountId, workspaceId, docId, versionId) =>
    ipcRenderer.invoke(IpcChannel.getDocVersion, { accountId, workspaceId, docId, versionId }),
  copyDocVersion: (accountId, workspaceId, docId, versionId) =>
    ipcRenderer.invoke(IpcChannel.copyDocVersion, { accountId, workspaceId, docId, versionId }),
  listWorkspacePublicDocLinks: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.listWorkspacePublicDocLinks, { accountId, workspaceId }),
  setWorkspacePublicDocLinks: (accountId, workspaceId, enabled) =>
    ipcRenderer.invoke(IpcChannel.setWorkspacePublicDocLinks, { accountId, workspaceId, enabled }),
  revokeWorkspacePublicDocLink: (accountId, workspaceId, docId) =>
    ipcRenderer.invoke(IpcChannel.revokeWorkspacePublicDocLink, { accountId, workspaceId, docId }),
  // An image's bytes cross as a `Uint8Array` (structured clone), never as text.
  uploadDocImage: (request) => ipcRenderer.invoke(IpcChannel.uploadDocImage, request),
  pickDocImages: (request) => ipcRenderer.invoke(IpcChannel.pickDocImages, request),
  saveDocImage: (request) => ipcRenderer.invoke(IpcChannel.saveDocImage, request),
  listDocLinkPreviews: (request) => ipcRenderer.invoke(IpcChannel.listDocLinkPreviews, request),
  resolveDocLinkPreview: (request) => ipcRenderer.invoke(IpcChannel.resolveDocLinkPreview, request),
  onBoardCardsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, event: BoardCardsChangedEvent) => listener(event);
    ipcRenderer.on(IpcChannel.boardCardsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.boardCardsChanged, handler);
    };
  },
  onDocAgentRunsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, event: DocAgentRunsChangedEvent) => listener(event);
    ipcRenderer.on(IpcChannel.docAgentRunsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.docAgentRunsChanged, handler);
    };
  },
  onDocCommentsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, event: DocCommentsChangedEvent) => listener(event);
    ipcRenderer.on(IpcChannel.docCommentsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.docCommentsChanged, handler);
    };
  },
  onDocsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: DocsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.docsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.docsChanged, handler);
    };
  },
  spaces: () => ipcRenderer.invoke(IpcChannel.getSpaces),
  refreshSpaces: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.refreshSpaces, { accountId, workspaceId }),
  openSpaceHome: (accountId, workspaceId, spaceId) =>
    ipcRenderer.invoke(IpcChannel.openSpaceHome, { accountId, workspaceId, spaceId }),
  createSpace: (accountId, workspaceId, request) =>
    ipcRenderer.invoke(IpcChannel.createSpace, { accountId, workspaceId, request }),
  updateSpace: (accountId, workspaceId, spaceId, edit) =>
    ipcRenderer.invoke(IpcChannel.updateSpace, { accountId, workspaceId, spaceId, edit }),
  deleteSpace: (accountId, workspaceId, spaceId) =>
    ipcRenderer.invoke(IpcChannel.deleteSpace, { accountId, workspaceId, spaceId }),
  setSpaceMember: (accountId, workspaceId, spaceId, userId, role) =>
    ipcRenderer.invoke(IpcChannel.setSpaceMember, {
      accountId,
      workspaceId,
      spaceId,
      userId,
      role,
    }),
  removeSpaceMember: (accountId, workspaceId, spaceId, userId) =>
    ipcRenderer.invoke(IpcChannel.removeSpaceMember, { accountId, workspaceId, spaceId, userId }),
  leaveSpace: (accountId, workspaceId, spaceId) =>
    ipcRenderer.invoke(IpcChannel.leaveSpace, { accountId, workspaceId, spaceId }),
  arrangeSpace: (accountId, workspaceId, spaceId, after) =>
    ipcRenderer.invoke(IpcChannel.arrangeSpace, { accountId, workspaceId, spaceId, after }),
  createSpaceFolder: (accountId, workspaceId, spaceId, name) =>
    ipcRenderer.invoke(IpcChannel.createSpaceFolder, { accountId, workspaceId, spaceId, name }),
  renameSpaceFolder: (accountId, workspaceId, spaceId, folderId, name) =>
    ipcRenderer.invoke(IpcChannel.renameSpaceFolder, {
      accountId,
      workspaceId,
      spaceId,
      folderId,
      name,
    }),
  deleteSpaceFolder: (accountId, workspaceId, spaceId, folderId) =>
    ipcRenderer.invoke(IpcChannel.deleteSpaceFolder, { accountId, workspaceId, spaceId, folderId }),
  arrangeSpaceFolder: (accountId, workspaceId, spaceId, folderId, after) =>
    ipcRenderer.invoke(IpcChannel.arrangeSpaceFolder, {
      accountId,
      workspaceId,
      spaceId,
      folderId,
      after,
    }),
  onSpacesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: SpacesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.spacesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.spacesChanged, handler);
    };
  },
  addedFiles: () => ipcRenderer.invoke(IpcChannel.getAddedFiles),
  addSpaceFiles: (to, files) =>
    ipcRenderer.invoke(IpcChannel.addSpaceFiles, {
      to,
      files: files
        .slice(0, addedFilesHandedOver)
        .map((file) => ({ path: webUtils.getPathForFile(file), name: file.name })),
    }),
  chooseSpaceFiles: (to) => ipcRenderer.invoke(IpcChannel.chooseSpaceFiles, { to }),
  tryAddedFilesAgain: (ids) => ipcRenderer.invoke(IpcChannel.tryAddedFilesAgain, { ids }),
  dismissAddedFiles: (ids) => ipcRenderer.invoke(IpcChannel.dismissAddedFiles, { ids }),
  onAddedFilesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: AddedFilesView) => listener(view);
    ipcRenderer.on(IpcChannel.addedFilesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.addedFilesChanged, handler);
    };
  },
  onDocSessionEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, event: DocSessionEvent) => listener(event);
    ipcRenderer.on(IpcChannel.docSessionEvent, handler);
    return () => {
      ipcRenderer.off(IpcChannel.docSessionEvent, handler);
    };
  },
  setChannelNotify: (accountId, workspaceId, channelId, setting) =>
    ipcRenderer.invoke(IpcChannel.setChannelNotify, {
      accountId,
      workspaceId,
      channelId,
      setting,
    }),
  markUnread: (accountId, workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.markUnread, { accountId, workspaceId, channelId, messageId }),
  copyMessageLink: (workspaceId, channelId, messageId) =>
    ipcRenderer.invoke(IpcChannel.copyMessageLink, { workspaceId, channelId, messageId }),
  onUnreadChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: UnreadViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.unreadChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.unreadChanged, handler);
    };
  },
  getNotificationSettings: () => ipcRenderer.invoke(IpcChannel.getNotificationSettings),
  saveNotificationSettings: (accountId, settings) =>
    ipcRenderer.invoke(IpcChannel.saveNotificationSettings, { accountId, settings }),
  reloadNotificationSettings: (accountId) =>
    ipcRenderer.invoke(IpcChannel.reloadNotificationSettings, { accountId }),
  onNotificationSettingsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: NotificationSettingsViewEncoded) =>
      listener(view);
    ipcRenderer.on(IpcChannel.notificationSettingsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.notificationSettingsChanged, handler);
    };
  },
  getUpdates: () => ipcRenderer.invoke(IpcChannel.getUpdates),
  checkForUpdates: () => ipcRenderer.invoke(IpcChannel.checkForUpdates),
  downloadUpdate: () => ipcRenderer.invoke(IpcChannel.downloadUpdate),
  setAutomaticDownloads: (on) => ipcRenderer.invoke(IpcChannel.setAutomaticDownloads, { on }),
  installUpdate: () => ipcRenderer.invoke(IpcChannel.installUpdate),
  onUpdatesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: UpdatesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.updatesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.updatesChanged, handler);
    };
  },
  getReleaseNotes: () => ipcRenderer.invoke(IpcChannel.getReleaseNotes),
  refreshReleaseNotes: () => ipcRenderer.invoke(IpcChannel.refreshReleaseNotes),
  dismissUpdatedNotice: () => ipcRenderer.invoke(IpcChannel.dismissUpdatedNotice),
  onReleaseNotesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: ReleaseNotesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.releaseNotesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.releaseNotesChanged, handler);
    };
  },
  getAppearance: () => ipcRenderer.invoke(IpcChannel.getAppearance),
  setTheme: (theme) => ipcRenderer.invoke(IpcChannel.setTheme, { theme }),
  setFont: (font) => ipcRenderer.invoke(IpcChannel.setFont, { font }),
  // Read once, here, like the title bar.
  font: fontFromArguments(process.argv),
  onAppearanceChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: AppearanceViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.appearanceChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.appearanceChanged, handler);
    };
  },
  getMacOptions: () => ipcRenderer.invoke(IpcChannel.getMacOptions),
  setOpenAtLogin: (open) => ipcRenderer.invoke(IpcChannel.setOpenAtLogin, { open }),
  setKeepRunning: (on) => ipcRenderer.invoke(IpcChannel.setKeepRunning, { on }),
  setMissionControlScene: (on) => ipcRenderer.invoke(IpcChannel.setMissionControlScene, { on }),
  onMacOptionsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: MacOptionsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.macOptionsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.macOptionsChanged, handler);
    };
  },
  getTelemetry: () => ipcRenderer.invoke(IpcChannel.getTelemetry),
  setTelemetryEnabled: (on) => ipcRenderer.invoke(IpcChannel.setTelemetryEnabled, { on }),
  setSessionReplayEnabled: (on) => ipcRenderer.invoke(IpcChannel.setSessionReplayEnabled, { on }),
  retryTelemetrySave: () => ipcRenderer.invoke(IpcChannel.retryTelemetrySave),
  onTelemetryChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: TelemetryViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.telemetryChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.telemetryChanged, handler);
    };
  },
  getCustomEmoji: () => ipcRenderer.invoke(IpcChannel.getCustomEmoji),
  refreshCustomEmoji: () => ipcRenderer.invoke(IpcChannel.refreshCustomEmoji),
  showCustomEmojiSettings: (shown) =>
    ipcRenderer.invoke(IpcChannel.showCustomEmojiSettings, { shown }),
  addCustomEmoji: (accountId, workspaceId, name, file) =>
    // The same hand-over as an attachment's: its path, or a pasted image's bytes.
    handedFilesOf([file], (chosen) => webUtils.getPathForFile(chosen), customEmojiMaxBytes).then(
      ([image]) =>
        ipcRenderer.invoke(IpcChannel.addCustomEmoji, { accountId, workspaceId, name, image }),
    ),
  removeCustomEmoji: (accountId, workspaceId, emojiId) =>
    ipcRenderer.invoke(IpcChannel.removeCustomEmoji, { accountId, workspaceId, emojiId }),
  importSlackEmoji: (accountId, workspaceId) =>
    ipcRenderer.invoke(IpcChannel.importSlackEmoji, { accountId, workspaceId }),
  dismissCustomEmojiFailure: (which) =>
    ipcRenderer.invoke(IpcChannel.dismissCustomEmojiFailure, { which }),
  onCustomEmojiChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: CustomEmojiViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.customEmojiChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.customEmojiChanged, handler);
    };
  },
  setWorkspaceMessageRetention: (accountId, workspaceId, keep) =>
    ipcRenderer.invoke(IpcChannel.setWorkspaceMessageRetention, { accountId, workspaceId, keep }),
  setChannelMessageRetention: (accountId, workspaceId, channelId, keep) =>
    ipcRenderer.invoke(IpcChannel.setChannelMessageRetention, {
      accountId,
      workspaceId,
      channelId,
      keep,
    }),
  estimateMessageRetention: (accountId, workspaceId, channelId, keep) =>
    ipcRenderer.invoke(IpcChannel.estimateMessageRetention, {
      accountId,
      workspaceId,
      channelId,
      keep,
    }),
  getWorkspaceStorage: () => ipcRenderer.invoke(IpcChannel.getWorkspaceStorage),
  refreshWorkspaceStorage: () => ipcRenderer.invoke(IpcChannel.refreshWorkspaceStorage),
  showWorkspaceStorage: (shown) => ipcRenderer.invoke(IpcChannel.showWorkspaceStorage, { shown }),
  contactZekeAboutStorage: () => ipcRenderer.invoke(IpcChannel.contactZekeAboutStorage),
  onWorkspaceStorageChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: WorkspaceStorageViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.workspaceStorageChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.workspaceStorageChanged, handler);
    };
  },
  getComposerChoices: () => ipcRenderer.invoke(IpcChannel.getComposerChoices),
  setFormattingShown: (shown) => ipcRenderer.invoke(IpcChannel.setFormattingShown, { shown }),
  rememberEmoji: (emoji) => ipcRenderer.invoke(IpcChannel.rememberEmoji, { emoji }),
  onComposerChoicesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: ComposerChoicesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.composerChoicesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.composerChoicesChanged, handler);
    };
  },
  getAttachments: () => ipcRenderer.invoke(IpcChannel.getAttachments),
  chooseFiles: (draft) => ipcRenderer.invoke(IpcChannel.chooseFiles, { draft }),
  addDroppedFiles: (draft, files) =>
    handedFilesOf(files.slice(0, handedFilesMaxCount), (file) =>
      webUtils.getPathForFile(file),
    ).then((handed) => ipcRenderer.invoke(IpcChannel.addFiles, { draft, files: handed })),
  fileHasPath: (file) => webUtils.getPathForFile(file) !== "",
  setAttachmentPreview: (draft, attachmentId, preview, width, height, durationMillis, pages) =>
    ipcRenderer.invoke(IpcChannel.setAttachmentPreview, {
      draft,
      attachmentId,
      preview: preview === null ? null : new Uint8Array(preview),
      width,
      height,
      durationMillis: durationMillis ?? null,
      pages: pages ?? null,
    }),
  readAttachmentImage: (draft, attachmentId) =>
    ipcRenderer.invoke(IpcChannel.readAttachmentImage, { draft, attachmentId }),
  removeAttachment: (draft, attachmentId) =>
    ipcRenderer.invoke(IpcChannel.removeAttachment, { draft, attachmentId }),
  retryAttachment: (draft, attachmentId) =>
    ipcRenderer.invoke(IpcChannel.retryAttachment, { draft, attachmentId }),
  dismissAttachmentNotice: (draft) =>
    ipcRenderer.invoke(IpcChannel.dismissAttachmentNotice, { draft }),
  clearAttachmentsSendEnded: (draft, clientMessageId) =>
    ipcRenderer.invoke(IpcChannel.clearAttachmentsSendEnded, { draft, clientMessageId }),
  sendWithAttachments: (draft, text, attachmentIds, alsoInChannel, draftId) =>
    ipcRenderer.invoke(IpcChannel.sendWithAttachments, {
      draft,
      text,
      attachmentIds,
      alsoInChannel,
      draftId,
    }),
  onAttachmentsChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: AttachmentsViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.attachmentsChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.attachmentsChanged, handler);
    };
  },
  getMessageFiles: () => ipcRenderer.invoke(IpcChannel.getMessageFiles),
  downloadMessageFile: (place) => ipcRenderer.invoke(IpcChannel.downloadMessageFile, { place }),
  showDownloadedFile: (accountId, fileId) =>
    ipcRenderer.invoke(IpcChannel.showDownloadedFile, { accountId, fileId }),
  retryMessageFile: (accountId, fileId) =>
    ipcRenderer.invoke(IpcChannel.retryMessageFile, { accountId, fileId }),
  mediaPlayFailed: (accountId, fileId) =>
    ipcRenderer.invoke(IpcChannel.mediaPlayFailed, { accountId, fileId }),
  readMessagePdf: (place) => ipcRenderer.invoke(IpcChannel.readMessagePdf, { place }),
  pdfOpenFailed: (accountId, fileId, reason) =>
    ipcRenderer.invoke(IpcChannel.pdfOpenFailed, { accountId, fileId, reason }),
  downloadSlackFile: (place) => ipcRenderer.invoke(IpcChannel.downloadSlackFile, { place }),
  showDownloadedSlackFile: (accountId, messageId, position) =>
    ipcRenderer.invoke(IpcChannel.showDownloadedSlackFile, { accountId, messageId, position }),
  onMessageFilesChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, view: MessageFilesViewEncoded) => listener(view);
    ipcRenderer.on(IpcChannel.messageFilesChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.messageFilesChanged, handler);
    };
  },
  // Read once, here: the main process adds it to a sandboxed preload's
  // `process.argv` through `webPreferences.additionalArguments`.
  titleBar: titleBarFromArguments(process.argv),
  // Read once, here, like the title bar.
  sidebarWidth: sidebarWidthFromArguments(process.argv),
  setSidebarWidth: (width) => ipcRenderer.invoke(IpcChannel.setSidebarWidth, { width }),
  isFullScreen: () => ipcRenderer.invoke(IpcChannel.getFullScreen),
  getZoom: () => ipcRenderer.invoke(IpcChannel.getZoom),
  changeZoom: (step) => ipcRenderer.invoke(IpcChannel.changeZoom, step),
  copyImageAt: (x, y) => ipcRenderer.invoke(IpcChannel.copyImageAt, { x, y }),
  onFullScreenChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, fullScreen: boolean) => listener(fullScreen);
    ipcRenderer.on(IpcChannel.fullScreenChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.fullScreenChanged, handler);
    };
  },
  onMissionControlChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, open: boolean) => listener(open);
    ipcRenderer.on(IpcChannel.missionControlChanged, handler);
    return () => {
      ipcRenderer.off(IpcChannel.missionControlChanged, handler);
    };
  },
  onOpenSettings: (listener) => {
    const handler = (_event: IpcRendererEvent, section: unknown) => listener(section);
    ipcRenderer.on(IpcChannel.openSettings, handler);
    return () => {
      ipcRenderer.off(IpcChannel.openSettings, handler);
    };
  },
  takeEditCommands: (commands) => ipcRenderer.send(IpcChannel.takeEditCommands, commands),
  onEditCommand: (listener) => {
    const handler = (_event: IpcRendererEvent, command: EditCommand) => listener(command);
    ipcRenderer.on(IpcChannel.editCommand, handler);
    return () => {
      ipcRenderer.off(IpcChannel.editCommand, handler);
    };
  },
  ...createStudioPreloadApi(ipcRenderer, (file) => webUtils.getPathForFile(file)),
  ...createStudioSavesPreloadApi(ipcRenderer),
  ...createStudioPublishPreloadApi(ipcRenderer),
  ...createStudioPrivateCopyPreloadApi(ipcRenderer),
  ...createStudioMachineLoadPreloadApi(ipcRenderer),
  ...createSlidesPresenterPreloadApi(ipcRenderer),
};

contextBridge.exposeInMainWorld("zeke", api);
