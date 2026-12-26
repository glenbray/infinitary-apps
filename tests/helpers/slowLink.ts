import { once } from "node:events";
import { createServer as createPlainServer, connect as plainConnect, type Socket } from "node:net";

/**
 * Carries what `from` writes on to `to` at `rate()` bytes a second, reading it as fast as it comes.
 * `done` runs once `from` closed and all it wrote is carried.
 */
function carry(from: Socket, to: Socket, rate: () => number, done?: () => void): () => void {
  const held: Buffer[] = [];
  let closed = false;
  from.on("data", (chunk: Buffer) => held.push(chunk));
  from.on("close", () => {
    closed = true;
  });
  const step = 20;
  const tick = setInterval(() => {
    let budget = Math.ceil((rate() * step) / 1000);
    while (budget > 0 && held.length) {
      const chunk = held[0] as Buffer;
      const part = chunk.subarray(0, budget);
      to.write(part);
      budget -= part.length;
      if (part.length === chunk.length) held.shift();
      else held[0] = chunk.subarray(part.length);
    }
    if (closed && !held.length) done?.();
  }, step);
  return () => clearInterval(tick);
}

/**
 * A link from a device to the home that carries the home's bytes down at
 * `bytesPerSec` and the device's up at once, or at `up` bytes a second when
 * given. It reads what either end writes as fast as it comes, as a slow
 * mobile link's carrier does, so the writes wait here rather than in the
 * writer's own socket (docs/connection.md, "Pacing and liveness"). `slowTo`
 * changes the rate down of a link in use; at 0 the bytes it holds stop, and
 * neither end hears the link is gone. `drop` ends the links in use with the
 * bytes they hold, and a new dial gets through.
 */
export async function slowLink(home: string, bytesPerSec: number, up?: number) {
  const [host, port] = home.split(":");
  const ends = new Set<() => void>();
  let rate = bytesPerSec;
  const server = createPlainServer((device: Socket) => {
    const upstream = plainConnect({ host, port: Number(port) });
    // The home closes a join right after its answer, which may still be held here.
    const stopDown = carry(
      upstream,
      device,
      () => rate,
      () => end(),
    );
    let stopUp = () => {};
    if (up === undefined) device.pipe(upstream);
    else stopUp = carry(device, upstream, () => up);
    const end = () => {
      stopDown();
      stopUp();
      device.destroySoon();
      upstream.destroy();
      ends.delete(end);
    };
    ends.add(end);
    device.on("close", end);
    for (const socket of [device, upstream]) socket.on("error", end);
  });
  const drop = () => {
    for (const end of [...ends]) end();
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The slow link did not listen");
  const at = `127.0.0.1:${address.port}`;
  return {
    at,
    dial: { target: { address: at }, relay: null },
    slowTo: (next: number) => {
      rate = next;
    },
    drop,
    close: async () => {
      drop();
      server.close();
      await once(server, "close");
    },
  };
}
