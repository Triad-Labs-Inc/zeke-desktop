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
 *
 * Run it with `pnpm --filter @zeke/desktop electron-check`, which downloads
 * the Electron binary first. Started with plain Node, this file runs the
 * cache's tests in Electron as Node, then starts Electron twice on itself:
 * once as Node, and once as Electron's main process (on Linux that needs a
 * display; CI uses `xvfb-run`). It fails loudly, with a non-zero exit,
 * when any check fails. No dependency: plain JavaScript, so Electron runs
 * it as it is.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const desktopFolder = path.dirname(path.dirname(scriptPath));
const insideFlag = "--inside-electron";

/** The tests of the local cache, run with vitest inside Electron. */
const cacheTestFiles = [
  "test/Cache.test.ts",
  "test/localCache.test.ts",
  "test/messageRuns.test.ts",
  "test/unsentMessages.test.ts",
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
  // Nothing here loads a page; the sandbox needs setup a CI runner lacks.
  runElectron(electronBinary, "as the main process", false, [
    "--no-sandbox",
    scriptPath,
    insideFlag,
  ]);
  console.log("\nElectron check passed.");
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
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

if (process.argv.includes(insideFlag)) {
  runChecks().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
} else {
  launch();
}
