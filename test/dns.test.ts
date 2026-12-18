import assert from "node:assert/strict";
import { test } from "node:test";

import packet from "dns-packet";

import type { NetworkStack } from "#tcpip";

import { Resolver } from "../src/dns.ts";

type Answer = { type: "A" | "AAAA"; data: string };

// A stack whose DNS server answers every query from a table and counts the queries it receives.
function fakeStack(
  answers: Map<string, Answer[]>,
  rcode = 0,
  delay = 0,
): { stack: NetworkStack; queries: string[] } {
  const queries: string[] = [];
  const udp = {
    open: () => {
      const pending: { host: string; port: number; data: Uint8Array }[] = [];
      let wake: (() => void) | undefined;
      const readable = new ReadableStream({
        async pull(controller) {
          while (!pending.length) await new Promise<void>((resolve) => (wake = resolve));
          controller.enqueue(pending.shift());
        },
      });
      const writable = new WritableStream({
        write(message: { host: string; port: number; data: Uint8Array }) {
          const query = packet.decode(Buffer.from(message.data));
          const name = query.questions![0].name;
          queries.push(name);
          const data = packet.encode({
            answers: (answers.get(name) ?? []).map((a) => ({ ...a, name, ttl: 60 })),
            flags: packet.RECURSION_DESIRED | packet.RECURSION_AVAILABLE | rcode,
            id: query.id,
            questions: query.questions,
            type: "response",
          });
          setTimeout(() => {
            pending.push({ data, host: message.host, port: 53 });
            wake?.();
          }, delay);
        },
      });
      return Promise.resolve({ close: () => Promise.resolve(), readable, writable });
    },
  };
  return { queries, stack: { udp } as unknown as NetworkStack };
}

const signal = new AbortController().signal;

await test("Cache a name without an IPv4 address so repeated lookups fail at once", async () => {
  const { queries, stack } = fakeStack(
    new Map([["v6only.test", [{ data: "2606:4700::1", type: "AAAA" }]]]),
  );
  const resolver = new Resolver(stack, "10.0.0.53");
  for (let i = 0; i < 3; i++)
    await assert.rejects(resolver.lookup("v6only.test", signal), /no IPv4 address/);
  assert.deepEqual(queries, ["v6only.test"]);
});

await test("Cache a nonexistent name", async () => {
  const { queries, stack } = fakeStack(new Map(), 3);
  const resolver = new Resolver(stack, "10.0.0.53");
  await assert.rejects(resolver.lookup("missing.test", signal), /RCODE 3/);
  await assert.rejects(resolver.lookup("missing.test", signal), /RCODE 3/);
  assert.equal(queries.length, 1);
});

await test("Ask again once a cached failure expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { queries, stack } = fakeStack(new Map());
  const resolver = new Resolver(stack, "10.0.0.53");
  await assert.rejects(resolver.lookup("gone.test", signal));
  t.mock.timers.tick(61_000);
  await assert.rejects(resolver.lookup("gone.test", signal));
  assert.equal(queries.length, 2);
});

await test("Still resolve and cache IPv4 names", async () => {
  const { queries, stack } = fakeStack(new Map([["ok.test", [{ data: "10.1.2.3", type: "A" }]]]));
  const resolver = new Resolver(stack, "10.0.0.53");
  assert.equal(await resolver.lookup("ok.test", signal), "10.1.2.3");
  assert.equal(await resolver.lookup("ok.test", signal), "10.1.2.3");
  assert.equal(queries.length, 1);
});

await test("Leave a SERVFAIL uncached, as it may pass on a retry", async () => {
  const { queries, stack } = fakeStack(new Map(), 2);
  const resolver = new Resolver(stack, "10.0.0.53");
  await assert.rejects(resolver.lookup("flaky.test", signal), /RCODE 2/);
  await assert.rejects(resolver.lookup("flaky.test", signal), /RCODE 2/);
  assert.equal(queries.length, 2);
});

await test("Leave a failure of the local stack uncached", async () => {
  let opens = 0;
  const stack = {
    udp: {
      open: () => {
        opens++;
        return Promise.reject(new Error("failed to open udp socket"));
      },
    },
  } as unknown as NetworkStack;
  const resolver = new Resolver(stack, "10.0.0.53");
  await assert.rejects(resolver.lookup("busy.test", signal), /udp socket/);
  await assert.rejects(resolver.lookup("busy.test", signal), /udp socket/);
  assert.equal(opens, 2);
});

await test("Neither query nor cache for a caller that already gave up", async () => {
  const { queries, stack } = fakeStack(new Map([["ok.test", [{ data: "10.1.2.3", type: "A" }]]]));
  const resolver = new Resolver(stack, "10.0.0.53");
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(resolver.lookup("ok.test", aborted.signal));
  assert.equal(await resolver.lookup("ok.test", signal), "10.1.2.3");
  assert.equal(queries.length, 1);
});

await test("Share one query among concurrent lookups of a name", async () => {
  const { queries, stack } = fakeStack(
    new Map([["v6only.test", [{ data: "2606:4700::1", type: "AAAA" }]]]),
    0,
    20,
  );
  const resolver = new Resolver(stack, "10.0.0.53");
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () => resolver.lookup("v6only.test", signal)),
  );
  assert.ok(results.every((result) => result.status === "rejected"));
  assert.deepEqual(queries, ["v6only.test"]);
});

await test("Stop waiting for a shared query when the caller gives up", async () => {
  const { queries, stack } = fakeStack(
    new Map([["ok.test", [{ data: "10.1.2.3", type: "A" }]]]),
    0,
    100,
  );
  const resolver = new Resolver(stack, "10.0.0.53");
  const leaving = new AbortController();
  const left = resolver.lookup("ok.test", leaving.signal);
  const staying = resolver.lookup("ok.test", signal);
  leaving.abort();
  await assert.rejects(left, { name: "AbortError" });
  assert.equal(await staying, "10.1.2.3");
  assert.deepEqual(queries, ["ok.test"]);
});

await test("Throw a fresh error for each cached failure", async () => {
  const { stack } = fakeStack(new Map());
  const resolver = new Resolver(stack, "10.0.0.53");
  const first = await resolver.lookup("gone.test", signal).catch((error: unknown) => error);
  const second = await resolver.lookup("gone.test", signal).catch((error: unknown) => error);
  assert.ok(first instanceof Error && second instanceof Error);
  assert.notEqual(first, second);
  assert.equal(first.message, second.message);
});
