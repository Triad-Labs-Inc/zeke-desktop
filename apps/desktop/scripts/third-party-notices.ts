import { Schema } from "effect";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { connectionDirectory } from "../src/connectionDirectory.ts";
import { thirdPartyNoticesFile } from "../src/thirdPartyNotices.ts";

/** Texts of packages that are published without one, from their repository. */
const licencesKeptHere: ReadonlyArray<{ readonly package: RegExp; readonly file: string }> = [
  { package: /^@opencode\/(?:client|protocol|schema)$/, file: "opencode.txt" },
  { package: /^lazy-val$/, file: "lazy-val.txt" },
];

const licenceFile =
  /^(?:licen[cs]e|copying|unlicense|notice|third[-_]?party[-_]?(?:licen[cs]es?|notices?))\b/i;
const noticeFile = /^(?:notice|third)/i;

/** The fields of a `package.json` read here; `license` was once an object. */
const decodeManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
      license: Schema.optional(Schema.Unknown),
    }),
  ),
);

export interface PackageNotice {
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  /** `null` when the package has none, and none is kept here. */
  readonly text: string | null;
}

/** The folder of the package a bundled file came from; `undefined` for our own code. */
export const packageFolderOf = (file: string): string | undefined =>
  /^(?!\0).*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+(?=[\\/])/.exec(
    file.replace(/\?.*$/, ""),
  )?.[0];

/** The licence some older packages print in their README alone, by its last heading. */
const licenceInReadme = (folder: string): string => {
  const readme = readdirSync(folder).find((file) => /^readme(?:\.md)?$/i.test(file));
  if (readme === undefined) return "";
  const section = /^#+ *licen[cs]e.*$[\s\S]*(?![\s\S])/im.exec(
    readFileSync(path.join(folder, readme), "utf8"),
  )?.[0];
  return section !== undefined && /permission|redistribution|licensed under/i.test(section)
    ? section.replace(/^.*\n/, "").trim()
    : "";
};

/** What `folder`'s package says of its licence. */
export const packageNoticeOf = (folder: string, desktopFolder: string): PackageNotice => {
  const manifest = decodeManifest(readFileSync(path.join(folder, "package.json"), "utf8"));
  const kept = licencesKeptHere.find((entry) => entry.package.test(manifest.name));
  const texts = (isNotice: boolean) =>
    readdirSync(folder)
      .filter((file) => licenceFile.test(file) && noticeFile.test(file) === isNotice)
      .map((file) => readFileSync(path.join(folder, file), "utf8").trim())
      .join("\n\n");
  // Notices about what a package holds of others say nothing of its own licence.
  const own =
    texts(false) ||
    (kept === undefined
      ? licenceInReadme(folder)
      : readFileSync(path.join(desktopFolder, "scripts/licences", kept.file), "utf8").trim());
  return {
    name: manifest.name,
    version: manifest.version,
    licence: typeof manifest.license === "string" ? manifest.license : "see below",
    text: own === "" ? null : `${own}\n\n${texts(true)}`.trim(),
  };
};

/** The marks in `src/renderer/lib/connectionMarks.ts` come from no package. */
const appMarksNotice = [
  "The marks of other companies' apps in Settings are their makers' own. The names and marks are their owners' trademarks, and only say which app is meant. Zeke Desktop is not affiliated with, or endorsed or sponsored by, any of them.",
  ...connectionDirectory.flatMap(({ trademark }) => trademark ?? []),
].join("\n\n");

/** The file's text: packages with the very same text share it. Throws for one without any. */
export const thirdPartyNoticesText = (packages: ReadonlyArray<PackageNotice>): string => {
  const without = packages.filter(({ text }) => text === null).map(({ name }) => name);
  if (without.length > 0) {
    throw new Error(
      `No licence text for ${without.join(", ")}, which the app holds. Add it from the package's repository to scripts/licences.`,
    );
  }
  const names = new Map<string, Set<string>>();
  for (const { name, version, licence, text } of packages) {
    const line = `${name} ${version} (${licence})`;
    names.set(text ?? "", (names.get(text ?? "") ?? new Set()).add(line));
  }
  const sections = [...names]
    .map(([text, lines]) => `${[...lines].toSorted().join("\n")}\n\n${text}\n`)
    .toSorted();
  return [
    "Zeke Desktop holds the open-source and other third-party software below, each under its own licence.\nThe licences of Electron and Chromium are beside this file.\n",
    ...sections,
    `${appMarksNotice}\n`,
  ].join(`\n${"-".repeat(80)}\n\n`);
};

/**
 * Collects the packages in everything one build makes, and writes the file with
 * the window's part, which electron-vite builds last. The build fails when a
 * package has no licence text. `collect` belongs in the main process's, the
 * preload's and the workers' plugins; `write` in the window's own. electron-vite
 * bundles its settings, so this file can't tell by itself where `apps/desktop` is.
 */
export const thirdPartyNotices = (desktopFolder: string) => {
  // Imported by a stylesheet and compiled away, so in no module and no asset.
  const folders = new Set([path.join(desktopFolder, "node_modules/tailwindcss")]);
  const add = (file: string) => {
    const folder = packageFolderOf(file);
    if (folder !== undefined) folders.add(folder);
  };
  const parts = new Set<string>();
  const collect = (part: string): Plugin => ({
    name: `zeke:third-party-notices-${part}`,
    generateBundle(_options, bundle) {
      parts.add(part);
      for (const output of Object.values(bundle)) {
        if (output.type === "asset") {
          output.originalFileNames
            .map((file) => path.resolve(desktopFolder, "src/renderer", file))
            .forEach(add);
        } else {
          for (const [id, { renderedLength }] of Object.entries(output.modules)) {
            // A stylesheet leaves its module empty.
            if (renderedLength > 0 || id.endsWith(".css")) add(id);
          }
        }
      }
    },
  });
  const write = (): Plugin => ({
    name: "zeke:third-party-notices",
    apply: "build",
    writeBundle: {
      sequential: true,
      order: "post",
      handler(options) {
        for (const part of ["main", "preload", "renderer", "worker"]) {
          if (!parts.has(part)) throw new Error(`The third-party notices miss the ${part} build.`);
        }
        const out = path.resolve(options.dir ?? "", "..");
        mkdirSync(out, { recursive: true });
        writeFileSync(
          path.join(out, thirdPartyNoticesFile),
          thirdPartyNoticesText(
            [...folders].map((folder) => packageNoticeOf(folder, desktopFolder)),
          ),
        );
      },
    },
  });
  return { collect, write };
};
