import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  packageFolderOf,
  packageNoticeOf,
  thirdPartyNoticesText,
} from "../scripts/third-party-notices.ts";

const desktopFolder = path.join(import.meta.dirname, "..");
const root = mkdtempSync(path.join(tmpdir(), "zeke-notices-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A made-up package's folder, with the files given. */
const packageWith = (name: string, files: Readonly<Record<string, string>>): string => {
  const folder = path.join(root, "node_modules", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, "package.json"),
    JSON.stringify({ name, version: "1.2.3", license: "MIT" }),
  );
  for (const [file, text] of Object.entries(files)) writeFileSync(path.join(folder, file), text);
  return folder;
};

const noticeOf = (name: string, text: string) => ({
  name,
  version: "1.0.0",
  licence: "MIT",
  text,
});

const readmeOf = (name: string, readme: string) =>
  packageNoticeOf(packageWith(name, { "README.md": readme }), desktopFolder).text;

describe("the third-party notices", () => {
  it("finds the package a bundled file came from, and none for our own code", () => {
    const store = "/r/node_modules/.pnpm/zod@4.0.0/node_modules/zod";
    expect(packageFolderOf(`${store}/v4/index.js`)).toBe(store);
    expect(packageFolderOf("/r/node_modules/@json-render/core/dist/index.js?v=1")).toBe(
      "/r/node_modules/@json-render/core",
    );
    expect(packageFolderOf("/r/apps/desktop/src/main/index.ts")).toBeUndefined();
    expect(packageFolderOf("\0/r/node_modules/zod/index.js?commonjs-module")).toBeUndefined();
  });

  it("holds a package's licence, then what it says of the software inside it", () => {
    const folder = packageWith("both", {
      "THIRD-PARTY-NOTICES.md": "Holds parts of others",
      "LICENSE-MIT": "MIT words",
      "README.md": "Not a licence",
    });
    expect(packageNoticeOf(folder, desktopFolder)).toEqual({
      name: "both",
      version: "1.2.3",
      licence: "MIT",
      text: "MIT words\n\nHolds parts of others",
    });
  });

  it("refuses a package without a licence text, also one with notices alone", () => {
    for (const files of [{}, { NOTICE: "Holds parts of others" }, { LICENSE: " \n" }]) {
      const notice = packageNoticeOf(
        packageWith(`bare-${Object.keys(files).join("")}`, files),
        desktopFolder,
      );
      expect(notice.text).toBeNull();
      expect(() => thirdPartyNoticesText([notice])).toThrow(`No licence text for ${notice.name}`);
    }
  });

  it("takes a licence printed in the README alone, but no mere mention of one", () => {
    expect(readmeOf("old", "# old\n\n## License\n\nPermission is hereby granted")).toBe(
      "Permission is hereby granted",
    );
    expect(readmeOf("mention", "# mention\n\n## License\n\nMIT")).toBeNull();
  });

  it("takes the text kept here for a package published without one", () => {
    expect(packageNoticeOf(packageWith("@opencode/client", {}), desktopFolder).text).toContain(
      "MIT License",
    );
  });

  it("prints a text that packages share once, under all their names", () => {
    const printed = thirdPartyNoticesText([
      noticeOf("b", "Same"),
      noticeOf("c", "Other"),
      noticeOf("a", "Same"),
    ]);
    expect(printed).toContain("a 1.0.0 (MIT)\nb 1.0.0 (MIT)\n\nSame\n");
    expect(printed.match(/Same/g)).toHaveLength(1);
    expect(printed).toContain("c 1.0.0 (MIT)\n\nOther\n");
  });

  it("says what makers ask for the use of their marks", () => {
    const printed = thirdPartyNoticesText([]);
    for (const words of [
      "Airtable and the Airtable trademark are registered trademarks of Formagrid Inc dba Airtable.",
      "ClickUp is a trademark and service mark of Mango Technologies, Inc. DBA ClickUp, registered in the U.S. and in other countries.",
      "The Intercom name and logos are the trademarks or service marks of Intercom, Inc. or its affiliates in the U.S. and other countries.",
      "Vercel, the Vercel design, Next.js and related marks, designs and logos are trademarks or registered trademarks of Vercel, Inc. or its affiliates in the US and other countries.",
    ]) {
      expect(printed).toContain(words);
    }
  });
});
