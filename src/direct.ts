import { isIP, isIPv4 } from "node:net";
import type { Readable } from "node:stream";

import { runWorker } from "./client.ts";
import { portNumber } from "./config.ts";
import type * as log from "./log.ts";
import type { Gateway } from "./tunnel.ts";

// Starts one tunnel from a gateway, identity and token that another program fetched, for
// controllers without the /enclient API. The caller restarts it with a fresh token when it ends.
export type DirectOptions = {
  gateway: string;
  user: string;
  serverName?: string;
  // The gateway may hand out a loopback DNS that does not answer; gateway_list[].dns does.
  dns?: string;
  host: string;
  port: number;
  logLevel: log.Level;
};

// The token comes on stdin, so it never shows in the process list.
export async function readToken(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += data.length;
    if (size > 1024) throw new Error("The token on stdin is too long");
    chunks.push(data);
  }
  const token = Buffer.concat(chunks).toString().trim();
  if (!token || Buffer.byteLength(token) > 255) throw new Error("No tunnel token on stdin");
  return token;
}

export function parseGateway(value: string, serverName?: string): Gateway {
  const endpoint = URL.parse("https://" + value);
  if (
    !endpoint ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search
  )
    throw new Error("--gateway needs host:port");
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  if (serverName !== undefined && isIP(serverName))
    throw new Error("--server-name needs a host name");
  return { host, port: portNumber(endpoint.port || 443), ...(serverName ? { serverName } : {}) };
}

export async function connectDirect(
  options: DirectOptions,
  token: string,
  signal: AbortSignal,
): Promise<void> {
  if (!options.user || Buffer.byteLength(options.user) > 255)
    throw new Error("--user needs 1 to 255 bytes");
  if (options.dns !== undefined && !isIPv4(options.dns))
    throw new Error("--dns needs an IPv4 address");
  const gateway = {
    ...parseGateway(options.gateway, options.serverName),
    ...(options.dns ? { dns: options.dns } : {}),
  };
  await runWorker(
    {
      forwards: [],
      gateway,
      host: options.host,
      hosts: new Map(),
      logLevel: options.logLevel,
      port: options.port,
      token,
      user: options.user,
    },
    signal,
  );
  // A tunnel that ends without an abort counts as a failure for the supervisor.
  if (!signal.aborted) throw new Error("Tunnel closed");
}
