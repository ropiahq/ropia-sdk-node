import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { afterEach, mock, test } from 'node:test';
import { connected } from './connected.ts';
import { FakeRopia, type Stream } from './fake-ropia.ts';
import { seal } from './ruleset.ts';
import { until } from './wait.ts';

const fake = connected();
afterEach(() => mock.restoreAll());

const MINUTE = 60_000;
const careful = { blockUnlessCheckedWithinMs: MINUTE };
const killSwitches = [
  { killSwitchKey: 'ks_payouts', state: 'inactive' },
  { killSwitchKey: 'ks_emails', state: 'triggered' },
];
const rules = (version: number): string => seal(version, { killSwitches });

const PRODUCTION = 'env_prod_3f9a1c2b';
const STAGING = 'env_stg_00000000';
const word = (version: number, afterMs = 0, environmentKey = PRODUCTION): string => `${environmentKey} ${version} ${afterMs}`;
const beat = (version: number, checked?: string): string => JSON.stringify({ version, checked });
const json = { 'Content-Type': 'application/json' };

function greet(stream: Stream, response: ServerResponse): void {
  FakeRopia.open(response, word(1));
  stream.send('ruleset', rules(1), 1);
}

function pass(ms: number): void {
  const wall = Date.now() + ms;
  const steady = performance.now() + ms;
  mock.restoreAll();
  mock.method(Date, 'now', () => wall);
  mock.method(performance, 'now', () => steady);
}

test('tells a switch that is not triggered from one nobody knows', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  assert.deepEqual(ropia.isKilledDetail('ks_payouts'), { value: false, reason: 'NOT_FOUND', rulesAgeMs: null });
  assert.equal(ropia.status.checkedAt, null);

  await ropia.connect();
  const known = ropia.isKilledDetail('ks_payouts');
  assert.deepEqual([known.value, known.reason], [false, 'KILL_SWITCH']);
  assert.ok(known.rulesAgeMs !== null && known.rulesAgeMs < MINUTE, `rules checked just now were ${known.rulesAgeMs} ms old`);
  assert.deepEqual([ropia.isKilledDetail('ks_typo').value, ropia.isKilledDetail('ks_typo').reason], [false, 'NOT_FOUND']);
  assert.equal(new Date(ropia.status.checkedAt ?? '').toISOString(), ropia.status.checkedAt);
});

test('careful work is blocked until Ropia has said the switch is not triggered', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  assert.deepEqual(ropia.isKilledDetail('ks_payouts', careful), { value: true, reason: 'NOT_FOUND', rulesAgeMs: null });
  await ropia.connect();
  assert.equal(ropia.isKilled('ks_payouts', careful), false);
  assert.equal(ropia.isKilled('ks_typo', careful), true, 'a key that is not there is not permission');
  assert.equal(ropia.isKilled('ks_emails', careful), true);
});

test('careful work is blocked once the rules are too old, and runs again when Ropia is heard from', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  await ropia.connect();
  pass(MINUTE + 1);
  assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD');
  assert.equal(ropia.isKilled('ks_payouts', careful), true);
  assert.equal(ropia.isKilled('ks_payouts'), false, 'a caller who set no limit is answered as before');
  assert.equal(ropia.isKilledDetail('ks_emails', careful).reason, 'KILL_SWITCH', 'a triggered switch blocks at any age');

  (await fake.server.stream(1)).send('heartbeat', beat(1, word(1, MINUTE)));
  await until(() => !ropia.isKilled('ks_payouts', careful), 'a heartbeat to say the rules are the newest');
});

test('word that is old, about other rules, or not there does not make rules fresh', async () => {
  let opened = 0;
  fake.server.onStream = (stream, response) => (++opened === 1 ? greet(stream, response) : FakeRopia.open(response));
  const ropia = fake.client();
  await ropia.connect();
  pass(MINUTE + 1000);
  const stream = await fake.server.stream(1);
  for (const checked of [word(1, 10), undefined, 'soon', word(0, MINUTE), word(2, MINUTE), word(1, MINUTE, STAGING)]) {
    stream.send('heartbeat', beat(1, checked));
  }
  // Two naming a newer version reopen the stream, so then all have been read.
  for (let twice = 0; twice < 2; twice++) stream.send('heartbeat', beat(2));
  await fake.server.stream(2);
  assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD');
});

test('rules are as old as the request for them, however slow the answer', async () => {
  const slowly = (answer: () => void): void => void setTimeout(answer, 60);
  const opened = (updates: 'stream' | 'poll'): ReturnType<typeof fake.client> => fake.client({ updates });
  fake.server.onStream = (stream, response) => slowly(() => greet(stream, response));
  fake.server.onDelivery = (_, response) => slowly(() => response.writeHead(200, { ...json, 'X-Ropia-Checked': word(1) })
    .end(JSON.stringify({ version: 1, documentUrl: `${fake.baseUrl}/cdn/1.json` })));
  fake.server.published.set('1.json', rules(1));
  fake.server.onFetch = (_, response) => slowly(() => response.writeHead(200, { ...json, 'X-Ropia-Checked': word(1) }).end(rules(1)));
  const ages: Record<string, number | null> = {};
  for (const updates of ['stream', 'poll'] as const) {
    const ropia = opened(updates);
    await ropia.connect();
    ages[updates] = ropia.isKilledDetail('ks_payouts').rulesAgeMs;
  }
  fake.server.onDelivery = (_, response) => response.writeHead(404).end();
  const fetched = opened('poll');
  await fetched.connect();
  ages['fetch'] = fetched.isKilledDetail('ks_payouts').rulesAgeMs;
  for (const [how, age] of Object.entries(ages)) assert.ok(age !== null && age >= 58, `${how}: ${age}`);
});

test('word from the future, by a server whose clock runs fast, means now', async () => {
  for (const clock of [Date, performance]) {
    fake.server.onStream = (stream, response) => {
      FakeRopia.open(response, word(1, 10 * MINUTE));
      stream.send('ruleset', rules(1), 1);
    };
    const ropia = fake.client();
    await ropia.connect();
    assert.equal(ropia.isKilled('ks_payouts', careful), false);
    const later = clock.now() + MINUTE + 1000;
    mock.method(clock, 'now', () => later);
    assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD');
    mock.restoreAll();
    await ropia.close();
  }
});

test('a machine that slept opens the stream again rather than guess when a heartbeat was sent', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  await ropia.connect();
  const awake = Date.now() + 10 * MINUTE;
  mock.method(Date, 'now', () => awake);
  assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD');
  (await fake.server.stream(1)).send('heartbeat', beat(1, word(1, 10)));
  await fake.server.stream(2);
  await until(() => !ropia.isKilled('ks_payouts', careful), 'the new stream to say the rules are the newest');
});

test('setting the clock back does not make old rules new', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  await ropia.connect();
  const steady = performance.now() + 2 * MINUTE;
  const wall = Date.now() - 60 * MINUTE;
  mock.method(performance, 'now', () => steady);
  mock.method(Date, 'now', () => wall);
  assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD');
});

test('a limit that is not a number blocks', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  await ropia.connect();
  for (const limit of [Number.NaN, -1, null, 'soon']) {
    assert.equal(ropia.isKilled('ks_payouts', { blockUnlessCheckedWithinMs: limit as number }), true, String(limit));
  }
  assert.equal(ropia.isKilled('ks_payouts', {}), false);
});

test('a refused credential stops counting as word from Ropia', async () => {
  let refuse = false;
  fake.server.onStream = (stream, response) => (refuse ? FakeRopia.refuse(response, 403, 'CREDENTIAL_REVOKED') : greet(stream, response));
  const ropia = fake.client();
  await ropia.connect();
  refuse = true;
  (await fake.server.stream(1)).end();
  await until(() => ropia.status.gaveUp, 'the SDK to give up');
  pass(MINUTE + 1);
  assert.equal(ropia.isKilled('ks_payouts', careful), true);
  assert.equal(ropia.isKilled('ks_payouts'), false);
});

test('rules are as old as the last word from Ropia, however a relay passes them on', async () => {
  for (const said of [word(1, -10 * MINUTE), undefined]) {
    fake.server.onStream = (stream, response) => {
      FakeRopia.open(response, said);
      stream.send('ruleset', rules(1), 1);
      stream.send('heartbeat', beat(1, said));
    };
    const ropia = fake.client();
    assert.equal(await ropia.connect(), true, 'its rules are still used');
    assert.equal(ropia.isKilled('ks_emails'), true);
    assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD');
    const age = ropia.isKilledDetail('ks_payouts').rulesAgeMs;
    assert.ok(said === undefined ? age === null : age !== null && age >= 10 * MINUTE, String(age));
    assert.equal(ropia.status.checkedAt === null, said === undefined);
  }
});

test('polling goes by what Ropia says is newest, not by what is published', async () => {
  let version = 1;
  const triggered = seal(2, { killSwitches: [{ killSwitchKey: 'ks_payouts', state: 'triggered' }] });
  fake.server.published.set('1.json', rules(1));
  fake.server.onDelivery = (_, response) => response.writeHead(200, { ...json, 'X-Ropia-Checked': word(version) })
    .end(JSON.stringify({ version, documentUrl: `${fake.baseUrl}/cdn/${version}.json` }));
  fake.server.onFetch = (_, response) => response.writeHead(503).end();
  const ropia = fake.client({ updates: 'poll', pollIntervalMs: 5 });
  await ropia.connect();
  assert.equal(ropia.isKilled('ks_payouts', careful), false);

  version = 2;
  const before = fake.server.fetches.length;
  await until(() => fake.server.fetches.length > before + 1, 'polls that cannot reach version 2');
  pass(MINUTE + 1);
  assert.equal(ropia.isKilledDetail('ks_payouts', careful).reason, 'RULES_TOO_OLD', 'nothing said version 1 is the newest since');
  fake.server.onFetch = (_, response) => response.writeHead(200, json).end(triggered);
  await until(() => ropia.isKilled('ks_payouts'), 'version 2 from Ropia itself');
});

test('an unchanged answer says the rules are the newest', async () => {
  fake.server.onFetch = (request, response) => {
    if (request.headers['if-none-match'] === '"1"') response.writeHead(304, { 'X-Ropia-Checked': word(1) }).end();
    else response.writeHead(200, { ...json, 'X-Ropia-Checked': word(1) }).end(rules(1));
  };
  const ropia = fake.client({ updates: 'poll', pollIntervalMs: 5 });
  await ropia.connect();
  const first = ropia.status.checkedAt;
  assert.notEqual(first, null);
  await until(() => ropia.status.checkedAt !== first, 'an unchanged answer to count');
});

const elsewhere = seal(1, { environmentKey: STAGING, killSwitches: [{ killSwitchKey: 'ks_payouts', state: 'triggered' }] });

test('a polling credential moved to another environment takes that one\'s rules', async () => {
  for (const published of [true, false]) {
    let moved = false;
    fake.server.published.set('here.json', rules(1));
    fake.server.published.set('there.json', elsewhere);
    const said = (): string => word(1, 0, moved ? STAGING : PRODUCTION);
    fake.server.onDelivery = (_, response) => (published
      ? response.writeHead(200, { ...json, 'X-Ropia-Checked': said() })
        .end(JSON.stringify({ version: 1, documentUrl: `${fake.baseUrl}/cdn/${moved ? 'there' : 'here'}.json` }))
      : response.writeHead(404).end());
    fake.server.onFetch = (request, response) => {
      if (request.headers['if-none-match'] === '"1"') response.writeHead(304, { 'X-Ropia-Checked': said() }).end();
      else response.writeHead(200, { ...json, 'X-Ropia-Checked': said() }).end(moved ? elsewhere : rules(1));
    };
    const ropia = fake.client({ updates: 'poll', pollIntervalMs: 5 });
    await ropia.connect();
    assert.equal(ropia.isKilled('ks_payouts', careful), false);
    moved = true;
    await until(() => ropia.isKilled('ks_payouts'), `the other environment's rules, ${published ? 'published' : 'from Ropia'}`);
    await ropia.close();
  }
});

test('a stream reopened in another environment starts from its rules', async () => {
  let moved = false;
  fake.server.onStream = (stream, response) => {
    if (!moved) return greet(stream, response);
    FakeRopia.open(response, word(1, 0, STAGING));
    if (stream.request.headers['last-event-id'] === '1') stream.send('ruleset-current', '{"version":1}');
    else stream.send('ruleset', elsewhere, 1);
  };
  const ropia = fake.client();
  await ropia.connect();
  moved = true;
  (await fake.server.stream(1)).end();
  await until(() => ropia.isKilled('ks_payouts'), 'the other environment\'s rules');
  assert.equal((await fake.server.stream(3)).request.headers['last-event-id'], undefined);
});

test('connect says true once rules arrive after a first false', async () => {
  let answering = false;
  fake.server.onStream = (stream, response) => (answering ? greet(stream, response) : void response.writeHead(503).end());
  const ropia = fake.client({ connectTimeoutMs: 20 });
  assert.equal(await ropia.connect(), false);
  assert.equal(await ropia.connect(), false, 'nothing has arrived yet');
  answering = true;
  await until(() => ropia.status.version === 1, 'rules after the outage');
  assert.equal(await ropia.connect(), true);
});

test('a page is told how old the rules behind its answers are', async () => {
  fake.server.onStream = greet;
  const ropia = fake.client();
  await ropia.connect();
  const checked = ropia.status.checkedAt;
  pass(10 * MINUTE);
  const answers = ropia.answersForDevice();
  assert.equal(answers.rulesCheckedAt, checked);
  assert.ok((answers.rulesAgeMs ?? 0) >= 10 * MINUTE, String(answers.rulesAgeMs));
});
