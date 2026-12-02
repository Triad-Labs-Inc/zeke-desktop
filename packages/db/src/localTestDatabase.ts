import { localDatabase, localDatabaseUrl } from "./localDatabase.ts";

/**
 * The tests' own database, on the same local Postgres as the development
 * database (`localDatabase`), with the same credentials. Tests use this or a
 * database they create themselves, never `localDatabase.database`: that one
 * holds what `pnpm dev` shows, and test users and workspaces would pile up
 * in it. {@link refuseDevelopmentDatabase} enforces it. For tests only:
 * exported through `@zeke/db/testing`.
 */
export const testDatabase = { ...localDatabase, database: "zeke_desktop_test" } as const;

/** The local Postgres's URL with another database name, for a database a test creates. */
export const testDatabaseUrlFor = (database: string) => {
  const url = new URL(localDatabaseUrl);
  url.pathname = `/${database}`;
  return url.toString();
};

/** The test database's connection URL. The local container has no TLS. */
export const testDatabaseUrl = testDatabaseUrlFor(testDatabase.database);

/**
 * Returns `url`, or throws without connecting when it names the development
 * database. A URL without a database name counts too: Postgres then picks
 * the database named after the user, which is the development one. Every
 * test helper that takes a URL passes it through this.
 */
export const refuseDevelopmentDatabase = (url: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not quoted: a connection string can hold a password.
    throw new Error(
      "Tests connect with a postgres:// URL, such as testDatabaseUrl from @zeke/db/testing. " +
        "This connection string is not one, so it cannot be checked against the development database.",
    );
  }
  // Other forms name their database elsewhere: `pg` reads a socket: URL's from `?db=`.
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `Tests connect with a postgres:// or postgresql:// URL, not a ${parsed.protocol.slice(0, -1)} one. ` +
        "Only those name the database in the path, where it is checked against the development database. " +
        "Use testDatabaseUrl from @zeke/db/testing.",
    );
  }
  const database = decodeURIComponent(parsed.pathname.slice(1));
  if (database === "" || database === localDatabase.database) {
    throw new Error(
      `Tests must not connect to the development database "${localDatabase.database}": ` +
        "test users and workspaces would pile up beside what `pnpm dev` shows. " +
        `Use testDatabaseUrl from @zeke/db/testing (database "${testDatabase.database}", ` +
        "which the tests' global setup creates and migrates), or a database the test creates itself.",
    );
  }
  return url;
};
