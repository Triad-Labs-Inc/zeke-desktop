import type { DocKind } from "@zeke/shared";
import { personalPlace } from "@zeke/shared/agentSpaceReading";
import { conversationTitleOf } from "@zeke/shared/conversationTitles";
import type { StudioLinkTarget } from "@zeke/shared/studioLinks";
import { createStore } from "zustand/vanilla";
import type { DocEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "./docsSidebar.ts";
import type { StudioSendSource } from "./studioSendPlaces.ts";
import type { SearchOpening } from "./useWorkspacePage.ts";
import { docKindOf, kindLabel } from "./spaces.ts";
import type { ChannelEntry } from "./useChannels.ts";
import type { SpaceSummaryEncoded } from "./useSpaces.ts";

/**
 * What of the workspace a Studio message can name: its Spaces, their documents and those in
 * Personal, and
 * the channels, direct messages and people the person sees. Studio's own store holds only what
 * is on this computer, so the window hands these over while Studio is open
 * (`studio-places.tsx`), from the lists it holds anyway.
 */

export type StudioPlaceTarget = Exclude<
  StudioLinkTarget,
  { readonly kind: "thread" } | { readonly kind: "project" }
>;

export interface StudioPlace {
  readonly target: StudioPlaceTarget;
  readonly title: string;
  /** What it is, and where: "Doc in Design". */
  readonly detail: string;
  /** A document's kind, for its icon. */
  readonly docKind?: DocKind;
  /** A channel only its people see. */
  readonly isPrivate?: boolean;
}

export interface StudioPlaces {
  readonly places: ReadonlyArray<StudioPlace>;
  /** Shows one in the window; `null` while nothing can. A person is never shown. */
  readonly open: ((target: StudioPlaceTarget) => void) | null;
  /** Shows a message where it was written; `null` while nothing can. */
  readonly openMessage: ((opening: SearchOpening) => void) | null;
  /** For when `@` is about to be used: asks again for people the window could not read. */
  readonly retryPeople: (() => void) | null;
  /** What a passage of a reply can be sent to (`studioSendPlaces.ts`); `null` while unknown. */
  readonly sendSource: StudioSendSource | null;
}

const none: StudioPlaces = {
  places: [],
  open: null,
  openMessage: null,
  retryPeople: null,
  sendSource: null,
};

export const studioPlaces = createStore<StudioPlaces>(() => none);

export const clearStudioPlaces = (): void => studioPlaces.setState(none, true);

export const isStudioPlaceTarget = (target: StudioLinkTarget): target is StudioPlaceTarget =>
  target.kind !== "thread" && target.kind !== "project";

let indexed: {
  readonly places: ReadonlyArray<StudioPlace>;
  readonly byId: ReadonlyMap<string, StudioPlace>;
} | null = null;

/** The place a link names, while the person sees it. */
export const studioPlaceOf = (
  { places }: Pick<StudioPlaces, "places">,
  { kind, id }: StudioLinkTarget,
): StudioPlace | undefined => {
  if (indexed?.places !== places) {
    indexed = {
      places,
      byId: new Map(places.map((place) => [`${place.target.kind}_${place.target.id}`, place])),
    };
  }
  return indexed.byId.get(`${kind}_${id}`);
};

export interface StudioPlacesSource {
  readonly viewerId: string;
  readonly spaces: ReadonlyArray<Pick<SpaceSummaryEncoded, "id" | "name">>;
  readonly docs: ReadonlyArray<Pick<DocEncoded, "id" | "title" | "kind" | "spaceId" | "isOwner">>;
  /** The person's channels and direct messages; one they are not in is left out. */
  readonly channels: ReadonlyArray<ChannelEntry>;
  readonly people: ReadonlyArray<{ readonly userId: string; readonly name: string }>;
}

/** All of them, each kind in the order the window lists it. A doc shared with the person is none. */
export const studioPlacesOf = ({
  viewerId,
  spaces,
  docs,
  channels,
  people,
}: StudioPlacesSource): ReadonlyArray<StudioPlace> => {
  const spaceNames = new Map(spaces.map(({ id, name }) => [id, name]));
  const counts = new Map<string, number>();
  const items = docs.flatMap((doc): ReadonlyArray<StudioPlace> => {
    // Older servers don't say.
    if (doc.spaceId === undefined) return [];
    const placeName =
      doc.spaceId !== null
        ? spaceNames.get(doc.spaceId)
        : doc.isOwner
          ? personalPlace.name
          : undefined;
    if (placeName === undefined) return [];
    if (doc.spaceId !== null) counts.set(doc.spaceId, (counts.get(doc.spaceId) ?? 0) + 1);
    const docKind = docKindOf(doc);
    return [
      {
        target: { kind: "doc", id: doc.id },
        title: docTitleOf(doc.title),
        detail: `${kindLabel(docKind)} in ${placeName}`,
        docKind,
      },
    ];
  });
  const itemCount = (spaceId: string) => {
    const count = counts.get(spaceId) ?? 0;
    return `${count} ${count === 1 ? "item" : "items"}`;
  };
  return [
    ...spaces.map(({ id, name }): StudioPlace => ({
      target: { kind: "space", id },
      title: name,
      detail: `Space · ${itemCount(id)}`,
    })),
    ...items,
    ...channels.flatMap((channel): ReadonlyArray<StudioPlace> => {
      const { conversation } = channel;
      if (conversation !== null && conversation !== undefined) {
        const title = conversationTitleOf(conversation, viewerId);
        return [
          {
            target: { kind: "dm", id: channel.id },
            // The person's notes are with nobody.
            title: conversation.isNotes ? title : `DM with ${title}`,
            detail: "Lets the agent read this DM",
          },
        ];
      }
      if (!channel.isInChannel) return [];
      const isPrivate = channel.visibility === "private";
      return [
        {
          target: { kind: "channel", id: channel.id },
          title: channel.name,
          detail: isPrivate ? "Private channel" : "Channel",
          isPrivate,
        },
      ];
    }),
    ...people.map(({ userId, name }): StudioPlace => ({
      target: { kind: "person", id: userId },
      title: name,
      detail: "Person",
    })),
  ];
};
