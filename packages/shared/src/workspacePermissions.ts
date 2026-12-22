import type { ChannelKind, ChannelVisibility } from "./Channels.ts";
import type { GrantableRole } from "./WorkspaceMembers.ts";
import type { WorkspaceRole } from "./Workspaces.ts";

/**
 * Who may do what in a workspace: the one table of permissions. `@zeke/db`
 * asks these functions in every operation on members, invites, channels and
 * messages (a write inside its transaction), so the server's answer is the
 * rule; the desktop window asks the same functions only to decide which
 * buttons to show.
 *
 * This file imports nothing at runtime (the imports above are types and are
 * erased), so the window can use it without bundling Effect.
 *
 * The rules, in plain words:
 *
 * - Every workspace has exactly one owner. Nobody can change or remove the
 *   owner through member role changes, and no invite makes an owner. The
 *   current owner may transfer ownership to another active non-guest member
 *   (the previous owner becomes an admin).
 * - The owner and admins run the workspace: they invite members and guests,
 *   see and revoke invite links, move people between member and guest,
 *   remove members and guests, set or clear a guest's end date, and delete
 *   the workspace.
 * - Only the owner makes, changes or removes admins, and only the owner can
 *   create an admin invite link.
 * - Members and guests run nothing. Everyone can see the members list.
 * - Only the owner and admins connect the workspace to Slack or
 *   disconnect it; everyone sees whether it is connected. Anyone, guests
 *   included, connects their own Slack account once the workspace is
 *   connected. Everyone but guests sees the people Zeke read from Slack;
 *   only the owner and admins match them to members by hand.
 * - Anyone but the owner can leave. Nobody changes their own role or removes
 *   themselves through the member routes; leaving is its own action.
 *
 * Channels:
 *
 * - Every workspace has a "general" channel that every owner, admin and
 *   member is in. Nobody leaves it, renames it or is removed from it, except
 *   that a guest added to it can be removed.
 * - Owners, admins and members create channels, browse the public ones and
 *   join them. A private channel is seen only by the people in it, owners
 *   and admins included.
 * - Guests see only the channels they were added to, create none, browse
 *   none, join none themselves, and add nobody. Only an owner or admin who
 *   is in a channel adds a guest to it.
 * - Anyone in a channel but a guest can add people to it. Anyone can leave a
 *   channel but "general".
 * - Whoever created a channel, and owners and admins who are in it, rename
 *   it, edit its description, archive it and remove people from it.
 *   "general" is never archived; its description is the one thing about it
 *   owners and admins change.
 * - An archived channel is read-only: nobody posts, reacts or edits in it,
 *   renames it, edits its description, joins it or adds people to it. Its
 *   people keep reading it, and whoever could archive it unarchives it, as
 *   does an owner or admin who sees it (a public one) without being in it.
 *
 * Messages:
 *
 * - Whoever is in a channel reads and posts in it, guests included.
 * - An owner, admin or member who sees a public channel without being in it
 *   reads it, and joins it to post.
 * - Only its author edits a message. Its author deletes it; in a channel,
 *   owners and admins delete anyone's, but never in a conversation.
 *
 * Conversations (direct messages: a channel of the kind `conversation`,
 * with a fixed set of people and no name):
 *
 * - A conversation holds one to nine people, all active members of the
 *   workspace. Every guest in it must share at least one channel (never a
 *   conversation) with every other person in it, whoever starts it.
 * - Each person has one conversation with only themselves, their notes,
 *   which always exists and cannot be hidden or added to.
 * - Anyone in a conversation, guests included, may add people to it, which
 *   makes a new conversation for the larger set; the larger set must pass
 *   the rule above. Anyone in it may hide it from their own list.
 * - Whoever is in a conversation posts in it, except in a one-to-one whose
 *   other person is no longer an active member of the workspace.
 * - Nobody renames, joins, leaves, or adds or removes people from a
 *   conversation through the channel actions.
 *
 * Docs (who has one is at the top of `packages/db/src/docs.ts`):
 *
 * - A Private doc is its owner's alone; owners and admins delete a Shared
 *   doc of someone else's without being able to open it.
 * - An owner or admin shares their doc with any active member. Otherwise,
 *   when the doc's owner or the person is a guest, the two must share at
 *   least one named channel, as in a conversation.
 */

/**
 * The roles an invite link or a role change can give: every role but
 * `owner`. The `GrantableRole` Schema in `WorkspaceMembers.ts` and the
 * `workspace_invites.role` column in `packages/db/src/schema.ts` are built
 * from this list; that table's CHECK constraint spells it out again in SQL.
 * Change the two together.
 */
export const grantableRoles = ["admin", "member", "guest"] as const;

/** A person in a workspace, as the permission checks need them. */
export interface PersonInWorkspace {
  readonly userId: string;
  readonly role: WorkspaceRole;
}

const runsWorkspace = (role: WorkspaceRole) => role === "owner" || role === "admin";

/**
 * Deleting a Shared doc someone else owns, without being on its access
 * list. A Private doc stays its owner's alone: nobody else can delete it,
 * or learn it exists (`findDocAccess` in `packages/db/src/docs.ts`).
 */
export const canDeleteOthersSharedDoc = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * A doc's owner giving a role on it to one other active member, as the
 * guest rule for conversations ({@link canConverse}) has it: an owner or
 * admin shares with anyone; otherwise, when either of the two is a guest,
 * they must be in at least one same named channel (`shareAChannel`), so a
 * guest never reaches someone through a doc they could not reach in a
 * channel.
 */
export const canShareDocWithPerson = (input: {
  readonly actorRole: WorkspaceRole;
  readonly targetRole: WorkspaceRole;
  readonly shareAChannel: boolean;
}) =>
  runsWorkspace(input.actorRole) ||
  (input.actorRole !== "guest" && input.targetRole !== "guest") ||
  input.shareAChannel;

/** Renaming the workspace is the owner's alone. */
export const canRenameWorkspace = (role: WorkspaceRole) => role === "owner";

/**
 * Adding, replacing or removing the workspace's picture: the owner and
 * admins. Everyone in it sees the picture.
 */
export const canChangeWorkspaceIcon = (role: WorkspaceRole) => runsWorkspace(role);

/** Deleting the workspace permanently: the owner and admins. */
export const canDeleteWorkspace = (role: WorkspaceRole) => runsWorkspace(role);

/** Everyone in the workspace, guests included, can see who is in it. */
export const canSeeMembers = (_role: WorkspaceRole) => true;

/**
 * Whether this role manages people at all: changing roles, removing people
 * and setting end dates. A `true` here still depends on who the target is;
 * see {@link canChangeMemberRole} and the functions below it.
 */
export const canManageMembers = (role: WorkspaceRole) => runsWorkspace(role);

/** Seeing the live invite links and revoking any of them. */
export const canManageInvites = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Connecting the workspace to a Slack workspace and disconnecting it: the
 * owner and admins. Everyone in the workspace sees whether it is
 * connected.
 */
export const canManageSlack = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Seeing the people Zeke read from the connected Slack workspace, and who
 * each is in Zeke: everyone but guests. A guest sees only the people of
 * the channels they were invited to, never the whole directory.
 */
export const canSeeSlackPeople = (role: WorkspaceRole) => role !== "guest";

/**
 * Matching a Slack person to a member by hand, or undoing a match: the
 * owner and admins, who also refresh the people from Slack.
 */
export const canMatchSlackPeople = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Creating an invite link that gives `inviteRole`. Admin links are the
 * owner's alone; member and guest links are for the owner and admins. No
 * link gives `owner`: the type leaves it out, and so do the request Schema
 * and the database's CHECK constraint.
 */
export const canCreateInvite = (role: WorkspaceRole, inviteRole: GrantableRole) =>
  inviteRole === "admin" ? role === "owner" : runsWorkspace(role);

/** Whether `role` may invite anyone at all: the Invite page and its buttons. */
export const canInvitePeople = (role: WorkspaceRole) => canCreateInvite(role, "member");

/**
 * Whether an invite giving `inviteRole` is spent by its first use. A copyable
 * member link is for passing around a team and works until it expires or is
 * revoked; a guest or admin link is for one person, and so is a member link
 * made for one Slack person from Settings › Slack › Members
 * (`forSlackPerson`) or sent to one person by email (`byEmail`).
 */
export const isSingleUseInvite = (
  inviteRole: GrantableRole,
  forSlackPerson = false,
  byEmail = false,
) => inviteRole !== "member" || forSlackPerson || byEmail;

/**
 * `actor` changing `target`'s role to `newRole`.
 *
 * Nobody changes their own role or the owner's, and nobody is made owner.
 * Making, changing or unmaking an admin is the owner's alone. Moving someone
 * between member and guest is for the owner and admins.
 */
export const canChangeMemberRole = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace;
  readonly newRole: WorkspaceRole;
}) => {
  const { actor, target, newRole } = input;
  if (actor.userId === target.userId) return false;
  if (target.role === "owner" || newRole === "owner") return false;
  if (target.role === "admin" || newRole === "admin") return actor.role === "owner";
  return runsWorkspace(actor.role);
};

/**
 * `actor` removing `target` from the workspace. Nobody removes the owner or
 * themselves; only the owner removes an admin; the owner and admins remove
 * members and guests.
 */
export const canRemoveMember = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace;
}) => {
  const { actor, target } = input;
  if (actor.userId === target.userId) return false;
  if (target.role === "owner") return false;
  if (target.role === "admin") return actor.role === "owner";
  return runsWorkspace(actor.role);
};

/**
 * `actor` setting or clearing the date `target`'s access ends. Only a guest
 * has one, and the owner and admins set it.
 */
export const canSetGuestAccessEnd = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace;
}) => {
  const { actor, target } = input;
  if (actor.userId === target.userId) return false;
  return target.role === "guest" && runsWorkspace(actor.role);
};

/** Anyone but the owner can leave; a workspace always keeps its owner. */
export const canLeaveWorkspace = (role: WorkspaceRole) => role !== "owner";

/**
 * `actor` transferring workspace ownership to `target`. Only the current owner
 * may transfer ownership, and only to another active non-guest member (an
 * admin or member). The previous owner becomes an admin in the same
 * transaction so the workspace always has exactly one owner.
 */
export const canTransferWorkspaceOwnership = (input: {
  readonly actor: PersonInWorkspace;
  readonly target: PersonInWorkspace & { readonly isActive?: boolean };
}) => {
  const { actor, target } = input;
  if (actor.role !== "owner") return false;
  if (actor.userId === target.userId) return false;
  if (target.isActive === false) return false;
  return target.role === "admin" || target.role === "member";
};

/**
 * A person acting on a channel, as the channel checks need them: their
 * workspace role, whether they are in the channel, and whether they created
 * it. The window's `Channel` view carries the last two.
 */
export interface PersonInChannel {
  readonly role: WorkspaceRole;
  readonly isInChannel: boolean;
  readonly isCreator: boolean;
}

/**
 * Whether a person with this role is always in the workspace's "general"
 * channel: every role but guest. `@zeke/db` adds them to it when they join
 * the workspace or stop being a guest; a guest is in it only if someone
 * added them.
 */
export const isAlwaysInGeneral = (role: WorkspaceRole) => role !== "guest";

/** Creating a channel: anyone but a guest. */
export const canCreateChannels = (role: WorkspaceRole) => role !== "guest";

/** Listing the workspace's public channels, to browse them: anyone but a guest. */
export const canBrowseChannels = (role: WorkspaceRole) => role !== "guest";

/**
 * Seeing a channel at all: whoever is in it, and for a public channel anyone
 * but a guest. A private channel is invisible to everyone else, owners and
 * admins included.
 */
export const canSeeChannel = (input: {
  readonly role: WorkspaceRole;
  readonly visibility: ChannelVisibility;
  readonly isInChannel: boolean;
}) => input.isInChannel || (input.visibility === "public" && input.role !== "guest");

/**
 * Joining a channel by oneself: a public channel that is not archived,
 * anyone but a guest. Nobody joins a private channel by themselves;
 * someone in it adds them. Nobody joins a conversation: its people are
 * fixed when it is made.
 */
export const canJoinChannel = (input: {
  readonly kind: ChannelKind;
  readonly role: WorkspaceRole;
  readonly visibility: ChannelVisibility;
  readonly isArchived: boolean;
}) =>
  input.kind === "channel" &&
  input.visibility === "public" &&
  input.role !== "guest" &&
  !input.isArchived;

/**
 * `actor` adding a person whose workspace role is `targetRole` to a channel,
 * public or private. The actor must be in the channel and not a guest, and
 * only an owner or admin adds a guest. Never to a conversation: adding
 * people to one makes a new conversation ({@link canAddPeopleToConversation}).
 */
export const canAddToChannel = (input: {
  readonly kind: ChannelKind;
  readonly actor: Pick<PersonInChannel, "role" | "isInChannel">;
  readonly targetRole: WorkspaceRole;
  readonly isArchived: boolean;
}) => {
  const { kind, actor, targetRole } = input;
  if (kind !== "channel" || input.isArchived) return false;
  if (!actor.isInChannel || actor.role === "guest") return false;
  return targetRole === "guest" ? runsWorkspace(actor.role) : true;
};

/**
 * Leaving a channel: anyone, but nobody leaves "general", and nobody leaves
 * a conversation (they hide it instead, {@link canHideConversation}).
 */
export const canLeaveChannel = (input: {
  readonly kind: ChannelKind;
  readonly isGeneral: boolean;
}) => input.kind === "channel" && !input.isGeneral;

/** Whether `actor` runs this channel: in it, not a guest, and its creator, an owner or an admin. */
const runsChannel = (actor: PersonInChannel) =>
  actor.isInChannel && actor.role !== "guest" && (actor.isCreator || runsWorkspace(actor.role));

/**
 * Renaming a channel: whoever runs it ({@link runsChannel}), and never
 * "general", an archived channel, or a conversation, which has no name.
 */
export const canRenameChannel = (input: {
  readonly kind: ChannelKind;
  readonly actor: PersonInChannel;
  readonly isGeneral: boolean;
  readonly isArchived: boolean;
}) => input.kind === "channel" && !input.isGeneral && !input.isArchived && runsChannel(input.actor);

/**
 * Editing a channel's description: whoever runs it ({@link runsChannel}),
 * "general" included, never an archived channel or a conversation.
 */
export const canEditChannelDescription = (input: {
  readonly kind: ChannelKind;
  readonly actor: PersonInChannel;
  readonly isArchived: boolean;
}) => input.kind === "channel" && !input.isArchived && runsChannel(input.actor);

/**
 * Archiving a channel: whoever runs it ({@link runsChannel}), never
 * "general", a channel already archived, a conversation (hidden instead),
 * or a channel synced with Slack, whose messages would keep arriving (its
 * sync stops first). Its people stay in it and keep reading it.
 */
export const canArchiveChannel = (input: {
  readonly kind: ChannelKind;
  readonly actor: PersonInChannel;
  readonly isGeneral: boolean;
  readonly isArchived: boolean;
  readonly isSyncedWithSlack: boolean;
}) =>
  input.kind === "channel" &&
  !input.isGeneral &&
  !input.isArchived &&
  !input.isSyncedWithSlack &&
  runsChannel(input.actor);

/** The refusal of archiving a channel synced with Slack ({@link canArchiveChannel}). */
export const syncedChannelArchiveRefusal =
  "Stop syncing this channel with Slack before you archive it.";

/**
 * Unarchiving a channel: whoever could archive it ({@link runsChannel}), and
 * an owner or admin who sees a public one without being in it, since
 * nobody joins an archived channel to run it first.
 */
export const canUnarchiveChannel = (input: {
  readonly kind: ChannelKind;
  readonly actor: PersonInChannel;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly isArchived: boolean;
}) =>
  input.kind === "channel" &&
  !input.isGeneral &&
  input.isArchived &&
  (runsChannel(input.actor) || (input.visibility === "public" && runsWorkspace(input.actor.role)));

/**
 * What `actor` may do to a channel's archived state from the state it is
 * in now: archive it ({@link canArchiveChannel}), unarchive it
 * ({@link canUnarchiveChannel}), or nothing.
 */
export const archiveActionOf = (input: {
  readonly kind: ChannelKind;
  readonly actor: PersonInChannel;
  readonly visibility: ChannelVisibility;
  readonly isGeneral: boolean;
  readonly isArchived: boolean;
  readonly isSyncedWithSlack: boolean;
}): "archive" | "unarchive" | null => {
  if (input.isArchived) return canUnarchiveChannel(input) ? "unarchive" : null;
  return canArchiveChannel(input) ? "archive" : null;
};

/**
 * `actor` removing `target` from a channel. Whoever runs the channel
 * ({@link runsChannel}) removes anyone else; leaving is its own action. In
 * "general" only a guest can be removed, because every owner, admin and
 * member is always in it. Nobody is removed from a conversation.
 */
export const canRemoveFromChannel = (input: {
  readonly kind: ChannelKind;
  readonly actor: PersonInChannel & { readonly userId: string };
  readonly target: PersonInWorkspace;
  readonly isGeneral: boolean;
}) => {
  const { kind, actor, target, isGeneral } = input;
  if (kind !== "channel") return false;
  if (actor.userId === target.userId) return false;
  if (isGeneral && isAlwaysInGeneral(target.role)) return false;
  return runsChannel(actor);
};

/**
 * Reading a channel's messages. Today it is the same rule as seeing the
 * channel ({@link canSeeChannel}): whoever is in it, and for a public
 * channel anyone but a guest. It has its own name so the two can differ
 * later without hunting for every caller.
 */
export const canReadChannel = canSeeChannel;

/**
 * Posting a message in a channel: whoever is in it, whatever their role,
 * while it is not archived (an archived channel is read-only). Someone
 * who only sees a public channel joins it first. Reacting and retrying a
 * send to Slack ask the same.
 */
export const canPostInChannel = (input: {
  readonly isInChannel: boolean;
  readonly isArchived: boolean;
}) => input.isInChannel && !input.isArchived;

/**
 * The refusal of a post, an edit or a reaction in an archived channel
 * ({@link canPostInChannel}): the server answers it, and the window shows
 * the same words where the message box would be.
 */
export const archivedChannelRefusal = "This channel is archived. Nobody can post in it.";

/**
 * Editing a message's text: only its author, at any time, and only while
 * they may still post where it is ({@link canPostInChannel}), whatever
 * their role. An owner or admin never edits someone else's message, and
 * someone who left the channel joins it again first. In a one-to-one, the
 * conversation rule ({@link canPostInConversation}) applies on top, as for
 * a new message.
 */
export const canEditMessage = (input: {
  readonly isAuthor: boolean;
  readonly isInChannel: boolean;
  readonly isArchived: boolean;
}) => input.isAuthor && canPostInChannel(input);

/**
 * Deleting a message, for someone who can read where it is (the channel
 * check comes first): its author, always, even one who can no longer post
 * there (who left a public channel, or whose one-to-one partner left the
 * workspace), since taking back one's own words needs no right to post;
 * and in a channel (kind `channel`), the workspace's owner and admins,
 * whoever wrote it. In a conversation (direct messages, group
 * conversations, notes) only the author. Nobody else, guests included: a
 * guest deletes only their own messages.
 */
export const canDeleteMessage = (input: {
  readonly isAuthor: boolean;
  readonly role: WorkspaceRole;
  readonly kind: ChannelKind;
}) => input.isAuthor || (input.kind === "channel" && runsWorkspace(input.role));

/**
 * Pinning a message: whoever is in the channel or conversation, whatever
 * their role, guests included, while it is not archived (an archived
 * channel is read-only, its pins still shown). Someone who only views a
 * public channel joins it first.
 */
export const canPinMessage = canPostInChannel;

/**
 * Unpinning a message: whoever may pin ({@link canPinMessage}), and in a
 * channel (kind `channel`) also the workspace's owners and admins who can
 * see it without being in it, as they may delete there; never in a
 * conversation. Never while archived.
 */
export const canUnpinMessage = (input: {
  readonly isInChannel: boolean;
  readonly isArchived: boolean;
  readonly role: WorkspaceRole;
  readonly kind: ChannelKind;
}) =>
  !input.isArchived &&
  (input.isInChannel || (input.kind === "channel" && runsWorkspace(input.role)));

/**
 * Removing a preview of a message's link, or showing its previews again
 * (`linkPreviewRules.ts`): only its author, and only while they may still
 * post where it is, as for an edit ({@link canEditMessage}). Owners and
 * admins never do it for someone else. A message from a linked Slack
 * channel never: its previews are Slack's own unfurls, which Zeke shows
 * and never changes, so it offers nothing to remove.
 */
export const canRemoveLinkPreview = (input: {
  readonly isAuthor: boolean;
  readonly isInChannel: boolean;
  readonly isArchived: boolean;
  readonly fromSlack: boolean;
}) => !input.fromSlack && canEditMessage(input);

/** Turning the workspace's "Show link previews" on or off: owners and admins. */
export const canChangeLinkPreviews = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Seeing every doc with a public link, turning one off without having the
 * doc, and turning public links on or off for the whole workspace: owners
 * and admins. They see a linked doc's title, never its text.
 */
export const canManagePublicDocLinks = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Seeing how much of the workspace's file storage its files hold
 * (`storagePool.ts`): owners and admins. Everyone else meets the pool
 * only when it is full.
 */
export const canSeeStorage = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Choosing how long messages are kept (`messageRetention.ts`), for the
 * workspace or one channel's own choice, and reading what a choice would
 * delete: owners and admins. Everyone sees how long messages are kept.
 */
export const canChangeMessageRetention = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * What the server answers a refused removal of a preview with
 * ({@link canRemoveLinkPreview}), by why.
 */
export const linkPreviewRefusals = {
  "not-author": "Only the person who wrote a message can remove its previews.",
  "from-slack": "This message came from Slack. Its previews are Slack's.",
  "not-text": "This message has no previews.",
} as const;

/** Why a removal of a preview was refused: a key of {@link linkPreviewRefusals}. */
export type LinkPreviewRefusal = keyof typeof linkPreviewRefusals;

/**
 * The refusal of an edit or a delete of a message that came from a linked
 * Slack channel (it has a Slack author) by anyone but its own Slack
 * author: Slack lets a person's token change only that person's messages
 * (https://docs.slack.dev/reference/methods/chat.update). The server
 * answers it, and the window shows it where those controls would be.
 */
export const slackMessageRefusal = "This message came from Slack. Change it in Slack.";

/**
 * The refusal of a write (a message, an edit, a delete, a reaction) in a
 * channel synced with Slack by someone whose own Slack account is not
 * connected here: what they write is posted to Slack as them, with their
 * own account, and Zeke Sync never posts as itself. The server sends it
 * with `SlackAccountNeeded`, and the window shows the same words on the
 * locked message box (K3) and as the reason Edit, Delete and reacting are
 * off.
 */
export const slackAccountNeededRefusal = "Connect your Slack to write in this channel";

/**
 * The refusal of an edit or a delete, in a channel synced with Slack, of
 * a message Zeke posted to Slack as its author with their own account,
 * once that account is no longer connected: only their own token may
 * change it there. Given only where Zeke Sync posts for people without an
 * account (`SLACK_BOT=on`); otherwise such a change gets
 * {@link slackAccountNeededRefusal}, as before. The same tag,
 * `SlackAccountNeeded`, carries it.
 */
export const slackPostedAsYouRefusal =
  "Connect your Slack to change this message: it was posted to Slack as you.";

/**
 * The refusal of an edit or a delete, in a channel synced with Slack, of
 * a message posted through Zeke Sync while the server's bot is off
 * (`SLACK_BOT=off`, as after a rollback): only the bot may change it in
 * Slack. The server sends it with `WorkspaceActionNotAllowed`, the tag
 * every refused action uses.
 */
export const slackBotPostOffRefusal =
  "This message was posted through Zeke Sync, which is off. Try again later.";

/**
 * The refusals of an owner's or admin's delete of someone else's message
 * in a channel synced with Slack (issue #121). Zeke never removes a
 * message from Zeke alone while it is in Slack, so the server deletes it
 * in Slack first, in the request, and only then in Zeke: as the Zeke Sync
 * bot for a post it made, else with the moderator's own connected Slack
 * account (Slack decides whether that account may). The server sends each
 * with `WorkspaceActionNotAllowed`, and the window shows it as it is.
 *
 * - `refused`: Slack refused the delete (`cant_delete_message` and the
 *   like): that account may not delete it there.
 * - `botRefused`: the same for a delete as the Zeke Sync bot, whose post
 *   it is (also when Slack says the bot is not in the channel), in words
 *   that do not blame the moderator.
 * - `noAccount`: neither the bot nor an own account can delete it there.
 * - `onItsWay`: it may be in Slack, but Zeke does not know where yet: its
 *   post is not answered, or a post whose call may have gone failed.
 * - `lost`: its post of files was shared, and Slack never named the
 *   message, for over ten minutes.
 * - `unreachable`: Slack could not be reached, or asked Zeke to wait; the
 *   call may have gone through.
 */
export const slackModeratorDeleteRefusals = {
  refused: "Slack didn't let you delete this. Delete it in Slack, and it disappears here too.",
  botRefused: "Slack didn't let Zeke delete this. Delete it in Slack, and it disappears here too.",
  noAccount:
    "Zeke can't delete this message in Slack for you. Connect your Slack, or delete it in Slack, and it disappears here too.",
  onItsWay: "This message is still on its way to Slack. Try again in a moment.",
  lost: "Zeke can't find this message in Slack. Delete it in Slack, and it disappears here too.",
  unreachable: "Slack could not be reached. Try again.",
} as const;

/**
 * Whether a refused delete is final: a {@link slackModeratorDeleteRefusals}
 * sentence Slack or Zeke would give again as it is, so the window offers
 * only Dismiss. The others say to wait and try again.
 */
export const isFinalDeleteRefusal = (sentence: string | null | undefined) =>
  sentence === slackModeratorDeleteRefusals.refused ||
  sentence === slackModeratorDeleteRefusals.botRefused ||
  sentence === slackModeratorDeleteRefusals.noAccount ||
  sentence === slackModeratorDeleteRefusals.lost;

/** The refusal of a message or an edit longer than Slack takes, in a channel synced with Slack. */
export const slackTextTooLongMessage =
  "A message in a channel synced with Slack can be at most 4,000 characters.";

/**
 * How the person looking may delete a message the window shows, or `null`
 * when they may not: `own` for a message they may edit (their own written
 * message, not deleted: `MessageView.canEdit`), `moderator` for any other
 * written message not deleted while they may delete others' messages
 * where it is (`moderates`: {@link canDeleteMessage} for a message they did
 * not write). A history line is never deleted. The window offers Delete by
 * it, and its confirmation names the author for `moderator`; the main
 * process checks a delete by it too; the server still decides.
 */
export const deleteAsOf = (
  message: {
    readonly canEdit: boolean;
    readonly deleted: boolean;
    readonly event: unknown;
    /** A message from a linked Slack channel. */
    readonly fromSlack?: boolean | undefined;
  },
  moderates: boolean,
  /**
   * They moderate a channel synced with Slack
   * (`ChannelMessagesView.slackModerated`): a moderator's delete goes to
   * Slack first (`slackModeratorDeleteRefusals`), so a message from Slack
   * may be deleted too. Once it is not synced, a message from Slack is
   * changed in Slack only.
   */
  slackModerated = false,
): "own" | "moderator" | null => {
  if (message.canEdit) {
    return "own";
  }
  if (message.fromSlack === true && !slackModerated) {
    return null;
  }
  return moderates && !message.deleted && message.event === null ? "moderator" : null;
};

/**
 * Adding a custom emoji of the workspace (Settings › Emoji): everyone but
 * guests, as in Slack. Everyone, guests included, sees and uses them.
 */
export const canAddCustomEmoji = (role: WorkspaceRole) => role !== "guest";

/**
 * Removing a custom emoji: the owner and admins remove any; whoever may add
 * one removes their own (decided: a member's own mistake is theirs to
 * take back). An emoji imported from Slack has no adder, so only the owner
 * and admins remove it.
 */
export const canRemoveCustomEmoji = (input: {
  readonly role: WorkspaceRole;
  readonly addedByThem: boolean;
}) => runsWorkspace(input.role) || (input.addedByThem && canAddCustomEmoji(input.role));

/**
 * Seeing who added each custom emoji: everyone but guests. A guest, an
 * outside person, sees the emoji and uses them, but not the names of the
 * workspace's people behind them.
 */
export const canSeeCustomEmojiAdders = (role: WorkspaceRole) => role !== "guest";

/** Importing the connected Slack workspace's custom emoji: the owner and admins. */
export const canImportSlackEmoji = (role: WorkspaceRole) => runsWorkspace(role);

/**
 * Whether this role may add agents to the workspace: guests may not. It is
 * recorded ahead of use on purpose, before agents exist.
 */
export const canAddAgents = (role: WorkspaceRole) => role !== "guest";

/** The most people a conversation holds, the person who starts it included. */
export const conversationPeopleLimit = 9;

/**
 * The most entries a conversation may have for its history to be copied
 * when people are added to it. Copying is one statement inside the write
 * that holds the conversation's lock, so it must stay bounded; a longer
 * conversation is refused, never cut short, and the person can add people
 * without the history instead.
 */
export const conversationHistoryCopyLimit = 10_000;

/**
 * A person a conversation would hold, as {@link canConverse} needs them:
 * their workspace role and the channels they are in now. `channelIds` lists
 * channels of the kind `channel` only: sharing a conversation never counts.
 */
export interface PersonForConversation {
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly channelIds: ReadonlyArray<string>;
}

/** Whether two people are in at least one same channel. */
const shareAChannel = (first: PersonForConversation, second: PersonForConversation) => {
  const firstChannels = new Set(first.channelIds);
  return second.channelIds.some((channelId) => firstChannels.has(channelId));
};

/**
 * Whether these people, all different and all active members of the
 * workspace (the caller checks that against its rows), may be in one
 * conversation: one to {@link conversationPeopleLimit} of them, and every
 * guest among them shares at least one channel with every other one. The
 * rule is the same whoever starts it, so a guest can never reach someone
 * through a conversation they could not reach in a channel.
 */
export const canConverse = (people: ReadonlyArray<PersonForConversation>) =>
  people.length >= 1 &&
  people.length <= conversationPeopleLimit &&
  people.every(
    (person) =>
      person.role !== "guest" ||
      people.every((other) => other.userId === person.userId || shareAChannel(person, other)),
  );

/**
 * Adding people to a conversation: anyone in it, guests included, but not
 * to one's notes, where "New message" is the way to include others.
 * `isNotes` is whether the conversation's people key names only the
 * person, never a count of its people (an account deleted since leaves a
 * one-to-one with one row of people). The larger set must pass
 * {@link canConverse} too.
 */
export const canAddPeopleToConversation = (input: {
  readonly isNotes: boolean;
  readonly slackPeople?: ReadonlyArray<unknown> | undefined;
}) => !input.isNotes && (input.slackPeople === undefined || input.slackPeople.length === 0);

/** Hiding a conversation from one's own list: anyone in it, but never one's notes (`isNotes` as above). */
export const canHideConversation = (input: { readonly isNotes: boolean }) => !input.isNotes;

/**
 * Posting in a conversation, for someone in it: always, except in a plain
 * Zeke one-to-one whose other person is no longer an active member of the
 * workspace, where nobody would read it. In a group, or in a synced Slack
 * DM (or a DM with Slack-only participants), the others keep writing.
 */
export const canPostInConversation = (input: {
  readonly people: ReadonlyArray<{ readonly isInWorkspace: boolean }>;
  readonly slack?: { readonly kind: "im" | "mpim" } | null | undefined;
  readonly slackPeople?: ReadonlyArray<{ readonly id: string }> | undefined;
}) =>
  input.slack != null ||
  (input.slackPeople !== undefined && input.slackPeople.length > 0) ||
  input.people.length !== 2 ||
  input.people.every((person) => person.isInWorkspace);
