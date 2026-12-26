import { screen, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import type { DocEncoded, DocFolderEncoded } from "../src/docsIpc.ts";
import { docsView } from "./fakeDocs.ts";
import { adaAccount, emptyChannels, emptyView, emptyWorkspaces } from "./fakeZeke.tsx";

/** The window tests' workspace for Docs: Ada in "Analytical Engine". */
export const engineId = "w-engine";

export const oneAccount = { ...emptyView, accounts: [adaAccount] };

export const workspacesAs = (role: WorkspaceRole = "member"): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type ChannelEncoded = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

export const channel = (
  id: string,
  name: string,
  visibility: "public" | "private" = "public",
): ChannelEncoded => ({
  id,
  name,
  visibility,
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
});

export const general = channel("c-general", "general");
export const launch = channel("c-launch", "launch");
export const leads = channel("c-leads", "eng-leads", "private");

export const channelsView = (
  channels: ReadonlyArray<ChannelEncoded> = [general, launch, leads],
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [...channels],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

/** Ada's docs view in the engine workspace. */
export const engineDocs = (
  docs: ReadonlyArray<DocEncoded>,
  folders: ReadonlyArray<DocFolderEncoded> = [],
  unsentDocIds: ReadonlyArray<string> = [],
) => docsView(adaAccount.id, engineId, docs, folders, unsentDocIds);

export const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
export const docsNav = () => within(sidebar()).getByRole("navigation", { name: "Spaces" });

/** Goes to Spaces (the Docs place) from the rail, and waits for its sidebar. */
export async function openDocsPlace(user: UserEvent) {
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: "Spaces" }));
  return within(await screen.findByRole("complementary", { name: "Workspace" })).findByRole(
    "navigation",
    { name: "Spaces" },
  );
}

/**
 * Goes to Spaces and clicks the doc called `title`: in the sidebar's list,
 * or on Shared with me for one someone else shared.
 */
export async function pickDoc(user: UserEvent, title: string) {
  const nav = await openDocsPlace(user);
  const name = new RegExp(`^${title}`);
  const own = within(nav).queryByRole("button", { name });
  if (own !== null) {
    await user.click(own);
    return;
  }
  await user.click(within(nav).getByRole("button", { name: "Shared with me" }));
  const main = await screen.findByRole("main", { name: "Shared with me" });
  await user.click(within(main).getByRole("button", { name }));
}

/**
 * Goes to Spaces (the Docs place) from the rail and waits for its sidebar, first opening it
 * over the page from its toggle where a window under 1,100 px folds it
 * away (F31b). Picking a doc or a Space there closes it again.
 */
export async function openDocsSidebar(user: UserEvent) {
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: "Spaces" }));
  const toggle = screen.queryByRole("button", { name: "Show Spaces sidebar" });
  if (toggle !== null) {
    await user.click(toggle);
  }
  return within(await screen.findByRole("complementary", { name: "Workspace" })).findByRole(
    "navigation",
    { name: "Spaces" },
  );
}

/**
 * jsdom does no layout. ProseMirror measures ranges to place the caret
 * and scroll it into view, so give ranges and the point lookup empty
 * answers, as `packages/doc-editor`'s tests do.
 */
export function installEditorShims() {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => null });
}
