import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

import { Flow } from "./flow.ts";
import { serveHttp } from "./http.ts";
import type { Path, Route } from "./route.ts";
import { serveSocks } from "./socks.ts";
import { ByteReader } from "./stream.ts";

export type ProxyAuth = { username: string; password: string };
export type Listen = { host: string; port: number };

type Authorize = (username: Buffer, password: Buffer) => boolean;

export class ProxyServer {
  private readonly server: Server;
  private readonly clients = new Set<Socket>();
  readonly port: number;

  private constructor(server: Server, clients: Set<Socket>, port: number) {
    this.server = server;
    this.clients = clients;
    this.port = port;
  }

  static async listen(
    route: Route,
    { host, port }: Listen,
    auth?: ProxyAuth,
  ): Promise<ProxyServer> {
    const clients = new Set<Socket>();
    // Comparing digests keeps the time independent of where the inputs differ.
    const digest = (value: Buffer | string) => createHash("sha256").update(value).digest();
    const authorize =
      auth &&
      ((username: Buffer, password: Buffer) =>
        timingSafeEqual(digest(username), digest(auth.username)) &&
        timingSafeEqual(digest(password), digest(auth.password)));
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      clients.add(socket);
      const controller = new AbortController();
      socket.on("error", () => {});
      socket.once("close", () => {
        clients.delete(socket);
        controller.abort();
      });
      const flow = new Flow("TCP", socket);
      void (async () => {
        const path = await route.take(controller.signal);
        // A connection ends with the tunnel it went through.
        path.closed.addEventListener("abort", () => socket.destroy(), {
          signal: controller.signal,
        });
        socket.setTimeout(15_000, () => socket.destroy());
        await serve(socket, flow, path, controller.signal, authorize);
      })().then(
        () => flow.end(),
        (error: unknown) => {
          flow.end(error);
          socket.destroy();
        },
      );
    });

    server.listen(port, host);
    await once(server, "listening");
    const address = server.address();
    if (typeof address !== "object" || !address) throw new Error("Proxy listener has no address");
    return new ProxyServer(server, clients, address.port);
  }

  async close(): Promise<void> {
    for (const socket of this.clients) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function serve(
  socket: Socket,
  flow: Flow,
  { resolver, stack }: Path,
  signal: AbortSignal,
  authorize?: Authorize,
): Promise<void> {
  const reader = new ByteReader(socket);
  const first = await reader.peek();
  // A client that closes before its first byte, such as a port check, made no connection.
  if (first === undefined) {
    socket.end();
    return;
  }
  // A SOCKS5 greeting starts with version byte 5, an HTTP request with a method name.
  const session = first === 5 ? serveSocks : serveHttp;
  await session(socket, reader, flow, stack, resolver, signal, authorize);
}
