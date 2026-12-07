/**
 * The marks unread this app posted, by the `markId` it made for each.
 * The server echoes the id in its answer and in the room's `ChannelUnread`
 * notice, which reaches this app too, in either order: the first of the
 * two is taken, the second dropped. A notice with an id not posted here
 * is a mark from another computer.
 *
 * At most {@link ownUnreadMarksKept} are kept, the newest, so an answer or
 * echo that never comes (a lost connection, a failed post) is forgotten in
 * time.
 */

/** One mark posted from here, and whether its answer or echo was taken. */
interface OwnUnreadMark {
  readonly id: string;
  readonly taken: boolean;
}

export type OwnUnreadMarks = ReadonlyArray<OwnUnreadMark>;

export const noOwnUnreadMarks: OwnUnreadMarks = [];

export const ownUnreadMarksKept = 16;

/**
 * What a mark unread with some `markId` is to this app: the first arrival
 * of one posted here, the second (already taken), or one posted elsewhere.
 */
export type UnreadMarkArrival = "own" | "repeat" | "elsewhere";

/** Keeps `markId`, about to be posted, waiting for its answer and echo. */
export const withOwnUnreadMark = (marks: OwnUnreadMarks, markId: string): OwnUnreadMarks =>
  [...marks, { id: markId, taken: false }].slice(-ownUnreadMarksKept);

/**
 * Says what the mark `markId` is ({@link UnreadMarkArrival}) and keeps
 * track: the first arrival of an own mark is noted taken, the second
 * forgets it, since nothing else will come.
 */
export const arrivalOf = (
  marks: OwnUnreadMarks,
  markId: string,
): readonly [UnreadMarkArrival, OwnUnreadMarks] => {
  const index = marks.findIndex((mark) => mark.id === markId);
  const mark = marks[index];
  if (mark === undefined) {
    return ["elsewhere", marks];
  }
  if (mark.taken) {
    return ["repeat", marks.filter((_, at) => at !== index)];
  }
  return ["own", marks.map((each, at) => (at === index ? { id: each.id, taken: true } : each))];
};
