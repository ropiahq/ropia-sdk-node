import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SDK_VERSION } from '../src/version.ts';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, seal } from './ruleset.ts';
import { until } from './wait.ts';

const fake = connected();

test('polls with the held version when streaming is off', async () => {
  let version = 1;
  fake.server.onFetch = (request, response) => {
    if (request.headers['if-none-match'] === `"${version}"`) return void response.writeHead(304, { ETag: `"${version}"` }).end();
    response.writeHead(200, { 'Content-Type': 'application/json', ETag: `"${version}"` }).end(seal(version, { flags: [flag('checkout', version > 1)] }));
  };
  const ropia = fake.client({ updates: 'poll', pollIntervalMs: 10 });
  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.isOn('checkout'), false);
  await until(() => fake.server.fetches.length >= 3, 'polls');
  const [first, second] = fake.server.fetches;
  assert.ok(first && second, 'the client should have polled at least twice');
  assert.equal(second.headers['if-none-match'], '"1"');
  assert.equal(first.headers['x-ropia-sdk'], 'node/' + SDK_VERSION);
  version = 2;
  await until(() => ropia.isOn('checkout'), 'version 2');
  assert.equal(fake.server.streams.length, 0);
});
/**
 * Builds a patch the SDK will accept onto the version below it.
 *
 * @param version - The version this patch produces; its base is one below.
 * @param changes - The collections it sets or removes.
 * @returns The patch as text, ready to send down a stream.
 */
function patch(version: number, changes: Record<string, unknown>): string {
  return JSON.stringify({ base: version - 1, checksum: 'sha256:' + 'a'.repeat(64), publishedAt: '2026-11-04T10:05:00.000Z', version, ...changes });
}

test('applies patches to the ruleset it holds', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(3, { flags: [flag('checkout', false), flag('search', true)], killSwitches: [{ killSwitchKey: 'payments', state: 'ready' }] }), 3);
  };
  const ropia = fake.client();
  const updates: number[] = [];
  ropia.on('update', update => updates.push(update.version));
  assert.equal(await ropia.connect(), true);
  const stream = await fake.server.stream(1);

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
  assert.equal(fake.server.streams.length, 1);
});

test('starts again from the document when a patch does not fit the version held', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) {
      stream.send('ruleset', seal(3, { flags: [flag('checkout', false)] }), 3);
      stream.send('ruleset-patch', patch(6, { flags: { remove: [], set: [flag('checkout', true)] } }), 6);
    } else {
      stream.send('ruleset', seal(6, { flags: [flag('checkout', true)] }), 6);
    }
  };
  const ropia = fake.client();
  await ropia.connect();
  await until(() => ropia.status.version === 6, 'the document after the patch that did not fit');
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal((await fake.server.stream(2)).request.headers['last-event-id'], undefined);
});

test('downloads an announced ruleset from where it is published, without its credential', async () => {
  fake.server.published.set('tok/4.json', seal(4, { flags: [flag('checkout', true)] }));
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset-available', JSON.stringify({ url: fake.baseUrl + '/cdn/tok/4.json', version: 4 }), 4);
  };
  const ropia = fake.client();
  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.status.version, 4);
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(fake.server.downloads.length, 1);
  const [download] = fake.server.downloads;
  assert.ok(download, 'the client should have downloaded the published ruleset');
  assert.equal(download.headers.authorization, undefined);
  assert.equal(download.headers['x-ropia-runtime-id'], undefined);
  assert.equal(fake.server.fetches.length, 0);

  // What is not there to download is fetched from Ropia.
  fake.server.onFetch = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(seal(5, { flags: [flag('checkout', false)] }));
  (await fake.server.stream(1)).send('ruleset-available', JSON.stringify({ url: fake.baseUrl + '/cdn/tok/5.json', version: 5 }), 5);
  await until(() => ropia.status.version === 5, 'the fetch after a failed download');
  assert.equal(ropia.isOn('checkout'), false);
  assert.equal(fake.server.fetches.length, 1);
  const [fetched] = fake.server.fetches;
  assert.ok(fetched, 'the client should have fetched from Ropia instead');
  assert.ok(fetched.headers.authorization);
});

test('a polling client asks Ropia once and then reads what is published', async () => {
  fake.server.published.set('tok/current.json', JSON.stringify({ publishedAt: '2026-11-04T10:00:00.123Z', url: fake.baseUrl + '/cdn/tok/4.json', version: 4 }));
  fake.server.published.set('tok/4.json', seal(4, { flags: [flag('checkout', true)] }));
  fake.server.onDelivery = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ version: 4, documentUrl: fake.baseUrl + '/cdn/tok/4.json', pointerUrl: fake.baseUrl + '/cdn/tok/current.json', pointerMaxAgeSeconds: 10 }));
  const ropia = fake.client({ updates: 'poll', pollIntervalMs: 10 });
  assert.equal(await ropia.connect(), true);
  assert.equal(ropia.isOn('checkout'), true);

  fake.server.published.set('tok/5.json', seal(5, { flags: [flag('checkout', false)] }));
  fake.server.published.set('tok/current.json', JSON.stringify({ publishedAt: '2026-11-04T10:05:00.000Z', url: fake.baseUrl + '/cdn/tok/5.json', version: 5 }));
  await until(() => ropia.status.version === 5, 'the next published version');
  assert.equal(ropia.isOn('checkout'), false);
  assert.equal(fake.server.deliveries.length, 1);
  assert.equal(fake.server.fetches.length, 0);
  assert.equal(fake.server.streams.length, 0);
  assert.ok(fake.server.downloads.every(request => request.headers.authorization === undefined));

  // The path is replaced: the client takes that round from Ropia and asks where to read next.
  fake.server.published.clear();
  fake.server.published.set('new/current.json', JSON.stringify({ publishedAt: '2026-11-04T10:06:00.000Z', url: fake.baseUrl + '/cdn/new/6.json', version: 6 }));
  fake.server.published.set('new/6.json', seal(6, { flags: [flag('checkout', true)] }));
  fake.server.onFetch = (_, response) => response.writeHead(304).end();
  fake.server.onDelivery = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ version: 6, documentUrl: fake.baseUrl + '/cdn/new/6.json', pointerUrl: fake.baseUrl + '/cdn/new/current.json', pointerMaxAgeSeconds: 10 }));
  await until(() => ropia.status.version === 6, 'the version under the new path');
  assert.equal(fake.server.deliveries.length, 2);
  assert.ok(fake.server.fetches.length >= 1);
});
