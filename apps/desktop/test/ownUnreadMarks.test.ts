import { assert, describe, it } from "@effect/vitest";
import {
  arrivalOf,
  noOwnUnreadMarks,
  ownUnreadMarksKept,
  withOwnUnreadMark,
} from "../src/main/unread/ownUnreadMarks.ts";

/** Which marks unread are this app's own, by their `markId`. */

describe("own marks unread", () => {
  it("takes the first arrival of a mark posted here and drops the second", () => {
    const posted = withOwnUnreadMark(noOwnUnreadMarks, "one");
    const [first, afterFirst] = arrivalOf(posted, "one");
    assert.strictEqual(first, "own");
    const [second, afterSecond] = arrivalOf(afterFirst, "one");
    assert.strictEqual(second, "repeat");
    // Nothing else comes for it: forgotten, and a third would be another computer's.
    assert.deepStrictEqual(afterSecond, []);
    assert.strictEqual(arrivalOf(afterSecond, "one")[0], "elsewhere");
  });

  it("knows a mark it never posted as another computer's, while its own is out", () => {
    const posted = withOwnUnreadMark(noOwnUnreadMarks, "one");
    const [arrival, after] = arrivalOf(posted, "two");
    assert.strictEqual(arrival, "elsewhere");
    assert.strictEqual(after, posted);
    assert.strictEqual(arrivalOf(after, "one")[0], "own");
  });

  it("keeps only the newest marks, so one never answered is forgotten in time", () => {
    let marks = noOwnUnreadMarks;
    for (let index = 0; index <= ownUnreadMarksKept; index += 1) {
      marks = withOwnUnreadMark(marks, `mark ${index}`);
    }
    assert.lengthOf(marks, ownUnreadMarksKept);
    assert.strictEqual(arrivalOf(marks, "mark 0")[0], "elsewhere");
    assert.strictEqual(arrivalOf(marks, `mark ${ownUnreadMarksKept}`)[0], "own");
  });
});
