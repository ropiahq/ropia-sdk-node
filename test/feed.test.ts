import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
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
  assert.equal(await ropia.connect(), true, 'a ruleset arrived, so the client is ready');
  assert.ok(ropia.isOn('checkout'));
  assert.ok(fake.server.streams.length >= 3);
  // A ruleset that arrived is a ruleset that arrived, however it came. Saying
  // otherwise left a process holding rules while reporting it had none.
  assert.equal(ropia.status.connected, true);
});

test('stops when the fallback fetch is told the credential is no good', async () => {
  fake.server.onStream = (_, response) => void response.destroy();
  fake.server.onFetch = (_, response) =>
    response.writeHead(401, { 'Content-Type': 'application/json' })
      .end('{"error":{"code":"CREDENTIAL_INVALID","message":"no"}}');
  const ropia = fake.client();
  assert.equal(await ropia.connect(), false);
  // Swallowing the fallback's failure left the SDK retrying for ever against
  // something that will never answer it.
  await until(() => ropia.status.gaveUp, 'the SDK to stop trying');
  const tried = fake.server.fetches.length;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(fake.server.fetches.length, tried, 'it kept asking after giving up');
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

test('a ruleset it cannot take leaves the one it holds, and a corrected one at the same version is taken', async () => {
  // Parses and carries the right checksum, but cannot be built into an
  // evaluator: the kind of document only a mistake upstream produces.
  const unbuildable = seal(2, { flags: [null] });
  const corrected = seal(2, { flags: [flag('checkout', true)] });
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    if (fake.server.streams.length === 1) stream.send('ruleset', seal(1, { flags: [flag('checkout', false)] }), 1);
  };
  const ropia = fake.client();
  const errors: RopiaError[] = [];
  ropia.on('error', error => errors.push(error));
  await ropia.connect();
  assert.equal(ropia.status.version, 1);

  (await fake.server.stream(1)).send('ruleset', unbuildable, 2);
  await until(() => errors.length > 0, 'the rejection');
  // The version held is the version actually in use. Claiming 2 here would
  // resume from 2 and refuse the corrected 2 below, with no way back.
  assert.equal(ropia.status.version, 1, 'a version that was never taken was claimed');
  assert.equal(ropia.isOn('checkout'), false, 'the ruleset in use changed');

  // The rejection drops the stream, so the corrected document arrives on the
  // one the SDK opens next, which must ask for the whole thing.
  const second = await fake.server.stream(2);
  assert.equal(second.request.headers['last-event-id'], undefined, 'it resumed from a version it never held');
  second.send('ruleset', corrected, 2);
  await until(() => ropia.isOn('checkout'), 'the corrected version 2');
  assert.equal(ropia.status.version, 2);
});

test('a delay the fallback was given is waited out before anything else is tried', async () => {
  const streams: number[] = [];
  const fetched: number[] = [];
  fake.server.onStream = (_, response) => {
    streams.push(Date.now());
    response.destroy();
  };
  // The fallback is told to come back in a while. Going round to the stream
  // without waiting is how that delay was skipped.
  fake.server.onFetch = (_, response) => {
    fetched.push(Date.now());
    response.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'application/json' })
      .end('{"error":{"code":"UNAVAILABLE","message":"later"}}');
  };
  const ropia = fake.client({ retryBaseMs: 1, retryMaxMs: 2, connectTimeoutMs: 20 });
  await ropia.connect();
  await until(() => fetched.length > 0, 'the fallback', 4000);
  await new Promise(resolve => setTimeout(resolve, 1500));
  await ropia.close();

  const attempts = [...streams, ...fetched].sort((a, b) => a - b);
  for (const at of fetched) {
    const tooSoon = attempts.filter(other => other > at && other - at < 800);
    assert.deepEqual(tooSoon.map(other => other - at), [],
      `something was tried ${tooSoon[0] !== undefined ? tooSoon[0] - at : 0}ms into a one-second delay`);
  }
  assert.ok(fetched.length >= 1, 'the fallback never ran');
});

test('a fallback that works does not shorten the wait for a stream that does not', async () => {
  const streams: number[] = [];
  fake.server.onStream = (_, response) => {
    streams.push(Date.now());
    FakeRopia.refuse(response, 502, 'BAD_GATEWAY');
  };
  fake.server.onFetch = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(seal(1, { flags: [flag('checkout', true)] }));

  const ropia = fake.client({ retryBaseMs: 20, retryMaxMs: 1000, connectTimeoutMs: 100 });
  await ropia.connect();
  await until(() => fake.server.fetches.length >= 2, 'the fallback to carry the ruleset', 4000);
  await new Promise(resolve => setTimeout(resolve, 2500));
  await ropia.close();

  assert.equal(ropia.isOn('checkout'), true, 'the fallback should still deliver rules');
  // Growing: about ten attempts in this window. Starting over each time gives
  // a cycle of roughly seventy milliseconds, which is more than a hundred.
  assert.ok(streams.length <= 30, `the stream was retried ${streams.length} times; the wait was not growing`);
  assert.ok(streams.length >= 3, 'the stream should still be retried');
});

test('a reconnect Ropia asked for is waited out in full, and not by everyone at once', async () => {
  const opened: number[] = [];
  fake.server.onStream = (stream, response) => {
    opened.push(Date.now());
    FakeRopia.open(response);
    stream.send('ruleset-current', '{"version":1}', 1);
    stream.send('reconnect', '{"afterMs":120}');
    stream.end();
  };
  fake.server.onFetch = (_, response) =>
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(seal(1, { flags: [flag('checkout', true)] }));

  const ropia = fake.client({ retryBaseMs: 200, retryMaxMs: 1000 });
  await ropia.connect();
  await until(() => opened.length >= 5, 'several reconnects', 6000);
  await ropia.close();

  const gaps = opened.slice(1).map((at, i) => at - (opened[i] as number));
  for (const gap of gaps) {
    assert.ok(gap >= 110, `a reconnect came back after ${gap}ms, inside the 120ms Ropia asked for`);
  }
  assert.ok(Math.max(...gaps) - Math.min(...gaps) > 10, `every reconnect waited ${gaps[0]}ms exactly`);
});

test('drops spread over a long life do not add up to a stream that will not hold', { timeout: 5000 }, async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    fake.server.onStream = (stream, response) => {
      FakeRopia.open(response);
      if (fake.server.streams.length === 1) stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
      else stream.send('ruleset-current', '{"version":1}', 1);
    };
    const ropia = fake.client();
    await ropia.connect();
    for (let drop = 1; drop <= 5; drop++) {
      const stream = await fake.server.stream(drop);
      await until(() => ropia.status.connected, `stream ${drop} to carry`);
      // Quiet but alive for longer than it takes to count as healthy.
      mock.timers.tick(31_000);
      stream.send('heartbeat', '{"version":1}');
      stream.end();
    }
    await fake.server.stream(6);
    assert.equal(fake.server.fetches.length, 0, 'it gave up on streams that had been working');
  } finally {
    mock.timers.reset();
  }
});

test('a stream that greets and closes is not one that holds', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
    stream.send('heartbeat', '{"version":1}');
    stream.end();
  };
  fake.server.onFetch = (_, response) => response.writeHead(304).end();
  await fake.client().connect();
  await until(() => fake.server.fetches.length > 0, 'the plain fetch to be tried');
  assert.ok(fake.server.streams.length >= 3, 'it gave up on streams too early');
});
