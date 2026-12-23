import {
  docPresenceColorOf,
  docPresenceDarkTintPercent,
  docPresenceInitial,
  docPresenceLabel,
  docPresenceName,
} from "@zeke/shared/docPresence";
import {
  type DocPresencePerson,
  type DocRemoteCursor,
  docCursorHasPlace,
  docMaxCursorConnections,
} from "@zeke/shared/docSyncProtocol";
import type { EditorTheme } from "./docEditorBridge.ts";

/**
 * Who else is in an open doc, as the doc screen's header shows them (Paper
 * M2, M3, M10, M11), and the others' cursors the editor draws, as pure
 * functions, so Vitest checks them without React Native.
 *
 * As on the desktop (`doc-presence.tsx`, `useDocSession.ts`): the room
 * lists each person once, in its order; the faces are everyone but the
 * person themself, each in the colour of their cursor
 * (`@zeke/shared/docPresence`), and nobody shows while the doc is not
 * live.
 */

/** Circles the header shows at most, a `+N` among them; the label still counts everyone. */
export const maxPresenceFaces = 3;

const nobody: ReadonlyArray<DocPresencePerson> = [];

/** Everyone in the doc but the person themself (`viewerId`), in the room's order. */
export const othersInDoc = (
  people: ReadonlyArray<DocPresencePerson>,
  viewerId: string,
): ReadonlyArray<DocPresencePerson> => {
  const others = people.filter((person) => person.userId !== viewerId);
  return others.length === 0 ? nobody : others;
};

const hexPattern = /^#([0-9a-f]{6})$/i;

/**
 * `percent` of `color` over `ground`, as one opaque colour: what the
 * desktop's `color-mix(… transparent)` shows over the page, solid, so a
 * face stacked over another never shows the one under it.
 */
export const mixOver = (color: string, ground: string, percent: number): string => {
  const top = hexPattern.exec(color)?.[1];
  const under = hexPattern.exec(ground)?.[1];
  if (top === undefined || under === undefined) {
    return color;
  }
  const channel = (offset: number) => {
    const a = Number.parseInt(top.slice(offset, offset + 2), 16);
    const b = Number.parseInt(under.slice(offset, offset + 2), 16);
    return Math.round((a * percent + b * (100 - percent)) / 100)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(2)}${channel(4)}`.toUpperCase();
};

/** One face: a 28pt circle ringed in the person's colour, with their initial. */
export interface PresenceFace {
  readonly userId: string;
  readonly name: string;
  readonly initial: string;
  /** The ring: the colour of their caret and name flag. */
  readonly ring: string;
  /** The fill: their light tint, or in the dark theme their colour, faint, over the surface. */
  readonly fill: string;
}

export const presenceFaceOf = (
  person: DocPresencePerson,
  theme: EditorTheme,
  surface: string,
): PresenceFace => {
  const color = docPresenceColorOf(person.userId);
  const name = docPresenceName(person.name);
  return {
    userId: person.userId,
    name,
    initial: docPresenceInitial(name),
    ring: color.strong,
    fill:
      theme === "dark" ? mixOver(color.strong, surface, docPresenceDarkTintPercent) : color.tint,
  };
};

/** What the header shows for the others in the doc. */
export interface PresenceStack {
  readonly faces: ReadonlyArray<PresenceFace>;
  /** How many more are here than faces show, as `+N`; 0 for none. */
  readonly more: number;
  /** Everyone, in words, for VoiceOver; `null` while nobody else is here. */
  readonly label: string | null;
}

/**
 * Up to {@link maxPresenceFaces} faces; past that, one fewer face and a
 * `+N` in the last place, so the stack never grows wider on a small phone.
 */
export const presenceStackOf = (
  others: ReadonlyArray<DocPresencePerson>,
  theme: EditorTheme,
  surface: string,
): PresenceStack => {
  const shown = others.length <= maxPresenceFaces ? others : others.slice(0, maxPresenceFaces - 1);
  return {
    faces: shown.map((person) => presenceFaceOf(person, theme, surface)),
    more: others.length - shown.length,
    label: docPresenceLabel(others.map((person) => docPresenceName(person.name))),
  };
};

// --- The others' cursors ------------------------------------------------------

/** The others' cursors by connection: one person with two devices has two. */
export type RemoteCursors = ReadonlyMap<string, DocRemoteCursor>;

export const noCursors: RemoteCursors = new Map();

const samePlace = (a: object | undefined, b: object | undefined) =>
  a === b || JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const sameCursor = (a: DocRemoteCursor, b: DocRemoteCursor) =>
  a.userId === b.userId &&
  a.name === b.name &&
  a.anchor === b.anchor &&
  a.head === b.head &&
  samePlace(a.cells, b.cells) &&
  samePlace(a.slides, b.slides) &&
  samePlace(a.board, b.board);

/**
 * `cursors` with `cursor` kept, or its connection's forgotten when it has
 * no place (it left the doc): no prose positions, cells, slide or board
 * (`docCursorHasPlace`), as the desktop's cursor store does. Answers
 * `cursors` itself when nothing changed.
 */
export const withCursor = (cursors: RemoteCursors, cursor: DocRemoteCursor): RemoteCursors => {
  const known = cursors.get(cursor.connectionId);
  if (!docCursorHasPlace(cursor)) {
    if (known === undefined) {
      return cursors;
    }
    const next = new Map(cursors);
    next.delete(cursor.connectionId);
    return next;
  }
  if (known !== undefined && sameCursor(known, cursor)) {
    return cursors;
  }
  // No more than a `Presence` frame may list: the page's message stays bounded.
  if (known === undefined && cursors.size >= docMaxCursorConnections) {
    return cursors;
  }
  return new Map(cursors).set(cursor.connectionId, cursor);
};

/**
 * `cursors` without those whose connection the room no longer lists (it
 * forgot them while it hibernated). Answers `cursors` itself when none went.
 */
export const prunedCursors = (
  cursors: RemoteCursors,
  connectionIds: ReadonlyArray<string>,
): RemoteCursors => {
  const allowed = new Set(connectionIds);
  const kept = [...cursors].filter(([connectionId]) => allowed.has(connectionId));
  return kept.length === cursors.size ? cursors : new Map(kept);
};
