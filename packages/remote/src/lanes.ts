/** One command to run on a machine, or here when there is none. */
export type Job = {
  readonly name: string;
  readonly command: ReadonlyArray<string>;
  /** Folder to run in, relative to the repository's root. */
  readonly folder: string;
  /** Needs the tests' local Postgres. */
  readonly database: boolean;
  /**
   * Temporary files in memory, as CI does: the desktop cache's tests sync to
   * disk on every write. Off where the command itself needs the memory.
   */
  readonly memoryFiles: boolean;
};

/** `command` is split at spaces, so none of its words may hold one. */
const lane = (
  name: string,
  command: string,
  needs: Partial<Pick<Job, "database" | "memoryFiles">> = {},
): Job => ({
  name,
  command: command.split(" "),
  folder: "",
  database: false,
  memoryFiles: false,
  ...needs,
});

const prettier = (name: string, files: string) =>
  lane(
    `format ${name}`,
    `pnpm exec prettier --cache --cache-location node_modules/.cache/prettier-${name} --check ${files}`,
  );

const desktopShards = 6;

/** The root `check` script these lanes stand for; a test compares the two. */
export const checkScript =
  "pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build";

/**
 * `pnpm check` split into parts that run at once. Lint and types start first
 * because they fail soonest; then the longest, so none is left running alone
 * at the end.
 */
export const checkLanes: ReadonlyArray<Job> = [
  lane("lint", "pnpm lint"),
  lane("typecheck", "pnpm typecheck"),
  lane("test server", "pnpm turbo run test --filter=@zeke/server", { database: true }),
  lane("build packages", "pnpm turbo run build --filter=!@zeke/desktop"),
  ...Array.from({ length: desktopShards }, (_, index) =>
    lane(
      `test desktop ${index + 1}`,
      `pnpm --filter @zeke/desktop exec vitest run --shard=${index + 1}/${desktopShards}`,
      { memoryFiles: true },
    ),
  ),
  lane("test db", "pnpm turbo run test --filter=@zeke/db", { database: true }),
  prettier("desktop", "apps/desktop"),
  prettier("rest", ". !apps/desktop/**"),
  lane(
    "test rest",
    "pnpm turbo run test --concurrency=2 --filter=!@zeke/db --filter=!@zeke/server --filter=!@zeke/desktop",
    { memoryFiles: true },
  ),
  lane("build desktop", "pnpm turbo run build --filter=@zeke/desktop"),
];
