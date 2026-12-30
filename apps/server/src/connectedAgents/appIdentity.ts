import { knownApps } from "./knownApps.ts";

/**
 * What a person is told about an app. Anyone can register under any name, so
 * a name only counts as an app's own when its identity is one of
 * {@link knownApps}; everything else is shown as unverified, and never under
 * a name that could pass for a known app or for Zeke.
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

/** Characters drawn like the Latin letter after them: other scripts', small capitals, digits, signs. */
const lookalikes = new Map(
  [
    "ıi łl øo đd ɑa ᴀa ᴄc ᴅd ᴇe ɢg ʜh ɪi ᴋk ʟl ɴn ᴏo ᴘp ʀr ꜱs ᴛt ᴜu ᴠv ᴢz",
    "аa сc ԁd еe һh нh іi ӏl кk пn оo рp гr ѕs тt цu џu ѵv хx",
    "αa εe ηn ιi κk νv οo ρp σo τt υu χx ζz օo սu հh ոn",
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

/** Letters of a script with many Latin lookalikes, beside Latin letters: no real name does that. */
const mixesLookalikeScripts = (name: string) =>
  /\p{Script=Latin}/u.test(name) &&
  /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}]/u.test(
    name.normalize("NFKD"),
  );

/** Whether a name could be taken for a known app's, or Zeke's. */
export const passesForKnownApp = (name: string): boolean => {
  const read = skeleton(name);
  return mixesLookalikeScripts(name) || reservedNames.some((reserved) => read.includes(reserved));
};

/** Who an app is, for the person asked to approve it. */
export const appIdentityOf = (row: AppRow): AppIdentity => {
  const publishes = typeof row.clientDiscoveryId === "string";
  const known = publishes ? knownApps.get(row.clientId) : undefined;
  if (known !== undefined) {
    return { name: known.name, verified: { kind: "known" } };
  }
  const claimed = cleanAppName(row.name);
  const name = claimed === undefined || passesForKnownApp(claimed) ? unverifiedAppName : claimed;
  return {
    name,
    verified:
      publishes && URL.canParse(row.clientId)
        ? { kind: "published", host: new URL(row.clientId).hostname }
        : { kind: "self-registered" },
  };
};
