import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Ropia } from '../src/client.ts';
import { RopiaError } from '../src/errors.ts';
import type { RopiaOptions } from '../src/types.ts';
import { SDK_VERSION } from '../src/version.ts';
import { FakeRopia, flag, seal, until } from './helpers.ts';

let server: FakeRopia;
let baseUrl: string;
const clients: Ropia[] = [];

// A server per test: a request still in flight from the last test's client
// must not be counted by the next.
beforeEach(async () => {
  server = new FakeRopia();
  baseUrl = await server.listen();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await server.close();
});

function client(options: Partial<RopiaOptions> = {}): Ropia {
  const ropia = new Ropia({
    baseUrl, clientId: 'rp_client_test', clientSecret: 'rp_secret_test', app: { name: 'checkout-api', instanceId: 'host-1', region: 'eu-west-1' },
    connectTimeoutMs: 1000, retryBaseMs: 1, retryMaxMs: 5, ...options,
  });
  clients.push(ropia);
  return ropia;
}

test('answers with fallbacks until a ruleset arrives, then from the ruleset', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(3, { flags: [flag('checkout', true)], killSwitches: [{ killSwitchKey: 'payments', state: 'triggered' }] }), 3);
  };
  const ropia = client();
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
  assert.deepEqual({ ...ropia.status, lastError: null }, { connected: true, gaveUp: false, closed: false, version: 3, publishedAt: '2026-11-04T10:00:00.123Z', lastError: null });

  const { headers } = (await server.stream(1)).request;
  assert.equal(headers.authorization, 'Basic ' + Buffer.from('rp_client_test:rp_secret_test').toString('base64'));
  assert.equal(headers['x-ropia-sdk'], 'node/' + SDK_VERSION);
  assert.equal(headers['x-ropia-runtime-service'], 'checkout-api');
  assert.equal(headers['x-ropia-runtime-id'], 'host-1');
  assert.equal(headers['x-ropia-runtime-region'], 'eu-west-1');
  assert.equal(headers['x-ropia-capabilities'], 'maintenance-mode, notices, patches');
  assert.ok(!Number.isNaN(Date.parse(headers['x-ropia-runtime-started-at'] as string)));
  assert.equal(headers['last-event-id'], undefined);
});

test('takes newer rulesets, ignores older ones and tells listeners', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(3, { flags: [flag('checkout', false)] }), 3);
  };
  const ropia = client();
  const versions: number[] = [];
  ropia.on('update', update => {
    versions.push(update.version);
    throw new Error('a listener that throws changes nothing');
  });
  await ropia.connect();
  const stream = await server.stream(1);
  stream.send('ruleset', seal(4, { flags: [flag('checkout', true)] }), 4);
  await until(() => ropia.isOn('checkout'), 'version 4');
  stream.send('ruleset', seal(2, { flags: [flag('checkout', false)] }), 2);
  stream.send('ruleset', seal(5, { flags: [flag('checkout', true), flag('search', true)] }), 5);
  await until(() => ropia.isOn('search'), 'version 5');
  assert.deepEqual(versions, [3, 4, 5]);
  assert.equal(ropia.isOn('checkout'), true);
});

test('reconnects with the held version and keeps its ruleset', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (server.streams.length === 1) {
      stream.send('ruleset', seal(7, { flags: [flag('checkout', true)] }), 7);
      stream.send('reconnect', '{"afterMs":0}');
      stream.end();
    } else {
      stream.send('ruleset-current', '{"version":7}', 7);
    }
  };
  const ropia = client();
  await ropia.connect();
  const second = await server.stream(2);
  assert.equal(second.request.headers['last-event-id'], '7');
  await until(() => ropia.status.connected, 'the second stream');
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(ropia.status.lastError, null);
});

test('keeps the last ruleset through an outage and recovers', async () => {
  server.onStream = (stream, response) => {
    if (server.streams.length === 1) {
      FakeRopia.open(response);
      stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
      setImmediate(() => response.destroy());
    } else if (server.streams.length < 4) {
      FakeRopia.refuse(response, 503, 'SERVER_DRAINING');
    } else {
      FakeRopia.open(response);
      stream.send('ruleset', seal(2, { flags: [flag('checkout', false)] }), 2);
    }
  };
  const ropia = client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  await server.stream(3);
  assert.equal(ropia.isOn('checkout'), true);
  await until(() => !ropia.isOn('checkout'), 'version 2');
  assert.ok(errors.some(error => error.code === 'SERVER_DRAINING' && error.status === 503 && !error.fatal));
  assert.equal(ropia.status.connected, true);
});

test('rejects a ruleset with a bad checksum and asks for it again in full', async () => {
  const good = seal(2, { flags: [flag('checkout', true)] });
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (server.streams.length === 1) stream.send('ruleset', seal(1), 1);
    else stream.send('ruleset', good, 2);
  };
  const ropia = client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  (await server.stream(1)).send('ruleset', good.replace('"enabled":true', '"enabled":false'), 2);
  const second = await server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined);
  await until(() => ropia.isOn('checkout'), 'the good version 2');
  assert.equal(errors[0]?.code, 'RULESET_REJECTED');
});

test('reconnects in full when two heartbeats in a row are ahead', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(server.streams.length === 1 ? 1 : 3), server.streams.length === 1 ? 1 : 3);
  };
  const ropia = client();
  await ropia.connect();
  const first = await server.stream(1);
  first.send('heartbeat', '{"version":2,"serverTime":"2026-11-04T10:00:15.000Z"}');
  first.send('heartbeat', '{"version":1,"serverTime":"2026-11-04T10:00:30.000Z"}');
  first.send('heartbeat', '{"version":3,"serverTime":"2026-11-04T10:00:45.000Z"}');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(server.streams.length, 1);
  first.send('heartbeat', '{"version":3,"serverTime":"2026-11-04T10:01:00.000Z"}');
  const second = await server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined);
  await until(() => ropia.status.version === 3, 'version 3');
});

test('stops when the credential is revoked and keeps evaluating', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = client();
  await ropia.connect();
  const stream = await server.stream(1);
  stream.send('credential-revoked', '{"reason":"rotated"}');
  stream.end();
  await until(() => ropia.status.gaveUp, 'the SDK to stop');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(server.streams.length, 1);
  assert.equal(ropia.status.lastError?.code, 'CREDENTIAL_REVOKED');
  assert.equal(ropia.status.connected, false);
  assert.equal(ropia.isOn('checkout'), true);
});

test('follows the credential to another environment', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (server.streams.length === 1) stream.send('ruleset', seal(40, { flags: [flag('checkout', true)] }), 40);
    else stream.send('ruleset', seal(2, { flags: [flag('checkout', false)] }), 2);
  };
  const ropia = client();
  await ropia.connect();
  const first = await server.stream(1);
  first.send('credential-revoked', '{"reason":"environment-changed"}');
  first.end();
  const second = await server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined);
  await until(() => ropia.status.version === 2, 'the other environment');
  assert.equal(ropia.isOn('checkout'), false);
});

test('a refused credential stops the SDK without throwing', async () => {
  server.onStream = (_, response) => FakeRopia.refuse(response, 401, 'UNAUTHENTICATED');
  const ropia = client();
  assert.equal(await ropia.connect(), false);
  assert.equal(ropia.status.gaveUp, true);
  assert.equal(ropia.status.lastError?.fatal, true);
  assert.equal(server.streams.length, 1);
  assert.equal(ropia.isOn('checkout', {}, true), true);
});

test('connect resolves false when Ropia is unreachable and the SDK keeps trying', async () => {
  let reachable = false;
  server.onStream = (stream, response) => {
    if (!reachable) return void response.destroy();
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = client({ connectTimeoutMs: 50 });
  assert.equal(await ropia.connect(), false);
  assert.equal(ropia.status.lastError?.code, 'NETWORK');
  reachable = true;
  await until(() => ropia.isOn('checkout'), 'the first ruleset');
});

test('falls back to the plain fetch while streams keep failing', async () => {
  server.onStream = (_, response) => void response.destroy();
  server.onFetch = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json', ETag: '"6"' }).end(seal(6, { flags: [flag('checkout', true)] }));
  const ropia = client();
  await until(() => { void ropia.connect(); return ropia.isOn('checkout'); }, 'the fetched ruleset');
  assert.ok(server.streams.length >= 3);
  assert.equal(ropia.status.connected, false);
});

test('reopens a stream that goes silent', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1), 1);
  };
  const ropia = client({ idleTimeoutMs: 40 });
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  await server.stream(2);
  assert.equal(errors[0]?.code, 'STREAM_IDLE');
});

test('polls with the held version when streaming is off', async () => {
  let version = 1;
  server.onFetch = (request, response) => {
    if (request.headers['if-none-match'] === `"${version}"`) return void response.writeHead(304, { ETag: `"${version}"` }).end();
    response.writeHead(200, { 'Content-Type': 'application/json', ETag: `"${version}"` }).end(seal(version, { flags: [flag('checkout', version > 1)] }));
  };
  const ropia = client({ updates: 'poll', pollIntervalMs: 10 });
  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.isOn('checkout'), false);
  await until(() => server.fetches.length >= 3, 'polls');
  assert.equal(server.fetches[1]!.headers['if-none-match'], '"1"');
  assert.equal(server.fetches[0]!.headers['x-ropia-sdk'], 'node/' + SDK_VERSION);
  version = 2;
  await until(() => ropia.isOn('checkout'), 'version 2');
  assert.equal(server.streams.length, 0);
});

test('reports maintenance with what to answer', async () => {
  const maintenanceMode = { autoDisableAt: null, config: { httpResponse: '503 Service Unavailable', maintenanceMessage: 'Back soon', retryAfterSeconds: 120 }, status: 'active' };
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { maintenanceMode }), 1);
  };
  const ropia = client();
  await ropia.connect();
  assert.deepEqual(ropia.maintenance(), { refuseRequests: true, message: 'Back soon', httpResponse: '503 Service Unavailable', retryAfterSeconds: 120 });
  (await server.stream(1)).send('ruleset', seal(2, { maintenanceMode: { ...maintenanceMode, autoDisableAt: '2020-01-01T00:00:00.000Z' } }), 2);
  await until(() => ropia.status.version === 2, 'version 2');
  assert.equal(ropia.maintenance().refuseRequests, false);
});

test('close ends the connection and is safe to repeat', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = client();
  await ropia.connect();
  await ropia.close();
  await ropia.close();
  assert.deepEqual([ropia.status.closed, ropia.status.connected], [true, false]);
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(await new Ropia({ baseUrl, clientId: 'a', clientSecret: 'b', app: { name: 's' } }).close(), undefined);
});

test('refuses a configuration that cannot work', () => {
  const base = { baseUrl, clientId: 'a', clientSecret: 'b', app: { name: 'checkout-api' } };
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

test('reports what it evaluated when it closes, and nothing about who', async () => {
  const targeting = { mode: 'rules', noMatch: 'off', segmentId: null, rules: [{ id: 'rule_pro', match: 'all', name: 'Pro', conditions: [{ attribute: 'user.plan', operator: 'equals', value: 'pro' }] }] };
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(9, { flags: [{ ...(flag('checkout', true) as object), targeting }] }), 9);
  };
  const ropia = client();
  await ropia.connect();
  for (let i = 0; i < 3; i++) ropia.isOn('checkout', { userId: 'usr_secret', user: { plan: 'pro' }, beta: true });
  ropia.isOn('checkout', { userId: 'usr_other', user: { plan: 'free' }, seats: 4 });
  ropia.isOnDetail('missing', undefined, true);
  await ropia.close();

  assert.equal(server.batches.length, 1);
  const { request, batch } = server.batches[0]!;
  assert.equal(request.headers['x-ropia-runtime-id'], 'host-1');
  assert.equal(request.headers.authorization, 'Basic ' + Buffer.from('rp_client_test:rp_secret_test').toString('base64'));
  assert.match(batch.batchId, /^[0-9a-hjkmnp-tv-z]{26}$/);
  assert.equal(batch.rulesetVersion, 9);
  assert.ok(Date.parse(batch.windowEnd) > Date.parse(batch.windowStart));
  const outcomes = batch.evaluations.map((e: any) => [e.flagKey, e.value, e.reason, e.ruleId, e.variantId, e.count]);
  assert.deepEqual(outcomes, [
    ['checkout', true, 'ELIGIBLE', 'rule_pro', null, 3],
    ['checkout', false, 'NO_MATCH', null, null, 1],
    ['missing', true, 'NOT_FOUND', null, null, 1],
  ]);
  for (const e of batch.evaluations) {
    assert.equal(e.latencyMicros.length, 15);
    assert.equal(e.latencyMicros.reduce((sum: number, n: number) => sum + n, 0), e.count);
  }
  assert.equal(batch.contextCount, 5);
  assert.deepEqual(batch.attributes.sort((a: any, b: any) => a.key.localeCompare(b.key)), [
    { key: 'beta', seenCount: 3, type: 'boolean' },
    { key: 'seats', seenCount: 1, type: 'number' },
    { key: 'user.plan', seenCount: 4, type: 'string' },
    { key: 'userId', seenCount: 4, type: 'string' },
  ]);
  assert.ok(!JSON.stringify(batch).includes('usr_'), 'a context value was reported');
  assert.deepEqual(Object.keys(batch).sort(), ['attributes', 'batchId', 'contextCount', 'evaluations', 'rulesetVersion', 'windowEnd', 'windowStart']);
});

test('sends a refused batch again under the same id', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = client();
  await ropia.connect();
  ropia.isOn('checkout');
  server.telemetryStatus = 503;
  await ropia.flush();
  ropia.isOn('checkout');
  server.telemetryStatus = 202;
  await ropia.close();
  assert.equal(server.batches.length, 3);
  const ids = server.batches.map(received => received.batch.batchId);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test('reports nothing when telemetry is off or nothing was evaluated', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const quiet = client();
  await quiet.connect();
  await quiet.close();
  const off = client({ reportUsage: false });
  await off.connect();
  off.isOn('checkout');
  await off.close();
  assert.equal(server.batches.length, 0);
});

test('reports experiment exposures only when asked to', async () => {
  const experiment = { exposureUnit: 'user_id', variants: [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }] };
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [{ ...(flag('onboarding', true) as object), experiment }, flag('plain', true)] }), 1);
  };
  const evaluate = (ropia: Ropia): string[] => {
    const variants = ['usr_1', 'usr_2', 'usr_1', 42].map(userId => ropia.isOnDetail('onboarding', { userId }).variantId!);
    ropia.isOn('onboarding', {});
    ropia.isOn('plain', { userId: 'usr_3' });
    return variants;
  };

  const silent = client();
  await silent.connect();
  evaluate(silent);
  await silent.close();
  assert.equal(server.batches[0]!.batch.exposures, undefined);
  assert.ok(!JSON.stringify(server.batches[0]!.batch).includes('usr_'));

  const reporting = client({ recordExperimentAssignments: true });
  await reporting.connect();
  const variants = evaluate(reporting);
  await reporting.close();
  const exposures = server.batches[1]!.batch.exposures as { subjectId: string; firstExposedAt: string; lastExposedAt: string }[];
  assert.deepEqual(
    exposures.map(({ firstExposedAt, lastExposedAt, ...rest }) => rest),
    [
      { exposureUnit: 'user_id', flagKey: 'onboarding', subjectId: 'usr_1', variantId: variants[0] },
      { exposureUnit: 'user_id', flagKey: 'onboarding', subjectId: 'usr_2', variantId: variants[1] },
      { exposureUnit: 'user_id', flagKey: 'onboarding', subjectId: '42', variantId: variants[3] },
    ],
  );
  assert.equal(variants[0], variants[2]);
  assert.ok(exposures.every(e => Date.parse(e.lastExposedAt) >= Date.parse(e.firstExposedAt)));
});

function patch(version: number, changes: Record<string, unknown>): string {
  return JSON.stringify({ base: version - 1, checksum: 'sha256:' + 'a'.repeat(64), publishedAt: '2026-11-04T10:05:00.000Z', version, ...changes });
}

test('applies patches to the ruleset it holds', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(3, { flags: [flag('checkout', false), flag('search', true)], killSwitches: [{ killSwitchKey: 'payments', state: 'ready' }] }), 3);
  };
  const ropia = client();
  const updates: number[] = [];
  ropia.on('update', update => updates.push(update.version));
  assert.equal(await ropia.connect(), true);
  const stream = await server.stream(1);

  stream.send('ruleset-patch', patch(4, { flags: { remove: ['search'], set: [flag('checkout', true), flag('banner', true)] } }), 4);
  await until(() => ropia.status.version === 4, 'the first patch');
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(ropia.isOn('banner'), true);
  assert.deepEqual(ropia.isOnDetail('search'), { value: false, reason: 'NOT_FOUND' });
  assert.equal(ropia.isKilled('payments'), false);
  assert.equal(ropia.status.publishedAt, '2026-11-04T10:05:00.000Z');

  stream.send('ruleset-patch', patch(5, {
    killSwitches: { remove: [], set: [{ killSwitchKey: 'payments', state: 'triggered' }] },
    maintenanceMode: { autoDisableAt: null, config: { httpResponse: '503 Service Unavailable', maintenanceMessage: 'Back soon.', retryAfterSeconds: 60 }, status: 'active' },
  }), 5);
  await until(() => ropia.status.version === 5, 'the second patch');
  assert.equal(ropia.isKilled('payments'), true);
  assert.equal(ropia.isOn('checkout'), true);
  assert.deepEqual(ropia.maintenance(), { refuseRequests: true, message: 'Back soon.', httpResponse: '503 Service Unavailable', retryAfterSeconds: 60 });

  // One it already holds changes nothing.
  stream.send('ruleset-patch', patch(5, { flags: { remove: ['checkout'], set: [] } }), 5);
  stream.send('heartbeat', '{"version":5}');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ropia.isOn('checkout'), true);
  assert.deepEqual(updates, [3, 4, 5]);
  assert.equal(server.streams.length, 1);
});

test('starts again from the document when a patch does not fit the version held', async () => {
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (server.streams.length === 1) {
      stream.send('ruleset', seal(3, { flags: [flag('checkout', false)] }), 3);
      stream.send('ruleset-patch', patch(6, { flags: { remove: [], set: [flag('checkout', true)] } }), 6);
    } else {
      stream.send('ruleset', seal(6, { flags: [flag('checkout', true)] }), 6);
    }
  };
  const ropia = client();
  await ropia.connect();
  await until(() => ropia.status.version === 6, 'the document after the patch that did not fit');
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal((await server.stream(2)).request.headers['last-event-id'], undefined);
});

test('downloads an announced ruleset from where it is published, without its credential', async () => {
  server.published.set('tok/4.json', seal(4, { flags: [flag('checkout', true)] }));
  server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset-available', JSON.stringify({ url: baseUrl + '/cdn/tok/4.json', version: 4 }), 4);
  };
  const ropia = client();
  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.status.version, 4);
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(server.downloads.length, 1);
  assert.equal(server.downloads[0]!.headers.authorization, undefined);
  assert.equal(server.downloads[0]!.headers['x-ropia-runtime-id'], undefined);
  assert.equal(server.fetches.length, 0);

  // What is not there to download is fetched from Ropia.
  server.onFetch = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(seal(5, { flags: [flag('checkout', false)] }));
  (await server.stream(1)).send('ruleset-available', JSON.stringify({ url: baseUrl + '/cdn/tok/5.json', version: 5 }), 5);
  await until(() => ropia.status.version === 5, 'the fetch after a failed download');
  assert.equal(ropia.isOn('checkout'), false);
  assert.equal(server.fetches.length, 1);
  assert.ok(server.fetches[0]!.headers.authorization);
});

test('a polling client asks Ropia once and then reads what is published', async () => {
  server.published.set('tok/current.json', JSON.stringify({ publishedAt: '2026-11-04T10:00:00.123Z', url: baseUrl + '/cdn/tok/4.json', version: 4 }));
  server.published.set('tok/4.json', seal(4, { flags: [flag('checkout', true)] }));
  server.onDelivery = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ version: 4, documentUrl: baseUrl + '/cdn/tok/4.json', pointerUrl: baseUrl + '/cdn/tok/current.json', pointerMaxAgeSeconds: 10 }));
  const ropia = client({ updates: 'poll', pollIntervalMs: 10 });
  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.isOn('checkout'), true);

  server.published.set('tok/5.json', seal(5, { flags: [flag('checkout', false)] }));
  server.published.set('tok/current.json', JSON.stringify({ publishedAt: '2026-11-04T10:05:00.000Z', url: baseUrl + '/cdn/tok/5.json', version: 5 }));
  await until(() => ropia.status.version === 5, 'the next published version');
  assert.equal(ropia.isOn('checkout'), false);
  assert.equal(server.deliveries.length, 1);
  assert.equal(server.fetches.length, 0);
  assert.equal(server.streams.length, 0);
  assert.ok(server.downloads.every(request => request.headers.authorization === undefined));

  // The path is replaced: the client takes that round from Ropia and asks where to read next.
  server.published.clear();
  server.published.set('new/current.json', JSON.stringify({ publishedAt: '2026-11-04T10:06:00.000Z', url: baseUrl + '/cdn/new/6.json', version: 6 }));
  server.published.set('new/6.json', seal(6, { flags: [flag('checkout', true)] }));
  server.onFetch = (_, response) => response.writeHead(304).end();
  server.onDelivery = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ version: 6, documentUrl: baseUrl + '/cdn/new/6.json', pointerUrl: baseUrl + '/cdn/new/current.json', pointerMaxAgeSeconds: 10 }));
  await until(() => ropia.status.version === 6, 'the version under the new path');
  assert.equal(server.deliveries.length, 2);
  assert.ok(server.fetches.length >= 1);
});
