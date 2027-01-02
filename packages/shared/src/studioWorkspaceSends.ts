/**
 * A message a Studio agent sends as the person to a channel or direct message of the
 * workspace: sent at once, or first shown to them to send, change or decline. Effect-free, for
 * the window and main alike. What decides which is main's alone (`studioWorkspaceSending.ts`).
 */

/** Where it goes, as it stood when it was last looked up. */
export interface StudioSendPlace {
  readonly kind: "channel" | "dm";
  /** `null` for a direct message with `personId` that is only opened once it is sent. */
  readonly channelId: string | null;
  readonly personId: string | null;
  /** A channel's name without its `#`, or whose direct message it is. */
  readonly name: string;
  /** The message it answers. */
  readonly replyTo: { readonly messageId: string; readonly author: string } | null;
  /** Whether a reply also shows in the channel. */
  readonly alsoInChannel: boolean;
  /** How many can read a channel, or are in a group; `null` for the two of a direct message. */
  readonly people: number | null;
  /** The Slack channel it reaches too. */
  readonly slackChannel: string | null;
  /** Whether people of another company read it, and the companies known by name. */
  readonly isExternal: boolean;
  readonly companies: ReadonlyArray<string>;
  /** When a company last joined or left the Slack channel it reaches, as far as Slack said. */
  readonly sharedChangedAt?: string | null;
}

/** Why Full access does not send it by itself. */
export type StudioSendReason =
  | { readonly kind: "external" }
  | { readonly kind: "everyone" }
  /** The agent read something private that this place may not show. */
  | {
      readonly kind: "private_read";
      /** `doc`: an item in the person's Personal. */
      readonly place: "channel" | "dm" | "doc";
      readonly label: string;
      /** It came to this thread through another one. */
      readonly isThroughThread: boolean;
    };

export type StudioSendStatus =
  /** On its way, or nobody could say whether it arrived. */
  | "sending"
  | "waiting"
  | "sent"
  | "declined"
  /** Nothing was sent: `failure` says why. */
  | "failed";

export interface StudioWorkspaceSend {
  /** Also the id of the question that shows it to the person, when it waited for them. */
  readonly id: string;
  readonly chatId: string;
  readonly runId: string;
  readonly status: StudioSendStatus;
  /** Whether the person was asked. */
  readonly isAsked: boolean;
  readonly place: StudioSendPlace;
  /** What was sent, else what is to be. */
  readonly text: string;
  /** Who the message says sent it, such as "Claude Code". */
  readonly agent: string;
  readonly reasons: ReadonlyArray<StudioSendReason>;
  /** The person pressed Send and the server did not answer, so it may have arrived. */
  readonly isUnsure: boolean;
  readonly failure: string | null;
  readonly messageId: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

const sendQuestionKind = "send_message";

/** Only main saves this: the question's words and choices are Zeke's (`isStudioRepositoryQuestion`). */
export const studioSendQuestionPayload = { app: sendQuestionKind } as const;

export const isStudioSendQuestion = (question: { readonly payload?: unknown }): boolean =>
  typeof question.payload === "object" &&
  question.payload !== null &&
  Object.hasOwn(question.payload, "app") &&
  Reflect.get(question.payload, "app") === sendQuestionKind;

/** "# launch" or "Priya Raman". */
export const studioSendPlaceName = ({
  kind,
  name,
}: Pick<StudioSendPlace, "kind" | "name">): string => (kind === "channel" ? `# ${name}` : name);

/** One that nobody can name, also beside others that have a name. */
export const anotherCompany = "another company";

/** What the person is asked. */
export const studioSendQuestion = (place: StudioSendPlace): string => {
  const name = studioSendPlaceName(place);
  return place.replyTo === null
    ? `Send this to ${name} as you?`
    : place.kind === "dm" && place.replyTo.author === place.name
      ? `Reply to ${name} as you?`
      : `Reply to ${place.replyTo.author} in ${name} as you?`;
};

/** "Northwind", or "Northwind and Globex". */
export const studioSendCompanies = ({
  companies,
}: Pick<StudioSendPlace, "companies">): string | null =>
  companies.length === 0
    ? null
    : companies.length === 1
      ? companies[0]!
      : `${companies.slice(0, -1).join(", ")} and ${companies.at(-1)!}`;

/** Who will read it, for the corner of the card. */
export const studioSendAudience = (place: StudioSendPlace): string => {
  const people =
    place.people === null
      ? "Direct message"
      : `${place.people} ${place.kind === "channel" ? "member" : "people"}${
          place.kind === "channel" && place.people !== 1 ? "s" : ""
        }`;
  if (place.isExternal) return `${people} and ${studioSendCompanies(place) ?? anotherCompany}`;
  return place.slackChannel === null ? people : `${people}, and # ${place.slackChannel} in Slack`;
};

/** Why the person is asked although the agent may act by itself. */
export const studioSendReasonText = (reason: StudioSendReason, place: StudioSendPlace): string => {
  switch (reason.kind) {
    case "external":
      return `People at ${studioSendCompanies(place) ?? anotherCompany} will see this.`;
    case "everyone":
      return "This notifies everyone in the channel.";
    default: {
      const read =
        reason.place === "channel"
          ? `${reason.label}, a private channel,`
          : reason.place === "doc"
            ? `${reason.label}, in your Personal,`
            : `your ${reason.label}`;
      return `It read ${read} ${reason.isThroughThread ? "through another thread" : "in this thread"}.`;
    }
  }
};
