/**
 * End dates at the edges of what Postgres stores (years 1 through 9999), for
 * the request Schemas that carry a guest's end date.
 */

/** Years 0, -1 and 10000, which JavaScript parses and Postgres refuses. */
export const unstorableDates = [
  "0000-06-01T00:00:00.000Z",
  "-000001-06-01T00:00:00.000Z",
  "+010000-01-01T00:00:00.000Z",
];

/** The first and last instants Postgres can store as an end date. */
export const storableEdgeDates = ["0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"];
