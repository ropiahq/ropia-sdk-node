import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SDK_VERSION } from '../src/version.ts';
import { Ropia } from '../src/client.ts';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, seal } from './ruleset.ts';
import { until } from './wait.ts';

const fake = connected();

test('answers with fallbacks until a ruleset arrives, then from the ruleset', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(3, { flags: [flag('checkout', true)], killSwitches: [{ killSwitchKey: 'payments', state: 'triggered' }] }), 3);
  };
  const ropia = fake.client();
  assert.equal(ropia.isOn('checkout'), false);
  assert.equal(ropia.isOn('checkout', {}, true), true);
  assert.deepEqual(ropia.isOnDetail('checkout'), { value: false, reason: 'NOT_FOUND' });
  assert.equal(ropia.config('limit', 5), 5);
  assert.equal(ropia.isAllowed('sso', { plan: 'Enterprise' }), false);
  assert.equal(ropia.isKilled('payments'), false);
  assert.equal(ropia.maintenance().refuseRequests, false);

  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.isOn('checkout'), true);
  assert.deepEqual(ropia.isOnDetail('checkout'), { value: true, reason: 'ELIGIBLE' });
  assert.equal(ropia.isKilled('payments'), true);
  assert.equal(ropia.isKilled('unknown'), false);
  assert.deepEqual({ ...ropia.status, checkedAt: null, lastError: null }, { connected: true, gaveUp: false, closed: false, version: 3, publishedAt: '2026-11-04T10:00:00.123Z', checkedAt: null, lastError: null });

  const { headers } = (await fake.server.stream(1)).request;
  assert.equal(headers.authorization, 'Basic ' + Buffer.from('rp_client_test:rp_secret_test').toString('base64'));
  assert.equal(headers['x-ropia-sdk'], 'node/' + SDK_VERSION);
  assert.equal(headers['x-ropia-runtime-service'], 'checkout-api');
  assert.equal(headers['x-ropia-runtime-id'], 'host-1');
  assert.equal(headers['x-ropia-runtime-region'], 'eu-west-1');
  assert.equal(headers['x-ropia-capabilities'], 'maintenance-mode, notices, patches');
  assert.ok(!Number.isNaN(Date.parse(headers['x-ropia-runtime-started-at'] as string)));
  assert.equal(headers['last-event-id'], undefined);
});
test('connect answers false with a reason when no ruleset arrives in time', async () => {
  // The stream opens and then says nothing, so no failure of its own can
  // explain the false: only the timeout can.
  fake.server.onStream = (_, response) => void FakeRopia.open(response);
  const ropia = fake.client({ connectTimeoutMs: 50 });
  const heard: string[] = [];
  ropia.on('error', error => void heard.push(error.code));
  assert.equal(await ropia.connect(), false);
  assert.equal(ropia.status.lastError?.code, 'NETWORK');
  assert.equal(ropia.status.lastError?.fatal, false);
  assert.equal(ropia.status.connected, false);
  assert.deepEqual(heard, ['NETWORK']);
});

test('closing while connecting answers false and invents no failure', async () => {
  fake.server.onStream = (_, response) => void FakeRopia.open(response);
  const ropia = fake.client({ connectTimeoutMs: 5000 });
  const connecting = ropia.connect();
  await ropia.close();
  assert.equal(await connecting, false);
  assert.equal(ropia.status.lastError, null);
});

test('reports maintenance with what to answer', async () => {
  const maintenanceMode = { autoDisableAt: null, config: { httpResponse: '503 Service Unavailable', maintenanceMessage: 'Back soon', retryAfterSeconds: 120 }, status: 'active' };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { maintenanceMode }), 1);
  };
  const ropia = fake.client();
  await ropia.connect();
  assert.deepEqual(ropia.maintenance(), { refuseRequests: true, message: 'Back soon', httpResponse: '503 Service Unavailable', retryAfterSeconds: 120 });
  (await fake.server.stream(1)).send('ruleset', seal(2, { maintenanceMode: { ...maintenanceMode, autoDisableAt: '2020-01-01T00:00:00.000Z' } }), 2);
  await until(() => ropia.status.version === 2, 'version 2');
  assert.equal(ropia.maintenance().refuseRequests, false);
});

test('close ends the connection and is safe to repeat', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = fake.client();
  await ropia.connect();
  await ropia.close();
  await ropia.close();
  assert.deepEqual([ropia.status.closed, ropia.status.connected], [true, false]);
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(await new Ropia({ baseUrl: fake.baseUrl, clientId: 'a', clientSecret: 'b', app: { name: 's' } }).close(), undefined);
});

test('refuses a configuration that cannot work', () => {
  const base = { baseUrl: fake.baseUrl, clientId: 'a', clientSecret: 'b', app: { name: 'checkout-api' } };
  assert.throws(() => new Ropia({ ...base, clientSecret: '' }), TypeError);
  assert.throws(() => new Ropia({ ...base, app: { name: 'checkout api' } }), TypeError);
  assert.throws(() => new Ropia({ ...base, app: { name: 's', instanceId: 'héllo' } }), TypeError);
  assert.throws(() => new Ropia({ ...base, baseUrl: 'http://ropia.example.com' }), /https/);
  assert.throws(() => new Ropia({ ...base, baseUrl: 'https://user:pass@ropia.example.com' }), TypeError);
  assert.throws(() => new Ropia({ ...base, retryBaseMs: 10, retryMaxMs: 5 }), TypeError);
  new Ropia({ ...base, baseUrl: 'http://ropia.internal:8080', allowInsecureHttp: true });
  new Ropia({ ...base, baseUrl: 'https://ropia.example.com/gateway/' });
});

// An application that uses Ropia itself names no address: it is only passed to
// reach a relay, or a Ropia the customer hosts.
test('defaults to Ropia without a baseUrl', async () => {
  const fetches: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetches.push(String(input instanceof Request ? input.url : input));
    throw new Error('offline');
  }) as typeof fetch;
  try {
    const ropia = new Ropia({ clientId: 'a', clientSecret: 'b', app: { name: 's' }, updates: 'poll' });
    await ropia.connect().catch(() => {});
    await ropia.close();
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(fetches.length > 0, 'no request was attempted');
  for (const url of fetches) {
    assert.ok(url.startsWith('https://api.ropia.co/v1/sdk/'), `went to ${url}`);
  }
});
