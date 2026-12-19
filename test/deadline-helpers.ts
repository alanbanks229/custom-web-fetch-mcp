/**
 * Shared seams for the DNS-deadline tests (fetcher-deadline, downloader-deadline): resolvers
 * that hang or answer late, a counting fetch, and a spy that sends a connection the guard has
 * approved to a local counting server instead of the internet.
 */
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import type { LookupFunction } from '../src/utils/validators.js';

/** A public address the guard accepts. Never actually dialled: see `redirectApprovedConnects`. */
export const PUBLIC_ADDRESS = '93.184.216.34';

export type ControlledLookup = LookupFunction & {
  /** Lookups started. */
  calls: number;
  /** Lookups that have handed back an answer (late ones included). */
  answered: number;
};

type Answer = { readonly delayMs: number } | 'hang';

/**
 * A fake resolver. `plan(hostname, call)` says how call number `call` behaves: answer
 * `PUBLIC_ADDRESS` after `delayMs`, or never answer at all.
 */
export function controlledLookup(plan: (hostname: string, call: number) => Answer): ControlledLookup {
  const lookup = ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const answer = plan(hostname, lookup.calls);
    lookup.calls += 1;
    if (answer === 'hang') {
      return;
    }

    setTimeout(() => {
      lookup.answered += 1;
      const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
      if (all) {
        callback(null, [{ address: PUBLIC_ADDRESS, family: 4 }]);
      } else {
        callback(null, PUBLIC_ADDRESS, 4);
      }
    }, answer.delayMs);
  }) as unknown as ControlledLookup;
  lookup.calls = 0;
  lookup.answered = 0;
  return lookup;
}

/** A fetch that answers every call with `respond(url, callIndex)` and counts the calls. */
export function countingFetch(
  respond: (url: URL, call: number) => Response = () =>
    new Response('ok', { status: 200, headers: { 'Content-Type': 'text/plain' } })
): typeof fetch & { calls: number } {
  const fetchFn = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const call = fetchFn.calls;
    fetchFn.calls += 1;
    return respond(url, call);
  }) as unknown as typeof fetch & { calls: number };
  fetchFn.calls = 0;
  return fetchFn;
}

export function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location } });
}

/**
 * Spies on outbound sockets. Every socket whose lookup answers `PUBLIC_ADDRESS` (after the
 * guarded lookup has approved it) is pointed at a local TCP server instead, which counts the
 * connections it accepts. So a connection the code under test would have made shows up as a
 * count, and nothing leaves the machine. `restore()` puts net back and closes the server.
 */
export async function redirectApprovedConnects(): Promise<{
  readonly port: number;
  readonly connections: () => number;
  readonly restore: () => Promise<void>;
}> {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;

  const toLocal = (address: string) => (address === PUBLIC_ADDRESS ? '127.0.0.1' : address);
  const original = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
    // net.connect hands over its normalised [options, callback] array.
    const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { lookup?: unknown } | undefined;
    if (options && typeof options === 'object' && typeof options.lookup === 'function') {
      const inner = options.lookup as (...lookupArgs: unknown[]) => void;
      options.lookup = (hostname: string, lookupOptions: unknown, callback: (...cbArgs: unknown[]) => void) =>
        inner(hostname, lookupOptions, (error: unknown, address: unknown, family: unknown) => {
          if (error) {
            callback(error);
            return;
          }

          const local = Array.isArray(address)
            ? address.map((entry: { address: string }) => ({ address: toLocal(entry.address), family: 4 }))
            : toLocal(address as string);
          callback(null, local, Array.isArray(address) ? family : 4);
        });
    }

    return (original as (...connectArgs: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  return {
    port,
    connections: () => connections,
    restore: async () => {
      net.Socket.prototype.connect = original;
      server.close();
      await once(server, 'close').catch(() => undefined);
    }
  };
}

/** Waits until `condition()` holds or `timeoutMs` passes. */
export async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition() && Date.now() < until) {
    await delay(5);
  }
}

export const activeTimers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
