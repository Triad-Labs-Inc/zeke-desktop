import { expect, it } from "vitest";
import { createApiClient } from "../src/lib/apiClient.ts";
import { openCacheDb } from "../src/lib/cacheDb.ts";
import type { Conversation } from "../src/lib/wire.ts";
import { createWorkspaceController } from "../src/state/workspaceController.ts";
import { messageBody, uuidOf } from "./chatSamples.ts";
import {
  acmeWorkspace,
  ada,
  bram,
  fakeAppActivity,
  fakeClock,
  fakeFetch,
  fakeSockets,
  json,
  nodeSqliteDriver,
  noWait,
  type RecordedRequest,
  settle,
} from "./fakes.ts";
import { bramDm, generalChannel, notesConversation } from "./shellSamples.ts";

/**
 * A server whose conversations change while its answers and notices reach the
 * phone in a random order (from a fixed seed): once everything has arrived,
 * the phone must show and keep exactly what the server lists.
 */

const serverOrigin = "https://work.zeke.so";
/** Orders that broke earlier versions of the row and count updates, then a few plain ones. */
const seeds = [88, 173, 202, 215, 19, 37, 106, 141, 147, 556, 1, 2, 3, 4, 5, 6];
const steps = 24;

interface Written {
  readonly sequence: number;
  text: string;
  isDeleted: boolean;
  readonly isCard: boolean;
  readonly byViewer: boolean;
  /** A thread reply, and whether it was also sent to the channel. */
  readonly reply: { readonly alsoInChannel: boolean } | null;
}

interface Place {
  readonly id: string;
  readonly messages: Array<Written>;
  lastRead: number;
}

const randomFrom = (seed: number) => {
  let state = (seed * 2_654_435_761) >>> 0;
  return (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
};

const inMainList = ({ reply }: Written) => reply === null || reply.alsoInChannel;

const isWords = (message: Written) => !message.isDeleted && !message.isCard && inMainList(message);

const rowsOf = (conversations: ReadonlyArray<Pick<Conversation, "id" | "lastEntryAt">>) =>
  conversations.map((conversation) =>
    "lastEntryPreview" in conversation
      ? [conversation.id, conversation.lastEntryAt, conversation.lastEntryPreview]
      : [conversation.id, conversation.lastEntryAt],
  );

const run = async (seed: number) => {
  const pick = randomFrom(seed);
  const times = new Map<Written, string>();
  let clock = Date.UTC(2026, 11, 30, 10);
  let words = 0;
  const write = (place: Place, change: Partial<Written> = {}) => {
    words += 1;
    const message: Written = {
      sequence: place.messages.length + 1,
      text: `words ${words}`,
      isDeleted: false,
      isCard: false,
      byViewer: false,
      reply: null,
      ...change,
    };
    clock += 1000;
    times.set(message, new Date(clock).toISOString());
    place.messages.push(message);
    return message;
  };
  const timeOf = (message: Written | undefined) =>
    (message === undefined ? undefined : times.get(message)) ?? "";
  const places = [1, 2, 3].map((n): Place => ({ id: uuidOf(n, 6), messages: [], lastRead: 1 }));
  for (const place of places) {
    write(place);
  }

  const listed = () =>
    places
      .map((place) => {
        const shown = place.messages.filter(isWords).at(-1);
        return {
          ...bramDm,
          id: place.id,
          lastEntryAt: timeOf(place.messages.at(-1)),
          lastEntryPreview:
            shown === undefined
              ? null
              : {
                  kind: "message",
                  text: shown.text,
                  authorName: shown.byViewer ? "Ada" : "Bram",
                  isSelf: shown.byViewer,
                },
        } as const;
      })
      .toSorted((left, right) => (left.lastEntryAt < right.lastEntryAt ? 1 : -1));
  const counts = () =>
    places.map(({ id, lastRead, messages }) => ({
      channelId: id,
      latestSequence: messages.length,
      lastReadSequence: lastRead,
      unreadCount: messages.filter(
        (message) => message.sequence > lastRead && isWords(message) && !message.byViewer,
      ).length,
      mentionCount: 0,
    }));
  const messagesAfter = (url: string) => {
    const place = places.find(({ id }) => url.includes(id));
    const position = Number(/afterPosition=(\d+)/.exec(url)?.[1]);
    return (place?.messages ?? [])
      .filter(({ isDeleted, sequence }) => !isDeleted && sequence * 2 - 1 > position)
      .map((message) =>
        messageBody(message.sequence, {
          channelId: place?.id,
          text: message.text,
          createdAt: timeOf(message),
          ...(message.byViewer
            ? { author: { _tag: "Person", userId: ada.id, name: "Ada", image: null } }
            : {}),
          ...(message.isCard
            ? { docShared: { docId: uuidOf(1, 9), title: "Plan", role: "view" } }
            : {}),
          reply:
            message.reply === null
              ? null
              : {
                  ...message.reply,
                  parentMessageId: uuidOf(1, 1),
                  parentSequence: 1,
                  parentExcerpt: "words",
                  parentExcerptCut: false,
                  thread: { replyCount: 1, lastReplyAt: timeOf(message), lastReplySequence: 2 },
                },
        }),
      );
  };
  const answer = (url: string) => {
    if (url.endsWith("/channels")) {
      return {
        _tag: "ChannelList",
        channels: [generalChannel],
        conversations: [notesConversation, ...listed()],
        unlistedConversationIds: [],
        hiddenConversations: [],
      };
    }
    if (url.endsWith("/channel-sequences")) {
      return { _tag: "ChannelSequences", channels: counts(), unlistedConversationIds: [] };
    }
    if (url.includes("/messages?")) {
      const latestSequence = places.find(({ id }) => url.includes(id))?.messages.length;
      return { _tag: "MessagePage", messages: messagesAfter(url), latestSequence, hasMore: false };
    }
    return { _tag: "MemberList", members: [] };
  };

  /** Requests on their way to the server, and answers on their way back. */
  const onTheWay: Array<() => void> = [];
  const travel = () =>
    new Promise<void>((resolve) => {
      onTheWay.push(resolve);
    });
  let offline = false;
  const { fetch } = fakeFetch(async ({ url }: RecordedRequest) => {
    if (offline) {
      throw new TypeError("Network request failed");
    }
    await travel();
    const body = json(200, answer(url));
    await travel();
    return body;
  });
  const cache = await openCacheDb(nodeSqliteDriver());
  const sockets = fakeSockets({ autoPong: true });
  const time = fakeClock();
  const open = () => {
    const controller = createWorkspaceController({
      api: createApiClient({ serverOrigin, scheme: "zeke-mobile", fetch, sleep: noWait }),
      serverOrigin,
      cache: () => cache,
      live: {
        openSocket: sockets.openSocket,
        appActivity: fakeAppActivity().activity,
        setTimer: time.setTimer,
        random: () => 0.5,
      },
      now: time.now,
      onSessionEnded: () => undefined,
      onWorkspacesChanged: () => undefined,
    });
    controller.bind({ accountId: ada.id, workspaceId: acmeWorkspace.id, token: "token" });
    return controller;
  };
  const arrive = async () => {
    onTheWay.splice(pick(onTheWay.length), 1)[0]?.();
    await settle();
  };
  const arriveAll = async () => {
    await settle();
    while (onTheWay.length > 0) {
      await arrive();
    }
  };

  const phone = open();
  await arriveAll();
  sockets.last()?.open();
  await arriveAll();

  const notices: Array<Record<string, unknown>> = [];
  const hear = async () => {
    // Mostly in order.
    const [notice] = notices.splice(pick(4) === 0 ? pick(notices.length) : 0, 1);
    sockets.last()?.receive(notice);
    await settle();
  };
  const act = () => {
    const place = places[pick(places.length)];
    if (place === undefined) {
      return;
    }
    const channelId = place.id;
    const kind = pick(10);
    if (kind < 7) {
      const isCard = kind === 6;
      const message = write(place, {
        isCard,
        byViewer: kind === 0,
        reply: kind === 4 || kind === 5 ? { alsoInChannel: kind === 5 } : null,
      });
      notices.push({
        _tag: "ChannelMessage",
        channelId,
        sequence: message.sequence,
        position: message.sequence * 2 - 1,
        ...(isCard
          ? {}
          : {
              authorUserId: message.byViewer ? ada.id : bram.id,
              inMainList: inMainList(message),
              ...(message.reply === null ? {} : { isReply: true }),
            }),
      });
    } else if (kind === 7) {
      place.lastRead = place.messages.length;
      notices.push({ _tag: "ChannelRead", channelId, lastReadSequence: place.lastRead });
    } else {
      const newest = place.messages
        .filter((message) => message.sequence > 1 && isWords(message))
        .at(-1);
      if (newest === undefined) {
        return;
      }
      words += 1;
      newest.isDeleted = kind === 8;
      newest.text = `edited ${words}`;
      notices.push({
        _tag: "MessagesChanged",
        channelId,
        change: words,
        ...(newest.isDeleted ? { countsChanged: true, deletedSequence: newest.sequence } : {}),
      });
    }
  };
  for (let step = 0; step < steps; step += 1) {
    const next = pick(3);
    if (next === 0) {
      act();
    } else if (next === 1 && notices.length > 0) {
      await hear();
    } else {
      await arrive();
    }
  }
  while (notices.length > 0) {
    await hear();
    if (pick(2) === 0) {
      await arrive();
    }
  }
  await arriveAll();

  const wanted = rowsOf([notesConversation, ...listed()]);
  const shown = rowsOf(phone.getSnapshot().conversations);
  const { readState } = phone.getSnapshot();
  const wantedCounts = counts();
  const shownCounts = wantedCounts.map(({ channelId }) => ({
    channelId,
    ...readState.get(channelId),
  }));
  phone.bind(null);
  offline = true;
  const restarted = open();
  await settle();
  const reopened = rowsOf(restarted.getSnapshot().conversations);
  restarted.bind(null);
  return { wanted, shown, reopened, wantedCounts, shownCounts };
};

it("shows and keeps the server's rows and counts, whatever order answers and notices arrive in", async () => {
  for (const seed of seeds) {
    const { wanted, shown, reopened, wantedCounts, shownCounts } = await run(seed);
    expect(shown, `shown, seed ${seed}`).toEqual(wanted);
    expect(reopened, `opened offline, seed ${seed}`).toEqual(wanted);
    expect(shownCounts, `counts, seed ${seed}`).toMatchObject(wantedCounts);
  }
});
