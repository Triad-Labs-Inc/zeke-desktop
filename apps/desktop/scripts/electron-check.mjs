/**
 * Proves, inside the real Electron binary, what the main process relies on
 * from Electron's bundled Node and cannot prove under plain Node in tests:
 *
 * - `node:sqlite` (the local cache, `src/main/cache/`): opening a file,
 *   the write-ahead log and its side files with the database file's mode,
 *   `user_version`, STRICT tables, prepared statements, transactions with
 *   rollback, upserts, and deleting in chunks by `rowid`.
 * - The global `WebSocket` accepting a `headers` option (the live
 *   connection, `src/main/live/LiveSocket.ts`): a tiny local server checks
 *   that the `Authorization` header arrived.
 *
 * Run it with `pnpm --filter @zeke/desktop electron-check`, which downloads
 * the Electron binary first. Started with plain Node, this file starts
 * Electron twice on itself: once as Node (`ELECTRON_RUN_AS_NODE=1`), and
 * once as Electron's main process, as the app runs (on Linux that needs a
 * display; CI uses `xvfb-run`). It fails loudly, with a non-zero exit,
 * when any check fails. No dependency: plain JavaScript, so Electron runs
 * it as it is.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const insideFlag = "--inside-electron";

/** Started with plain Node: runs this file in Electron, as Node and as the main process. */
const launch = () => {
  const require = createRequire(import.meta.url);
  // The `electron` package's main export is the path of its binary.
  const electronBinary = String(require("electron"));
  const runs = [
    {
      label: "as Node (ELECTRON_RUN_AS_NODE=1)",
      env: { ELECTRON_RUN_AS_NODE: "1" },
      args: [],
    },
    {
      label: "as the main process",
      env: {},
      // Nothing here loads a page; the sandbox needs setup a CI runner lacks.
      args: ["--no-sandbox"],
    },
  ];
  for (const run of runs) {
    console.log(`\nElectron check, ${run.label}:`);
    const env = { ...process.env, ...run.env };
    if (run.env.ELECTRON_RUN_AS_NODE === undefined) {
      // Set to anything, even empty, it would make Electron run as Node.
      delete env.ELECTRON_RUN_AS_NODE;
    }
    const result = spawnSync(electronBinary, [...run.args, scriptPath, insideFlag], {
      stdio: "inherit",
      env,
      timeout: 60_000,
    });
    if (result.status !== 0) {
      console.error(
        `Electron check failed ${run.label} (exit ${result.status ?? "none"}${result.signal ? `, ${result.signal}` : ""}).`,
      );
      process.exit(1);
    }
  }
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
 * Throws unless `work` throws.
 *
 * @param {() => void} work
 * @param {string} what
 */
const checkThrows = (work, what) => {
  let threw = false;
  try {
    work();
  } catch {
    threw = true;
  }
  check(threw, what);
};

/** @param {string} folder */
const checkSqlite = async (folder) => {
  const { DatabaseSync } = await import("node:sqlite");
  const filePath = path.join(folder, "check.sqlite");
  // As `cacheFiles.ts` does: the file exists with mode 0600 before SQLite opens it.
  closeSync(openSync(filePath, "wx", 0o600));
  const database = new DatabaseSync(filePath);
  const version = database.prepare("SELECT sqlite_version() AS version").get()?.version;
  console.log(`  SQLite ${String(version)}`);

  const journal = database.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
  check(journal === "wal", "the journal is a write-ahead log");
  database.exec("PRAGMA synchronous = NORMAL");
  database.exec("PRAGMA secure_delete = ON");
  check(database.prepare("PRAGMA secure_delete").get()?.secure_delete === 1, "secure_delete is on");

  check(
    database.prepare("PRAGMA user_version").get()?.user_version === 0,
    "a new file is layout 0",
  );
  database.exec("BEGIN IMMEDIATE");
  database.exec(`
    CREATE TABLE messages (
      run_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence)
    ) STRICT;
    CREATE TABLE authors (user_id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
    PRAGMA user_version = 1;
  `);
  database.exec("COMMIT");
  check(database.prepare("PRAGMA user_version").get()?.user_version === 1, "user_version is kept");
  checkThrows(
    () => database.prepare("INSERT INTO messages VALUES ('run', 'not a number', 'x')").run(),
    "a STRICT table refuses a value of the wrong type",
  );

  const insert = database.prepare(
    "INSERT OR IGNORE INTO messages (run_id, sequence, text) VALUES (?, ?, ?)",
  );
  database.exec("BEGIN IMMEDIATE");
  for (let sequence = 1; sequence <= 2500; sequence += 1) {
    insert.run("run", sequence, `message ${sequence}`);
  }
  database.exec("COMMIT");
  insert.run("run", 1, "a repeat");
  const span = database
    .prepare("SELECT min(sequence) AS first, max(sequence) AS last FROM messages WHERE run_id = ?")
    .get("run");
  check(span?.first === 1 && span.last === 2500, "prepared statements write and read back");
  check(
    database.prepare("SELECT text FROM messages WHERE run_id = ? AND sequence = ?").get("run", 1)
      ?.text === "message 1",
    "INSERT OR IGNORE keeps the row already there",
  );

  database.exec("BEGIN IMMEDIATE");
  insert.run("run", 9999, "rolled back");
  database.exec("ROLLBACK");
  check(
    database.prepare("SELECT count(*) AS count FROM messages WHERE sequence = 9999").get()
      ?.count === 0,
    "a rolled-back transaction writes nothing",
  );

  const saveAuthor = database.prepare(
    `INSERT INTO authors (user_id, name) VALUES (?, ?)
     ON CONFLICT (user_id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name`,
  );
  saveAuthor.run("user", "Ada");
  saveAuthor.run("user", "Ada Lovelace");
  check(
    database.prepare("SELECT name FROM authors WHERE user_id = ?").get("user")?.name ===
      "Ada Lovelace",
    "an upsert updates the row",
  );

  const deleteChunk = database.prepare(
    "DELETE FROM messages WHERE rowid IN (SELECT rowid FROM messages WHERE run_id = ? LIMIT 1000)",
  );
  const chunks = [];
  for (;;) {
    const { changes } = deleteChunk.run("run");
    chunks.push(Number(changes));
    if (Number(changes) < 1000) {
      break;
    }
  }
  check(chunks.join(",") === "1000,1000,500", "deleting by rowid in chunks of 1000");

  check(existsSync(`${filePath}-wal`), "the -wal side file exists while the file is open");
  if (process.platform !== "win32") {
    for (const name of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
      check(
        (statSync(name).mode & 0o777) === 0o600,
        `${path.basename(name)} is readable by this user only`,
      );
    }
  }
  database.close();

  // A file that is not a database is refused, as `Cache.ts` expects.
  const notADatabase = path.join(folder, "not-a-database.sqlite");
  writeFileSync(notADatabase, "this is not a SQLite file, and long enough to be read as one", {
    mode: 0o600,
  });
  checkThrows(() => {
    const broken = new DatabaseSync(notADatabase);
    try {
      broken.exec("PRAGMA journal_mode = WAL");
    } finally {
      broken.close();
    }
  }, "a file that is not a database is refused");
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
