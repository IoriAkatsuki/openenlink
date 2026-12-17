import { parentPort, workerData } from "node:worker_threads";

import { Resolver } from "./dns.ts";
import { address, endFlows } from "./flow.ts";
import { forward } from "./forward.ts";
import type { Forward } from "./forward.ts";
import * as log from "./log.ts";
import type { Level } from "./log.ts";
import { ProxyServer } from "./proxy.ts";
import type { ProxyAuth } from "./proxy.ts";
import { Route } from "./route.ts";
import { Tunnel } from "./tunnel.ts";
import type { Gateway } from "./tunnel.ts";

export type ListenOptions = {
  host: string;
  port: number;
  auth?: ProxyAuth;
  hosts: Map<string, string>;
  forwards: Forward[];
  logLevel: Level;
};

export type Session = { gateway: Gateway; user: string; token: string };

// The first tunnel starts the listeners. A tunnel that ends says why, if it failed.
export type TunnelEvent =
  { kind: "listening" } | { kind: "connected" } | { kind: "ended"; error?: string };

const options = workerData as ListenOptions;
log.setLevel(options.logLevel);
const route = new Route();
let listening = false;

// The main thread sends the session for each tunnel after the one before has ended. A listener
// that cannot start ends the worker.
parentPort!.on("message", (session: Session) => {
  void run(session);
});

async function run({ gateway, token, user }: Session): Promise<void> {
  let tunnel;
  try {
    tunnel = await Tunnel.connect(gateway, user, token);
  } catch (error) {
    post({ error: message(error), kind: "ended" });
    return;
  }
  void tunnel.done.catch(() => {});
  const { dns, ipv4, ipv6 } = tunnel.addresses;
  const assigned = ipv6 ? `${ipv4} and ${ipv6}` : ipv4;
  log.debug(`Gateway ${address(gateway.host, gateway.port)} assigned ${assigned}, DNS ${dns}`);
  const closing = new AbortController();
  const resolver = new Resolver(tunnel.stack, tunnel.dnsServer, options.hosts);
  route.open({ closed: closing.signal, resolver, stack: tunnel.stack });
  if (listening) post({ kind: "connected" });
  else {
    await ProxyServer.listen(route, options, options.auth);
    await Promise.all(options.forwards.map((rule) => forward(route, options.host, rule)));
    listening = true;
    post({ kind: "listening" });
  }

  let error;
  try {
    await tunnel.done;
  } catch (reason) {
    error = message(reason);
  }
  route.close();
  await endFlows(() => closing.abort());
  tunnel.close();
  tunnel.stack.close();
  post({ kind: "ended", ...(error && { error }) });
}

function post(event: TunnelEvent): void {
  parentPort!.postMessage(event);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Connection failed";
}
