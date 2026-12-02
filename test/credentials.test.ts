import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, seal } from './ruleset.ts';
import { until } from './wait.ts';

const fake = connected();

test('stops when the credential is revoked and keeps evaluating', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = fake.client();
  await ropia.connect();
  const stream = await fake.server.stream(1);
  stream.send('credential-revoked', '{"reason":"rotated"}');
  stream.end();
  await until(() => ropia.status.gaveUp, 'the SDK to stop');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(fake.server.streams.length, 1);
  assert.equal(ropia.status.lastError?.code, 'CREDENTIAL_REVOKED');
  assert.equal(ropia.status.connected, false);
  assert.equal(ropia.isOn('checkout'), true);
});

test('follows the credential to another environment', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) stream.send('ruleset', seal(40, { flags: [flag('checkout', true)] }), 40);
    else stream.send('ruleset', seal(2, { flags: [flag('checkout', false)] }), 2);
  };
  const ropia = fake.client();
  await ropia.connect();
  const first = await fake.server.stream(1);
  first.send('credential-revoked', '{"reason":"environment-changed"}');
  first.end();
  const second = await fake.server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined);
  await until(() => ropia.status.version === 2, 'the other environment');
  assert.equal(ropia.isOn('checkout'), false);
});

test('a refused credential stops the SDK without throwing', async () => {
  fake.server.onStream = (_, response) => FakeRopia.refuse(response, 401, 'UNAUTHENTICATED');
  const ropia = fake.client();
  assert.equal(await ropia.connect(), false);
  assert.equal(ropia.status.gaveUp, true);
  assert.equal(ropia.status.lastError?.fatal, true);
  assert.equal(fake.server.streams.length, 1);
  assert.equal(ropia.isOn('checkout', {}, true), true);
});

test('connect resolves false when Ropia is unreachable and the SDK keeps trying', async () => {
  let reachable = false;
  fake.server.onStream = (stream, response) => {
    if (!reachable) return void response.destroy();
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  // Unreachable means unreachable: the plain fetch the SDK falls back to
  // after repeated stream failures must not answer either, or the error it
  // reports is that answer rather than the network.
  fake.server.onFetch = (_, response) => void response.destroy();
  const ropia = fake.client({ connectTimeoutMs: 50 });
  assert.equal(await ropia.connect(), false);
  assert.equal(ropia.status.lastError?.code, 'NETWORK');
  reachable = true;
  await until(() => ropia.isOn('checkout'), 'the first ruleset');
});
