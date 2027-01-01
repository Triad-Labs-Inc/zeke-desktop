import { shownText } from "@zeke/shared/localServerRules";
import path from "node:path";

/**
 * Says what in another agent's setup is harmless. Only that is shown and kept; all the rest may
 * be secret and is left out, as a harmless word left out costs the person a moment, and a key
 * shown can't be taken back. So add a rule here only for what its form or its place proves, and
 * never one for what a secret looks like.
 *
 * Names are trusted for their place: a word where a program, a package, a file, a part of an
 * address or a name belongs is taken for one unless it looks random.
 */

const secretName =
  /key|token|secret|passw|passphrase|passcode|pwd|auth|cred|bearer|cookie|session|signature|jwt|dsn|webhook|private/u;
const shortSecretNames: ReadonlySet<string> = new Set([
  "pass",
  "pat",
  "pin",
  "otp",
  "sig",
  "sid",
  "header",
  "headers",
]);

/** Whether what comes after this name is a secret, even if it looks harmless. */
export const isSecretName = (name: string): boolean =>
  secretName.test(name.toLowerCase().replace(/[^a-z0-9]/gu, "")) ||
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .some((word) => shortSecretNames.has(word));

const knownTokens =
  /(?:^|[^A-Za-z0-9])(?:[spr]k[-_]|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|npm_|hf_|shpat_|ntn_|lin_api_|whsec_|AKIA|ASIA|AIza|ya29\.|eyJ)[A-Za-z0-9]{8}/u;
const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/iu;

const isMixed = (text: string) => /[0-9]/u.test(text) && /[A-Za-z]/u.test(text);
const hasAllKinds = (text: string) => isMixed(text) && /[a-z]/u.test(text) && /[A-Z]/u.test(text);

const isRandomWord = (word: string): boolean =>
  word.length >= 20 ||
  (word.length >= 12 && (isMixed(word) || /^[0-9]+$/u.test(word))) ||
  (word.length >= 8 && hasAllKinds(word)) ||
  (word.length >= 12 && (word.match(/[a-z][A-Z]/gu) ?? []).length >= 4) ||
  /^[A-Z]{16,}$/u.test(word);

/** A second look at what stands where a name belongs; the form of it is checked first. */
const looksRandom = (text: string): boolean => {
  // The one long word that is in the names of ordinary packages.
  const known = text.replace(/modelcontextprotocol/gu, "mcp");
  return (
    knownTokens.test(known) ||
    uuid.test(known) ||
    known.split(/[^A-Za-z0-9]+/u).some(isRandomWord) ||
    // Tokens whose alphabet has `-` and `_` in it.
    known
      .split(/[^A-Za-z0-9_-]+/u)
      .some(
        (run) =>
          run.length >= 16 && (hasAllKinds(run) || run.split(/[-_]+/u).filter(isMixed).length >= 3),
      )
  );
};

const isShort = (text: string, most = 64) => text.length <= most;

const environmentName = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/u;

export const isPlainEnvironmentName = (name: string): boolean =>
  isShort(name) && environmentName.test(name) && !looksRandom(name);

const reference = /\$\{|\{(?:env|file):/u;
const namedReference = /^(?:\$\{([A-Z0-9_]+)(?::-[^{}]*)?\}|\{env:([A-Z0-9_]+)\})/u;

/**
 * The variable in `${NAME}`, `${NAME:-other}` or `{env:NAME}`, which the agent fills in; `null`
 * for a reference in any other form, as its text may be the value, and `undefined` without one.
 * Like all patterns here it takes linear time, as a repository can hold any text at all.
 */
export const referencedName = (text: string): string | null | undefined => {
  const start = text.search(reference);
  if (start === -1) return undefined;
  const found = namedReference.exec(text.slice(start));
  const name = found?.[1] ?? found?.[2] ?? "";
  return isPlainEnvironmentName(name) ? name : null;
};

const knownHeaders = new Map(
  (
    "Accept API-Key Authorization Cookie Private-Token Proxy-Authorization User-Agent X-Access-Token " +
    "X-API-Key X-API-Token X-Auth-Key X-Auth-Token X-Goog-Api-Key X-Goog-User-Project"
  )
    .split(" ")
    .map((name) => [name.toLowerCase(), name]),
);

/** A well-known header in its usual spelling, or `null`: people put a value where a name belongs. */
export const knownHeader = (name: string): string | null =>
  knownHeaders.get(name.toLowerCase()) ?? null;

/** Some letters can't be seen, and would make a name look like another one. */
const isAllSeen = (text: string): boolean => shownText(text) === text;

/** What the person called a server, if it is nothing else. */
export const safeLabel = (name: string): string | null =>
  isShort(name, 100) &&
  /^[\p{L}\p{M}\p{N} ._@/()+-]+$/u.test(name) &&
  isAllSeen(name) &&
  name.trim() !== "" &&
  !/\b(?:bearer|basic)\s/iu.test(name) &&
  !looksRandom(name)
    ? name.trim()
    : null;

/** `-y` and `--read-only`, but not `-pvalue`, which may be a flag with its value. */
export const isPlainSwitch = (text: string): boolean =>
  /^-[A-Za-z]$/u.test(text) ||
  text === "--" ||
  (isShort(text) &&
    /^--[a-z]+(?:[A-Z][a-z]+)*(?:-[a-z]+(?:[A-Z][a-z]+)*)*$/u.test(text) &&
    !looksRandom(text));

/** Whether what follows a switch is a secret, however it is spelled and whatever that looks like. */
export const takesSecret = (text: string): boolean =>
  /^-[^=]*$/u.test(text) && (isSecretName(text) || /^(?:-H|-u|--user)$/u.test(text));

const startWords: ReadonlySet<string> = new Set([
  "stdio",
  "mcp",
  "serve",
  "server",
  "start",
  "run",
]);

/**
 * One of the fixed words that start a server, such as `stdio`. Not after a name of a secret, nor
 * after a switch of one letter, as `-p` and `-t` can take one too.
 */
export const isStartWord = (text: string, before: string | undefined): boolean =>
  startWords.has(text) &&
  (before === undefined || !(isSecretName(before) || /^-[A-Za-z]$/u.test(before)));

/** The last word of a switch that is followed by a file or folder, or by an address. */
const pathSwitch =
  /(?:^|-)(?:paths?|dirs?|director(?:y|ies)|files?|folders?|roots?|config|cwd|repository|output)$/u;
const addressSwitch = /(?:^|-)(?:url|uri|endpoint|address)$/u;

const wordsOf = (flag: string): string => flag.replace(/([a-z])([A-Z])/gu, "$1-$2").toLowerCase();
export const takesPath = (flag: string): boolean =>
  /^--./u.test(flag) && pathSwitch.test(wordsOf(flag));
export const takesAddress = (flag: string): boolean =>
  /^--./u.test(flag) && addressSwitch.test(wordsOf(flag));

/** `read-only` in `?read-only`, which says what the app is; a longer or mixed one may be a key. */
export const isPlainOption = (text: string): boolean =>
  /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/iu.test(text) &&
  isShort(text, 40) &&
  !isSecretName(text) &&
  !looksRandom(text);

export const isPort = (text: string): boolean => /^\d{1,5}$/u.test(text) && Number(text) <= 65_535;

/** `/token/abc`, but not `/authorize` or `/sessions/mcp`: only a name that stands for a value. */
const isAfterSecretName = (before: string | undefined): boolean =>
  /^(?:api[-_]?)?(?:key|token|secret|password)s?$/iu.test(before ?? "");

const fileWord = /^(?!\.{1,2}$)[\p{L}\p{M}\p{N}._@+-]{1,100}$/u;
const addressWord = /^(?:[a-z]+(?:-[a-z]+)*|v\d{1,3})$/u;

/** One word of a path, of files or of an address. */
const isPlainWord = (word: string, before: string | undefined, form: RegExp): boolean =>
  form.test(word) && isAllSeen(word) && !looksRandom(word) && !isAfterSecretName(before);

export const isCodeFile = (text: string): boolean =>
  /\.(?:[cm]?[jt]s|py|rb|sh|json|ya?ml|toml)$/iu.test(text);

const separator = path.sep === "/" ? "/" : /[\\/]/u;
const arePlain = (inside: string): boolean =>
  inside
    .split(separator)
    .every((word, index, words) => isPlainWord(word, words[index - 1], fileWord));

/**
 * A file or folder inside one of `folders` or where the program runs. It must be written as one,
 * as `a/b` can be part of a key, and without empty, `.` and `..` parts but for a leading `./`.
 * Any other is left out and never put right: what was checked is what is shown and would run.
 */
export const isPlainPath = (text: string, folders: ReadonlyArray<string>): boolean => {
  if (!isShort(text, 1_024)) return false;
  if (path.isAbsolute(text)) {
    return folders.some(
      (folder) =>
        text === folder ||
        (text.startsWith(folder + path.sep) && arePlain(text.slice(folder.length + 1))),
    );
  }
  if (/^[~.][\\/]/u.test(text)) return arePlain(text.slice(2));
  return text === "~" || (isCodeFile(text) && /^[\p{L}\p{N}_]/u.test(text) && arePlain(text));
};

const programFolders = [
  "/usr",
  "/bin",
  "/opt",
  "/snap",
  "/Applications",
  "/Library",
  "C:\\Program Files",
];

/** A program by its name, or by its path where programs are or in one of `folders`. */
export const isPlainProgram = (command: string, folders: ReadonlyArray<string>): boolean =>
  /^[A-Za-z][\w.-]*$/u.test(command)
    ? isShort(command) && !looksRandom(command)
    : isPlainPath(command, [...folders, ...programFolders]);

export const isPlainHost = (host: string): boolean => isShort(host, 100) && !looksRandom(host);

/** The path of an address with `…` for each word that isn't plain, such as `mcp` or `v1`. */
export const plainAddressPath = (pathname: string): string =>
  pathname.includes("//")
    ? "/…"
    : pathname
        .split("/")
        .map((word, index, words) =>
          word === "" || (isShort(word, 40) && isPlainWord(word, words[index - 1], addressWord))
            ? word
            : "…",
        )
        .join("/");

const version =
  /^\d{1,8}(?:\.\d{1,8}){0,3}(?:[-.]?(?:alpha|beta|rc|next|canary|dev|post)(?:[-.]?\d{1,8}){0,2})?$/u;
const packageSpec =
  /^(@?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?:\[[a-z0-9,._-]+\])?)(?:(?:@|==|:)(?:latest|next|beta|alpha|canary|main|stable|v?(\d[a-z0-9.-]*)))?(?:@sha256:[0-9a-f]{64})?$/iu;

/** A package or an image where a runner takes one, in a version of a known form or without any. */
export const isPlainPackage = (spec: string): boolean => {
  const [, name, written] = packageSpec.exec(spec) ?? [];
  return (
    name !== undefined &&
    isShort(name, 100) &&
    !looksRandom(name) &&
    (written === undefined || version.test(written))
  );
};
