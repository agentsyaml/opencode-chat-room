import { createServer, connect, type Socket } from "node:net";
import { createInterface } from "node:readline";

// Loopback TCP proxy with a control channel, used by pg-bridge-recovery.test.ts
// to hold server replies back so the bridge timeout is deterministic. It has to
// run in its own process: the synchronous bridge blocks the caller's thread and
// would starve an in-process proxy.
//
// stdin commands:
//   reset      drop every connection, stop holding replies
//   arm-begin  hold replies right after the next BEGIN completes (lock setup)
//   connections  print "connections <count>" for every accepted client socket
const target = Number(process.argv[2]);
const MARKER = "/*bridge-stall*/";
const upstreams = new Set<Socket>();
const sockets = new Set<Socket>();
let stalled = false;
let armedBegin = false;
let pauseOnReady = false;
let connections = 0;

const server = createServer((client) => {
  connections++;
  const upstream = connect(target, "127.0.0.1");
  sockets.add(client).add(upstream);
  upstreams.add(upstream);
  client.on("close", () => { upstream.destroy(); sockets.delete(client); upstreams.delete(upstream); });
  upstream.on("close", () => { client.destroy(); sockets.delete(upstream); upstreams.delete(upstream); });
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());

  // Requests are still forwarded; only the server -> client direction is held
  // back, so PostgreSQL executes the statement while its reply never arrives.
  client.on("data", (chunk: Buffer) => {
    const text = String(chunk);
    if (armedBegin && text.includes("BEGIN")) { armedBegin = false; pauseOnReady = true; }
    if (!stalled && text.includes(MARKER)) { stalled = true; upstream.pause(); }
  });
  // ReadyForQuery ('Z') ends the BEGIN reply; pausing after it holds back the
  // next reply, which is the transaction's advisory lock setup.
  upstream.on("data", (chunk: Buffer) => {
    if (pauseOnReady && chunk.includes(0x5a)) { pauseOnReady = false; stalled = true; upstream.pause(); }
  });
  client.pipe(upstream);
  upstream.pipe(client);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  console.log(`port ${typeof address === "object" && address ? address.port : 0}`);
});

for await (const line of createInterface({ input: process.stdin })) {
  const command = line.trim();
  if (command === "reset") {
    stalled = false;
    armedBegin = false;
    pauseOnReady = false;
    for (const socket of [...sockets]) socket.destroy();
    sockets.clear();
    upstreams.clear();
  } else if (command === "arm-begin") {
    armedBegin = true;
    console.log("armed 1");
  } else if (command === "connections") {
    console.log(`connections ${connections}`);
  }
}
