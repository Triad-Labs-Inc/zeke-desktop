import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  clearStudioPlaces,
  studioPlaces,
  type StudioPlaceTarget,
  studioPlacesOf,
} from "../../lib/studioPlaces.ts";
import {
  candidatesOf,
  type ChannelsController,
  channelsOf,
  knownChannelsOf,
} from "../../lib/useChannels.ts";
import type { DocsController } from "../../lib/useDocs.ts";
import { type MembersController, membersOf } from "../../lib/useMembers.ts";
import type { WorkspacePageController } from "../../lib/useWorkspacePage.ts";
import type { AccountWorkspace } from "../../lib/workspaces.ts";

const nothing: ReadonlyArray<never> = [];

/**
 * Hands Studio what of the workspace its messages can name (`studioPlaces.ts`), and draws nothing.
 * A component of its own, so a new message or a change in a list doesn't draw Studio again.
 */
export function StudioPlacesSource({
  entry,
  channels,
  members,
  docs,
  pages,
}: {
  readonly entry: AccountWorkspace;
  readonly channels: ChannelsController;
  readonly members: MembersController;
  readonly docs: DocsController;
  readonly pages: WorkspacePageController;
}): null {
  const viewerId = entry.accountId;
  const shownChannels = channelsOf(channels, entry);
  // A guest knows only the people they share a channel with, as when they start a message.
  const people =
    entry.workspace.role === "guest"
      ? candidatesOf(channels, entry)?.people
      : membersOf(members, entry)?.members;
  const spaceList = docs.spaces.workspace?.spaces;
  const docList = docs.workspace?.docs;
  const places = useMemo(
    () =>
      studioPlacesOf({
        viewerId,
        spaces: spaceList ?? nothing,
        docs: docList ?? nothing,
        channels: knownChannelsOf(shownChannels),
        people: people ?? nothing,
      }),
    [viewerId, spaceList, docList, shownChannels, people],
  );

  const controllers = useRef({ docs, pages });
  useLayoutEffect(() => {
    controllers.current = { docs, pages };
  });
  useLayoutEffect(() => {
    const open = ({ kind, id }: StudioPlaceTarget) => {
      const { docs: docsNow, pages: pagesNow } = controllers.current;
      if (kind === "space") {
        docsNow.showSpaces({ kind: "space", spaceId: id });
        pagesNow.go("docs");
      } else if (kind === "doc") {
        docsNow.open(id);
        pagesNow.go("docs");
      } else if (kind !== "person") {
        pagesNow.open({ place: kind === "dm" ? "dms" : "home", channelId: id });
      }
    };
    studioPlaces.setState({ places, open });
  }, [places]);
  useEffect(() => clearStudioPlaces, []);
  return null;
}
