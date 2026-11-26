/**
 * THROWAWAY first-days check, not product code. Delete it with
 * `src/checks/`.
 *
 * Proves the CheckRoom Durable Object against a running `pnpm alchemy dev`:
 *
 * 1. Two clients, A and B, join the same room.
 * 2. A message from A reaches B.
 * 3. Both sockets stay open and silent long enough for the runtime to evict
 *    the object from memory (hibernation).
 * 4. `whoami` shows a new instance id, so the object was constructed again.
 * 5. A message from A still reaches B, sent by the new instance.
 *
 * Run from the repository root while `pnpm alchemy dev` is running:
 *
 *   node apps/server/checks/roomCheck.ts [idleSeconds] [baseUrl]
 */

const idleSeconds = Number(process.argv[2] ?? "20");
const baseUrl = process.argv[3] ?? "ws://localhost:1337";
const roomUrl = `${baseUrl}/check/room/check-${Date.now()}`;

interface RoomReply {
  readonly type: string;
  readonly instanceId: string;
  readonly text?: string;
  readonly restoredSessions?: number;
  readonly connectedSessions?: number;
}

/** A connected client that collects every reply it gets, in order. */
interface Client {
  readonly name: string;
  readonly socket: WebSocket;
  readonly replies: Array<RoomReply>;
}

const log = (line: string) => {
  console.log(`[${new Date().toISOString()}] ${line}`);
};

const isRoomReply = (value: unknown): value is RoomReply =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  typeof value.type === "string" &&
  "instanceId" in value &&
  typeof value.instanceId === "string";

const connect = (name: string): Promise<Client> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(roomUrl);
    const client: Client = { name, socket, replies: [] };
    socket.addEventListener("message", (event) => {
      const parsed: unknown = JSON.parse(String(event.data));
      if (isRoomReply(parsed)) {
        client.replies.push(parsed);
      }
    });
    socket.addEventListener("close", (event) => {
      log(`${name}: socket closed (code ${event.code}, reason "${event.reason}")`);
    });
    socket.addEventListener("open", () => resolve(client), { once: true });
    socket.addEventListener("error", () => reject(new Error(`${name} could not connect`)), {
      once: true,
    });
  });

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Wait until `client` has a reply of `type`, then remove and return it. */
const nextReply = async (client: Client, type: string): Promise<RoomReply> => {
  for (let waited = 0; waited < 5000; waited += 50) {
    const index = client.replies.findIndex((reply) => reply.type === type);
    if (index !== -1) {
      const [reply] = client.replies.splice(index, 1);
      if (reply !== undefined) return reply;
    }
    await sleep(50);
  }
  throw new Error(`${client.name} got no "${type}" reply within 5 s`);
};

const whoami = async (client: Client): Promise<RoomReply> => {
  client.socket.send("whoami");
  const reply = await nextReply(client, "whoami");
  log(`${client.name} whoami: ${JSON.stringify(reply)}`);
  return reply;
};

const sendAndExpect = async (from: Client, to: Client, text: string): Promise<RoomReply> => {
  from.socket.send(text);
  const reply = await nextReply(to, "message");
  log(`${to.name} received: ${JSON.stringify(reply)}`);
  if (reply.text !== text) throw new Error(`${to.name} received the wrong text`);
  return reply;
};

const main = async () => {
  log(`room ${roomUrl}, idle ${idleSeconds} s`);
  const a = await connect("A");
  const b = await connect("B");
  log("A and B connected");

  const before = await whoami(a);
  await whoami(b);
  await sendAndExpect(a, b, "hello from A, before idling");

  log(`both sockets stay open and silent for ${idleSeconds} s`);
  await sleep(idleSeconds * 1000);

  const after = await whoami(a);
  const reconstructed = after.instanceId !== before.instanceId;
  log(
    reconstructed
      ? `object was reconstructed: ${before.instanceId} -> ${after.instanceId}`
      : `object was NOT reconstructed: instance id is still ${after.instanceId}`,
  );

  const message = await sendAndExpect(a, b, "hello from A, after idling");
  log(`message after idling was sent by instance ${message.instanceId}`);

  a.socket.close(1000, "check done");
  b.socket.close(1000, "check done");
  await sleep(200);
  log(reconstructed ? "RESULT: reconstructed and still broadcasting" : "RESULT: not reconstructed");
  process.exitCode = reconstructed ? 0 : 1;
};

await main();
