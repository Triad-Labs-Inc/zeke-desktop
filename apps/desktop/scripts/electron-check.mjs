/**
 * Proves, inside the real Electron binary, what the main process relies on
 * from Electron's bundled Node and cannot prove under plain Node in tests:
 *
 * - The local cache (`src/main/cache/`) itself: its own tests
 *   (`cacheTestFiles`) run with vitest under Electron's Node
 *   (`ELECTRON_RUN_AS_NODE=1`), so the real `cacheDatabase.ts`, `Cache.ts`
 *   and the services over them run on Electron's `node:sqlite`.
 * - `node:sqlite` loads in Electron's main process too, as the app runs
 *   it, where vitest cannot run: a small check below opens a file with a
 *   write-ahead log and runs a statement.
 * - The global `WebSocket` accepting a `headers` option (the live
 *   connection, `src/main/live/LiveSocket.ts`): a tiny local server checks
 *   that the `Authorization` header arrived, in both modes.
 * - Electron's `net.WebSocket` in the main process (a doc's connection,
 *   `src/main/docs/DocSocket.ts`): the `Authorization` header and no
 *   cookies on the upgrade, a binary frame each way, a text `ping`
 *   answered `pong`, and a close code of the server's own (`4001`).
 * - `webContents.copyImageAt` (Copy image, for a message's picture and a
 *   doc's: `src/renderer/lib/clipboard.ts`) puts a GIF and a WebP on the
 *   clipboard, which `nativeImage.createFromBuffer` cannot decode: a
 *   hidden window draws each, and the clipboard then holds its picture.
 * - A quit Electron starts itself (SIGTERM here, as ⌘Q or the Dock's Quit
 *   would) still ends the app while `before-quit` holds it for a save
 *   (`src/main/quitAfterSaving.ts`): the save is written and the app
 *   exits, even with a window open and a last window's close that does
 *   not quit, as on macOS with "Keep Zeke running" on.
 *
 * Run it with `pnpm --filter @zeke/desktop electron-check`, which downloads
 * the Electron binary first. Started with plain Node, this file runs the
 * cache's tests in Electron as Node, then starts Electron twice on itself:
 * once as Node, and once as Electron's main process (on Linux that needs a
 * display; CI uses `xvfb-run`). It fails loudly, with a non-zero exit,
 * when any check fails. No dependency: plain JavaScript, so Electron runs
 * it as it is.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const desktopFolder = path.dirname(path.dirname(scriptPath));
const insideFlag = "--inside-electron";
/** Requires built `out/main/*` bundles instead of falling back to source TS. */
const requireBuiltFlag = "--require-built";
const requireBuilt = process.argv.includes(requireBuiltFlag);
/** Starts Electron as the app's main process for one quit check: `--quit-check=<case>`. */
const quitCheckFlag = "--quit-check=";
/** What the main process prints once it is ready to be sent SIGTERM. */
const quitCheckReady = "quit check ready";
/** The file the quit check's save writes, in its user-data folder. */
const quitCheckSavedFile = "saved";

/** Local cache and StudioStore SQLite tests run with vitest inside Electron. */
const cacheTestFiles = [
  "test/Cache.test.ts",
  "test/cacheDocs.test.ts",
  "test/localCache.test.ts",
  "test/messageRuns.test.ts",
  "test/unsentMessages.test.ts",
  "test/StudioStore.test.ts",
  "test/StudioStoreThreads.test.ts",
  "test/StudioThreadReports.test.ts",
  "test/StudioThreadSearch.test.ts",
];

/**
 * The environment for Electron: as Node, or, without the variable (set to
 * anything, even empty, it would make Electron run as Node), as the app.
 *
 * @param {boolean} asNode
 */
const electronEnv = (asNode) => {
  const env = { ...process.env };
  if (asNode) {
    env.ELECTRON_RUN_AS_NODE = "1";
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
};

/**
 * Runs Electron with `args`; exits the whole check when it fails.
 *
 * @param {string} electronBinary
 * @param {string} label
 * @param {boolean} asNode
 * @param {ReadonlyArray<string>} args
 */
const runElectron = (electronBinary, label, asNode, args) => {
  console.log(`\nElectron check, ${label}:`);
  const result = spawnSync(electronBinary, args, {
    stdio: "inherit",
    env: electronEnv(asNode),
    cwd: desktopFolder,
    timeout: 300_000,
  });
  if (result.status !== 0) {
    console.error(
      `Electron check failed ${label} (exit ${result.status ?? "none"}${result.signal ? `, ${result.signal}` : ""}).`,
    );
    process.exit(1);
  }
};

/** Started with plain Node: runs the cache's tests and this file in Electron. */
const launch = () => {
  const require = createRequire(import.meta.url);
  // The `electron` package's main export is the path of its binary.
  const electronBinary = String(require("electron"));
  const vitest = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  runElectron(electronBinary, "the cache's own tests, as Node (ELECTRON_RUN_AS_NODE=1)", true, [
    vitest,
    "run",
    ...cacheTestFiles,
  ]);
  runElectron(electronBinary, "as Node (ELECTRON_RUN_AS_NODE=1)", true, [scriptPath, insideFlag]);
  // The sandbox needs setup a CI runner lacks; the one page loaded is the check's own.
  runElectron(electronBinary, "as the main process", false, [
    "--no-sandbox",
    scriptPath,
    insideFlag,
    ...(requireBuilt ? [requireBuiltFlag] : []),
  ]);
  return checkQuits(electronBinary);
};

/**
 * The cases of `runQuitCheck`: with nothing to save, a save done at once
 * (a quit asked for again in a microtask would be lost here), and a save
 * that takes a while.
 */
const quitCases = ["nothing-to-save", "save-at-once", "slow-save"];

/**
 * Started with plain Node: starts Electron as the main process once per
 * case, sends it SIGTERM once ready, and requires it to exit by itself
 * within `quitWithinMillis`, its save written.
 *
 * @param {string} electronBinary
 */
const checkQuits = async (electronBinary) => {
  console.log("\nElectron check, a quit from SIGTERM while saving:");
  const quitWithinMillis = 5000;
  for (const quitCase of quitCases) {
    const folder = mkdtempSync(path.join(tmpdir(), "zeke-electron-quit-check-"));
    try {
      const child = spawn(
        electronBinary,
        ["--no-sandbox", `--user-data-dir=${folder}`, scriptPath, `${quitCheckFlag}${quitCase}`],
        { stdio: ["ignore", "pipe", "inherit"], env: electronEnv(false), cwd: desktopFolder },
      );
      /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
      const exited = new Promise((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      /** @type {Promise<boolean>} */
      const started = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 30_000);
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += String(chunk);
          if (output.includes(quitCheckReady)) {
            clearTimeout(timer);
            resolve(true);
          }
        });
        void exited.then(() => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      const ready = await started;
      if (!ready) {
        child.kill("SIGKILL");
        await exited;
        throw new Error(`Check failed: Electron did not start for the quit check (${quitCase}).`);
      }
      const sentAt = Date.now();
      child.kill("SIGTERM");
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      /** @type {Promise<undefined>} */
      const tooLate = new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), quitWithinMillis);
      });
      const outcome = await Promise.race([exited, tooLate]);
      clearTimeout(timer);
      if (outcome === undefined) {
        child.kill("SIGKILL");
        await exited;
        throw new Error(
          `Check failed: after SIGTERM the app did not quit within ${quitWithinMillis} ms (${quitCase}).`,
        );
      }
      check(
        outcome.code === 0,
        `${quitCase}: SIGTERM quits the app by itself in ${Date.now() - sentAt} ms (exit ${outcome.code ?? outcome.signal})`,
      );
      const markerPath = path.join(folder, quitCheckSavedFile);
      if (quitCase === "nothing-to-save") {
        check(!existsSync(markerPath), `${quitCase}: nothing was saved`);
      } else {
        check(existsSync(markerPath), `${quitCase}: the save was written before the app exited`);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
};

/**
 * Inside Electron, as the main process: holds `before-quit` for a save
 * with `makeQuitAfterSaving`, as `index.ts` does, with a window open and a
 * last window's close that does not quit (the app on macOS with "Keep
 * Zeke running" on). Plain Node then sends SIGTERM.
 *
 * @param {string} quitCase
 */
const runQuitCheck = async (quitCase) => {
  const { app, BrowserWindow } = await import("electron");
  const { makeQuitAfterSaving } = await import("../src/main/quitAfterSaving.ts");
  const markerPath = path.join(app.getPath("userData"), quitCheckSavedFile);
  app.on("window-all-closed", () => {});
  app.on(
    "before-quit",
    makeQuitAfterSaving({
      needsSave: () => quitCase !== "nothing-to-save",
      save: async () => {
        if (quitCase === "slow-save") {
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        writeFileSync(markerPath, "");
      },
      quit: () => app.quit(),
      withinMillis: 3000,
    }),
  );
  await app.whenReady();
  // A window is open, as in the app: the quit closes it before ending.
  // oxlint-disable-next-line no-new -- the window stays open until the quit closes it
  new BrowserWindow({ show: false });
  console.log(quitCheckReady);
};

/**
 * @param {boolean} condition
 * @param {string} what
 */
const check = (condition, what) => {
  if (!condition) {
    throw new Error(`Check failed: ${what}`);
  }
  console.log(`  ok: ${what}`);
};

/**
 * That `node:sqlite` loads in this mode and works on a file, as
 * `cacheDatabase.ts` opens one. The cache's own tests prove the rest, as
 * Node.
 *
 * @param {string} folder
 */
const checkSqlite = async (folder) => {
  const { DatabaseSync } = await import("node:sqlite");
  const filePath = path.join(folder, "check.sqlite");
  closeSync(openSync(filePath, "wx", 0o600));
  const database = new DatabaseSync(filePath);
  const version = database.prepare("SELECT sqlite_version() AS version").get()?.version;
  console.log(`  SQLite ${String(version)}`);
  const journal = database.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
  check(journal === "wal", "node:sqlite opens a file with a write-ahead log");
  database.exec("CREATE TABLE checked (value INTEGER NOT NULL) STRICT");
  database.prepare("INSERT INTO checked (value) VALUES (?)").run(42);
  check(
    database.prepare("SELECT value FROM checked").get()?.value === 42,
    "a prepared statement writes and reads back",
  );
  check(existsSync(`${filePath}-wal`), "the -wal side file exists while the file is open");
  database.close();
};

/**
 * The bytes of one unmasked server frame: `opcode` 1 text, 2 binary, 8
 * close. Payloads stay under 64 KiB here.
 *
 * @param {number} opcode
 * @param {Uint8Array} payload
 */
const serverFrame = (opcode, payload) => {
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, Buffer.from(payload)]);
};

/**
 * Reads the complete client frames (always masked) at the start of
 * `buffer`: each as `{ opcode, payload }`, and what is left over.
 *
 * @param {Buffer} buffer
 */
const readClientFrames = (buffer) => {
  /** @type {Array<{ opcode: number, payload: Buffer }>} */
  const frames = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) {
      break;
    }
    const opcode = buffer[offset] & 0x0f;
    let length = buffer[offset + 1] & 0x7f;
    let headerLength = 2;
    if (length === 126) {
      if (buffer.length - offset < 4) {
        break;
      }
      length = buffer.readUInt16BE(offset + 2);
      headerLength = 4;
    } else if (length === 127) {
      throw new Error("A check frame is never that long.");
    }
    if (buffer.length - offset < headerLength + 4 + length) {
      break;
    }
    const mask = buffer.subarray(offset + headerLength, offset + headerLength + 4);
    const payload = Buffer.from(
      buffer.subarray(offset + headerLength + 4, offset + headerLength + 4 + length),
    );
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] ^= mask[index % 4];
    }
    frames.push({ opcode, payload });
    offset += headerLength + 4 + length;
  }
  return { frames, rest: buffer.subarray(offset) };
};

/**
 * A tiny WebSocket server: it records the upgrade's headers, answers a
 * binary frame with its bytes reversed, `ping` with `pong`, and `close`
 * by closing with code 4001.
 */
const startCheckSocketServer = async () => {
  /** @type {import("node:http").IncomingHttpHeaders | undefined} */
  let upgradeHeaders;
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    upgradeHeaders = request.headers;
    const key = String(request.headers["sec-websocket-key"]);
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      const read = readClientFrames(Buffer.concat([pending, chunk]));
      pending = Buffer.from(read.rest);
      for (const frame of read.frames) {
        if (frame.opcode === 2) {
          const { payload } = frame;
          const reversed = Uint8Array.from(
            payload,
            (_, index) => payload[payload.length - 1 - index],
          );
          socket.write(serverFrame(2, reversed));
        } else if (frame.opcode === 1 && frame.payload.toString("utf8") === "ping") {
          socket.write(serverFrame(1, Buffer.from("pong")));
        } else if (frame.opcode === 1 && frame.payload.toString("utf8") === "close") {
          const body = Buffer.alloc(2);
          body.writeUInt16BE(4001, 0);
          socket.write(serverFrame(8, Buffer.concat([body, Buffer.from("access ended")])));
          socket.end();
        } else if (frame.opcode === 8) {
          socket.end();
        }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}/check`,
    upgradeHeaders: () => upgradeHeaders,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};

/**
 * Electron's `net.WebSocket`, in the main process only, exactly as
 * `openNetWebSocket` in `DocSocket.ts` opens one: binary frames as
 * `ArrayBuffer`s, the token in a header, no session cookies.
 */
const checkNetWebSocket = async () => {
  const { app, net, session } = await import("electron");
  await app.whenReady();
  check(typeof net.WebSocket === "function", "net.WebSocket exists in the main process");
  // A cookie in the default session, which must not reach the server.
  const server = await startCheckSocketServer();
  try {
    await session.defaultSession.cookies.set({
      url: server.url.replace("ws:", "http:"),
      name: "electron-check",
      value: "must-not-be-sent",
    });
    /** @type {{ received: Array<unknown>, code: number }} */
    const outcome = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("net.WebSocket timed out.")), 10_000);
      /** @type {Array<unknown>} */
      const received = [];
      const socket = new net.WebSocket(server.url, {
        headers: { authorization: "Bearer electron-check" },
        useSessionCookies: false,
      });
      socket.binaryType = "arraybuffer";
      socket.addEventListener("open", () => {
        socket.send(Uint8Array.from([1, 2, 3, 250]));
      });
      socket.addEventListener("message", (event) => {
        received.push(event.data);
        if (received.length === 1) {
          socket.send("ping");
        } else if (received.length === 2) {
          socket.send("close");
        }
      });
      socket.addEventListener("close", (event) => {
        clearTimeout(timer);
        resolve({ received, code: "code" in event ? Number(event.code) : 0 });
      });
      socket.addEventListener("error", () => {
        // A close follows; its code is what is checked.
      });
    });
    const headers = server.upgradeHeaders();
    check(
      headers?.authorization === "Bearer electron-check",
      "net.WebSocket sent the Authorization header",
    );
    check(
      headers?.cookie === undefined,
      "net.WebSocket sent no session cookie with useSessionCookies: false",
    );
    const [binary, text] = outcome.received;
    check(
      binary instanceof ArrayBuffer && Array.from(new Uint8Array(binary)).join(",") === "250,3,2,1",
      "net.WebSocket sends and receives a binary frame (as an ArrayBuffer)",
    );
    check(text === "pong", "net.WebSocket sends and receives a text frame");
    check(outcome.code === 4001, "net.WebSocket reports the server's close code 4001");
  } finally {
    server.stop();
  }
};

const checkWebSocketHeaders = async () => {
  check(typeof globalThis.WebSocket === "function", "a global WebSocket exists");
  let seenAuthorization;
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    seenAuthorization = request.headers.authorization;
    const key = String(request.headers["sec-websocket-key"]);
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The WebSocket did not open.")), 10_000);
      // Exactly how `openWebSocket` in `LiveSocket.ts` opens one.
      const socket = new WebSocket(`ws://127.0.0.1:${port}/check`, {
        headers: { Authorization: "Bearer electron-check" },
      });
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        socket.close();
        resolve();
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("The WebSocket failed."));
      });
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
  check(seenAuthorization === "Bearer electron-check", "WebSocket sent the Authorization header");
};

/** A 1 × 1 picture of each kind `nativeImage` cannot decode, as a doc or message may hold. */
const copiedPictures = {
  GIF: "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
  WebP: "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==",
};

/**
 * That `webContents.copyImageAt` copies a GIF and a WebP the page drew,
 * as Copy image does: the picture under the point reaches the clipboard
 * (Chromium copies what it decoded, whatever its kind).
 */
const checkCopyImageAt = async () => {
  const { app, BrowserWindow, clipboard, nativeImage } = await import("electron");
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 240, height: 240 });
  try {
    for (const [kind, address] of Object.entries(copiedPictures)) {
      const page = `<!doctype html><body style="margin:0"><img src="${address}" style="display:block;width:200px;height:200px">`;
      await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
      /** @type {unknown} */
      const width = await window.webContents.executeJavaScript(
        `(async () => { const image = document.querySelector("img"); await image.decode(); return image.naturalWidth; })()`,
      );
      check(width === 1, `the page decoded a ${kind}`);
      clipboard.clear();
      window.webContents.copyImageAt(100, 100);
      // It copies once the page answers; wait for the clipboard to hold it.
      let held = await clipboard.has("image/png");
      for (let waited = 0; !held && waited < 5_000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        held = await clipboard.has("image/png");
      }
      check(held, `copyImageAt put a ${kind} on the clipboard as a PNG`);
      const [item] = await clipboard.read();
      const png = await item?.getType("image/png");
      const copied =
        png instanceof Blob
          ? nativeImage.createFromBuffer(Buffer.from(await png.arrayBuffer()))
          : nativeImage.createEmpty();
      check(
        copied.getSize().width === 1 && copied.getSize().height === 1,
        `the clipboard's PNG is the ${kind}'s picture`,
      );
    }
  } finally {
    window.destroy();
    clipboard.clear();
  }
};

/**
 * Kills a forked Electron `UtilityProcess` and waits for its `exit` event so no
 * orphan worker processes linger after checks complete.
 *
 * @param {import("electron").UtilityProcess} child
 * @param {string} label
 * @param {boolean} assertClean
 */
const terminateUtilityProcess = async (child, label, assertClean) => {
  /** @type {Promise<{ timedOut: boolean, code: number | null }>} */
  const outcome = await new Promise((resolve) => {
    /** @param {number} code */
    const onExit = (code) => {
      clearTimeout(timer);
      resolve({ timedOut: false, code });
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve({ timedOut: true, code: null });
    }, 5_000);
    child.once("exit", onExit);
    const killed = child.kill();
    if (!killed && child.pid === undefined) {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve({ timedOut: false, code: null });
    }
  });
  if (assertClean) {
    check(
      !outcome.timedOut,
      `${label} terminates cleanly on kill without timeout (exit ${outcome.code ?? "none"})`,
    );
  }
};

const checkSheetsUtilityProcess = async () => {
  const { app, utilityProcess } = await import("electron");
  await app.whenReady();
  const builtIndex = path.join(desktopFolder, "out/main/index.js");
  const builtRunner = path.join(desktopFolder, "out/main/runner.js");
  const builtWorker = path.join(desktopFolder, "out/main/studioSheetsWorker.js");
  const builtWasm = path.join(desktopFolder, "out/main/ironcalc_wasm_bg.wasm");
  if (requireBuilt || existsSync(builtIndex)) {
    check(existsSync(builtIndex), "out/main/index.js exists");
    check(existsSync(builtRunner), "out/main/runner.js exists alongside out/main/index.js");
    check(
      existsSync(builtWorker),
      "out/main/studioSheetsWorker.js exists alongside out/main/index.js",
    );
  }
  const useBuilt = requireBuilt || existsSync(builtWorker);
  const workerPath = useBuilt
    ? builtWorker
    : path.join(desktopFolder, "src/main/studio/studioSheetsWorker.ts");
  if (useBuilt) {
    check(
      existsSync(builtWasm),
      "out/main/ironcalc_wasm_bg.wasm exists beside studioSheetsWorker.js",
    );
  }
  const child = utilityProcess.fork(workerPath, [], {
    serviceName: "Zeke Studio sheets check",
  });
  // Guard against uncaught EventEmitter 'error' on V8 FatalError before 'exit'.
  child.on("error", () => undefined);
  let workerExited = false;
  child.once("exit", () => {
    workerExited = true;
  });
  let tryFailed = false;
  try {
    /**
     * @type {{
     *   ok?: boolean,
     *   workbook?: {
     *     sheets?: Array<{ cells?: Record<string, { value?: unknown, formatted?: unknown }> }>,
     *   },
     * }}
     */
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new Error("Sheets utilityProcess timed out."));
      }, 15_000);
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Sheets utilityProcess exited early (code ${code}).`));
        }
      });
      child.on("message", (/** @type {unknown} */ msg) => {
        if (!settled && msg !== null && typeof msg === "object" && "id" in msg && msg.id === 1) {
          settled = true;
          clearTimeout(timer);
          resolve(msg);
        }
      });
      const evalRequest = {
        id: 1,
        op: "evaluate_workbook",
        workbook: {
          schemaVersion: 1,
          sheets: [
            {
              sheetId: "s-summary",
              name: "Summary",
              index: 0,
              cells: { A1: { input: "=Hiring!G5*15000", numberFormat: "$#,##0" } },
            },
            {
              sheetId: "s-hiring",
              name: "Hiring",
              index: 1,
              cells: { G5: { input: "3" } },
            },
          ],
          charts: [],
        },
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
      child.postMessage(evalRequest);
    });
    const evaluatedCell = result.ok ? result.workbook?.sheets?.[0]?.cells?.A1 : undefined;
    check(
      evaluatedCell?.value === 45_000 && evaluatedCell?.formatted === "$45,000",
      `utilityProcess IronCalc worker (${useBuilt ? "built out/main" : "source ts"}) evaluates cross-sheet formula =Hiring!G5*15000 -> $45,000`,
    );
  } catch (error) {
    tryFailed = true;
    throw error;
  } finally {
    if (!workerExited) {
      await terminateUtilityProcess(child, "studioSheetsWorker", !tryFailed);
    }
  }
};

/**
 * Forks `out/main/studioIndexWorker.js` (or source TS fallback) via Electron's
 * `utilityProcess.fork`, extracts text from a temporary `.slides.json` file,
 * verifies the expected slide text is returned, and awaits clean worker exit.
 *
 * @param {string} folder
 */
const checkIndexUtilityProcess = async (folder) => {
  const { app, utilityProcess } = await import("electron");
  await app.whenReady();
  const builtIndex = path.join(desktopFolder, "out/main/index.js");
  const builtWorker = path.join(desktopFolder, "out/main/studioIndexWorker.js");
  if (requireBuilt || existsSync(builtIndex)) {
    check(
      existsSync(builtWorker),
      "out/main/studioIndexWorker.js exists alongside out/main/index.js",
    );
  }
  const useBuilt = requireBuilt || existsSync(builtWorker);
  const workerPath = useBuilt
    ? builtWorker
    : path.join(desktopFolder, "src/main/studio/studioIndexWorker.ts");
  const slidePath = path.join(folder, "Quarterly-Review.slides.json");
  writeFileSync(
    slidePath,
    JSON.stringify({
      schemaVersion: 1,
      kind: "slides",
      docId: "deck-check-1",
      title: "Quarterly Review",
      slides: [{ id: "s1", title: "Board Operating Plan", body: "Electron UtilityProcess FTS5" }],
    }),
    "utf8",
  );
  const child = utilityProcess.fork(workerPath, [], {
    serviceName: "Zeke Studio index check",
  });
  // Guard against uncaught EventEmitter 'error' on V8 FatalError before 'exit'.
  child.on("error", () => undefined);
  let workerExited = false;
  child.once("exit", () => {
    workerExited = true;
  });
  let tryFailed = false;
  try {
    /** @type {{ id?: unknown, text?: unknown }} */
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new Error("Index utilityProcess timed out."));
      }, 15_000);
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Index utilityProcess exited early (code ${code}).`));
        }
      });
      child.on("message", (/** @type {unknown} */ msg) => {
        if (!settled && msg !== null && typeof msg === "object" && "id" in msg && msg.id === 1) {
          settled = true;
          clearTimeout(timer);
          resolve(msg);
        }
      });
      const extractRequest = {
        id: 1,
        filePath: slidePath,
        containmentRoot: folder,
        relativePath: "Quarterly-Review.slides.json",
        mimeType: "application/json",
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
      child.postMessage(extractRequest);
    });
    const text = typeof result.text === "string" ? result.text : "";
    check(
      text.includes("Board Operating Plan") && text.includes("Electron UtilityProcess FTS5"),
      `utilityProcess index worker (${useBuilt ? "built out/main" : "source ts"}) extracts text from .slides.json`,
    );
  } catch (error) {
    tryFailed = true;
    throw error;
  } finally {
    if (!workerExited) {
      await terminateUtilityProcess(child, "studioIndexWorker", !tryFailed);
    }
  }
};

/**
 * Forks `out/main/runner.js` via Electron's `utilityProcess.fork` and verifies
 * the real `Hello` -> `Initialize` -> `Ready` -> `Shutdown` wire handshake.
 */
const checkRunnerUtilityProcess = async () => {
  const { app, utilityProcess } = await import("electron");
  await app.whenReady();
  const builtRunner = path.join(desktopFolder, "out/main/runner.js");
  if (!requireBuilt && !existsSync(builtRunner)) {
    return;
  }
  check(existsSync(builtRunner), "out/main/runner.js exists for utilityProcess handshake");
  const child = utilityProcess.fork(builtRunner, [], {
    serviceName: "Zeke Studio runner check",
    env: { ...process.env, ZEKE_MAIN_PID: String(process.pid), ZEKE_APP_IS_PACKAGED: "0" },
  });
  child.on("error", () => undefined);
  let workerExited = false;
  child.once("exit", () => {
    workerExited = true;
  });
  let tryFailed = false;
  try {
    /** @type {{ sawHello: boolean, sawReady: boolean, sawShutdown: boolean, epoch: unknown }} */
    const handshake = await new Promise((resolve, reject) => {
      let settled = false;
      let sawHello = false;
      let sawReady = false;
      let readyEpoch = null;
      const timer = setTimeout(() => {
        settled = true;
        reject(
          new Error("Runner utilityProcess Hello/Initialize/Ready/Shutdown handshake timed out."),
        );
      }, 15_000);
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Runner utilityProcess exited early (code ${code}).`));
        }
      });
      child.on("message", (/** @type {unknown} */ msg) => {
        if (settled || msg === null || typeof msg !== "object" || !("payload" in msg)) return;
        const payload = msg.payload;
        if (payload === null || typeof payload !== "object" || !("_tag" in payload)) return;
        const tag = payload["_tag"];
        if (tag === "Hello" && !sawHello) {
          sawHello = true;
          const initMsg = {
            protocolVersion: 1,
            epoch: 1,
            seq: 1,
            payload: {
              _tag: "Initialize",
              limits: {
                maxInFlightBytesPerRun: 1024 * 1024,
                maxInFlightBytesGlobal: 8 * 1024 * 1024,
                controlReserveBytes: 256 * 1024,
              },
            },
          };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
          child.postMessage(initMsg);
        } else if (tag === "Ready" && !sawReady) {
          sawReady = true;
          readyEpoch = "epoch" in msg ? msg.epoch : null;
          const shutdownMsg = {
            protocolVersion: 1,
            epoch: 1,
            seq: 2,
            payload: { _tag: "Shutdown", reason: "app_shutdown", graceMillis: 1_000 },
          };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron UtilityProcess.postMessage takes no targetOrigin
          child.postMessage(shutdownMsg);
        } else if (tag === "ShutdownComplete") {
          settled = true;
          clearTimeout(timer);
          resolve({ sawHello, sawReady, sawShutdown: true, epoch: readyEpoch });
        }
      });
    });
    check(
      handshake.sawHello && handshake.sawReady && handshake.sawShutdown && handshake.epoch === 1,
      "utilityProcess runner.js completes Hello -> Initialize -> Ready -> ShutdownComplete handshake",
    );
  } catch (error) {
    tryFailed = true;
    throw error;
  } finally {
    if (!workerExited) {
      await terminateUtilityProcess(child, "runner", !tryFailed);
    }
  }
};

/**
 * Verifies clean-install Studio SQLite WAL + real `studioMigrations` schema v1 +
 * production `library_file_search_fts` inside Electron's main process without
 * touching any developer database.
 *
 * @param {string} folder
 */
const checkStudioCleanSqliteWal = async (folder) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { studioMigrations, studioSchemaVersion, studioExpectedTables } =
    await import("../src/main/studio/store/studioMigrations.ts");
  const dbPath = path.join(folder, "studio-clean-v1.sqlite");
  closeSync(openSync(dbPath, "wx", 0o600));
  const db = new DatabaseSync(dbPath);
  try {
    const journal = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
    check(journal === "wal", "clean-install Studio SQLite opens in WAL mode");
    db.exec("PRAGMA foreign_keys = ON;");
    for (let i = 0; i < studioMigrations.length; i += 1) {
      db.exec("BEGIN IMMEDIATE");
      try {
        studioMigrations[i](db, dbPath);
        db.exec(`PRAGMA user_version = ${i + 1}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    const userVersion = db.prepare("PRAGMA user_version").get()?.user_version;
    check(
      userVersion === studioSchemaVersion,
      `clean-install Studio SQLite migrates cleanly to studioSchemaVersion = ${studioSchemaVersion}`,
    );
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    const missingTables = studioExpectedTables.filter((t) => !tables.has(t));
    check(
      missingTables.length === 0,
      `clean-install Studio SQLite creates all expected production tables${missingTables.length === 0 ? "" : ` (missing: ${missingTables.join(", ")})`}`,
    );
    db.prepare(
      "INSERT INTO library_file_search_fts (file_id, display_name, relative_path, content) VALUES (?, ?, ?, ?)",
    ).run(
      "file-check-1",
      "Quarterly-Review.slides.json",
      "Quarterly-Review.slides.json",
      "Board Operating Plan",
    );
    const match = db
      .prepare(
        "SELECT file_id FROM library_file_search_fts WHERE library_file_search_fts MATCH 'Operating'",
      )
      .get()?.file_id;
    check(
      match === "file-check-1",
      "clean-install Studio SQLite production library_file_search_fts indexes and matches library text",
    );
    check(existsSync(`${dbPath}-wal`), "clean-install Studio SQLite creates its -wal sidecar");
  } finally {
    db.close();
  }
};

/**
 * Renders the Studio slides guide example deck inside an isolated offscreen
 * Electron `BrowserWindow` (`studioSlidesPreview.ts`) and verifies real PNG
 * frames with non-uniform pixels and distinct captures across slides.
 */
const checkStudioSlidesPreview = async () => {
  const { app, nativeImage } = await import("electron");
  await app.whenReady();
  const { getStudioDocumentGuide, validateStudioSlidesDeck } =
    await import("../../../packages/shared/src/index.ts");
  const { renderSlidesPreviewAsync } = await import("../src/main/studio/studioSlidesPreview.ts");
  const guide = getStudioDocumentGuide("slides");
  const createExample = guide.examples.create;
  const initialBody =
    typeof createExample === "object" && createExample !== null && "initialBody" in createExample
      ? createExample.initialBody
      : undefined;
  const rawDeck =
    typeof initialBody === "object" && initialBody !== null && "deck" in initialBody
      ? initialBody.deck
      : undefined;
  const validated = validateStudioSlidesDeck(rawDeck);
  check(validated.ok, "slides guide example deck validates for Electron preview check");
  if (!validated.ok) return;

  const preview = await renderSlidesPreviewAsync({
    fileId: "electron-check-slides",
    versionId: "ver-1",
    versionNumber: 1,
    title: "Electron Preview Check",
    deck: validated.value,
    charts: [],
    resolvedAssets: {},
    slideNumbers: [1, 2],
  });
  check(
    preview.visualAvailable,
    `offscreen BrowserWindow renders slide preview PNGs${preview.visualAvailable ? "" : ` (${JSON.stringify(preview.slides.map((s) => s.renderError))})`}`,
  );
  check(preview.slides.length === 2, "slide preview returns both requested slides");

  /** @type {Array<string>} */
  const hashes = [];
  for (const slide of preview.slides) {
    check(
      typeof slide.pngBase64 === "string" && slide.pngBase64.length > 0,
      `slide ${slide.slideNumber} preview produced non-empty PNG bytes`,
    );
    if (typeof slide.pngBase64 !== "string") continue;
    const pngBuf = Buffer.from(slide.pngBase64, "base64");
    hashes.push(createHash("sha256").update(pngBuf).digest("hex"));
    const img = nativeImage.createFromBuffer(pngBuf);
    const size = img.getSize();
    check(
      size.width === preview.width && size.height === preview.height,
      `slide ${slide.slideNumber} preview PNG matches ${preview.width}x${preview.height} (got ${size.width}x${size.height})`,
    );
    const bmp = img.toBitmap();
    let nonBgPixels = 0;
    for (let i = 0; i < bmp.length; i += 4) {
      if (bmp[i] !== bmp[0] || bmp[i + 1] !== bmp[1] || bmp[i + 2] !== bmp[2]) {
        nonBgPixels += 1;
      }
    }
    check(
      nonBgPixels > 1_000,
      `slide ${slide.slideNumber} preview PNG contains rendered content (${nonBgPixels} non-background pixels, px0=[${bmp[0]},${bmp[1]},${bmp[2]},${bmp[3]}])`,
    );
  }
  check(
    hashes.length === 2 && hashes[0] !== hashes[1],
    "sequential offscreen slide captures produce distinct PNGs (no stale frame bleed)",
  );
};

/**
 * Verifies in a real Chromium `BrowserWindow` with the built renderer CSS that
 * `AppShell`'s `overflow-clip` + `html, body { overflow: clip }` and positioned
 * scrollers keep `scrollIntoView({ block: "center" })` on a bottom-aligned
 * message from scrolling the app shell or document viewport.
 */
const checkShellDoesNotScroll = async () => {
  const builtIndexHtml = path.join(desktopFolder, "out/renderer/index.html");
  if (!requireBuilt && !existsSync(builtIndexHtml)) {
    return;
  }
  check(existsSync(builtIndexHtml), "out/renderer/index.html exists for shell scroll check");
  const html = readFileSync(builtIndexHtml, "utf8");
  const cssMatch = html.match(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/);
  check(cssMatch !== null, "out/renderer/index.html links a built stylesheet");
  const cssPath = path.join(desktopFolder, "out/renderer", cssMatch[1].replace(/^\.\//, ""));
  check(existsSync(cssPath), `built stylesheet exists (${cssMatch[1]})`);
  const css = readFileSync(cssPath, "utf8");

  const cards = Array.from(
    { length: 30 },
    (_, i) =>
      `<li style="height:80px"><button type="button"><span class="sr-only">Unread, item ${i}</span>Item ${i}</button></li>`,
  ).join("");
  const page = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/app.css" />
  </head>
  <body>
    <div id="shell" data-app-shell="" class="relative flex h-screen flex-col overflow-clip">
      <header class="h-10 shrink-0">Title</header>
      <div class="relative flex min-h-0 flex-1">
        <div class="relative flex w-72 shrink-0 flex-col">
          <section class="flex min-h-0 flex-1 flex-col">
            <nav id="inbox-nav" class="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
              <ul class="flex flex-col gap-1">${cards}</ul>
            </nav>
          </section>
        </div>
        <main class="flex min-h-0 flex-1 flex-col">
          <section id="message-list" class="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div class="mt-auto py-4">
              <div id="target-msg" style="height:48px">Bottom message</div>
            </div>
          </section>
          <div class="h-32 shrink-0">Composer</div>
        </main>
      </div>
      <p class="sr-only">Arranging status</p>
    </div>
  </body>
</html>`;

  const server = createServer((req, res) => {
    if (req.url === "/app.css") {
      res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      res.end(css);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const { app, BrowserWindow } = await import("electron");
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1200, height: 800 });
  try {
    await window.loadURL(`http://127.0.0.1:${port}/`);
    /** @type {unknown} */
    const rawResult = await window.webContents.executeJavaScript(`(() => {
      const shell = document.getElementById("shell");
      const target = document.getElementById("target-msg");
      target.scrollIntoView({ block: "center" });
      const first = {
        shellScrollHeight: shell.scrollHeight,
        shellClientHeight: shell.clientHeight,
        shellScrollTop: shell.scrollTop,
        docScrollTop: document.documentElement.scrollTop,
        windowScrollY: window.scrollY,
      };
      // Also verify clipping holds even if a future descendant overflows below the shell.
      const leak = document.createElement("div");
      leak.style.cssText = "position:absolute;top:2400px;height:40px;width:40px";
      shell.appendChild(leak);
      target.scrollIntoView({ block: "center" });
      return {
        ...first,
        overflowShellScrollTop: shell.scrollTop,
        overflowDocScrollTop: document.documentElement.scrollTop,
        overflowWindowScrollY: window.scrollY,
      };
    })()`);
    if (
      typeof rawResult !== "object" ||
      rawResult === null ||
      !("shellScrollHeight" in rawResult) ||
      !("shellClientHeight" in rawResult) ||
      !("shellScrollTop" in rawResult) ||
      !("docScrollTop" in rawResult) ||
      !("windowScrollY" in rawResult) ||
      !("overflowShellScrollTop" in rawResult) ||
      !("overflowDocScrollTop" in rawResult) ||
      !("overflowWindowScrollY" in rawResult)
    ) {
      throw new Error("Check failed: shell scroll check did not return measurements.");
    }
    check(
      rawResult.shellScrollHeight === rawResult.shellClientHeight,
      `positioned sidebar scroller keeps shell scrollHeight (${Number(rawResult.shellScrollHeight)}) equal to clientHeight (${Number(rawResult.shellClientHeight)})`,
    );
    check(
      rawResult.shellScrollTop === 0 &&
        rawResult.docScrollTop === 0 &&
        rawResult.windowScrollY === 0,
      "scrollIntoView({ block: 'center' }) on a bottom message keeps shell and document scroll at 0",
    );
    check(
      rawResult.overflowShellScrollTop === 0 &&
        rawResult.overflowDocScrollTop === 0 &&
        rawResult.overflowWindowScrollY === 0,
      "overflow-clip on AppShell and html/body prevents programmatic scroll even with an overflowing descendant",
    );
  } finally {
    window.destroy();
    server.closeAllConnections();
    server.close();
  }
};

/** Inside Electron: runs every check, and exits with their outcome. */
const runChecks = async () => {
  if (process.versions.electron === undefined) {
    throw new Error("Not running inside Electron.");
  }
  console.log(
    `  Electron ${process.versions.electron}, Node ${process.versions.node}, process type ${process.type ?? "node"}`,
  );
  const folder = mkdtempSync(path.join(tmpdir(), "zeke-electron-check-"));
  try {
    await checkSqlite(folder);
    await checkWebSocketHeaders();
    if (process.type === "browser") {
      const { app } = await import("electron");
      // Keep the headless Electron check process alive across checks that
      // open and destroy temporary offscreen/hidden BrowserWindows.
      app.on("window-all-closed", () => {});
      await checkNetWebSocket();
      await checkStudioCleanSqliteWal(folder);
      await checkRunnerUtilityProcess();
      await checkSheetsUtilityProcess();
      await checkIndexUtilityProcess(folder);
      await checkCopyImageAt();
      await checkShellDoesNotScroll();
      await checkStudioSlidesPreview();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

/** @param {unknown} error */
const failWith = (error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
};

const quitCase = process.argv.find((argument) => argument.startsWith(quitCheckFlag));
if (quitCase !== undefined) {
  runQuitCheck(quitCase.slice(quitCheckFlag.length)).catch(failWith);
} else if (process.argv.includes(insideFlag)) {
  runChecks().then(() => process.exit(0), failWith);
} else {
  launch().then(() => console.log("\nElectron check passed."), failWith);
}
