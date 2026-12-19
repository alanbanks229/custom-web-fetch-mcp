import dns from 'node:dns';
import type { LookupAddress } from 'node:dns';

import { Agent, buildConnector, fetch as undiciFetch } from 'undici';

import { isPublicIp, type LookupFunction } from './validators.js';

export const UNSAFE_ADDRESS_CODE = 'EUNSAFEADDRESS';
/** Error code of a connect-time lookup refused because every caller had already gone. */
export const ABANDONED_CONNECT_CODE = 'ECONNABANDONED';

export interface GuardedFetchOptions {
  /** Tests only: skips the address guard. Never read from the environment or tool input. */
  readonly allowPrivateHosts?: boolean;
  /** Test seam; defaults to dns.lookup. */
  readonly lookup?: LookupFunction;
}

export class UnsafeAddressError extends Error {
  readonly code = UNSAFE_ADDRESS_CODE;

  constructor(message = 'Access to private or reserved IP ranges is not allowed') {
    super(message);
    this.name = 'UnsafeAddressError';
  }
}

let sharedGuardedFetch: typeof fetch | undefined;
let sharedUnguardedFetch: typeof fetch | undefined;

/**
 * A fetch whose every outbound connection is checked at connect time, which
 * closes the DNS-rebinding gap between the pre-request URL check and the
 * connection itself:
 *
 * 1. the resolver hook refuses a connection when any address a name resolves
 *    to is non-public, before a socket is opened;
 * 2. once connected, and before any HTTP bytes are written, the socket's
 *    actual peer address is checked again. This also covers IP-literal hosts,
 *    which never reach the resolver hook.
 *
 * Uses undici's own fetch and Agent together (never an npm Agent with the
 * global fetch, which is a different undici build). Keep-alive connections
 * are reused only for the origin they were opened and validated for.
 */
export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  if (options.allowPrivateHosts) {
    sharedUnguardedFetch ??= bindFetch(new Agent());
    return sharedUnguardedFetch;
  }

  if (options.lookup) {
    return createGuardedBinding(options.lookup);
  }

  sharedGuardedFetch ??= createGuardedBinding(dns.lookup);
  return sharedGuardedFetch;
}

/**
 * The fetch calls still in flight on one guarded agent, counted by hostname.
 *
 * undici opens connections for a pool, not for a request, so aborting a request does not
 * stop a connection it set off: when the request's signal aborts while the connect-time
 * lookup is pending, the socket would still connect once the lookup answers. The guarded
 * lookup asks this registry first and refuses a connection no caller is waiting for. This
 * only ever adds a refusal; the address checks are unchanged.
 */
class ConnectDemand {
  private readonly byHostname = new Map<string, number>();
  /** Calls that may follow redirects, and so connect to names other than their own. */
  private anyHostname = 0;

  /** Registers a call until the returned release (idempotent) runs. */
  acquire(input: Parameters<typeof undiciFetch>[0], init: Parameters<typeof undiciFetch>[1]): () => void {
    const hostname = requestHostname(input);
    const redirect = init?.redirect ?? (typeof input === 'object' && 'redirect' in input ? input.redirect : 'follow');
    const key = hostname === undefined || redirect === 'follow' ? undefined : hostname;
    if (key === undefined) {
      this.anyHostname += 1;
    } else {
      this.byHostname.set(key, (this.byHostname.get(key) ?? 0) + 1);
    }

    let released = false;
    return () => {
      if (released) {
        return;
      }

      released = true;
      if (key === undefined) {
        this.anyHostname -= 1;
        return;
      }

      const remaining = (this.byHostname.get(key) ?? 1) - 1;
      if (remaining > 0) {
        this.byHostname.set(key, remaining);
      } else {
        this.byHostname.delete(key);
      }
    };
  }

  isWanted(hostname: string): boolean {
    return this.anyHostname > 0 || this.byHostname.has(hostname.toLowerCase());
  }
}

function requestHostname(input: Parameters<typeof undiciFetch>[0]): string | undefined {
  try {
    const href = typeof input === 'object' && 'url' in input ? input.url : String(input);
    return new URL(href).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** True when `error` (or anything in its cause chain) is a connect-time address refusal. */
export function isUnsafeAddressError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) {
      continue;
    }

    seen.add(current);
    if ((current as { code?: unknown }).code === UNSAFE_ADDRESS_CODE) {
      return true;
    }

    queue.push((current as { cause?: unknown }).cause);
    if (current instanceof AggregateError) {
      queue.push(...current.errors);
    }
  }

  return false;
}

/**
 * Wraps `lookup` so that every address it answers with must be public. With `isWanted`,
 * an answer for a name no caller is still waiting for is refused before any socket connects.
 */
export function createGuardedLookup(lookup: LookupFunction, isWanted?: (hostname: string) => boolean): LookupFunction {
  const guarded = (
    hostname: string,
    lookupOptions: unknown,
    callback: (error: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void
  ): void => {
    // net.connect always passes an options object; tolerate the legacy
    // (hostname, callback) shape anyway.
    if (typeof lookupOptions === 'function') {
      callback = lookupOptions as typeof callback;
      lookupOptions = {};
    }

    (lookup as unknown as (h: string, o: unknown, cb: typeof callback) => void)(
      hostname,
      lookupOptions,
      (error, address, family) => {
        if (error) {
          callback(error);
          return;
        }

        if (isWanted && !isWanted(hostname)) {
          callback(
            Object.assign(new Error(`Connection to ${hostname} abandoned: no request is waiting for it`), {
              code: ABANDONED_CONNECT_CODE
            })
          );
          return;
        }

        // Happy Eyeballs asks for every address ({ all: true }); a plain
        // connect asks for one. Every address handed back is checked.
        const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
        if (addresses.length === 0) {
          callback(Object.assign(new Error(`Could not resolve hostname: ${hostname}`), { code: 'ENOTFOUND' }));
          return;
        }

        if (!addresses.every((candidate) => typeof candidate === 'string' && isPublicIp(candidate))) {
          callback(new UnsafeAddressError());
          return;
        }

        callback(null, address, family);
      }
    );
  };

  return guarded as unknown as LookupFunction;
}

function createGuardedBinding(lookup: LookupFunction): typeof fetch {
  const demand = new ConnectDemand();
  return bindFetch(createGuardedAgent(createGuardedLookup(lookup, (hostname) => demand.isWanted(hostname))), demand);
}

function createGuardedAgent(guardedLookup: LookupFunction): Agent {
  const connect = buildConnector({ lookup: guardedLookup } as buildConnector.BuildOptions);

  return new Agent({
    connect: (connectOptions, callback) => {
      connect(connectOptions, (error, socket) => {
        if (error || !socket) {
          callback(error ?? new Error('Connection failed'), null);
          return;
        }

        const remoteAddress = socket.remoteAddress;
        if (!remoteAddress || !isPublicIp(remoteAddress)) {
          socket.destroy();
          callback(new UnsafeAddressError(), null);
          return;
        }

        callback(null, socket);
      });
    }
  });
}

function bindFetch(dispatcher: Agent, demand?: ConnectDemand): typeof fetch {
  const guardedFetch = async (input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => {
    // fetch settles as soon as its signal aborts, so the release runs before a pending
    // connect-time lookup for this call can answer.
    const release = demand?.acquire(input, init);
    try {
      return await undiciFetch(input, { ...init, dispatcher });
    } finally {
      release?.();
    }
  };

  // undici's Response is a standard web Response; the cast is at this boundary only.
  return guardedFetch as unknown as typeof fetch;
}
