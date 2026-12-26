import { DatabaseSync } from "node:sqlite";
import { type CacheDb, openCacheDb, type SqliteDriver } from "../src/lib/cacheDb.ts";
import type { SetTimer } from "../src/lib/liveRoom.ts";
import { createChannelController } from "../src/state/channelController.ts";
import { uploadPauseMillis } from "../src/state/draftBook.ts";
import type { WorkspaceSnapshot } from "../src/state/workspaceController.ts";
import { adaInAcme, type ChatServer, chatSetup, generalPath } from "./chatServer.ts";
import { storedDraftText } from "./chatSamples.ts";
import { acmeWorkspace, ada, nodeSqliteDriver, settle } from "./fakes.ts";
import { generalChannel } from "./shellSamples.ts";

/** A phone in Acme with its own store, for the tests of drafts. */

export const general = generalChannel.id;
export const place = { accountId: ada.id, workspaceId: acmeWorkspace.id };
export const generalBox = { channelId: general, parentMessageId: null };
export const draftsPath = `/api/workspaces/${acmeWorkspace.id}/drafts`;
export const listing = `GET ${draftsPath}`;
export const saving = `PUT ${generalPath}/drafts/`;
export const deleting = `DELETE ${draftsPath}/`;
export const sending = `POST ${generalPath}/messages`;

/** Timers that run only when the test says so much time passed. */
const manualTimers = () => {
  let now = 0;
  let timers: ReadonlyArray<{ readonly at: number; readonly run: () => void }> = [];
  const setTimer: SetTimer = (run, ms) => {
    const timer = { at: now + ms, run };
    timers = [...timers, timer];
    return () => {
      timers = timers.filter((each) => each !== timer);
    };
  };
  return {
    setTimer,
    pass: (ms: number) => {
      now += ms;
      const due = timers.filter(({ at }) => at <= now);
      timers = timers.filter(({ at }) => at > now);
      for (const { run } of due) {
        run();
      }
    },
  };
};

export type Phone = Awaited<ReturnType<typeof openPhone>>;

/** A phone on `server` with its own store (or `cache`, after the app was closed), in Acme as Ada. */
export const openPhone = async (
  server: ChatServer,
  cache?: CacheDb,
  snapshot?: WorkspaceSnapshot,
) => {
  const timers = manualTimers();
  const setup = await chatSetup({
    server,
    setTimer: timers.setTimer,
    ...(cache === undefined ? {} : { cache }),
    ...(snapshot === undefined ? {} : { snapshot }),
  });
  const open = (channelId: string = general) => {
    const controller = createChannelController(setup.services, channelId);
    controller.start();
    return controller;
  };
  setup.hub.bind(adaInAcme);
  setup.hub.setStatus("connected");
  await settle();
  const chat = open();
  await settle();
  return {
    ...setup,
    timers,
    chat,
    open,
    text: () => chat.draftBox.getSnapshot().text,
    stored: () => storedDraftText(setup.cache, { ...place, ...generalBox }),
    /** Sends what the box shows, as the composer does. */
    send: () => {
      const { id, text } = chat.draftBox.getSnapshot();
      return chat.send(text, [], { id, text });
    },
    /** Deletes the first row of the Drafts list. */
    removeRow: () => {
      const [row] = setup.drafts.getSnapshot().drafts;
      if (row !== undefined) {
        setup.drafts.remove(row);
      }
    },
    type: (text: string) => chat.draftBox.type(text, []),
    /** Types, then stops for long enough to save it. */
    write: async (text: string) => {
      chat.draftBox.type(text, []);
      timers.pass(uploadPauseMillis);
      await settle();
    },
    /** What happens to a draft on another device, told as the room tells it. */
    elsewhere: async (id: string, text: string | null, channelId: string = general) => {
      const saved = text === null ? null : server.saveDraft({ id, channelId, text });
      if (text === null) {
        server.endDraft(id);
      }
      setup.hub.emit({
        _tag: "MessageDraftChanged",
        draftId: id,
        updatedAt: saved?.updatedAt ?? null,
      });
      await settle();
    },
  };
};

export const onServer = (server: ChatServer) => server.liveDrafts().map(({ text }) => text);

export const idOnServer = (server: ChatServer) => server.liveDrafts()[0]?.id ?? "";

export const listed = (phone: Phone) => phone.drafts.getSnapshot().drafts.map(({ text }) => text);

export const newStore = () => openCacheDb(nodeSqliteDriver(new DatabaseSync(":memory:")));

/**
 * A phone's store on a file of its own: `die` stops the app where it is
 * (nothing it asks of the store after is done), `reopen` starts it again.
 * `hold` makes the store slow, until `release`.
 */
export const mortalStore = async () => {
  const database = new DatabaseSync(":memory:");
  const inner = nodeSqliteDriver(database);
  let isDead = false;
  let wait: Promise<void> | null = null;
  let release: (() => void) | null = null;
  const turn = async () => {
    await wait;
    if (isDead) {
      await new Promise<never>(() => {});
    }
  };
  const driver: SqliteDriver = {
    exec: async (sql) => {
      await turn();
      return inner.exec(sql);
    },
    run: async (sql, params) => {
      await turn();
      return inner.run(sql, params);
    },
    all: async (sql, params) => {
      await turn();
      return inner.all(sql, params);
    },
    close: () => inner.close(),
  };
  return {
    cache: await openCacheDb(driver),
    hold: () => {
      wait = new Promise((resolve) => {
        release = resolve;
      });
    },
    release: () => {
      release?.();
      wait = null;
    },
    die: () => {
      isDead = true;
    },
    reopen: async () => {
      if (database.isTransaction) {
        database.exec("ROLLBACK");
      }
      return openCacheDb(nodeSqliteDriver(database));
    },
  };
};
