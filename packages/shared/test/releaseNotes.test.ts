import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import {
  compareReleaseVersions,
  parseReleaseNotes,
  releaseBulletsMax,
} from "../src/releaseNotes.ts";
import { decodePublishedReleaseNotes } from "../src/index.ts";

const notesOf = (text: string) => {
  const reading = parseReleaseNotes(text);
  if (!reading.ok) {
    assert.fail(reading.refusal);
  }
  return reading.notes;
};

const refusalOf = (text: string) => {
  const reading = parseReleaseNotes(text);
  if (reading.ok) {
    assert.fail(`read: ${JSON.stringify(reading.notes)}`);
  }
  return reading.refusal;
};

const bullets = (count: number, word = "Change") =>
  Array.from({ length: count }, (_, index) => `- ${word} ${index + 1}`).join("\n");

describe("parseReleaseNotes", () => {
  it("reads a headline and its changes", () => {
    assert.deepStrictEqual(notesOf("New things.\n\n- One\n- Two\n"), {
      headline: "New things.",
      changes: ["One", "Two"],
      fixed: [],
    });
  });

  it("reads the fixes after the changes", () => {
    assert.deepStrictEqual(notesOf("New things.\n\n- One\n\n## Fixed\n\n- A fix\n- Another\n"), {
      headline: "New things.",
      changes: ["One"],
      fixed: ["A fix", "Another"],
    });
  });

  it("keeps Markdown characters and HTML entities as the plain text they are", () => {
    const notes = notesOf("Use `code` and **bold** & co.\n\n- *stars* and [brackets] and &lt;\n");
    assert.strictEqual(notes.headline, "Use `code` and **bold** & co.");
    assert.deepStrictEqual(notes.changes, ["*stars* and [brackets] and &lt;"]);
  });

  it("allows the longest headline and bullets, and twelve bullets per list", () => {
    const headline = "h".repeat(120);
    const bullet = "b".repeat(200);
    const notes = notesOf(
      `${headline}\n\n- ${bullet}\n${bullets(11)}\n\n## Fixed\n\n${bullets(releaseBulletsMax, "Fix")}\n`,
    );
    assert.strictEqual(notes.headline, headline);
    assert.strictEqual(notes.changes.length, 12);
    assert.strictEqual(notes.changes[0], bullet);
    assert.strictEqual(notes.fixed.length, 12);
  });

  it("refuses a file that does not end with exactly one newline", () => {
    assert.match(refusalOf(""), /end with one newline/);
    assert.match(refusalOf("New.\n\n- One"), /end with one newline/);
    assert.match(refusalOf("New.\n\n- One\n\n"), /not an empty line/);
  });

  it("refuses carriage returns, naming the line", () => {
    assert.strictEqual(
      refusalOf("New.\n\n- One\r\n- Two\n"),
      "Line 3 ends with a carriage return; use LF line ends only.",
    );
  });

  it("refuses a headline that is empty, too long, a heading or a bullet", () => {
    assert.match(refusalOf("\n\n- One\n"), /^Line 1 \(the headline\) is empty/);
    assert.match(refusalOf(`${"h".repeat(121)}\n\n- One\n`), /longer than 120/);
    assert.match(refusalOf("# New\n\n- One\n"), /^Line 1 .*starts with # or -/);
    assert.match(refusalOf("- New\n\n- One\n"), /^Line 1 .*starts with # or -/);
    assert.match(refusalOf(" New\n\n- One\n"), /^Line 1 .*space/);
    assert.match(refusalOf("New \n\n- One\n"), /^Line 1 .*space/);
  });

  it("refuses a second line that is not empty, or a missing list", () => {
    assert.strictEqual(refusalOf("New.\n"), "Line 2 must be empty, after the headline.");
    assert.strictEqual(
      refusalOf("New.\nMore.\n- One\n"),
      "Line 2 must be empty, after the headline.",
    );
    assert.match(refusalOf("New.\n\nNot a bullet.\n"), /^Line 3 must be a bullet/);
    assert.match(refusalOf("New.\n\n-One\n"), /^Line 3 must be a bullet/);
  });

  it("refuses bullets that are empty, too long, nested or spaced", () => {
    assert.match(refusalOf("New.\n\n- \n"), /^Line 3: the bullet is empty/);
    assert.match(refusalOf(`New.\n\n- ${"b".repeat(201)}\n`), /^Line 3: .*longer than 200/);
    assert.match(
      refusalOf("New.\n\n- One\n  - Nested\n"),
      /^Line 4 must be a bullet, or the empty line/,
    );
    assert.match(refusalOf("New.\n\n-  Two spaces\n"), /^Line 3: .*space/);
    assert.match(refusalOf("New.\n\n- Trailing \n"), /^Line 3: .*space/);
  });

  it("refuses a thirteenth bullet in either list", () => {
    assert.match(refusalOf(`New.\n\n${bullets(13)}\n`), /^Line 15: a list holds at most 12/);
    assert.match(
      refusalOf(`New.\n\n- One\n\n## Fixed\n\n${bullets(13, "Fix")}\n`),
      /^Line 19: a list holds at most 12/,
    );
  });

  it("refuses an empty line inside a list, and any heading but Fixed", () => {
    assert.match(refusalOf("New.\n\n- One\n\n- Two\n"), /^Line 5 must be "## Fixed"/);
    assert.match(refusalOf("New.\n\n- One\n\n## Added\n\n- Two\n"), /^Line 5 must be "## Fixed"/);
    assert.match(refusalOf("New.\n\n- One\n\n### Fixed\n\n- Two\n"), /^Line 5 must be "## Fixed"/);
    assert.match(refusalOf("New.\n\n- One\n## Fixed\n\n- Two\n"), /^Line 4 must be a bullet, or/);
  });

  it("refuses a Fixed heading without its empty line or its bullets, and anything after them", () => {
    assert.match(refusalOf("New.\n\n- One\n\n## Fixed\n- Two\n"), /^Line 6 must be empty/);
    assert.match(refusalOf("New.\n\n- One\n\n## Fixed\n\nText\n"), /^Line 7 must be a bullet/);
    assert.match(
      refusalOf("New.\n\n- One\n\n## Fixed\n\n- Two\n\n## Fixed\n\n- Three\n"),
      /^Line 8 must be a bullet; nothing follows the fixes/,
    );
  });

  it("refuses HTML, links, images and control characters", () => {
    assert.match(refusalOf("New <b>bold</b>.\n\n- One\n"), /< or >/);
    assert.match(refusalOf("New.\n\n- A <script> tag\n"), /< or >/);
    assert.match(refusalOf("New.\n\n- An arrow ->\n"), /< or >/);
    assert.match(refusalOf("New.\n\n- A [link](https://example.com)\n"), /\]\(/);
    assert.match(refusalOf("New.\n\n- An ![image](x.png)\n"), /\]\(/);
    assert.match(refusalOf("New\u0007.\n\n- One\n"), /control character/);
    assert.match(refusalOf("New.\n\n- Tab\there\n"), /control character/);
    assert.match(refusalOf("New.\n\n- Reversed \u202Etext\n"), /control character/);
    assert.match(refusalOf("New.\n\n- Line\u2028separator\n"), /control character/);
  });
});

describe("compareReleaseVersions", () => {
  it("orders by number, part by part", () => {
    assert.isBelow(compareReleaseVersions("0.1.2", "0.1.10"), 0);
    assert.isAbove(compareReleaseVersions("1.0.0", "0.99.99"), 0);
    assert.strictEqual(compareReleaseVersions("2.3.4", "2.3.4"), 0);
  });
});

const release = (version: string, date: string | null = "2026-11-29") => ({
  version,
  date,
  headline: "New things.",
  changes: ["One"],
  fixed: [],
});

const decode = (value: unknown) => decodePublishedReleaseNotes(JSON.stringify(value));

describe("decodePublishedReleaseNotes", () => {
  it("reads releases newest first, with or without a day, dropping fields it does not know", () => {
    const decoded = decode({
      version: 1,
      releases: [{ ...release("0.1.2"), extra: "x" }, release("0.1.1", null)],
      later: true,
    });
    assert.isTrue(Option.isSome(decoded));
    if (Option.isSome(decoded)) {
      assert.deepStrictEqual(decoded.value, {
        version: 1,
        releases: [release("0.1.2"), release("0.1.1", null)],
      });
    }
    assert.isTrue(Option.isSome(decode({ version: 1, releases: [] })));
  });

  it("refuses anything the notes files could not hold", () => {
    const refused = [
      { version: 2, releases: [] },
      { version: 1, releases: [release("0.1.1"), release("0.1.2")] },
      { version: 1, releases: [release("0.1.2"), release("0.1.2")] },
      { version: 1, releases: [release("1.0")] },
      { version: 1, releases: [release("0.1.2", "29/11/2026")] },
      { version: 1, releases: [release("0.1.2", "2026-02-30")] },
      { version: 1, releases: [{ ...release("0.1.2"), headline: "<b>x</b>" }] },
      { version: 1, releases: [{ ...release("0.1.2"), headline: "h".repeat(121) }] },
      { version: 1, releases: [{ ...release("0.1.2"), changes: [] }] },
      { version: 1, releases: [{ ...release("0.1.2"), changes: ["[a](b)"] }] },
      { version: 1, releases: [{ ...release("0.1.2"), changes: Array(13).fill("x") }] },
      { version: 1, releases: [{ ...release("0.1.2"), fixed: ["b".repeat(201)] }] },
      {
        version: 1,
        releases: Array.from({ length: 201 }, (_, index) => release(`0.0.${201 - index}`)),
      },
    ];
    for (const value of refused) {
      assert.isTrue(Option.isNone(decode(value)), JSON.stringify(value).slice(0, 120));
    }
    assert.isTrue(Option.isNone(decodePublishedReleaseNotes("{not json")));
  });

  it("holds two hundred releases", () => {
    const releases = Array.from({ length: 200 }, (_, index) => release(`0.0.${200 - index}`));
    assert.isTrue(Option.isSome(decode({ version: 1, releases })));
  });
});
