import type { ConnectionToolGroup } from "@zeke/shared/connectionRules";

/**
 * The apps Zeke lists in Settings › Connections: how to reach each, and what
 * Zeke knows of its tools. Plain data, for main and the window alike. Zeke
 * sorts each tool itself; an app's own hints never do.
 */

export interface DirectoryTool {
  /** The app's own name for it. */
  readonly name: string;
  /** What people read. */
  readonly title: string;
  readonly group: ConnectionToolGroup;
}

export const directoryCategories = [
  "Plan and write",
  "Build and fix",
  "Customers",
  "Meetings and research",
] as const;
export type DirectoryCategory = (typeof directoryCategories)[number];

export interface DirectoryApp {
  readonly appId: string;
  readonly name: string;
  readonly maker: string;
  readonly url: string;
  /** Only a ready app is shown: its sign-in and tools were tried with Zeke. */
  readonly isReady: boolean;
  /** The month Zeke tried it, such as "December 2026". */
  readonly checkedIn: string;
  readonly category: DirectoryCategory;
  /** The line under its name in the list. */
  readonly summary: string;
  /** What an agent gets from it, in a sentence. */
  readonly about: string;
  /** One thing agents read there, with its article: "A design". */
  readonly thing: string;
  /** What each group's tools are about, such as "issues, projects and comments". */
  readonly topics: Readonly<Partial<Record<ConnectionToolGroup, string>>>;
  readonly tryAsking: ReadonlyArray<string>;
  /** The app itself can refuse changes, so the person may choose "Look up only". */
  readonly canLimitToReading: boolean;
  /** What isn't in here is blocked until the person looks at it, whatever the app says of it. */
  readonly tools: ReadonlyArray<DirectoryTool>;
}

const paper: DirectoryApp = {
  appId: "paper",
  name: "Paper",
  maker: "Paper",
  url: "https://mcp.paper.design",
  isReady: true,
  checkedIn: "December 2026",
  category: "Plan and write",
  summary: "Read and draw designs",
  about:
    "Your agents can read the exact sizes, colors and words of a design, and draw new screens beside it.",
  thing: "A design",
  topics: {},
  tryAsking: [
    "“Build the settings screen from this design.”",
    "“Draw a dark version of this page.”",
  ],
  canLimitToReading: false,
  // Nobody has compared Zeke's list with what the app really offers yet, and a tool sorted wrong
  // could delete unasked. Until then each one waits for the person.
  tools: [],
};

export const connectionDirectory: ReadonlyArray<DirectoryApp> = [paper];

export const readyApps: ReadonlyArray<DirectoryApp> = connectionDirectory.filter(
  (app) => app.isReady,
);
