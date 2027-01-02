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
  loadCandidates,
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
  const isGuest = entry.workspace.role === "guest";
  const candidates = candidatesOf(channels, entry);
  const needsCandidates = isGuest && shownChannels !== undefined;
  const hasNone = candidates === null;
  const memberList = membersOf(members, entry)?.members;
  const people = useMemo(
    () => (isGuest ? candidates?.people : memberList?.filter(({ accessEnded }) => !accessEnded)),
    [isGuest, candidates, memberList],
  );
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

  const sendSource = useMemo(
    () => ({ viewerId, channels: knownChannelsOf(shownChannels), people: people ?? nothing }),
    [viewerId, shownChannels, people],
  );

  const controllers = useRef({ docs, pages });
  const readPeople = useRef(() => {});
  const isReadingPeople = useRef(false);
  useLayoutEffect(() => {
    controllers.current = { docs, pages };
    readPeople.current = () => {
      const isMissing = candidates === null || candidates.status === "unreachable";
      // The list says "unreachable" all through another try, too.
      if (!needsCandidates || !isMissing || isReadingPeople.current) return;
      isReadingPeople.current = true;
      void loadCandidates(channels, entry).finally(() => {
        isReadingPeople.current = false;
      });
    };
  });
  // Never when a try fails, or it would go on for as long as the person is offline: after that,
  // opening Studio or using its message box tries again (`retryPeople`).
  useEffect(() => {
    if (needsCandidates) readPeople.current();
  }, [needsCandidates]);
  useEffect(() => {
    if (needsCandidates && hasNone) readPeople.current();
  }, [needsCandidates, hasNone]);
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
    studioPlaces.setState({
      places,
      open,
      openMessage: (opening) => controllers.current.pages.openMessage(opening),
      retryPeople: () => readPeople.current(),
      sendSource,
    });
  }, [places, sendSource]);
  // A layout effect, so that it runs before another workspace's component hands over its own.
  useLayoutEffect(() => clearStudioPlaces, []);
  return null;
}
