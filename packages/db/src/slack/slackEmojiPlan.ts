import {
  customEmojiNameProblem,
  maxCustomEmoji,
  maxCustomEmojiAliases,
  type SlackEmojiSkipReason,
} from "@zeke/shared/customEmojiNames";

/**
 * What an import of Slack's custom emoji does with Slack's list
 * (`emoji.list`, one `name → address` map, an alias written
 * `alias:<name>`), decided from the workspace's emoji as they are under
 * the emoji lock. A pure function, so the rules are tested apart:
 *
 * - Names in order (Slack's map has none), so a cut by the cap is the
 *   same each time.
 * - An emoji whose name Zeke does not take (`customEmojiNameProblem`) is
 *   left out as `name`; one whose name is the workspace's own emoji's (one
 *   not from Slack, or an alias Zeke gave) as `clash`: Zeke's is kept.
 * - One whose name is already an emoji imported from Slack under that
 *   name is already there: neither added nor counted. So pressing Import
 *   again adds only what is new.
 * - One an owner or admin removed after an import brought it in
 *   (`removedSlackNames`: `slack_emoji_names.removed_at`) stays removed,
 *   neither added nor counted, as does an alias of such a name. One that
 *   only failed (its bytes not stored, its step stopped) is tried again.
 *   (After connecting another Slack workspace, its emoji under a name
 *   removed from the old one are left out too: someone adds them by
 *   hand.)
 * - One whose address is not on Slack's emoji host (`isAllowedAddress`)
 *   is left out as `unsupported`, and never fetched.
 * - Past the cap (`maxCustomEmoji` less those the workspace has), the
 *   rest are left out as `limit`.
 * - An alias becomes another name of its emoji: of one this import adds
 *   (at most `maxCustomEmojiAliases`), or of one imported earlier under
 *   its target's name. An alias of a standard emoji, of an emoji left
 *   out, or whose name is taken or not taken by the rule, is dropped and
 *   not counted: it is no emoji of its own.
 */

/** One entry of Slack's list. */
export interface SlackEmojiEntry {
  readonly name: string;
  /** An image's address, or `alias:<name>`. */
  readonly value: string;
}

/** A name the workspace uses: the emoji it names, and whether Slack knows the emoji by it. */
export interface ExistingEmojiName {
  readonly emojiId: string;
  readonly slack: boolean;
}

/** What an import does. */
export interface SlackEmojiPlan {
  readonly items: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
    readonly aliases: ReadonlyArray<string>;
  }>;
  readonly skipped: ReadonlyArray<{ readonly name: string; readonly reason: SlackEmojiSkipReason }>;
  /** Aliases Slack added to emoji imported before. */
  readonly aliasesOfExisting: ReadonlyArray<{ readonly emojiId: string; readonly name: string }>;
}

const aliasPrefix = "alias:";

export const planSlackEmojiImport = (input: {
  readonly entries: ReadonlyArray<SlackEmojiEntry>;
  readonly existing: ReadonlyMap<string, ExistingEmojiName>;
  /** The names of emoji imported from Slack that an owner or admin removed since. */
  readonly removedSlackNames: ReadonlySet<string>;
  /** How many emoji the workspace has, being stored included. */
  readonly count: number;
  readonly isAllowedAddress: (address: string) => boolean;
}): SlackEmojiPlan => {
  const entries = input.entries.toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const candidates: Array<{ name: string; url: string; aliases: Array<string> }> = [];
  const skipped: Array<{ name: string; reason: SlackEmojiSkipReason }> = [];
  for (const entry of entries) {
    if (entry.value.startsWith(aliasPrefix)) {
      continue;
    }
    if (customEmojiNameProblem(entry.name) !== undefined) {
      skipped.push({ name: entry.name, reason: "name" });
      continue;
    }
    const existing = input.existing.get(entry.name);
    if (existing !== undefined) {
      if (!existing.slack) {
        skipped.push({ name: entry.name, reason: "clash" });
      }
      continue;
    }
    if (input.removedSlackNames.has(entry.name)) {
      continue;
    }
    if (!input.isAllowedAddress(entry.value)) {
      skipped.push({ name: entry.name, reason: "unsupported" });
      continue;
    }
    candidates.push({ name: entry.name, url: entry.value, aliases: [] });
  }
  const room = Math.max(maxCustomEmoji - input.count, 0);
  const items = candidates.slice(0, room);
  for (const over of candidates.slice(room)) {
    skipped.push({ name: over.name, reason: "limit" });
  }
  const byName = new Map(items.map((item) => [item.name, item]));
  const used = new Set([...input.existing.keys(), ...input.removedSlackNames, ...byName.keys()]);
  const aliasesOfExisting: Array<{ emojiId: string; name: string }> = [];
  for (const entry of entries) {
    if (!entry.value.startsWith(aliasPrefix)) {
      continue;
    }
    const target = entry.value.slice(aliasPrefix.length);
    if (customEmojiNameProblem(entry.name) !== undefined || used.has(entry.name)) {
      continue;
    }
    const item = byName.get(target);
    if (item !== undefined) {
      if (item.aliases.length < maxCustomEmojiAliases) {
        item.aliases.push(entry.name);
        used.add(entry.name);
      }
      continue;
    }
    const existing = input.existing.get(target);
    if (existing?.slack === true) {
      aliasesOfExisting.push({ emojiId: existing.emojiId, name: entry.name });
      used.add(entry.name);
    }
  }
  return { items, skipped, aliasesOfExisting };
};
