import { Option, Result, Schema } from "effect";
import { parse as parseToml } from "effect/encoding/Toml";
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { readFileBytesNoFollowAsync } from "../../studio/studioContainedFile.ts";

/**
 * The names of the packages a project says it needs. Reads only the files named
 * here, in the folder and in the packages of a monorepo, and never follows a
 * link: nothing else in the folder is opened.
 *
 * Anyone can have written them, and no time limit stops main while it reads one.
 * So every expression here must take a time that only grows with the text.
 */

const maxManifestBytes = 128 * 1024;
const maxPackageFolders = 40;
const maxEntriesListed = 500;
const monorepoFolders = ["apps", "packages", "services"];

const Names = Schema.optional(Schema.Record(Schema.String, Schema.Unknown));
const decodePackageJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ dependencies: Names, devDependencies: Names })),
);
const decodeComposerJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ require: Names })),
);

const decodePyproject = Schema.decodeUnknownOption(
  Schema.Struct({
    project: Schema.optional(Schema.Struct({ dependencies: Schema.optional(Schema.Unknown) })),
    tool: Schema.optional(
      Schema.Struct({ poetry: Schema.optional(Schema.Struct({ dependencies: Names })) }),
    ),
  }),
);

const keysOf = (...groups: ReadonlyArray<Readonly<Record<string, unknown>> | undefined>) =>
  groups.flatMap((group) => Object.keys(group ?? {}));

const firstGroups = (text: string, pattern: RegExp): ReadonlyArray<string> =>
  [...text.matchAll(pattern)].flatMap(([, name]) => (name === undefined ? [] : [name]));

/** Each kind of manifest, and the names in one. A broken file names nothing. */
const manifests: Readonly<Record<string, (text: string) => ReadonlyArray<string>>> = {
  "package.json": (text) =>
    Option.match(decodePackageJson(text), {
      onNone: () => [],
      onSome: ({ dependencies, devDependencies }) => keysOf(dependencies, devDependencies),
    }),
  "composer.json": (text) =>
    Option.match(decodeComposerJson(text), {
      onNone: () => [],
      onSome: ({ require }) => keysOf(require),
    }),
  "requirements.txt": (text) => firstGroups(text, /^[ \t]*([A-Za-z0-9][\w.-]*)/gmu),
  "pyproject.toml": (text) =>
    // @effect-diagnostics-next-line unstableApiUsage:off
    Option.match(Option.flatMap(Result.getSuccess(parseToml(text)), decodePyproject), {
      onNone: () => [],
      // `dependencies = ["name>=1", …]`, and Poetry's table of `name = "1"`.
      onSome: ({ project, tool }) => [
        ...(Array.isArray(project?.dependencies) ? project.dependencies : []).flatMap(
          (one: unknown) =>
            typeof one === "string" ? (/^\s*([A-Za-z0-9][\w.-]*)/u.exec(one)?.[1] ?? []) : [],
        ),
        ...keysOf(tool?.poetry?.dependencies),
      ],
    }),
  Gemfile: (text) => firstGroups(text, /^[ \t]*gem[ \t]+["']([\w.-]+)["']/gmu),
  // `github.com/stripe/stripe-go/v82 v82.1.0`, in a list or after `require`. One with a comment
  // is there for another package.
  "go.mod": (text) =>
    text.split("\n").flatMap((line) => {
      const words = line.trim().split(/\s+/u);
      const [name = "", version = "", ...rest] = words[0] === "require" ? words.slice(1) : words;
      return rest.length === 0 &&
        /^v\d/u.test(version) &&
        name.slice(0, Math.max(0, name.indexOf("/"))).includes(".")
        ? [name.replace(/\/v\d+$/u, "")]
        : [];
    }),
};

const namesIn = async (folder: string, root: string): Promise<ReadonlyArray<string>> => {
  const names: Array<string> = [];
  for (const [file, read] of Object.entries(manifests)) {
    const result = await readFileBytesNoFollowAsync(
      path.join(folder, file),
      maxManifestBytes,
      root,
    );
    if (result.ok) {
      for (const name of read(new TextDecoder().decode(result.bytes))) {
        names.push(name);
      }
    }
  }
  return names;
};

/** The folders right inside `folder`, without hidden ones and links; none when it is a link. */
const foldersIn = async (folder: string, most: number): Promise<ReadonlyArray<string>> => {
  const found: Array<string> = [];
  let listed = 0;
  try {
    if (!(await lstat(folder)).isDirectory()) {
      return found;
    }
    for await (const entry of await opendir(folder)) {
      listed += 1;
      if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") {
        found.push(path.join(folder, entry.name));
      }
      if (found.length >= most || listed >= maxEntriesListed) {
        break;
      }
    }
  } catch {
    // Not there, or not to be read.
  }
  return found;
};

/** All package names in the manifests of `root`, in lower case. */
export const projectPackages = async (
  root: string,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> => {
  const names = new Set<string>();
  const add = async (folder: string) => {
    // A file that isn't there is found missing at once, so nothing else would let others have a turn.
    await setImmediate();
    if (signal.aborted) {
      return;
    }
    for (const name of await namesIn(folder, root)) {
      names.add(name.toLowerCase());
    }
  };
  await add(root);
  let left = maxPackageFolders;
  for (const parent of monorepoFolders) {
    if (signal.aborted) {
      break;
    }
    const folders = await foldersIn(path.join(root, parent), left);
    left -= folders.length;
    for (const folder of folders) {
      if (signal.aborted) {
        break;
      }
      await add(folder);
    }
    if (left <= 0) {
      break;
    }
  }
  return names;
};
