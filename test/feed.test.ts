import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RopiaError } from '../src/errors.ts';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, seal } from './ruleset.ts';
import { until } from './wait.ts';

const fake = connected();

test('takes newer rulesets, ignores older ones and tells listeners', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(3, { flags: [flag('checkout', false)] }), 3);
  };
  const ropia = fake.client();
  const versions: number[] = [];
  ropia.on('update', update => {
    versions.push(update.version);
    throw new Error('a listener that throws changes nothing');
  });
  await ropia.connect();
  const stream = await fake.server.stream(1);
  stream.send('ruleset', seal(4, { flags: [flag('checkout', true)] }), 4);
  await until(() => ropia.isOn('checkout'), 'version 4');
  stream.send('ruleset', seal(2, { flags: [flag('checkout', false)] }), 2);
  stream.send('ruleset', seal(5, { flags: [flag('checkout', true), flag('search', true)] }), 5);
  await until(() => ropia.isOn('search'), 'version 5');
  assert.deepEqual(versions, [3, 4, 5]);
  assert.equal(ropia.isOn('checkout'), true);
});

test('reconnects with the held version and keeps its ruleset', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) {
      stream.send('ruleset', seal(7, { flags: [flag('checkout', true)] }), 7);
      stream.send('reconnect', '{"afterMs":0}');
      stream.end();
    } else {
      stream.send('ruleset-current', '{"version":7}', 7);
    }
  };
  const ropia = fake.client();
  await ropia.connect();
  const second = await fake.server.stream(2);
  assert.equal(second.request.headers['last-event-id'], '7');
  await until(() => ropia.status.connected, 'the second stream');
  assert.equal(ropia.isOn('checkout'), true);
  assert.equal(ropia.status.lastError, null);
});

test('keeps the last ruleset through an outage and recovers', async () => {
  fake.server.onStream = (stream, response) => {
    if (fake.server.streams.length === 1) {
      FakeRopia.open(response);
      stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
      setImmediate(() => response.destroy());
    } else if (fake.server.streams.length < 4) {
      FakeRopia.refuse(response, 503, 'SERVER_DRAINING');
    } else {
      FakeRopia.open(response);
      stream.send('ruleset', seal(2, { flags: [flag('checkout', false)] }), 2);
    }
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  await fake.server.stream(3);
  assert.equal(ropia.isOn('checkout'), true);
  await until(() => !ropia.isOn('checkout'), 'version 2');
  assert.ok(errors.some(error => error.code === 'SERVER_DRAINING' && error.status === 503 && !error.fatal));
  assert.equal(ropia.status.connected, true);
});

test('rejects a ruleset with a bad checksum and asks for it again in full', async () => {
  const good = seal(2, { flags: [flag('checkout', true)] });
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) stream.send('ruleset', seal(1), 1);
    else stream.send('ruleset', good, 2);
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  (await fake.server.stream(1)).send('ruleset', good.replace('"enabled":true', '"enabled":false'), 2);
  const second = await fake.server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined);
  await until(() => ropia.isOn('checkout'), 'the good version 2');
  assert.equal(errors[0]?.code, 'RULESET_REJECTED');
});

test('reconnects in full when two heartbeats in a row are ahead', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(fake.server.streams.length === 1 ? 1 : 3), fake.server.streams.length === 1 ? 1 : 3);
  };
  const ropia = fake.client();
  await ropia.connect();
  const first = await fake.server.stream(1);
  first.send('heartbeat', '{"version":2,"serverTime":"2026-11-04T10:00:15.000Z"}');
  first.send('heartbeat', '{"version":1,"serverTime":"2026-11-04T10:00:30.000Z"}');
  first.send('heartbeat', '{"version":3,"serverTime":"2026-11-04T10:00:45.000Z"}');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.server.streams.length, 1);
  first.send('heartbeat', '{"version":3,"serverTime":"2026-11-04T10:01:00.000Z"}');
  const second = await fake.server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined);
  await until(() => ropia.status.version === 3, 'version 3');
});
test('falls back to the plain fetch while streams keep failing', async () => {
  fake.server.onStream = (_, response) => void response.destroy();
  fake.server.onFetch = (_, response) => response.writeHead(200, { 'Content-Type': 'application/json', ETag: '"6"' }).end(seal(6, { flags: [flag('checkout', true)] }));
  const ropia = fake.client();
  await until(() => { void ropia.connect(); return ropia.isOn('checkout'); }, 'the fetched ruleset');
  assert.ok(fake.server.streams.length >= 3);
  assert.equal(ropia.status.connected, false);
});

test('reopens a stream that goes silent', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1), 1);
  };
  const ropia = fake.client({ idleTimeoutMs: 40 });
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  await fake.server.stream(2);
  assert.equal(errors[0]?.code, 'STREAM_IDLE');
});
