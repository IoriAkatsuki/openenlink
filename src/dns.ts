import { randomInt } from "node:crypto";
import { isIPv4 } from "node:net";
import { domainToASCII } from "node:url";

import packet from "dns-packet";

import type { NetworkStack } from "#tcpip";

import * as log from "./log.ts";

// Names in lookups and in fixed entries compare in this form: ASCII, lowercase, no final dot.
export function hostName(host: string): string {
  return domainToASCII(host).toLowerCase().replace(/\.$/, "");
}

// How long a name that failed to resolve keeps failing without asking the gateway again.
const FAILURE_TTL_MS = 60_000;

// An answer about the name itself (no IPv4 address, NXDOMAIN, a broken CNAME chain), as opposed to
// a cancelled lookup, a timeout, a SERVFAIL or a local socket error, which may pass on a retry.
class NameError extends Error {}

export class Resolver {
  private readonly stack: NetworkStack;
  private readonly server: string;
  // Fixed addresses, keyed by hostName, that answer before the gateway's DNS.
  private readonly hosts: ReadonlyMap<string, string>;
  private readonly cache = new Map<string, { address: string; expires: number }>();
  // Names that failed to resolve. Without this every retry asks the gateway again, and a client
  // that receives the late SOCKS failure (Chrome) reconnects at once: hundreds of queries a second
  // for a name that has only an AAAA record.
  private readonly failures = new Map<string, { message: string; expires: number }>();
  // Lookups in flight, so a burst of connections to one name sends one query.
  private readonly pending = new Map<string, Promise<string>>();

  constructor(stack: NetworkStack, server: string, hosts: ReadonlyMap<string, string> = new Map()) {
    this.stack = stack;
    this.server = server;
    this.hosts = hosts;
  }

  async lookup(host: string, signal: AbortSignal): Promise<string> {
    if (isIPv4(host)) return host;
    const original = hostName(host);
    if (!original) throw new Error("Invalid hostname");
    const fixed = this.hosts.get(original);
    if (fixed) {
      log.debug(`[DNS] ${original} --> ${fixed} (fixed)`);
      return fixed;
    }
    const cached = this.cache.get(original);
    if (cached && cached.expires > Date.now()) {
      log.debug(`[DNS] ${original} --> ${cached.address} (cached)`);
      return cached.address;
    }
    const failed = this.failures.get(original);
    if (failed) {
      if (failed.expires > Date.now()) throw new NameError(failed.message);
      this.failures.delete(original);
    }

    signal.throwIfAborted();
    let lookup = this.pending.get(original);
    if (!lookup) {
      // Shared by every caller, so one closing its connection must not cancel the others; each
      // query still times out on its own.
      lookup = this.resolve(original, new AbortController().signal)
        .catch((error: unknown) => {
          if (error instanceof NameError) {
            if (this.failures.size >= 256) this.failures.delete(this.failures.keys().next().value!);
            this.failures.set(original, {
              message: error.message,
              expires: Date.now() + FAILURE_TTL_MS,
            });
          }
          throw error;
        })
        .finally(() => this.pending.delete(original));
      this.pending.set(original, lookup);
    }

    // A caller that gives up stops waiting at once, while the query goes on for the others.
    const { promise, reject } = Promise.withResolvers<never>();
    const stop = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([lookup, promise]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private async resolve(original: string, signal: AbortSignal): Promise<string> {
    let name = original;
    let ttl = Infinity;
    const seen = new Set<string>();
    for (let query = 0; query < 8; query++) {
      if (seen.has(name)) throw new NameError("Internal DNS returned a CNAME loop");
      seen.add(name);
      const response = await this.query(name, signal);
      const answers = response.answers ?? [];
      const requested = name;
      for (let hop = 0; hop < 8; hop++) {
        const record = answers.find(
          (entry) => entry.type === "A" && entry.name.toLowerCase().replace(/\.$/, "") === name,
        );
        if (record?.type === "A" && isIPv4(record.data)) {
          if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(original, {
            address: record.data,
            expires: Date.now() + Math.min(ttl, record.ttl ?? 0) * 1000,
          });
          log.debug(`[DNS] ${original} --> ${record.data}`);
          return record.data;
        }
        const alias = answers.find(
          (entry) => entry.type === "CNAME" && entry.name.toLowerCase().replace(/\.$/, "") === name,
        );
        if (alias?.type !== "CNAME") break;
        name = alias.data.toLowerCase().replace(/\.$/, "");
        ttl = Math.min(ttl, alias.ttl ?? 0);
      }
      if (name === requested)
        throw new NameError(`Internal DNS returned no IPv4 address for ${original}`);
    }
    throw new NameError("Internal DNS returned too many CNAME redirects");
  }

  private async query(name: string, signal: AbortSignal): Promise<packet.DecodedPacket> {
    signal.throwIfAborted();
    const socket = await this.stack.udp.open();
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const id = randomInt(65536);
    let failure: Error | undefined;
    const cancel = () => {
      failure = new Error("Internal DNS query cancelled");
      void reader.cancel();
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const timer = setTimeout(() => {
      failure = new Error(`Internal DNS timed out for ${name}`);
      void reader.cancel();
    }, 5000);

    try {
      await writer.write({
        data: packet.encode({
          flags: packet.RECURSION_DESIRED,
          id,
          questions: [{ name, type: "A" }],
          type: "query",
        }),
        host: this.server,
        port: 53,
      });
      for (;;) {
        const datagram = await reader.read();
        if (datagram.done) throw failure ?? new Error("Internal DNS socket closed");
        const message = datagram.value;
        if (message.host !== this.server || message.port !== 53 || message.data.length < 12)
          continue;
        const data = Buffer.from(message.data);
        if (data.readUInt16BE() !== id) continue;
        const response = packet.decode(data);
        if (response.type !== "response" || response.questions?.[0]?.name.toLowerCase() !== name)
          continue;
        const rcode = data.readUInt16BE(2) & 15;
        if (rcode !== 0) {
          const message = `Internal DNS returned RCODE ${rcode} for ${name}`;
          throw rcode === 3 ? new NameError(message) : new Error(message); // 3 is NXDOMAIN
        }
        if (response.flag_tc) throw new Error(`Internal DNS response was truncated for ${name}`);
        return response;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
      writer.releaseLock();
      await socket.close();
    }
  }
}
