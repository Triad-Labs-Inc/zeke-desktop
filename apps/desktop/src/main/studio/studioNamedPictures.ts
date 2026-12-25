import { studioMimeTypeForPath, type StudioThreadMessage } from "@zeke/shared";
import { docImageKindOf, docImageProblem } from "@zeke/shared/docImageRules";
import { type GeneratedUiSpec, readSavedGeneratedUi } from "@zeke/shared/generatedUi";
import { savedStudioQuestion } from "@zeke/shared/studioQuestions";
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import type { VerifiedRunCaller } from "./runnerSupervisorTypes.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import { readFileBytesNoFollowAsync, resolveContainedLibraryFile } from "./studioContainedFile.ts";
import type { StudioDirectoriesService } from "./StudioDirectories.ts";
import { StudioCaptureError, type StudioFileCaptureController } from "./studioFileCapture.ts";
import { studioMaxImagePreviewBytes } from "./studioPreviewReader.ts";
import { blobVariantOf, pickLikelyCopies } from "./studioPrivatePaths.ts";
import { type LocatedWorkFile, locateWorkFile } from "./studioWorkScan.ts";

/**
 * Lets an agent name a picture of a question the way it knows it: by a path in
 * its working folder, or by the name of a file in its thread's or project's
 * library. Which library file and version that is gets settled when the question
 * is asked, so what is saved, and what the window draws, never holds a path.
 */

/** One picture of the library, as a saved question names it. */
export interface LibraryPicture {
  readonly fileId: string;
  readonly versionNumber: number;
}

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const maxNameLength = 1_024;
/** How many files of one name an agent is given to choose from. */
const maxChoices = 5;

/**
 * A layout with a stand-in ID for each picture it names by `file`, so it can be
 * checked as a whole before any file is touched, and which name each stands for.
 */
export const nameLayoutPictures = <Layout extends { readonly elements: JsonObject }>(
  layout: Layout | undefined,
): {
  readonly layout: Layout | undefined;
  readonly names: ReadonlyMap<string, string>;
  readonly problems: ReadonlyArray<string>;
} => {
  const names = new Map<string, string>();
  const byName = new Map<string, string>();
  const problems: Array<string> = [];
  if (layout === undefined) {
    return { layout, names, problems };
  }
  const nameOption = (option: unknown, where: string): unknown => {
    if (!isObject(option) || !isObject(option["preview"])) return option;
    const { file, ...preview } = option["preview"];
    if (preview["kind"] !== "image" || file === undefined) return option;
    if (preview["fileId"] !== undefined || preview["versionNumber"] !== undefined) {
      problems.push(`${where}: give \`file\`, or \`fileId\` with \`versionNumber\`, not both.`);
      return option;
    }
    const name = typeof file === "string" ? file.trim() : "";
    if (name === "" || name.length > maxNameLength || name.includes("\0")) {
      problems.push(`${where}.file: must be the picture's path or name.`);
      return option;
    }
    const fileId = byName.get(name) ?? `named-${randomUUID()}`;
    byName.set(name, fileId);
    names.set(fileId, name);
    return { ...option, preview: { ...preview, fileId, versionNumber: 1 } };
  };
  const elements = Object.fromEntries(
    Object.entries(layout.elements).map(([key, element]) => {
      if (!isObject(element) || !isObject(element["props"])) return [key, element];
      const { options } = element["props"];
      if (!Array.isArray(options)) return [key, element];
      const named = options.map((option: unknown, index) =>
        nameOption(option, `${key}.options[${index}].preview`),
      );
      return [key, { ...element, props: { ...element["props"], options: named } }];
    }),
  );
  return { layout: { ...layout, elements }, names, problems };
};

/** A checked layout with each stand-in replaced by the picture it turned out to be. */
export const withLibraryPictures = (
  spec: GeneratedUiSpec,
  pictures: ReadonlyMap<string, LibraryPicture>,
): GeneratedUiSpec =>
  pictures.size === 0
    ? spec
    : {
        ...spec,
        elements: Object.fromEntries(
          Object.entries(spec.elements).map(([key, element]) => [
            key,
            element.type !== "Compare"
              ? element
              : {
                  ...element,
                  props: {
                    ...element.props,
                    options: element.props.options.map((option) => {
                      const { preview } = option;
                      const picture =
                        preview.kind === "image" ? pictures.get(preview.fileId) : undefined;
                      return picture === undefined
                        ? option
                        : { ...option, preview: { ...preview, ...picture } };
                    }),
                  },
                },
          ]),
        ),
      };

/** Every picture a layout shows. */
export const picturesIn = (spec: GeneratedUiSpec): ReadonlyArray<LibraryPicture> =>
  Object.values(spec.elements).flatMap((element) =>
    element.type !== "Compare"
      ? []
      : element.props.options.flatMap(({ preview }) =>
          preview.kind === "image"
            ? [{ fileId: preview.fileId, versionNumber: preview.versionNumber }]
            : [],
        ),
  );

/** The same for a saved question; none when it can't be read. */
export const picturesOfQuestion = (
  question: Pick<StudioThreadMessage, "payload">,
): ReadonlyArray<LibraryPicture> => {
  const reading = readSavedGeneratedUi(savedStudioQuestion(question));
  return reading.status === "ready" ? picturesIn(reading.spec) : [];
};

/** What to do about it, for the agent. */
export interface PictureRefusal {
  readonly ok: false;
  readonly message: string;
}
export type TakenPicture = { readonly ok: true; readonly picture: LibraryPicture } | PictureRefusal;
export type FoundPicture =
  /** It can be shown. `take` puts it in the library, unless it is there. */
  | { readonly ok: true; readonly take: Effect.Effect<TakenPicture, StudioStoreError> }
  | PictureRefusal;

export interface StudioNamedPictures {
  /** Finds and checks a picture, and changes nothing yet. */
  readonly find: (
    caller: Pick<VerifiedRunCaller, "scope" | "chatId" | "runId">,
    name: string,
  ) => Effect.Effect<FoundPicture, StudioStoreError>;
}

const no = (message: string): PictureRefusal => ({ ok: false, message });
const quoted = (name: string): string =>
  JSON.stringify(name.length > 120 ? `…${name.slice(-120)}` : name);

const rasterTypes: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const wanted = "Pictures are PNG, JPEG, GIF or WebP files";

/** Why the card could not show these bytes under this file name; it goes by the same rules. */
const pictureProblem = (name: string, relativePath: string, bytes: Uint8Array | null) => {
  if (bytes === null) {
    return `${quoted(name)} is larger than ${studioMaxImagePreviewBytes / 1024 / 1024} MB. Save a smaller copy and name that.`;
  }
  if (docImageKindOf(bytes) === null) {
    return `${quoted(name)} is not a picture that can be shown. ${wanted}; save it as one of those and name that.`;
  }
  if (!rasterTypes.has(studioMimeTypeForPath(relativePath))) {
    return `${quoted(name)} needs the ending of a picture. ${wanted}; save a copy ending in .png, .jpg, .gif or .webp and name that.`;
  }
  switch (docImageProblem(bytes)) {
    case null:
      return null;
    case "too-big":
    case "too-many-pixels":
      return `${quoted(name)} is too large. Save a smaller copy and name that.`;
    default:
      return `${quoted(name)} is damaged. Save it again.`;
  }
};

const unreadable = (name: string): string =>
  `${quoted(name)} can't be read. Check that it and its folder can be opened, or save a copy elsewhere in your working folder and name that.`;

const locateProblem = (
  name: string,
  located: Exclude<LocatedWorkFile, { readonly kind: "found" | "none" }>,
): string => {
  if (located.kind === "left_out") {
    return `${quoted(name)} is in a place Studio leaves out (${quoted(located.part)} is ignored, a build folder or another repository). Save a copy elsewhere in your working folder and name that.`;
  }
  switch (located.kind) {
    case "outside":
      return `${quoted(name)} is outside this thread's folder. Save a copy in your working folder and name that.`;
    case "symlink":
      return `${quoted(name)} is a link. Save a copy of the picture itself in your working folder and name that.`;
    case "unreadable":
      return unreadable(name);
    default:
      return `${quoted(name)} is too large. Save a smaller copy and name that.`;
  }
};

export const makeStudioNamedPictures = (deps: {
  readonly store: StudioStoreService;
  readonly directories: StudioDirectoriesService;
  readonly takeWorkFile: StudioFileCaptureController["takeWorkFile"];
  /** Where a run at work works; `undefined` once it ended. */
  readonly workDirOf: (runId: string) => string | undefined;
}): StudioNamedPictures => {
  const { store, directories } = deps;

  /** Whether it is a private file (`.worktreeinclude`) copied into the worktree, moved or not. */
  const isPrivateCopy = (
    { scope, chatId }: Pick<VerifiedRunCaller, "scope" | "chatId">,
    located: Extract<LocatedWorkFile, { readonly kind: "found" }>,
    bytes: Uint8Array,
  ): Effect.Effect<boolean, StudioStoreError> =>
    Effect.gen(function* () {
      const chat = yield* store.getChat(scope, chatId);
      const files = [
        ...(yield* store.listChatPrivateFiles(scope, chatId)),
        // A reviewer works in the worktree of the thread it reads.
        ...(chat === undefined || chat.readsChatId === null
          ? []
          : yield* store.listChatPrivateFiles(scope, chat.readsChatId)),
      ];
      if (files.length === 0) return false;
      // A copy is saved with each line ending it could have, so its own bytes are enough to go by.
      const alike = files.find(
        ({ blobId, sizeBytes }) => blobId !== "" && sizeBytes === bytes.byteLength,
      );
      const entry = {
        name: located.file.relativePath,
        blobId: alike === undefined ? "" : blobVariantOf(Buffer.from(bytes), alike.blobId).blobId,
      };
      return pickLikelyCopies(located.workReal, { files, startCommit: null }, [entry]).length > 0;
    });

  const fromFolder = (
    caller: Pick<VerifiedRunCaller, "scope" | "chatId" | "runId">,
    name: string,
    located: Extract<LocatedWorkFile, { readonly kind: "found" }>,
  ): Effect.Effect<FoundPicture, StudioStoreError> =>
    Effect.gen(function* () {
      const { file, workReal } = located;
      const read = yield* Effect.promise(() =>
        readFileBytesNoFollowAsync(file.absolutePath, studioMaxImagePreviewBytes, workReal),
      );
      if (!read.ok && read.reason !== "too_large") {
        return no(unreadable(name));
      }
      const problem = pictureProblem(name, file.relativePath, read.ok ? read.bytes : null);
      if (problem !== null || !read.ok) {
        return no(problem ?? "");
      }
      if (yield* isPrivateCopy(caller, located, read.bytes)) {
        return no(`${quoted(name)} is a private file of the person's and can't be shown.`);
      }
      const { scope, chatId, runId } = caller;
      const expectedSha256 = createHash("sha256").update(read.bytes).digest("hex");
      const take = deps.takeWorkFile({ scope, chatId, runId, located, expectedSha256 }).pipe(
        Effect.catchIf(
          (error): error is StudioCaptureError => error instanceof StudioCaptureError,
          () => Effect.succeed(undefined),
        ),
        Effect.map((version): TakenPicture =>
          version === undefined
            ? no(
                `${quoted(name)} could not be saved, or changed meanwhile. Call again once it is done.`,
              )
            : {
                ok: true,
                picture: { fileId: version.fileId, versionNumber: version.versionNumber },
              },
        ),
      );
      return { ok: true, take };
    });

  const fromLibrary = (
    { scope, chatId }: Pick<VerifiedRunCaller, "scope" | "chatId">,
    name: string,
  ): Effect.Effect<FoundPicture, StudioStoreError> =>
    Effect.gen(function* () {
      const chat = yield* store.getChat(scope, chatId);
      const places = [
        { sourceChatId: chatId },
        ...(chat === undefined || chat.projectId === null ? [] : [{ projectId: chat.projectId }]),
      ];
      for (const place of places) {
        const files = yield* store.listLibraryFiles(scope, {
          ...place,
          named: name,
          limit: maxChoices + 1,
        });
        const [file, ...others] = files;
        if (file === undefined) continue;
        if (others.length > 0) {
          const choices: Array<string> = [];
          for (const each of files.slice(0, maxChoices)) {
            const [latest] = yield* store.listLibraryFileVersions(scope, each.fileId);
            if (latest !== undefined) {
              const { fileId, versionNumber } = latest;
              choices.push(
                `${JSON.stringify({ fileId, versionNumber })} (${each.relativePath}, saved ${each.updatedAt})`,
              );
            }
          }
          return no(
            files.length > maxChoices
              ? `The library has more than ${maxChoices} files named ${quoted(name)}. Instead of \`file\`, give one of the newest: ${choices.join("; ")}; or save a copy in your working folder and name that.`
              : `The library has ${files.length} files named ${quoted(name)}. Instead of \`file\`, give one of: ${choices.join("; ")}.`,
          );
        }
        const [latest] = yield* store.listLibraryFileVersions(scope, file.fileId);
        const resolved =
          latest === undefined
            ? undefined
            : yield* resolveContainedLibraryFile({
                store,
                directories,
                scope,
                fileId: file.fileId,
                versionNumber: latest.versionNumber,
              });
        const read =
          resolved?.ok === true
            ? yield* Effect.promise(() =>
                readFileBytesNoFollowAsync(
                  resolved.data.absolutePath,
                  studioMaxImagePreviewBytes,
                  directories.studioRoot,
                ),
              )
            : undefined;
        if (
          latest === undefined ||
          read === undefined ||
          (!read.ok && read.reason !== "too_large")
        ) {
          return no(`${quoted(name)} is in the library, but its file is missing. Save it again.`);
        }
        const problem = pictureProblem(name, file.relativePath, read.ok ? read.bytes : null);
        return problem === null
          ? {
              ok: true,
              take: Effect.succeed({
                ok: true,
                picture: { fileId: file.fileId, versionNumber: latest.versionNumber },
              }),
            }
          : no(problem);
      }
      return no(
        `No picture ${quoted(name)} in this thread's folder, nor in its or its project's library. Save it in your working folder and give its path from there.`,
      );
    });

  return {
    find: (caller, name) =>
      Effect.suspend(() => {
        const workDir = deps.workDirOf(caller.runId);
        const located: LocatedWorkFile =
          workDir === undefined ? { kind: "none" } : locateWorkFile(workDir, name);
        switch (located.kind) {
          case "found":
            return fromFolder(caller, name, located);
          case "none":
            return /^(?:[a-z][a-z0-9+.-]*:\/\/|data:)/iu.test(name)
              ? Effect.succeed(
                  no(
                    `${quoted(name)} is an address. Save the picture in your working folder and give its path.`,
                  ),
                )
              : fromLibrary(caller, name);
          default:
            return Effect.succeed(no(locateProblem(name, located)));
        }
      }),
  };
};
