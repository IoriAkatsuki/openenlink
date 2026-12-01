import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";

import { connectDirect, parseGateway, readToken } from "../src/direct.ts";

const options = {
  gateway: "vpn.example.edu:443",
  host: "127.0.0.1",
  logLevel: "error" as const,
  port: 1088,
  user: "student",
};

await test("Read the token from stdin and trim its line ending", async () => {
  assert.equal(await readToken(Readable.from(["abc", "def\n"])), "abcdef");
});

await test("Reject an empty token on stdin", async () => {
  await assert.rejects(readToken(Readable.from(["  \n"])), /No tunnel token/);
});

await test("Reject a token longer than the protocol allows", async () => {
  await assert.rejects(readToken(Readable.from(["x".repeat(256)])), /No tunnel token/);
  await assert.rejects(readToken(Readable.from(["x".repeat(2048)])), /too long/);
});

await test("Parse a gateway with and without a port", () => {
  assert.deepEqual(parseGateway("vpn.example.edu:8443"), { host: "vpn.example.edu", port: 8443 });
  assert.deepEqual(parseGateway("vpn.example.edu"), { host: "vpn.example.edu", port: 443 });
  assert.deepEqual(parseGateway("[2001:db8::1]:443"), { host: "2001:db8::1", port: 443 });
  assert.deepEqual(parseGateway("10.0.0.1:443", "vpn.example.edu"), {
    host: "10.0.0.1",
    port: 443,
    serverName: "vpn.example.edu",
  });
});

await test("Reject a gateway that is not host:port", () => {
  assert.throws(() => parseGateway("user@vpn.example.edu:443"), /host:port/);
  assert.throws(() => parseGateway("vpn.example.edu/path"), /host:port/);
  assert.throws(() => parseGateway("vpn.example.edu:70000"), /host:port/);
  assert.throws(() => parseGateway("10.0.0.1:443", "10.0.0.2"), /host name/);
});

await test("Check the user and DNS before opening the tunnel", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(connectDirect({ ...options, user: "" }, "token", signal), /--user/);
  await assert.rejects(
    connectDirect({ ...options, user: "x".repeat(256) }, "token", signal),
    /--user/,
  );
  await assert.rejects(
    connectDirect({ ...options, dns: "vpn.example.edu" }, "token", signal),
    /--dns/,
  );
});
