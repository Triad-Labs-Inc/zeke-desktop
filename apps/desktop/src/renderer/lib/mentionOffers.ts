import { matchesTyped, type TriggerDefinition } from "../components/ui/trigger-menu.tsx";
import { type MentionCandidate, writtenName } from "./mentions.ts";

/**
 * What `@` offers in a message box, as its trigger menu's data: of the
 * people a page may name, the first {@link mentionPeopleLimit} whose name
 * holds what was typed, in the page's order, then in a channel `@channel`
 * and `@here`. Only what is offered is drawn, so a key costs the same in a
 * workspace of thousands.
 */

/**
 * At most this many people are offered at once, and one more while the arrow
 * keys are on them (`highlighted`); typing more of a name finds the others.
 */
export const mentionPeopleLimit = 50;

/** The menu's values for the two broadcasts; every other value is a person's id. */
const broadcasts = ["channel", "here"] as const;

interface MentionItem {
  readonly value: string;
  /** What typing is matched against, and what picking it writes after the `@`. */
  readonly label: string;
}

/** The people a box may offer, ready for the menu. */
export interface MentionChoices {
  readonly people: ReadonlyArray<MentionItem>;
  readonly broadcasts: ReadonlyArray<MentionItem>;
  readonly byId: ReadonlyMap<string, MentionCandidate>;
  /**
   * Who the arrow keys were on when these people came. They stay offered past
   * the limit, or the menu would move to its first row and Enter would mention
   * someone else. Only one person, so the list never grows with each arrival.
   */
  readonly highlighted?: string;
}

/** Built when the people change, never per key. */
export const mentionChoicesOf = (
  candidates: ReadonlyArray<MentionCandidate>,
  inChannel: boolean,
): MentionChoices => ({
  people: candidates.map(({ userId, name }) => ({ value: userId, label: writtenName(name) })),
  broadcasts: inChannel ? broadcasts.map((word) => ({ value: word, label: word })) : [],
  byId: new Map(candidates.map((candidate) => [candidate.userId, candidate])),
});

/** What is offered for a text after the `@`. */
export interface MentionOffers {
  readonly items: ReadonlyArray<MentionItem>;
  /** Whether more people match than are offered. */
  readonly hasMore: boolean;
}

const searchFor = (choices: MentionChoices, typed: string): MentionOffers => {
  const matches = ({ label }: MentionItem) => typed === "" || matchesTyped(label, typed);
  const items: Array<MentionItem> = [];
  let hasMore = false;
  let { highlighted } = choices;
  for (const person of choices.people) {
    if (hasMore && highlighted === undefined) {
      break;
    }
    const isHighlighted = person.value === highlighted;
    const isFull = items.length >= mentionPeopleLimit;
    if ((!hasMore || isHighlighted) && matches(person)) {
      if (isFull && !isHighlighted) {
        hasMore = true;
      } else {
        items.push(person);
      }
    }
    if (isHighlighted) {
      highlighted = undefined;
    }
  }
  items.push(...choices.broadcasts.filter(matches));
  return { items, hasMore };
};

const lastOffers = new WeakMap<
  MentionChoices,
  { readonly typed: string; readonly offers: MentionOffers }
>();

/**
 * What is offered for `typed`, the text after the `@`. The menu, its list
 * and its status all ask at each key: the people are searched once for them.
 */
export function offeredMentions(choices: MentionChoices, typed: string): MentionOffers {
  const last = lastOffers.get(choices);
  if (last?.typed === typed) {
    return last.offers;
  }
  const offers = searchFor(choices, typed);
  lastOffers.set(choices, { typed, offers });
  return offers;
}

/** The menu's filter over `choices`, asked for each in turn at each key: one search, then lookups. */
const filterOf = (choices: MentionChoices) => {
  let lastTyped: string | undefined;
  let offered: ReadonlySet<unknown> = new Set();
  return ({ value }: { readonly value: unknown }, typed: string): boolean => {
    if (typed !== lastTyped) {
      lastTyped = typed;
      offered = new Set(offeredMentions(choices, typed).items.map((item) => item.value));
    }
    return offered.has(value);
  };
};

/** Data for the menu that is read again whenever the menu narrows it. */
const dataOf = (read: () => ReadonlyArray<MentionItem>) => [
  {
    type: "group" as const,
    get items() {
      return [...read()];
    },
  },
];

/**
 * The menu's triggers for `@`: for a bare `@`, as the menu shows all of
 * a trigger's data while nothing is typed, and for a name being typed, which
 * narrows it.
 *
 * People arrive while the menu is open (a Slack search, a channel's
 * people), but it reads a trigger's data only when it goes to that trigger,
 * and takes new triggers only after its list has drawn. So these read
 * `choicesNow` each time: a new `filter` for new choices makes the menu
 * narrow its data again, once the list draws again. People's ids are the
 * values, so the arrow keys' place stays on its person while they are
 * offered ({@link MentionChoices.highlighted}).
 */
export function mentionTriggersOf(
  choicesNow: () => MentionChoices,
): Array<TriggerDefinition<unknown>> {
  // Made anew for new choices: the menu remembers each item by its data.
  const listOf = (choices: MentionChoices) => ({
    choices,
    first: dataOf(() => offeredMentions(choicesNow(), "").items),
    all: dataOf(() => {
      const { people, broadcasts: words } = choicesNow();
      return [...people, ...words];
    }),
    filter: filterOf(choices),
  });
  let latest: ReturnType<typeof listOf> | undefined;
  const listNow = () => {
    const choices = choicesNow();
    if (latest?.choices !== choices) {
      latest = listOf(choices);
    }
    return latest;
  };
  // By today's name, which may be newer than the data of an open menu.
  const insert = ({ value, label }: { readonly value: unknown; readonly label: string }) => {
    const person = typeof value === "string" ? choicesNow().byId.get(value) : undefined;
    return `@${person === undefined ? label : writtenName(person.name)} `;
  };
  const isEmpty = () => offeredMentions(choicesNow(), "").items.length === 0;
  return [
    // With no one to offer yet, a bare `@` without data: the menu then opens
    // for a moment and closes, and its opening is what loads a guest's people.
    // A length no text has turns a trigger off.
    {
      char: "@",
      get maxLength() {
        return isEmpty() ? 0 : -1;
      },
    },
    {
      char: "@",
      get maxLength() {
        return isEmpty() ? -1 : 0;
      },
      get items() {
        return listNow().first;
      },
      get filter() {
        return listNow().filter;
      },
      insert,
    },
    {
      char: "@",
      spaces: 3,
      maxLength: 64,
      get items() {
        return listNow().all;
      },
      get filter() {
        return listNow().filter;
      },
      insert,
    },
  ];
}
