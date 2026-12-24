import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

/**
 * How long, in milliseconds, connecting to one of a server's addresses may
 * take before the next is tried. Two seconds leaves room for a distant VPN
 * and one lost packet, and four addresses that never answer still fail
 * within `requestTimeout` (`serverApi/transport.ts`).
 */
export const connectionAttemptTimeout = 2_000;

/**
 * Lets this process's `fetch` and `WebSocket` reach servers far away. Node
 * gives each address 250 ms by default and never goes back to one it gave
 * up on, so over a slower network every new connection fails, though any
 * already open keeps working. Call it before the first request.
 */
export const allowSlowConnections = () =>
  setDefaultAutoSelectFamilyAttemptTimeout(connectionAttemptTimeout);
