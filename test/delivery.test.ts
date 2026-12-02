import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SDK_VERSION } from '../src/version.ts';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import type { RopiaError } from '../src/errors.ts';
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
/**
 * The checksum of the document the SDK is holding. A patch says which document
 * it was worked out from, and the SDK refuses one meant for another, so a test
 * that sends a chain of patches has to carry the chain's checksums with it.
 */
let held = '';

/** Points the chain at a document, as receiving a whole one does. */
function holding(document: string): string {
  held = (JSON.parse(document) as { checksum: string }).checksum;
  return document;
}

function patch(version: number, changes: Record<string, unknown>): string {
  const checksum = 'sha256:' + String(version).padStart(64, '0');
  const text = JSON.stringify({
    base: version - 1, baseChecksum: held, checksum,
    publishedAt: '2026-11-04T10:05:00.000Z', version, ...changes,
  });
  held = checksum;
  return text;
}

test('applies patches to the ruleset it holds', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(3, { flags: [flag('checkout', false), flag('search', true)], killSwitches: [{ killSwitchKey: 'payments', state: 'ready' }] })), 3);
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

test('refuses a patch worked out from a different document at the version held', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) {
      stream.send('ruleset', holding(seal(3, { flags: [flag('checkout', false)] })), 3);
      // The right version to patch, but not the document this process holds:
      // two publications raced, or something upstream rebuilt version 3.
      const wrong = JSON.parse(patch(4, { flags: { remove: [], set: [flag('checkout', true)] } })) as Record<string, unknown>;
      wrong['baseChecksum'] = 'sha256:' + 'b'.repeat(64);
      stream.send('ruleset-patch', JSON.stringify(wrong), 4);
    } else {
      stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', true)] })), 4);
    }
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  // The patch is refused, said out loud, and the whole document asked for.
  await until(() => ropia.status.version === 4, 'the document after the patch that was for another');
  assert.equal(errors[0]?.code, 'RULESET_REJECTED');
  assert.equal((await fake.server.stream(2)).request.headers['last-event-id'], undefined);
  assert.equal(ropia.isOn('checkout'), true);
});

test('proves what it holds after enough patches, and says so when it differs', async () => {
  // What Ropia actually published at the version the patches arrive at. The
  // patches below build something else, which is the whole point.
  const truth = seal(24, { flags: [flag('checkout', false)] });
  fake.server.published.set('v24.json', truth);
  fake.server.onDelivery = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 24, documentUrl: fake.baseUrl + '/cdn/v24.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', false)] })), 4);
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  const stream = await fake.server.stream(1);

  // Twenty changes taken on trust. The last one turns the flag on, which is
  // not what Ropia published at version 24.
  for (let version = 5; version <= 24; version++) {
    stream.send('ruleset-patch', patch(version, {
      flags: { remove: [], set: [flag('checkout', version === 24)] },
    }), version);
  }
  await until(() => errors.some(e => e.code === 'RULESET_DIVERGED'), 'the difference to be noticed', 4000);

  // Put right, not merely reported.
  assert.equal(ropia.isOn('checkout'), false, 'it kept answering from rules nobody else had');
  assert.equal(ropia.status.version, 24);
  await ropia.close();
});

test('says nothing when the patches built exactly what Ropia published', async () => {
  const truth = seal(24, { flags: [flag('checkout', true)] });
  fake.server.published.set('same.json', truth);
  fake.server.onDelivery = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 24, documentUrl: fake.baseUrl + '/cdn/same.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', false)] })), 4);
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  const updates: number[] = [];
  ropia.on('update', update => updates.push(update.version));
  await ropia.connect();
  const stream = await fake.server.stream(1);

  for (let version = 5; version <= 24; version++) {
    stream.send('ruleset-patch', patch(version, {
      flags: { remove: [], set: [flag('checkout', true)] },
    }), version);
  }
  await until(() => ropia.status.version === 24, 'the last change');
  await new Promise(resolve => setTimeout(resolve, 100));

  assert.deepEqual(errors.map(e => e.code), [], 'proving a correct ruleset complained');
  assert.equal(ropia.isOn('checkout'), true);
  // Proving must not look like another change to the application.
  assert.equal(updates.filter(v => v === 24).length, 1, 'the same version was announced twice');
  await ropia.close();
});

test('a change still arrives while a proof is waiting on the network', async () => {
  // The proof reaches the network twice and each attempt may take fifteen
  // seconds. Nothing that comes down the stream may queue behind it.
  let release: (() => void) | undefined;
  fake.server.onDelivery = (_, response) => {
    release = () => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 24, documentUrl: fake.baseUrl + '/cdn/never.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', true)] }) ), 4);
  };
  const ropia = fake.client();
  await ropia.connect();
  const stream = await fake.server.stream(1);

  for (let version = 5; version <= 24; version++) {
    stream.send('ruleset-patch', patch(version, { flags: { remove: [], set: [flag('checkout', true)] } }), version);
  }
  await until(() => fake.server.deliveries.length > 0, 'the proof to start', 4000);
  assert.equal(release !== undefined, true, 'the proof should be waiting on the delivery lookup');

  // The proof is now stuck. This change must not be stuck behind it.
  stream.send('ruleset-patch', patch(25, {
    flags: { remove: [], set: [flag('checkout', true)] },
    killSwitches: { remove: [], set: [{ killSwitchKey: 'payments', state: 'triggered' }] },
  }), 25);
  await until(() => ropia.isKilled('payments'), 'the kill switch to take effect while the proof waits', 4000);
  assert.equal(ropia.status.version, 25);
  release?.();
  await ropia.close();
});

test('a document that was ignored for being older does not postpone the next proof', async () => {
  // What Ropia published at the version the twentieth patch arrives at.
  const truth = seal(24, { flags: [flag('checkout', false)] });
  fake.server.published.set('v24.json', truth);
  fake.server.onDelivery = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 24, documentUrl: fake.baseUrl + '/cdn/v24.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', false)] })), 4);
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  const stream = await fake.server.stream(1);

  // Nineteen changes on trust, the last of which is wrong.
  for (let version = 5; version <= 23; version++) {
    stream.send('ruleset-patch', patch(version, {
      flags: { remove: [], set: [flag('checkout', version === 23)] },
    }), version);
  }
  await until(() => ropia.status.version === 23, 'the patches', 4000);
  assert.equal(fake.server.deliveries.length, 0, 'nineteen patches should not have proved anything yet');

  // An older whole document. It cannot replace what is held, so it proves
  // nothing about it, and must not start the count again.
  const stale = seal(10, { flags: [flag('checkout', false)] });
  stream.send('ruleset', stale, 10);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(ropia.status.version, 23, 'the older document should have been ignored');
  assert.equal(ropia.isOn('checkout'), true, 'and should not have changed the answer');

  // One more change reaches twenty, so the proof is due.
  stream.send('ruleset-patch', patch(24, { flags: { remove: [], set: [flag('checkout', true)] } }), 24);
  await until(() => errors.some(e => e.code === 'RULESET_DIVERGED'), 'the proof to run anyway', 4000);
  assert.equal(ropia.isOn('checkout'), false, 'it was put right');
  await ropia.close();
});

test('a whole document at the version held repairs rules a patch got wrong', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', false)] })), 4);
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  const stream = await fake.server.stream(1);

  stream.send('ruleset-patch', patch(5, { flags: { remove: [], set: [flag('checkout', true)] } }), 5);
  await until(() => ropia.isOn('checkout'), 'the patch');

  // Ropia sends the whole document for the version this process already
  // holds, and it says something else. The document is the one with a
  // checksum over its own text, so it wins.
  stream.send('ruleset', seal(5, { flags: [flag('checkout', false)] }), 5);
  await until(() => !ropia.isOn('checkout'), 'the correction', 4000);
  assert.equal(errors.some(e => e.code === 'RULESET_DIVERGED'), true, 'the difference should be said out loud');
  assert.equal(ropia.status.version, 5);
  await ropia.close();
});

/**
 * Builds the twenty patches that make a proof due, leaving the flag as it
 * started.
 *
 * @param stream - The stream to send them down.
 * @param from - The version held now; patches run from one above it.
 * @param enabled - What the flag says at each version.
 */
function twentyPatches(stream: { send: (event: string, data: string, id?: number) => void }, from: number, enabled: (version: number) => boolean): void {
  for (let version = from + 1; version <= from + 20; version++) {
    stream.send('ruleset-patch', patch(version, { flags: { remove: [], set: [flag('checkout', enabled(version))] } }), version);
  }
}

test('a proof from the environment before this one cannot be taken', async () => {
  let release: (() => void) | undefined;
  fake.server.published.set('a24.json', seal(24, { flags: [flag('checkout', false)] }));
  fake.server.onDelivery = (_, response) => {
    release = () => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 24, documentUrl: fake.baseUrl + '/cdn/a24.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) {
      stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', false)] })), 4);
    } else {
      // Another environment. Its versions start again from one.
      stream.send('ruleset', holding(seal(1, { flags: [flag('checkout', true)] })), 1);
    }
  };
  const ropia = fake.client();
  await ropia.connect();
  const first = await fake.server.stream(1);

  twentyPatches(first, 4, version => version !== 24);
  await until(() => fake.server.deliveries.length > 0, 'the proof to start', 4000);

  // The credential now reads another environment.
  first.send('credential-revoked', '{"reason":"environment-changed"}');
  first.end();
  await until(() => ropia.status.version === 1, 'the new environment', 4000);
  assert.equal(ropia.isOn('checkout'), true, 'the new environment has it on');

  // The old environment's proof finally answers, naming its version 24.
  release?.();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(ropia.isOn('checkout'), true, 'a version from the environment before must not be taken');
  assert.equal(ropia.status.version, 1, 'nor move the version held');
  await ropia.close();
});

test('a proof that answers after the credential is revoked changes nothing', async () => {
  let release: (() => void) | undefined;
  fake.server.published.set('v25.json', seal(25, { flags: [flag('checkout', true)] }));
  fake.server.onDelivery = (_, response) => {
    release = () => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 25, documentUrl: fake.baseUrl + '/cdn/v25.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', false)] })), 4);
  };
  const ropia = fake.client();
  await ropia.connect();
  const stream = await fake.server.stream(1);

  twentyPatches(stream, 4, () => false);
  await until(() => fake.server.deliveries.length > 0, 'the proof to start', 4000);

  stream.send('credential-revoked', '{"reason":"revoked"}');
  stream.end();
  await until(() => ropia.status.gaveUp, 'the SDK to stop', 4000);
  const stopped = ropia.status.version;

  release?.();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(ropia.isOn('checkout'), false, 'a process that has stopped must not change its answers');
  assert.equal(ropia.status.version, stopped, 'nor take a newer ruleset');
  await ropia.close();
});

test('a proof that matched starts the count again, so the next twenty are needed', async () => {
  fake.server.published.set('same.json', seal(24, { flags: [flag('checkout', true)] }));
  fake.server.onDelivery = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 24, documentUrl: fake.baseUrl + '/cdn/same.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', holding(seal(4, { flags: [flag('checkout', true)] })), 4);
  };
  const ropia = fake.client();
  await ropia.connect();
  const stream = await fake.server.stream(1);

  twentyPatches(stream, 4, () => true);
  await until(() => fake.server.downloads.length === 1, 'the first proof', 4000);
  await new Promise(resolve => setTimeout(resolve, 100));

  // Nineteen more changes. The count started again, so none of them is due.
  fake.server.published.set('same.json', seal(43, { flags: [flag('checkout', true)] }));
  for (let version = 25; version <= 43; version++) {
    stream.send('ruleset-patch', patch(version, { flags: { remove: [], set: [flag('checkout', true)] } }), version);
  }
  await until(() => ropia.status.version === 43, 'the nineteen changes', 4000);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(fake.server.downloads.length, 1, 'nineteen patches after a proof should not have asked for another');

  // The twentieth is.
  fake.server.onDelivery = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ version: 44, documentUrl: fake.baseUrl + '/cdn/v44.json', pointerUrl: null, pointerMaxAgeSeconds: 5 }));
  fake.server.published.set('v44.json', seal(44, { flags: [flag('checkout', true)] }));
  stream.send('ruleset-patch', patch(44, { flags: { remove: [], set: [flag('checkout', true)] } }), 44);
  await until(() => fake.server.downloads.length === 2, 'the twentieth change to be due', 4000);
  await ropia.close();
});
