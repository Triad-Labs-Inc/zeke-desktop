import type { SlackAuthorView } from "@zeke/shared";
import { slackPictureUrl } from "@zeke/shared/slackPictures";
import { slackReplierPersonId } from "@zeke/shared/threadSummaries";
import {
  createContext,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/utils.ts";
import { SlackMark } from "./slack-mark.tsx";
import { MessagePlaceContext } from "../lib/useMessageFiles.ts";
import { InitialAvatar } from "./person-avatar.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button, PlainButton } from "./ui/button.tsx";
import { createPopoverController, Popover, PopoverContent } from "./ui/popover.tsx";

/**
 * How someone only in Slack, and a Slack app, look in a message (the
 * board's "People from Slack"): their Slack name with a small "Slack" tag
 * (an app: "Slack app", with no mark, and a square picture; someone of
 * another company: "Acme Design · Slack"), no online dot
 * (Zeke does not know whether they are there), and, from the name or the
 * picture, their profile card. A member matched to a Slack person shows as
 * that member, with none of this.
 *
 * Rows stay plain values: a row takes the author as one string
 * ({@link slackAuthorKeyOf}) and its name and picture are plain buttons;
 * each list has one profile card ({@link SlackProfiles}), opened against
 * the button pressed, as its emoji picker is.
 */

/** A row's Slack author as one string, for a memoised row; `null` for none. */
export const slackAuthorKeyOf = (author: SlackAuthorView | undefined) =>
  author === undefined ? null : JSON.stringify(author);

/**
 * Whether `value` is a Slack author as {@link slackAuthorKeyOf} wrote it:
 * only it writes the key, from a view already decoded, so a light check
 * is enough to give it its type (as `repliersOf` does).
 */
const isSlackAuthor = (value: unknown): value is SlackAuthorView =>
  typeof value === "object" && value !== null && "slackPersonId" in value;

/** A row's Slack author back from {@link slackAuthorKeyOf}. */
export const slackAuthorOfKey = (key: string | null): SlackAuthorView | null => {
  if (key === null) {
    return null;
  }
  const value: unknown = JSON.parse(key);
  return isSlackAuthor(value) ? value : null;
};

/**
 * What the profile card's "Invite to Zeke" does (shows the Invite page,
 * where invite links are made): the app shell sets it for someone who may
 * make an invite, else `null`, and the card then has no such button.
 */
export const SlackInviteContext = createContext<(() => void) | null>(null);

interface ProfilePayload {
  readonly author: SlackAuthorView;
  /** The button pressed, which the card opens against. */
  readonly anchor: HTMLElement;
  /**
   * The name's button, which says the card is expanded and takes the
   * focus back when it closes: the picture is hidden from screen readers
   * and out of the tab order, so a press on it hands both to the name
   * beside it. `null` when the row shows no name.
   */
  readonly nameButton: HTMLElement | null;
}

const isProfilePayload = (value: unknown): value is ProfilePayload =>
  typeof value === "object" && value !== null && "nameButton" in value;

const SlackProfileContext = createContext<((payload: ProfilePayload) => void) | null>(null);

/**
 * The small tag after the name: "Slack" with Slack's mark, "Slack app",
 * or, for someone of another company (a Slack Connect partner), one tag
 * "Acme Design · Slack" with the mark. The partner badge shrinks ahead of
 * the author's name in narrow panes (like the thread panel) and truncates
 * only the company name so "· Slack" always stays readable. The badge's
 * tag, squarer and 18 pixels high, centred on a message's header line.
 */
export function SlackTag({
  kind,
  company = null,
}: {
  kind: SlackAuthorView["kind"];
  company?: string | null;
}) {
  const isPerson = kind === "person";
  const partner = isPerson && company !== null ? company : null;
  return (
    <Badge
      variant="tag"
      className={cn(
        "h-[18px] gap-1 self-center rounded-sm px-1.5",
        partner !== null ? "min-w-0 max-w-[200px] shrink-[2]" : "shrink-0",
      )}
    >
      {isPerson ? <SlackMark className="size-[9px] shrink-0 text-slack-mark" /> : null}
      {partner !== null ? (
        <>
          <span className="min-w-0 truncate" title={partner}>
            {partner}
          </span>
          <span className="shrink-0">· Slack</span>
        </>
      ) : isPerson ? (
        "Slack"
      ) : (
        "Slack app"
      )}
    </Badge>
  );
}

/**
 * The app's address of Slack person `slackPersonId`'s picture in the list
 * it is drawn in (`MessagePlaceContext`), by ids only (`slackPictureUrl`),
 * or `null` when they have none, there is no person, or no list: the one
 * rule of whether the window asks for a Slack picture.
 */
function useSlackPicture(slackPersonId: string | null, hasPicture: boolean | undefined) {
  const place = use(MessagePlaceContext);
  return place === null || slackPersonId === null || hasPicture !== true
    ? null
    : slackPictureUrl({
        accountId: place.accountId,
        workspaceId: place.workspaceId,
        slackPersonId,
      });
}

/**
 * Their Slack picture, round for a person, square for an app, with their
 * initial on their tint until it loads, or when there is none. The picture
 * comes through the app's scheme by ids only (`slackPictureUrl`): the
 * window never holds its Slack address, and the main process serves it
 * only for an author of a message on screen.
 */
function SlackAvatar({
  author,
  size = "default",
}: {
  author: SlackAuthorView;
  size?: "default" | "profile";
}) {
  const isApp = author.kind === "app";
  const picture = useSlackPicture(author.slackPersonId, author.hasPicture);
  // Tinted from their Slack person's id, as the Members tab tints them,
  // and on the neutral colour for an app, as there.
  return (
    <InitialAvatar
      userId={isApp ? null : author.slackPersonId}
      name={author.name}
      size={size}
      shape={isApp ? "square" : "circle"}
      picture={picture}
    />
  );
}

/**
 * One of a thread's recent repliers on the reply line: a member's (or a
 * deleted account's "?") initial on their tint, and someone only in Slack
 * (`slack:<slackPersonId>`) as their messages show them, tinted from their
 * Slack person's id, with their Slack picture through the app's scheme
 * when they have one (the main process serves it for a replier of a
 * message on screen, as for an author).
 */
export function ReplierAvatar({
  replier,
}: {
  replier: { readonly userId: string; readonly name: string | null; readonly hasPicture?: boolean };
}) {
  const slackPersonId = slackReplierPersonId(replier.userId);
  const picture = useSlackPicture(slackPersonId, replier.hasPicture);
  if (slackPersonId === null) {
    // A deleted account has no name left: the neutral "?".
    return (
      <InitialAvatar
        userId={replier.name === null ? null : replier.userId}
        name={replier.name}
        size="xs"
      />
    );
  }
  return <InitialAvatar userId={slackPersonId} name={replier.name} size="xs" picture={picture} />;
}

/** The picture at the start of a message's group: a button that opens their profile card. */
export function SlackAuthorAvatar({ author }: { author: SlackAuthorView }) {
  const open = use(SlackProfileContext);
  return (
    <PlainButton
      variant="inline"
      size="inline"
      // Named by the name beside it; this is the same card.
      tabIndex={-1}
      aria-hidden="true"
      // Its focus ring follows the picture: round, or square for an app.
      className={cn("h-8 shrink-0", author.kind === "app" ? "rounded-lg" : "rounded-full")}
      onClick={(event) =>
        open?.({
          author,
          anchor: event.currentTarget,
          nameButton:
            event.currentTarget
              .closest("[data-message-id]")
              ?.querySelector<HTMLElement>("[data-slack-author-name]") ?? null,
        })
      }
    >
      <SlackAvatar author={author} />
    </PlainButton>
  );
}

/**
 * The name at the start of a message's group and its tag, which names
 * their company for someone of another company.
 */
export function SlackAuthorName({ author }: { author: SlackAuthorView }) {
  const open = use(SlackProfileContext);
  return (
    <>
      <PlainButton
        variant="inline"
        size="inline"
        aria-haspopup="dialog"
        // The list's one card sets it to "true" on the name it is open
        // from (`SlackProfiles`), so the row renders nothing for it.
        aria-expanded="false"
        data-slack-author-name=""
        className="min-w-0 shrink truncate font-semibold hover:underline"
        onClick={(event) =>
          open?.({ author, anchor: event.currentTarget, nameButton: event.currentTarget })
        }
      >
        {author.name}
      </PlainButton>
      <SlackTag kind={author.kind} company={author.company} />
    </>
  );
}

/** The first word of a name, for the card's sentence. */
const firstNameOf = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/**
 * A profile card's content: who they are, and "Invite to Zeke" for someone
 * who may invite. `nameId` is its name's id, which names the card.
 */
export function SlackProfileCard({
  author,
  nameId,
  onInvite,
}: {
  author: SlackAuthorView;
  nameId: string;
  onInvite: (() => void) | null;
}) {
  const isPerson = author.kind === "person";
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex items-center gap-3">
        <SlackAvatar author={author} size="profile" />
        <div className="flex min-w-0 flex-col">
          <p id={nameId} className="truncate font-display text-base/[22px] font-bold">
            {author.name}
          </p>
          <p className="flex items-center gap-[5px] text-[13px]/[18px] text-muted-foreground">
            {isPerson ? <SlackMark className="size-2.5 text-slack-mark" /> : null}
            <span className="truncate">
              {isPerson ? "Only in Slack" : "Slack app"}
              {author.company === null ? "" : ` · ${author.company}`}
            </span>
          </p>
        </div>
      </div>
      <p className="text-[13px]/[19px] text-muted-foreground">
        {isPerson
          ? `${firstNameOf(author.name)} writes from Slack and sees your replies there. No direct messages from Zeke yet.`
          : "An app in Slack. Its buttons and menus work only in Slack."}
      </p>
      {isPerson && onInvite !== null ? (
        <Button variant="outline" className="h-8 w-full" onClick={onInvite}>
          Invite to Zeke
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A list's one profile card, and the context its rows open it through.
 * Wrap the list's rows: the card renders after them.
 */
export function SlackProfiles({ children }: { children: ReactNode }) {
  const [controller] = useState(() => createPopoverController<ProfilePayload>());
  const open = useMemo(
    () => (payload: ProfilePayload) => void controller.open({ payload, anchor: payload.anchor }),
    [controller],
  );
  // The name the card is open from, which says it is expanded.
  const expanded = useRef<HTMLElement | null>(null);
  const expand = useCallback((nameButton: HTMLElement | null) => {
    expanded.current?.setAttribute("aria-expanded", "false");
    expanded.current = nameButton;
    nameButton?.setAttribute("aria-expanded", "true");
  }, []);
  // A card that goes with its list sends no close.
  useEffect(() => () => expand(null), [expand]);
  const invite = use(SlackInviteContext);
  const nameId = useId();
  return (
    <>
      <SlackProfileContext value={open}>{children}</SlackProfileContext>
      <Popover
        controller={controller}
        onOpenChange={(isOpen) =>
          expand(isOpen ? (controller.getPayload()?.nameButton ?? null) : null)
        }
        onPayloadChange={(payload) => {
          if (controller.isOpen()) {
            expand(isProfilePayload(payload) ? payload.nameButton : null);
          }
        }}
      >
        <PopoverContent<ProfilePayload>
          // Named by the person's name on it.
          aria-labelledby={nameId}
          side="bottom"
          align="start"
          finalFocus={() => {
            const nameButton = controller.getPayload()?.nameButton;
            return nameButton?.isConnected === true ? nameButton : undefined;
          }}
          className="w-[300px] rounded-xl p-[18px]"
        >
          {(state) =>
            state.open && state.payload !== undefined ? (
              <SlackProfileCard
                author={state.payload.author}
                nameId={nameId}
                onInvite={
                  invite === null
                    ? null
                    : () => {
                        controller.close();
                        invite();
                      }
                }
              />
            ) : null
          }
        </PopoverContent>
      </Popover>
    </>
  );
}

/**
 * "Open in Slack" under an app's message whose buttons and menus work only
 * there. It names the message: the main process opens the Slack address it
 * holds for it, and only a Slack one.
 */
export function OpenInSlack({
  messageId,
  onOpenInSlack,
}: {
  messageId: string;
  onOpenInSlack: (messageId: string) => void;
}) {
  return (
    <PlainButton
      variant="inline"
      size="inline"
      className="self-start text-[13px]/5 text-muted-foreground underline decoration-1 [text-underline-position:from-font]"
      onClick={() => onOpenInSlack(messageId)}
    >
      Open in Slack
    </PlainButton>
  );
}
