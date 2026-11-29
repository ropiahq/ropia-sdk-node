import { afterEach, beforeEach } from 'node:test';
import { Ropia } from '../src/client.ts';
import type { RopiaOptions } from '../src/types.ts';
import { FakeRopia } from './fake-ropia.ts';

/** A stand-in Ropia and the clients talking to it, for one test file. */
export interface Connected {
  /** The stand-in serving the test that is running. */
  readonly server: FakeRopia;
  /** Where it is listening, for a test that needs to name an address. */
  readonly baseUrl: string;
  /**
   * Builds a client pointed at it.
   *
   * @param options - Anything to override on top of the test defaults.
   * @returns The client, closed when the test ends.
   */
  client(options?: Partial<RopiaOptions>): Ropia;
}

/**
 * Gives every test in a file its own stand-in Ropia, and closes whatever the
 * test opened afterwards.
 *
 * A server per test, because a request still in flight from one test's client
 * must not be counted by the next one's.
 *
 * @returns A handle to the stand-in and a factory for clients.
 */
export function connected(): Connected {
  let server: FakeRopia;
  let baseUrl: string;
  const clients: Ropia[] = [];

  beforeEach(async () => {
    server = new FakeRopia();
    baseUrl = await server.listen();
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await server.close();
  });

  return {
    /** @inheritDoc */
    get server(): FakeRopia {
      return server;
    },
    /** @inheritDoc */
    get baseUrl(): string {
      return baseUrl;
    },
    /** @inheritDoc */
    client(options: Partial<RopiaOptions> = {}): Ropia {
      const ropia = new Ropia({
        baseUrl, clientId: 'rp_client_test', clientSecret: 'rp_secret_test',
        app: { name: 'checkout-api', instanceId: 'host-1', region: 'eu-west-1' },
        connectTimeoutMs: 1000, retryBaseMs: 1, retryMaxMs: 5, ...options,
      });
      clients.push(ropia);
      return ropia;
    },
  };
}
