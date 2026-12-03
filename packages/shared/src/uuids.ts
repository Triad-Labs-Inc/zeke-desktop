/**
 * The one shape of a UUID as Zeke's ids have it (Postgres' `uuid`
 * written as text, any case), in a file that imports nothing, so the
 * server, `@zeke/db`, the desktop main process and the window all check
 * an id the same way without bundling Effect.
 */
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `value` is a whole UUID. */
export const isUuid = (value: string) => uuidPattern.test(value);
