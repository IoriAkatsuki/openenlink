import { on } from "node:events";
import { setTimeout } from "node:timers/promises";
import { Worker } from "node:worker_threads";

import { UnsupportedLogin } from "./adapter.ts";
import { credentialStore } from "./config.ts";
import type { Config } from "./config.ts";
import {
  AuthenticationError,
  Controller,
  PolicyError,
  SessionTaken,
  tunnelRules,
} from "./controller.ts";
import type { CredentialStore, Credentials, RememberedPassword } from "./credentials.ts";
import * as log from "./log.ts";
import { WrongPassword, login } from "./login.ts";
import type { Gateway } from "./tunnel.ts";
import type { ListenOptions, Session, TunnelEvent } from "./worker.ts";

export async function serve(
  config: Config,
  listener: ListenOptions,
  signal: AbortSignal,
): Promise<void> {
  const store = credentialStore(config);
  const controller = new Controller(config.server, { userAgent: config.userAgent });
  let retry = 1000;
  let gatewayIndex = 0;
  let connected = false;
  let worker: Worker | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const credentials = await store.load();
      if (!credentials) throw new AuthenticationError("Run login to authorize this client");
      let lived = 0;
      try {
        // Nobody watches these requests, so a server that stops answering must not hold the
        // loop. Two minutes covers them on a slow network.
        const limit = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
        const { gateways, token, user } = await session(
          controller,
          credentials,
          store,
          limit,
          config.userAgent,
          !connected,
        );
        connected = true;
        const gateway = gateways[gatewayIndex++ % gateways.length];
        if (!worker) {
          // The worker holds the listeners and each tunnel in turn. Ending it releases lwIP's
          // timers, sockets and WASM memory together.
          const created = new Worker(new URL("./worker.ts", import.meta.url), {
            workerData: listener,
          });
          created.once("exit", () => {
            if (worker === created) worker = undefined;
          });
          worker = created;
        }
        const started = Date.now();
        await connect(worker, { gateway, token, user }, listener, signal).finally(() => {
          lived = Date.now() - started;
        });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof AuthenticationError || error instanceof PolicyError) throw error;
        // A local port that is taken or not allowed stays so on the next attempt.
        const { syscall } = error as { syscall?: unknown };
        if (syscall === "listen" || syscall === "bind") throw error;
        log.error(error instanceof Error ? error.message : "Connection failed");
      }
      signal.throwIfAborted();
      // Another client on the same account ends our tunnel right after it starts; growing the
      // delay keeps the two from replacing each other every second.
      if (lived > 60_000) retry = 1000;
      log.warn(`Reconnecting in ${retry / 1000} second${retry === 1000 ? "" : "s"}`);
      await setTimeout(retry, undefined, { signal });
      retry = Math.min(retry * 2, 30_000);
    }
  } finally {
    await worker?.terminate();
    await controller.close();
  }
}

// Runs one tunnel with a token that another program fetched. Without the controller there is no
// new token to reconnect with, so the end of the tunnel ends serve, and that program starts it
// again.
export async function serveOnce(
  session: Session,
  listener: ListenOptions,
  signal: AbortSignal,
): Promise<void> {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { workerData: listener });
  try {
    await connect(worker, session, listener, signal);
  } finally {
    await worker.terminate();
  }
  throw new Error("Tunnel closed");
}

async function session(
  controller: Controller,
  credentials: Credentials,
  store: CredentialStore,
  signal: AbortSignal,
  userAgent: string | undefined,
  starting: boolean,
): Promise<{ user: string; token: string; gateways: Gateway[] }> {
  try {
    const user = await controller.user(credentials.accessToken, signal);
    return { ...tunnelRules(await controller.rules(credentials.accessToken, signal)), user };
  } catch (error) {
    // A serve that was just started takes the account back from a newer sign-in. Once connected,
    // it leaves the account to that sign-in, so two machines do not keep taking it from each other.
    if (!(error instanceof AuthenticationError) || (error instanceof SessionTaken && !starting))
      throw error;
    let renewed;
    if (credentials.refreshToken) {
      log.debug(`${error.message}; renewing the session with the refresh token`);
      try {
        renewed = await controller.refresh(credentials.refreshToken, signal);
      } catch (error) {
        if (!(error instanceof AuthenticationError)) throw error;
      }
    }
    if (!renewed) {
      const password = await store.loadPassword();
      if (!password) throw error;
      log.info("Session ended; signing in again");
      renewed = await renew(await controller.loginUrl(signal), password, store, signal, userAgent);
    }
    await store.save(renewed);
    const user = await controller.user(renewed.accessToken, signal);
    return { ...tunnelRules(await controller.rules(renewed.accessToken, signal)), user };
  }
}

// Signs in again with the sign-in page's session cookies, or with the remembered password at most
// once every five minutes, so a changed password cannot lock the account.
async function renew(
  entry: URL,
  password: RememberedPassword,
  store: CredentialStore,
  signal: AbortSignal,
  userAgent?: string,
): Promise<Credentials> {
  try {
    const { cookies, credentials } = await login(entry, {
      signal,
      ...(password.cookies ? { cookies: password.cookies } : {}),
      ...(userAgent ? { userAgent } : {}),
      account: async (origin, failure) => {
        if (failure) return;
        if (origin !== password.origin)
          throw new AuthenticationError(
            "The sign-in page moved to another site; run openenlink login --remember",
          );
        if (Date.now() - (password.lastAttemptAt ?? 0) < 5 * 60 * 1000)
          throw new AuthenticationError(
            "Automatic sign-in will retry after five minutes; login --remember can continue now",
          );
        await store.savePassword({ ...password, lastAttemptAt: Date.now() });
        return password;
      },
    });
    const { lastAttemptAt: _, ...kept } = password;
    await store.savePassword({ ...kept, ...(cookies.length ? { cookies } : {}) });
    return credentials;
  } catch (error) {
    if (error instanceof WrongPassword) {
      await store.clearPassword();
      throw new AuthenticationError(
        `${error.message}; the remembered password was removed, run openenlink login --remember`,
      );
    }
    if (error instanceof UnsupportedLogin)
      throw new AuthenticationError(
        `${error.message || "Sign-in needs a browser"}; run openenlink login`,
      );
    throw error;
  }
}

// Starts a tunnel in the worker and returns when it ends.
async function connect(
  worker: Worker,
  session: Session,
  listener: ListenOptions,
  signal: AbortSignal,
): Promise<void> {
  worker.postMessage(session);
  for await (const [message] of on(worker, "message", { close: ["exit"], signal })) {
    const event = message as TunnelEvent;
    if (event.kind === "ended") {
      if (event.error) throw new Error(event.error);
      return;
    }
    if (event.kind === "connected") {
      log.info("Reconnected");
      continue;
    }
    const host = listener.host.includes(":") ? `[${listener.host}]` : listener.host;
    log.info(`Proxy listening on ${host}:${listener.port}`);
    for (const rule of listener.forwards) {
      const local = `${host}:${rule.port}${rule.udp ? "/udp" : ""}`;
      log.info(`Forwarding ${local} to ${rule.host}:${rule.hostPort}`);
    }
  }
  throw new Error("Tunnel stopped");
}
