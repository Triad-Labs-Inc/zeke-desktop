import { agentNameMaxLength, isAgentName } from "@zeke/shared/sentByAgent";
import { type KnownApp, knownApps } from "./knownApps.ts";
import { isOnSiteOf, namedApps, returnsToNamedApp } from "./namedApps.ts";

/**
 * What a person is told about an app. Anyone can register under any name, so
 * a name only counts as an app's own when its identity is one of
 * {@link knownApps}; everything else is shown as unverified, and never under
 * a name that could pass for a known app, for Zeke, or for one of
 * {@link namedApps} that it is not.
 */
export interface AppIdentity {
  /** The name to show. */
  readonly name: string;
  /**
   * `known`: an app in our own list. `published`: the owner of `host`
   * publishes this identity, which says nothing about its name.
   * `self-registered`: nothing is known.
   */
  readonly verified:
    | { readonly kind: "known" }
    | { readonly kind: "published"; readonly host: string }
    | { readonly kind: "self-registered" };
}

/** An app's row, as Better Auth stores it. */
export interface AppRow {
  readonly clientId: string;
  /** Set on an app known by its document's address, never by one that registered itself. */
  readonly clientDiscoveryId?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly redirectUris: ReadonlyArray<string>;
}

/** The name of an app that has none, or one it may not use. */
export const unverifiedAppName = "Unverified app";

const appNameMaxLength = 60;

/**
 * A name an app gave itself, fit to store and show: one line with no
 * control, formatting or direction characters, cut short; `undefined` when
 * nothing is left.
 */
export const cleanAppName = (name: unknown): string | undefined => {
  if (typeof name !== "string") {
    return undefined;
  }
  const line = name
    .slice(0, 1000)
    .replace(/[\p{Zl}\p{Zp}\p{Cc}]/gu, " ")
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const short = Array.from(line).slice(0, appNameMaxLength).join("").trim();
  return short === "" ? undefined : short;
};

/** Characters drawn like the Latin letter after them: accents that stay, other scripts', digits, signs. */
const lookalikes = new Map(
  [
    "ıi łl øo đd ðd əe æa œo ħh ŋn",
    "аa сc ԁd еe һh нh іi ӏl кk пn оo рp гr ѕs тt цu џu ѵv хx уy ғf ԍg ԝw",
    "αa εe ηn ιi κk νv οo ρp σo τt υu χx ζz γy δd օo սu հh ոn ցg",
    "0o 1i 3e 4a 5s 7t @a $s |i !i",
  ]
    .flatMap((pairs) => pairs.split(" "))
    .map((pair): [string, string] => [pair.slice(0, -1), pair.slice(-1)]),
);

/** `name` reduced to what the eye reads: Latin letters only, `l` and `i` alike. */
const skeleton = (name: string) =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/./gsu, (character) => lookalikes.get(character) ?? character)
    .replace(/[^a-z]/g, "")
    .replaceAll("l", "i");

/** Names only the app they belong to may use, alone or inside a longer name. */
const reservedNames = [
  "Claude",
  "Anthropic",
  "Codex",
  "ChatGPT",
  "OpenAI",
  "VS Code",
  "Visual Studio Code",
  "Zeke",
].map(skeleton);

/** Latin letters of everyday spelling that are not an ASCII letter with a mark. */
const everydayLatin = /[æœøłđðþßħŋəı]/iu;

/**
 * The scripts people write names in today, but for Latin (Unicode's
 * "recommended" ones, https://www.unicode.org/reports/tr31/#Table_Recommended_Scripts).
 * The rest, such as Cherokee, Lisu and Coptic, mostly serve to imitate Latin.
 */
const everydayScripts =
  /[\p{scx=Arab}\p{scx=Armn}\p{scx=Beng}\p{scx=Bopo}\p{scx=Cyrl}\p{scx=Deva}\p{scx=Ethi}\p{scx=Geor}\p{scx=Grek}\p{scx=Gujr}\p{scx=Guru}\p{scx=Hang}\p{scx=Hani}\p{scx=Hebr}\p{scx=Hira}\p{scx=Kana}\p{scx=Khmr}\p{scx=Knda}\p{scx=Laoo}\p{scx=Mlym}\p{scx=Mymr}\p{scx=Orya}\p{scx=Sinh}\p{scx=Taml}\p{scx=Telu}\p{scx=Thaa}\p{scx=Thai}\p{scx=Tibt}]/u;

/** Whether `letters` (NFKD) are all ones a name is really written with. */
const hasOnlyEverydayLetters = (letters: string) =>
  (letters.match(/[\p{Alphabetic}\p{Regional_Indicator}]/gu) ?? []).every(
    (letter) => /[a-z]/i.test(letter) || everydayLatin.test(letter) || everydayScripts.test(letter),
  );

/** A letter of a script with many Latin lookalikes, or a sign or digit inside a Latin word. */
const mixesLookalikes = (letters: string) =>
  (/\p{Script=Latin}/u.test(letters) &&
    /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]/u.test(letters)) ||
  /\p{Script=Latin}(?!\p{ASCII})[\p{Sm}\p{So}\p{N}]\p{Script=Latin}/u.test(letters);

/** Whether a name could be taken for a known app's, or Zeke's, or is written to deceive. */
export const passesForKnownApp = (name: string): boolean => {
  const letters = name.normalize("NFKD");
  const read = skeleton(name);
  return (
    !hasOnlyEverydayLetters(letters) ||
    mixesLookalikes(letters) ||
    reservedNames.some((reserved) => read.includes(reserved))
  );
};

/** The app of {@link namedApps} a name says it is. A short one must be a word: "Organized" is not Zed. */
const namedAppIn = (name: string) => {
  const read = skeleton(name);
  const words = name.split(/[^\p{L}\p{M}\p{N}@$|!]+/u).map(skeleton);
  return namedApps.find((app) => {
    const own = skeleton(app.name);
    return read === own || (own.length < 6 ? words.includes(own) : read.includes(own));
  });
};

/** The app of our own list this is, if any. */
export const knownAppOf = (row: AppRow): KnownApp | undefined =>
  typeof row.clientDiscoveryId === "string" ? knownApps.get(row.clientId) : undefined;

/** Who an app is, for the person asked to approve it. */
export const appIdentityOf = (row: AppRow): AppIdentity => {
  const publishes = typeof row.clientDiscoveryId === "string";
  const known = knownAppOf(row);
  if (known !== undefined) {
    return { name: known.name, verified: { kind: "known" } };
  }
  const claimed = cleanAppName(row.name);
  const named = claimed === undefined ? undefined : namedAppIn(claimed);
  const mayUse =
    claimed !== undefined &&
    !passesForKnownApp(claimed) &&
    (named === undefined ||
      (publishes ? isOnSiteOf(named, row.clientId) : returnsToNamedApp(named, row.redirectUris)));
  return {
    name: mayUse ? claimed : unverifiedAppName,
    verified:
      publishes && URL.canParse(row.clientId)
        ? { kind: "published", host: new URL(row.clientId).hostname }
        : { kind: "self-registered" },
  };
};

const notVerified = " (not verified)";

/**
 * The name a message carries as its `sentByAgent`, and a change in a Space as
 * its agent. Everyone there reads it, also in apps from before connected
 * agents, which can say nothing more of the app: so the name itself says that
 * it is not verified.
 */
export const agentLabelOf = (row: AppRow): string => {
  const { name, verified } = appIdentityOf(row);
  if (verified.kind === "known" || name === unverifiedAppName) {
    return name;
  }
  let short = "";
  for (const character of name) {
    if (short.length + character.length + notVerified.length > agentNameMaxLength) {
      break;
    }
    short += character;
  }
  short = short.trim();
  // Of the name alone: the words after it could be seen whatever it is.
  return isAgentName(short) ? `${short}${notVerified}` : unverifiedAppName;
};
