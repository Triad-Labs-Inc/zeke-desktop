import { storagePoolContactAddress } from "@zeke/shared/storagePool";

/** Public support address for Zeke Desktop teams (Triad Labs). */
export const SUPPORT_EMAIL = storagePoolContactAddress;

/** One keyboard shortcut row in the reference guide (macOS). */
export interface HelpShortcut {
  readonly label: string;
  /** Keys shown on macOS (e.g. `["⌘", "T"]`). */
  readonly keys: ReadonlyArray<string>;
  readonly note?: string;
}

/** One categorized group of keyboard shortcuts. */
export interface HelpShortcutGroup {
  readonly id: string;
  readonly heading: string;
  readonly items: ReadonlyArray<HelpShortcut>;
}

/** One scannable section inside a help guide. */
export interface HelpSection {
  readonly id: string;
  readonly heading: string;
  /** Short label used in jump links and overview chips. */
  readonly shortLabel: string;
  /** Optional UI path anchor, e.g. `Settings › Slack` or `Left rail › Docs`. */
  readonly where?: string;
  /** Direct plain-language summary (supports `**bold**` and `` `token` ``). */
  readonly summary: string;
  /** Ordered how-to steps when sequence matters. */
  readonly steps?: ReadonlyArray<string>;
  /** Compact key/value scan rows. */
  readonly points?: ReadonlyArray<{ readonly label: string; readonly detail: string }>;
  /** Optional plain note shown in a bordered box. */
  readonly note?: string;
}

export type HelpTopicGroup = "guides" | "reference";

/** One topic in the Zeke Desktop Knowledge Base. */
export interface HelpTopic {
  readonly id: HelpTopicId;
  readonly title: string;
  readonly summary: string;
  readonly group: HelpTopicGroup;
  readonly sections: ReadonlyArray<HelpSection>;
  readonly shortcutGroups?: ReadonlyArray<HelpShortcutGroup>;
}

export const helpTopicIds = [
  "getting-started",
  "channels-and-messaging",
  "direct-messages",
  "inbox-and-search",
  "docs",
  "files-and-media",
  "slack-sync",
  "workspaces-and-privacy",
  "keyboard-shortcuts",
] as const;

export type HelpTopicId = (typeof helpTopicIds)[number];

/** Sidebar selection: either the All-topics overview or a specific guide. */
export type HelpViewId = "overview" | HelpTopicId;

/** One-click popular task links shown on the Overview page. */
export interface HelpQuickTask {
  readonly label: string;
  readonly hint: string;
  readonly topicId: HelpTopicId;
  readonly sectionId?: string;
}

export const helpQuickTasks: ReadonlyArray<HelpQuickTask> = [
  {
    label: "Connect Slack (Zeke Sync)",
    hint: "Settings › Slack",
    topicId: "slack-sync",
    sectionId: "connect-slack",
  },
  {
    label: "Share a doc or public link",
    hint: "Spaces › Share",
    topicId: "docs",
    sectionId: "sharing-and-privacy",
  },
  {
    label: "Pause notifications",
    hint: "Account menu",
    topicId: "inbox-and-search",
    sectionId: "notifications-and-pause",
  },
  {
    label: "Invite teammates or guests",
    hint: "Left rail › Invite",
    topicId: "workspaces-and-privacy",
    sectionId: "invites-and-retention",
  },
  {
    label: "Start a group DM or Notes",
    hint: "Left rail › DMs",
    topicId: "direct-messages",
    sectionId: "start-a-dm",
  },
  {
    label: "Keyboard shortcuts",
    hint: "⌘T · ⌘K · ⌘F",
    topicId: "keyboard-shortcuts",
  },
];

/** 1-click suggested search queries shown on the Overview page. */
export const helpSuggestedQueries: ReadonlyArray<string> = [
  "Slack sync",
  "Private docs",
  "Pause notifications",
  "Guests",
  "Offline",
  "Shortcuts",
];

const helpTopicsById = {
  "getting-started": {
    id: "getting-started",
    title: "Getting started",
    summary: "Sign in with Google, join a workspace, and see where things live.",
    group: "guides",
    sections: [
      {
        id: "sign-in-and-workspaces",
        heading: "Sign in & join a workspace",
        shortLabel: "Sign in",
        where: "Welcome screen · Top-left workspace menu",
        summary:
          "Zeke signs you in through Google in your browser and stores the session on this computer. You can sign in to multiple Google accounts at once.",
        steps: [
          "Click **Sign in with Google** and complete sign-in in your browser.",
          "Create a workspace, or paste an invite link or join code from a teammate.",
          "Switch workspaces from the top-left icon, or add another Google account from the bottom-left **Account menu**.",
        ],
      },
      {
        id: "around-the-window",
        heading: "Window layout",
        shortLabel: "Window layout",
        where: "Left rail",
        summary: "The left rail holds the main views for your current workspace.",
        points: [
          { label: "Home", detail: "Your channels, DMs, and a switch between Chats and Threads." },
          { label: "DMs", detail: "All 1:1 chats, group DMs, and your own Notes space." },
          {
            label: "Inbox",
            detail: "Your `@mentions`, thread replies, and doc updates in one list.",
          },
          {
            label: "Spaces",
            detail: "Shared docs, slides, sheets, whiteboards, and your private folders.",
          },
          {
            label: "Invite",
            detail:
              "Create invite links or send email invites. See workspace members in `Workspace menu › Members`.",
          },
        ],
      },
      {
        id: "navigation-and-offline",
        heading: "Navigation & offline mode",
        shortLabel: "Navigation & offline",
        where: "Title bar · Account menu",
        summary:
          "Press `⌘T` or `⌘K` to jump to any channel or person, and `⌘[` / `⌘]` to go back or forward.",
        points: [
          {
            label: "Offline queue",
            detail:
              "Recent messages stay cached on your computer. Replies you send offline queue up and go out when your connection returns.",
          },
          {
            label: "Theme & font",
            detail:
              "Pick System, Light, or Dark in `Account menu › Theme` or `Settings › Appearance`.",
          },
        ],
      },
    ],
  },
  "channels-and-messaging": {
    id: "channels-and-messaging",
    title: "Channels & messaging",
    summary: "Create channels, format messages, mention teammates, and use threads.",
    group: "guides",
    sections: [
      {
        id: "create-and-browse",
        heading: "Create & browse channels",
        shortLabel: "Create & browse",
        where: "Left rail › + button",
        summary:
          "Every workspace starts with `#general`. Add public channels anyone can join, or private channels for invited members only.",
        steps: [
          "Click `+` at the bottom of the left rail (or next to **Channels**).",
          "Click **Create channel** to start a new one, or **Browse channels** to preview and join public channels.",
          "Click the channel name at the top to edit its description, manage members, change notifications, or archive it.",
        ],
      },
      {
        id: "formatting-and-mentions",
        heading: "Format, mention & find",
        shortLabel: "Formatting & mentions",
        where: "Message box · Aa bar",
        summary:
          "Type Markdown directly or click `Aa` to show the formatting bar for bold, italic, links, lists, quotes, and code.",
        points: [
          {
            label: "Mentions",
            detail:
              "Type `@name` for one person, `@here` for people online, or `@channel` for everyone in the channel.",
          },
          {
            label: "Emoji",
            detail:
              "Type `:` for standard or custom workspace emoji. Hover any message to add a reaction.",
          },
          {
            label: "Edit & delete",
            detail:
              "Hover a message to edit it, copy its link, mark unread (`U`), or delete it. Press `E` to edit a focused message.",
          },
          {
            label: "Find in channel",
            detail:
              "Press `⌘F` to search inside the current channel and step through matches with `Enter` / `⇧Enter`.",
          },
        ],
      },
      {
        id: "threads",
        heading: "Threads",
        shortLabel: "Threads",
        where: "Home › Threads",
        summary:
          "Reply in a thread to keep follow-up messages under the original post. Replying follows the thread automatically, and you can unfollow it from the thread header.",
        note: "Switch Home from **Chats** to **Threads** at the top of the sidebar to read all your followed threads in one place.",
      },
    ],
  },
  "direct-messages": {
    id: "direct-messages",
    title: "Direct messages & notes",
    summary: "1:1 chats, group DMs up to 9 people, and your own Notes space.",
    group: "guides",
    sections: [
      {
        id: "start-a-dm",
        heading: "Start a 1:1 or group DM",
        shortLabel: "1:1 & group DMs",
        where: "Left rail › DMs",
        summary:
          "Direct messages hold 1 to 9 people. Each group of people shares one conversation so history stays in one place.",
        steps: [
          "Open **DMs** on the left rail or click the new message button next to **Direct messages**.",
          "Pick one teammate for a 1:1, or add up to 8 teammates for a group DM.",
          "Press `Enter` to send, or `Shift+Enter` for a new line.",
        ],
      },
      {
        id: "adding-people-and-hiding",
        heading: "Add people or hide a DM",
        shortLabel: "Add people & hide",
        where: "DM header · Sidebar hover",
        summary:
          "Adding someone to a DM starts a separate conversation for the larger group. The original chat stays as it was.",
        points: [
          {
            label: "Copy or start empty",
            detail: "When adding someone, choose whether to copy recent messages or start empty.",
          },
          {
            label: "Hide from Home",
            detail:
              "Hide a quiet DM from your Home list. It comes back automatically when someone sends a new message.",
          },
        ],
      },
      {
        id: "notes-space",
        heading: "Notes space",
        shortLabel: "Notes space",
        where: "DMs › Your name",
        summary: "Every member gets a private chat with themselves for drafts, links, and files.",
        note: "Posts in Notes never notify anyone, and link previews stay off there.",
      },
    ],
  },
  "inbox-and-search": {
    id: "inbox-and-search",
    title: "Inbox, notifications & search",
    summary: "Check mentions in Inbox, quiet channels, pause alerts, and search your workspace.",
    group: "guides",
    sections: [
      {
        id: "using-inbox",
        heading: "Use Inbox",
        shortLabel: "Inbox",
        where: "Left rail › Inbox",
        summary: "Inbox collects your `@mentions`, replies on followed threads, and doc updates.",
        steps: [
          "Open **Inbox** on the left rail. The badge shows how many items are unread.",
          "Click an item to read the message or thread beside the list.",
          "Click **Mark read** when you are done, or open it in its channel.",
        ],
      },
      {
        id: "notifications-and-pause",
        heading: "Notifications & pause",
        shortLabel: "Notifications & pause",
        where: "Settings › Notifications · Account menu",
        summary:
          "Set default alerts per Google account, change individual channels, or pause all notifications temporarily.",
        points: [
          {
            label: "Per-channel level",
            detail: "Set any channel to All messages, Mentions, or Muted from its header.",
          },
          {
            label: "Pause alerts",
            detail:
              "Pause notifications from the **Account menu**. A small moon badge appears on your avatar until alerts resume.",
          },
        ],
      },
      {
        id: "quick-switcher-and-search",
        heading: "Quick switcher & search",
        shortLabel: "Workspace search",
        where: "Top search bar · ⌘T / ⌘K",
        summary:
          "Press `⌘T` or `⌘K` to jump to a channel or person, or press `⌘Enter` to search the whole workspace.",
        points: [
          {
            label: "Jump to a place",
            detail: "Type a channel name, person, or recent place and press `Enter`.",
          },
          {
            label: "Search everything",
            detail: "Press `⌘Enter` to search messages, files, people, and docs.",
          },
        ],
      },
    ],
  },
  docs: {
    id: "docs",
    title: "Docs & collaboration",
    summary: "Write docs together, organize private folders, share access, and leave comments.",
    group: "guides",
    sections: [
      {
        id: "create-and-organize",
        heading: "Create docs & private folders",
        shortLabel: "Create & folders",
        where: "Left rail › Spaces",
        summary:
          "Write rich-text docs alongside your channels and edit together live with teammate cursors.",
        steps: [
          "Open **Spaces** and click **New doc**, or create one from a channel's **Docs** tab.",
          "Use headings, lists, checklists, quotes, and code blocks.",
          "Organize your own docs into one-level folders. Your folders are visible only to you.",
        ],
      },
      {
        id: "sharing-and-privacy",
        heading: "Sharing, roles & public links",
        shortLabel: "Sharing & privacy",
        where: "Doc top bar › Share · Settings › Docs",
        summary:
          "New docs are private to you. Workspace owners and admins cannot open or see them unless you share them.",
        points: [
          {
            label: "People & channels",
            detail: "Click **Share** to give teammates or channels View, Comment, or Edit access.",
          },
          {
            label: "Channel Docs tab",
            detail: "Docs shared with a channel appear under that channel's **Docs** tab.",
          },
          {
            label: "Public links",
            detail:
              "When enabled by an owner or admin in `Settings › Docs`, you can share a read-only link outside your workspace.",
          },
        ],
      },
      {
        id: "comments-and-history",
        heading: "Comments & version history",
        shortLabel: "Comments & history",
        where: "Doc top bar",
        summary:
          "Highlight text to leave an inline comment and resolve it when done. Open **History** to view earlier versions of a doc.",
      },
    ],
  },
  "files-and-media": {
    id: "files-and-media",
    title: "Files, media & custom emoji",
    summary: "Share files, view images and PDFs in the app, check storage, and add custom emoji.",
    group: "guides",
    sections: [
      {
        id: "attach-and-view",
        heading: "Attach files & built-in viewers",
        shortLabel: "Files & viewers",
        where: "Message box",
        summary:
          "Drag files into the message box, paste screenshots from your clipboard, or click the paperclip.",
        points: [
          {
            label: "Images",
            detail: "Open images large with zoom (`⌘+` / `⌘-`) and `←` / `→` arrows.",
          },
          {
            label: "PDFs",
            detail:
              "Read multi-page PDFs inside Zeke with text selection, zoom, and `PgUp` / `PgDn`.",
          },
          {
            label: "Audio & video",
            detail: "Play audio and video right in the channel, or download the file.",
          },
        ],
      },
      {
        id: "emoji-and-storage",
        heading: "Custom emoji & storage",
        shortLabel: "Emoji & storage",
        where: "Settings › Emoji · Settings › Messages",
        summary:
          "Upload custom `:name:` emoji for your workspace, import emoji from Slack, or check file storage.",
        points: [
          {
            label: "Custom emoji",
            detail:
              "Members, admins, and owners can upload custom emoji or import from Slack in `Settings › Emoji`.",
          },
          {
            label: "Storage & previews",
            detail:
              "Owners and admins can check storage usage and toggle link previews in `Settings › Messages`.",
          },
        ],
      },
    ],
  },
  "slack-sync": {
    id: "slack-sync",
    title: "Zeke Sync (Slack bridge)",
    summary:
      "Sync chosen Slack channels both ways, copy up to 180 days of history, and opt in to DMs.",
    group: "guides",
    sections: [
      {
        id: "connect-slack",
        heading: "Connect Slack & link channels",
        shortLabel: "Connect & link",
        where: "Settings › Slack",
        summary:
          "Zeke Sync links Slack channels to Zeke channels so messages, replies, reactions, and files go both ways.",
        steps: [
          "Open `Settings › Slack` and click **Connect Slack**.",
          "Pick which Slack channels to link. Zeke Sync copies up to 180 days of recent history and syncs new messages live.",
          "Leave **Auto-sync** on if you want new public Slack channels linked automatically. Name clashes wait for an admin to pick.",
        ],
      },
      {
        id: "posting-and-bot",
        heading: "Your Slack account vs. Zeke Sync bot",
        shortLabel: "Posting & bot",
        where: "Settings › Slack",
        summary:
          "Connected members post in Slack under their own account. Teammates without Slack can post through the Zeke Sync bot.",
        points: [
          {
            label: "Your Slack account",
            detail: "Connect your Slack account to post as yourself and sync read marks both ways.",
          },
          {
            label: "Zeke Sync bot",
            detail:
              "Posts in linked channels for teammates who have not connected Slack, using their Zeke name and avatar. Never touches DMs.",
          },
        ],
      },
      {
        id: "dm-sync-privacy",
        heading: "Personal DM sync & privacy",
        shortLabel: "DM sync privacy",
        where: "Settings › Slack › Direct messages",
        summary:
          "Each member turns on Slack DM sync for their own account with their own Slack authorization.",
        note: "Owners and admins can turn DM sync off for the workspace, but they cannot turn it on for anyone else or read anyone's DMs. Slack tokens are encrypted at rest and revoked when disconnected.",
      },
    ],
  },
  "workspaces-and-privacy": {
    id: "workspaces-and-privacy",
    title: "Workspaces, roles & privacy",
    summary: "Member and guest roles, invites, message retention, and workspace isolation.",
    group: "guides",
    sections: [
      {
        id: "roles",
        heading: "Roles & guests",
        shortLabel: "Roles & guests",
        where: "Workspace menu › Members · Settings › Members",
        summary: "Everyone in a workspace has one of four roles.",
        points: [
          {
            label: "Owner & Admin",
            detail:
              "Manage workspace settings, Slack sync, retention, public doc links, and member roles.",
          },
          {
            label: "Member",
            detail:
              "Create and browse public channels, invite teammates, create docs, and add custom emoji.",
          },
          {
            label: "Guest",
            detail:
              "Can only open channels they were explicitly added to, with an optional access end date. Cannot browse channels or invite people.",
          },
        ],
      },
      {
        id: "invites-and-retention",
        heading: "Invites & Keep messages",
        shortLabel: "Invites & retention",
        where: "Left rail › Invite · Settings › Messages",
        summary:
          "Invite teammates with a link or email, and choose how long the workspace keeps messages.",
        points: [
          {
            label: "Invite links & email",
            detail:
              "Create one-use or multi-use invite links, or send email invites, from `Left rail › Invite`.",
          },
          {
            label: "Keep messages",
            detail:
              "Defaults to Forever. Owners and admins can set `7 days` to `2 years` workspace-wide or per channel.",
          },
        ],
      },
      {
        id: "isolation-and-security",
        heading: "Workspace isolation & security",
        shortLabel: "Isolation & security",
        summary:
          "Each workspace keeps its channels, files, docs, and members separate. Sign-in tokens stay in your computer's secure storage, and desktop updates are signed and notarized.",
      },
    ],
  },
  "keyboard-shortcuts": {
    id: "keyboard-shortcuts",
    title: "Keyboard shortcuts",
    summary: "Shortcuts for navigation, search, formatting, and image or PDF viewers.",
    group: "reference",
    sections: [],
    shortcutGroups: [
      {
        id: "navigation-and-search",
        heading: "Navigation & search",
        items: [
          {
            label: "Open quick switcher",
            keys: ["⌘", "T"],
            note: "⌘K also works outside a message box",
          },
          {
            label: "Search all messages & files",
            keys: ["⌘", "Enter"],
            note: "While typing in the quick switcher",
          },
          { label: "Go back", keys: ["⌘", "["] },
          { label: "Go forward", keys: ["⌘", "]"] },
          { label: "Open Settings", keys: ["⌘", ","] },
          { label: "Close Settings, Help, or search", keys: ["Esc"] },
        ],
      },
      {
        id: "channels-and-messages",
        heading: "Channels & messages",
        items: [
          { label: "Find in current channel", keys: ["⌘", "F"] },
          {
            label: "Next search match",
            keys: ["Enter"],
            note: "While Find in channel is open",
          },
          {
            label: "Previous search match",
            keys: ["⇧", "Enter"],
            note: "While Find in channel is open",
          },
          { label: "Edit focused message", keys: ["E"] },
          { label: "Mark message unread", keys: ["U"] },
        ],
      },
      {
        id: "message-formatting",
        heading: "Message formatting",
        items: [
          { label: "Bold", keys: ["⌘", "B"] },
          { label: "Italic", keys: ["⌘", "I"] },
          { label: "Strikethrough", keys: ["⌘", "⇧", "X"] },
          {
            label: "Insert or edit link",
            keys: ["⌘", "K"],
            note: "Also ⌘⇧K",
          },
          { label: "Numbered list", keys: ["⌘", "⇧", "7"] },
          { label: "Bulleted list", keys: ["⌘", "⇧", "8"] },
          { label: "Quote", keys: ["⌘", "⇧", "9"] },
          { label: "Inline code", keys: ["⌘", "⇧", "C"] },
          { label: "Code block", keys: ["⌘", "⌥", "⇧", "C"] },
        ],
      },
      {
        id: "image-and-pdf-viewers",
        heading: "Image & PDF viewers",
        items: [
          { label: "Zoom in", keys: ["⌘", "+"] },
          { label: "Zoom out", keys: ["⌘", "-"] },
          { label: "Reset zoom", keys: ["⌘", "0"] },
          { label: "Previous image", keys: ["←"] },
          { label: "Next image", keys: ["→"] },
          { label: "Previous PDF page", keys: ["PgUp"] },
          { label: "Next PDF page", keys: ["PgDn"] },
        ],
      },
    ],
  },
} satisfies Record<HelpTopicId, HelpTopic>;

export const helpTopics: ReadonlyArray<HelpTopic> = helpTopicIds.map((id) => helpTopicsById[id]);

export const guideHelpTopics: ReadonlyArray<HelpTopic> = helpTopics.filter(
  (topic) => topic.group === "guides",
);

export const referenceHelpTopics: ReadonlyArray<HelpTopic> = helpTopics.filter(
  (topic) => topic.group === "reference",
);

export function helpTopicOf(id: HelpTopicId): HelpTopic {
  return helpTopicsById[id];
}

/** Strips lightweight `**bold**` and `` `code` `` markers for plain-text search & snippets. */
export function stripHelpFormatting(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
}

export interface HelpSearchMatch {
  readonly key: string;
  readonly topic: HelpTopic;
  readonly sectionId?: string;
  readonly matchedHeading?: string;
  readonly where?: string;
  readonly snippet: string;
}

function snippetForSection(
  section: HelpSection,
  query: string,
  headingHit: boolean,
): string | undefined {
  const plainSummary = stripHelpFormatting(section.summary);
  if (headingHit || plainSummary.toLowerCase().includes(query)) {
    return plainSummary;
  }

  const matchedStep = section.steps?.find((item) =>
    stripHelpFormatting(item).toLowerCase().includes(query),
  );
  if (matchedStep !== undefined) {
    return stripHelpFormatting(matchedStep);
  }

  const matchedPoint = section.points?.find(
    (item) =>
      item.label.toLowerCase().includes(query) ||
      stripHelpFormatting(item.detail).toLowerCase().includes(query),
  );
  if (matchedPoint !== undefined) {
    return `${matchedPoint.label}: ${stripHelpFormatting(matchedPoint.detail)}`;
  }

  if (
    section.note !== undefined &&
    stripHelpFormatting(section.note).toLowerCase().includes(query)
  ) {
    return stripHelpFormatting(section.note);
  }

  return undefined;
}

/**
 * Case-insensitive section-level search across guides, headings, UI paths,
 * steps, points, and keyboard shortcuts (title & heading matches ranked first).
 */
export function searchHelpTopics(rawQuery: string): ReadonlyArray<HelpSearchMatch> {
  const query = rawQuery.trim().toLowerCase();
  if (query === "") {
    return [];
  }

  const titleMatches: Array<HelpSearchMatch> = [];
  const sectionMatches: Array<HelpSearchMatch> = [];

  for (const topic of helpTopics) {
    const topicTitleHit =
      topic.title.toLowerCase().includes(query) || topic.summary.toLowerCase().includes(query);
    if (topicTitleHit) {
      titleMatches.push({
        key: `${topic.id}:topic`,
        topic,
        snippet: stripHelpFormatting(topic.summary),
      });
    }

    for (const section of topic.sections) {
      const headingHit =
        section.heading.toLowerCase().includes(query) ||
        section.shortLabel.toLowerCase().includes(query) ||
        (section.where?.toLowerCase().includes(query) ?? false);

      const snippet = snippetForSection(section, query, headingHit);
      if (snippet !== undefined) {
        const target = headingHit ? titleMatches : sectionMatches;
        target.push({
          key: `${topic.id}:${section.id}`,
          topic,
          sectionId: section.id,
          matchedHeading: section.heading,
          ...(section.where === undefined ? {} : { where: section.where }),
          snippet,
        });
      }
    }

    if (topic.shortcutGroups !== undefined) {
      for (const group of topic.shortcutGroups) {
        const hits = group.items.filter(
          (item) =>
            item.label.toLowerCase().includes(query) ||
            (item.note?.toLowerCase().includes(query) ?? false) ||
            group.heading.toLowerCase().includes(query),
        );
        if (hits.length > 0) {
          const preview = hits
            .slice(0, 3)
            .map((item) => `${item.label} (${item.keys.join("")})`)
            .join(" · ");
          sectionMatches.push({
            key: `${topic.id}:keys:${group.id}`,
            topic,
            matchedHeading: group.heading,
            snippet: preview,
          });
        }
      }
    }
  }

  return [...titleMatches, ...sectionMatches];
}
