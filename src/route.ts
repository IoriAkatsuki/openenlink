import type { NetworkStack } from "#tcpip";

import type { Resolver } from "./dns.ts";

// A connection made while the tunnel reconnects waits this long for the next one.
const WAIT = 60_000;

// One tunnel's network stack and resolver. `closed` aborts when the tunnel ends.
export type Path = { stack: NetworkStack; resolver: Resolver; closed: AbortSignal };

// The tunnel that new connections take. The listeners stay open from one tunnel to the next, and
// a connection that comes in between waits for the next tunnel.
export class Route {
  private path: Path | undefined;
  private next = Promise.withResolvers<Path>();

  open(path: Path): void {
    this.path = path;
    this.next.resolve(path);
  }

  close(): void {
    this.path = undefined;
    this.next = Promise.withResolvers();
  }

  async take(signal: AbortSignal): Promise<Path> {
    if (this.path) return this.path;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(WAIT)]);
    const { promise, reject } = Promise.withResolvers<never>();
    const stop = () => {
      reject(
        signal.aborted ? signal.reason : new Error("The tunnel did not come back in a minute"),
      );
    };
    limit.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([this.next.promise, promise]);
    } finally {
      limit.removeEventListener("abort", stop);
    }
  }
}
