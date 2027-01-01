import type { ConnectionToolGroup } from "@zeke/shared/connectionRules";

/** What Zeke knows of one app it lists. Plain data, for main and the window alike. */

export const directoryCategories = [
  "Plan and write",
  "Build and fix",
  "Customers",
  "Meetings and research",
] as const;
export type DirectoryCategory = (typeof directoryCategories)[number];

/** Why Zeke can't sign in to an app that has a server. */
export type UnsupportedReason =
  /** Its sign-in takes no new clients by itself (dynamic client registration). */
  | "no_registration"
  /** Its maker lets in only the clients on its own list. */
  | "only_approved_clients";

export type DirectoryAppState =
  /** Somebody signed in with Zeke and an agent used a tool of each group; the month they did. */
  | { readonly kind: "ready"; readonly checkedIn: string }
  /** Its server says it takes the sign-in Zeke has, and nobody has tried it with Zeke. */
  | { readonly kind: "awaiting_check" }
  | { readonly kind: "unsupported"; readonly reason: UnsupportedReason };

export interface DirectoryApp {
  readonly appId: string;
  readonly name: string;
  readonly maker: string;
  readonly url: string;
  /**
   * The same server, refusing changes by itself. Only where its maker documents one, since
   * "Look up only" is offered for it, and connects there.
   */
  readonly readOnlyUrl?: string;
  /** Every app is shown but the unsupported ones. */
  readonly state: DirectoryAppState;
  /** Where its maker writes about the server and its tools, and the day Zeke read it. */
  readonly source: { readonly urls: ReadonlyArray<string>; readonly readOn: string };
  readonly category: DirectoryCategory;
  /** The line under its name in the list. */
  readonly summary: string;
  /** What an agent gets from it, in a sentence. */
  readonly about: string;
  /** One thing agents read there, with its article: "A design". */
  readonly thing: string;
  /** What else people call what they do there; only search reads them. */
  readonly words: ReadonlyArray<string>;
  /** What each group's tools are about, such as "issues, projects and comments". */
  readonly topics: Readonly<Partial<Record<ConnectionToolGroup, string>>>;
  readonly tryAsking: ReadonlyArray<string>;
  /** What its maker asks to be said, word for word, wherever its name and mark are used. */
  readonly trademark?: string;
  /** Where its pages are, as "host" or "host/start-of-path"; subdomains count too. */
  readonly links: ReadonlyArray<string>;
  /** Packages that only a project using the app has, and what that says about the project. */
  readonly packages?: {
    readonly names: ReadonlyArray<string>;
    /** After the project's name: "sends its errors to Sentry". */
    readonly says: string;
  };
}

export const awaitingCheck: DirectoryAppState = { kind: "awaiting_check" };

export const isListedApp = ({ state }: Pick<DirectoryApp, "state">): boolean =>
  state.kind !== "unsupported";
