import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ropia } from '../src/client.ts';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, onDevices, seal } from './ruleset.ts';
import { until } from './wait.ts';

const fake = connected();

test('reports what it evaluated when it closes, and nothing about who', async () => {
  const targeting = { mode: 'rules', noMatch: 'off', segmentId: null, rules: [{ id: 'rule_pro', match: 'all', name: 'Pro', conditions: [{ attribute: 'user.plan', operator: 'equals', value: 'pro' }] }] };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(9, { flags: [{ ...(flag('checkout', true) as object), targeting }] }), 9);
  };
  const ropia = fake.client({ reportAttributeNames: true });
  await ropia.connect();
  for (let i = 0; i < 3; i++) ropia.isOn('checkout', { userId: 'usr_secret', user: { plan: 'pro' }, beta: true });
  ropia.isOn('checkout', { userId: 'usr_other', user: { plan: 'free' }, seats: 4 });
  ropia.isOnDetail('missing', undefined, true);
  await ropia.close();

  assert.equal(fake.server.batches.length, 1);
  const sent = fake.server.batches[0];
  assert.ok(sent, 'closing should have sent a batch');
  const { request, batch } = sent;
  assert.equal(request.headers['x-ropia-runtime-id'], 'host-1');
  assert.equal(request.headers.authorization, 'Basic ' + Buffer.from('rp_client_test:rp_secret_test').toString('base64'));
  assert.match(batch.batchId, /^[0-9a-hjkmnp-tv-z]{26}$/);
  assert.equal(batch.rulesetVersion, 9);
  assert.ok(Date.parse(batch.windowEnd) > Date.parse(batch.windowStart));
  const outcomes = batch.evaluations.map(e => [e.flagKey, e.value, e.reason, e.ruleId, e.variantId, e.count]);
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
  assert.deepEqual(batch.attributes.sort((a, b) => a.key.localeCompare(b.key)), [
    { key: 'beta', seenCount: 3, type: 'boolean' },
    { key: 'seats', seenCount: 1, type: 'number' },
    { key: 'user.plan', seenCount: 4, type: 'string' },
    { key: 'userId', seenCount: 4, type: 'string' },
  ]);
  assert.ok(!JSON.stringify(batch).includes('usr_'), 'a context value was reported');
  assert.deepEqual(Object.keys(batch).sort(), ['attributes', 'batchId', 'contextCount', 'evaluations', 'rulesetVersion', 'windowEnd', 'windowStart']);
});

test('sends a refused batch again under the same id', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const ropia = fake.client();
  await ropia.connect();
  ropia.isOn('checkout');
  fake.server.telemetryStatus = 503;
  await ropia.flush();
  ropia.isOn('checkout');
  fake.server.telemetryStatus = 202;
  await ropia.close();
  assert.equal(fake.server.batches.length, 3);
  const ids = fake.server.batches.map(received => received.batch.batchId);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test('reports nothing when telemetry is off or nothing was evaluated', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', true)] }), 1);
  };
  const quiet = fake.client();
  await quiet.connect();
  await quiet.close();
  const off = fake.client({ reportUsage: false });
  await off.connect();
  off.isOn('checkout');
  off.answersForDevice({ userId: 'usr_1' });
  await off.close();
  assert.equal(fake.server.batches.length, 0);
});

// A page built on the customer's own server is counted by the SDK that built
// it. Without this, a site that only renders pages here looks unused.
test('the flags a page was built with are counted, without saying who saw which version', async () => {
  const experiment = {
    exposureUnit: 'user_id', runId: 'xrun_7',
    variants: [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }],
  };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(4, {
      flags: [onDevices('checkout'), { ...(onDevices('onboarding') as object), experiment }, flag('admin-tools', true)],
    }), 4);
  };
  const ropia = fake.client({ recordExperimentAssignments: true });
  await ropia.connect();
  ropia.answersForDevice({ userId: 'usr_1' });
  ropia.answersForDevice({ userId: 'usr_2' });
  await ropia.close();

  const sent = fake.server.batches[0];
  assert.ok(sent, 'a page built on this server should have been counted');
  assert.equal(fake.server.batches.length, 1);
  assert.equal(sent.batch.rulesetVersion, 4, 'counted against the rules the page was built from');
  const counted = new Map<string, number>();
  for (const outcome of sent.batch.evaluations) {
    counted.set(outcome.flagKey, (counted.get(outcome.flagKey) ?? 0) + outcome.count);
  }
  assert.deepEqual([...counted].sort(), [['checkout', 2], ['onboarding', 2]], 'a key no device may see is not counted as one it saw');
  // A set of answers covers every key the page may use, including ones it
  // never shows, so a record here would count people who were shown nothing.
  assert.equal(sent.batch.exposures, undefined);
  assert.ok(!JSON.stringify(sent.batch).includes('usr_'), 'a context value was reported');
});

test('reports experiment exposures only when asked to', async () => {
  const experiment = { exposureUnit: 'user_id', runId: 'xrun_2', variants: [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }] };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [{ ...(flag('onboarding', true) as object), experiment }, flag('plain', true)] }), 1);
  };
  const evaluate = (ropia: Ropia): (string | undefined)[] => {
    const variants = ['usr_1', 'usr_2', 'usr_1', 42].map(userId => ropia.isOnDetail('onboarding', { userId }).variantId);
    ropia.isOn('onboarding', {});
    ropia.isOn('plain', { userId: 'usr_3' });
    return variants;
  };

  const silent = fake.client();
  await silent.connect();
  evaluate(silent);
  await silent.close();
  const quiet = fake.server.batches[0];
  assert.ok(quiet, 'the silent client should still report counts');
  assert.equal(quiet.batch.exposures, undefined);
  assert.ok(!JSON.stringify(quiet.batch).includes('usr_'));

  const reporting = fake.client({ recordExperimentAssignments: true });
  await reporting.connect();
  const variants = evaluate(reporting);
  await reporting.close();
  const reported = fake.server.batches[1];
  assert.ok(reported?.batch.exposures, 'the reporting client should have sent exposures');
  const exposures = reported.batch.exposures;
  assert.deepEqual(
    exposures.map(({ firstExposedAt, lastExposedAt, ...rest }) => rest),
    [
      { exposureUnit: 'user_id', runId: 'xrun_2', flagKey: 'onboarding', subjectId: 'usr_1', variantId: variants[0] },
      { exposureUnit: 'user_id', runId: 'xrun_2', flagKey: 'onboarding', subjectId: 'usr_2', variantId: variants[1] },
      { exposureUnit: 'user_id', runId: 'xrun_2', flagKey: 'onboarding', subjectId: '42', variantId: variants[3] },
    ],
  );
  assert.equal(variants[0], variants[2]);
  assert.ok(exposures.every(e => Date.parse(e.lastExposedAt) >= Date.parse(e.firstExposedAt)));
});

test('gathers no attribute name at all unless the application asked for one', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(4, { flags: [flag('checkout', true)] }), 4);
  };
  const ropia = fake.client();
  await ropia.connect();
  // One request checking fifty flags carries one context fifty times, so a
  // key is as often seen as anything in that context can be. How often a name
  // turns up says nothing about whether it is a person.
  const context = { country: 'DE', members: { 'alice@example.com': true } };
  Object.defineProperty(context, 'ownerEmail', { value: 'alice@example.com', enumerable: false });
  for (let i = 0; i < 50; i++) ropia.isOn('checkout', context);
  await ropia.close();

  const sent = fake.server.batches[0];
  assert.ok(sent, 'closing should have sent a batch');
  assert.deepEqual(sent.batch.attributes, [], 'a name was gathered without being asked for');
  assert.equal(sent.batch.contextCount, 50, 'the evaluations are still counted');
  assert.ok(!JSON.stringify(sent.batch).includes('@example.com'), 'an end user reached Ropia through an attribute name');
});

test('gathers the names the application asked for, and never one it hid', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(4, { flags: [flag('checkout', true)] }), 4);
  };
  const ropia = fake.client({ reportAttributeNames: true });
  await ropia.connect();
  const context = { country: 'DE' };
  // Not enumerable: the application put it out of reach of an ordinary walk,
  // and discovery must not reach past that.
  Object.defineProperty(context, 'ownerEmail', { value: 'alice@example.com', enumerable: false });
  // Nor past the prototype chain.
  const inherited = Object.create({ inheritedKey: 'x' }) as Record<string, unknown>;
  inherited['plan'] = 'pro';
  for (let i = 0; i < 3; i++) {
    ropia.isOn('checkout', context);
    ropia.isOn('checkout', inherited);
  }
  await ropia.close();

  const sent = fake.server.batches[0];
  assert.ok(sent, 'closing should have sent a batch');
  const names = sent.batch.attributes.map(a => a.key).sort();
  assert.deepEqual(names, ['country', 'plan'], 'discovery reached past what the context exposes');
});

test('answers rather than throwing when the context itself throws', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(5, {
      flags: [flag('checkout', true)],
      // An override makes reading the context part of deciding a config.
      configs: [{ configKey: 'limit', overrides: [{ targetId: 'acme', value: 50 }], type: 'number', value: 25 }],
      entitlements: [{ entitlementKey: 'sso', active: true, overrides: [{ targetId: 'acme', value: true }], planAccess: { pro: true } }],
    }), 5);
  };
  const ropia = fake.client();
  await ropia.connect();
  // An application's own object, which may do anything when it is read. The
  // evaluation is not the caller's request, and must not take it down.
  const hostile = {
    get userId(): string { throw new Error('boom'); },
    get targetId(): string { throw new Error('boom'); },
  };

  // The guarantee is that an answer comes back at all. A flag that cannot be
  // decided answers its own configured fallback, which is what a ruleset this
  // SDK could not read already does.
  assert.equal(typeof ropia.isOn('checkout', hostile, false), 'boolean');
  assert.equal(ropia.isOnDetail('checkout', hostile, false).reason, 'ERROR');
  assert.equal(ropia.isOn('nothing-here', hostile, true), true);
  // A config and an entitlement have no fallback of their own, so they answer
  // what the caller said to answer while unknown.
  assert.equal(ropia.config('limit', 25, hostile), 25);
  assert.equal(ropia.configDetail('limit', 25, hostile).reason, 'ERROR');
  assert.equal(ropia.isAllowed('sso', hostile), false);
  assert.equal(ropia.isAllowedDetail('sso', hostile).value, false);
  await ropia.close();
});

test('closing captures what was evaluated during a report already in flight, within its deadline', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(7, { flags: [flag('checkout', true)] }), 7);
  };
  let held: (() => void) | undefined;
  fake.server.onTelemetry = response => {
    // The first report is held open; later ones are answered at once.
    if (held === undefined) held = () => response.writeHead(202).end();
    else response.writeHead(202).end();
  };
  const ropia = fake.client();
  await ropia.connect();
  ropia.isOn('checkout');
  void ropia.flush();
  await until(() => held !== undefined, 'the first report to be in flight');

  // Evaluated after that report captured its batch, so it belongs to the next.
  ropia.isOn('checkout');
  const started = performance.now();
  const closing = ropia.close();
  setTimeout(() => held?.(), 50);
  await closing;
  const took = performance.now() - started;

  assert.ok(took < 2_500, `close waited ${took.toFixed(0)}ms, past its own deadline`);
  const counted = fake.server.batches.reduce(
    (sum, b) => sum + b.batch.evaluations.reduce((n, e) => n + e.count, 0), 0);
  assert.equal(counted, 2, 'an evaluation made before close was never reported');
});

test('a stalled report does not grow the work waiting behind it', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(8, { flags: [flag('checkout', true)] }), 8);
  };
  const held: (() => void)[] = [];
  fake.server.onTelemetry = response => held.push(() => response.writeHead(202).end());
  const ropia = fake.client();
  await ropia.connect();
  ropia.isOn('checkout');
  void ropia.flush();
  await until(() => held.length > 0, 'a report in flight');

  // A full window asks for a report on every check. One turn may wait behind
  // the one running; a turn per evaluation is how this grew without bound.
  for (let i = 0; i < 20_000; i++) ropia.isOn('checkout');
  assert.equal(held.length, 1, 'a stalled report did not stop more being started');

  held.forEach(answer => answer());
  await ropia.close();
});

test('closing twice waits for the same shutdown', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(9, { flags: [flag('checkout', true)] }), 9);
  };
  let answer: (() => void) | undefined;
  fake.server.onTelemetry = response => { answer = () => response.writeHead(202).end(); };
  const ropia = fake.client();
  await ropia.connect();
  ropia.isOn('checkout');

  const first = ropia.close();
  const second = ropia.close();
  let secondDone = false;
  void second.then(() => (secondDone = true));
  await until(() => answer !== undefined, 'the final report');
  await new Promise(resolve => setTimeout(resolve, 20));
  // Telling a second caller it is closed while the first is still draining is
  // the bug: both wait for the same work.
  assert.equal(secondDone, false, 'a second close resolved before the shutdown finished');
  answer?.();
  await Promise.all([first, second]);
  assert.equal(secondDone, true);
});

test('an exposure says which run of the experiment it happened in', async () => {
  const experiment = {
    exposureUnit: 'user_id', runId: 'xrun_7',
    variants: [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }],
  };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [{ ...(flag('onboarding', true) as object), experiment }] }), 1);
  };
  const ropia = fake.client({ recordExperimentAssignments: true });
  await ropia.connect();
  ropia.isOnDetail('onboarding', { userId: 'usr_1' });
  await ropia.close();

  const sent = fake.server.batches[0];
  assert.ok(sent, 'closing should have sent a batch');
  // Without this, a report held back for a day is counted against whichever
  // experiment is running on that flag by the time it arrives.
  assert.deepEqual(sent.batch.exposures?.map(e => e.runId), ['xrun_7']);
});

test('counts are reported against the ruleset that produced them', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', false)] }), 1);
  };
  const ropia = fake.client();
  await ropia.connect();
  assert.equal(ropia.isOn('checkout'), false);

  const stream = await fake.server.stream(1);
  stream.send('ruleset', seal(2, { flags: [flag('checkout', true)] }), 2);
  // Waited on the version, not on an answer: asking the flag is itself an
  // evaluation, and would be counted by whichever window is open.
  await until(() => ropia.status.version === 2, 'version 2');
  assert.equal(ropia.isOn('checkout'), true);

  await ropia.close();

  // One window per version, each saying which rules produced it. Both
  // observations in one batch would file an answer against rules that could
  // not have produced it.
  const filed = fake.server.batches.map(({ batch }) => [
    batch.rulesetVersion,
    batch.evaluations.map(e => `${e.flagKey}=${e.value}`).join(','),
  ]);
  assert.deepEqual(filed, [[1, 'checkout=false'], [2, 'checkout=true']]);
});

test('a window that closed on a change is reported even while an older send is stalled', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', false)] }), 1);
  };
  let release: (() => void) | undefined;
  fake.server.onTelemetry = response => {
    // Hold the first report open; later ones go through.
    if (release === undefined) release = () => response.writeHead(202).end();
    else response.writeHead(202).end();
  };
  const ropia = fake.client();
  await ropia.connect();
  ropia.isOn('checkout');
  void ropia.flush();
  await until(() => release !== undefined, 'the first report to be in flight');

  const stream = await fake.server.stream(1);
  stream.send('ruleset', seal(2, { flags: [flag('checkout', true)] }), 2);
  await until(() => ropia.status.version === 2, 'version 2');
  ropia.isOn('checkout');
  release?.();
  await ropia.close();

  const versions = fake.server.batches.map(({ batch }) => batch.rulesetVersion);
  assert.deepEqual(versions, [1, 2], 'the stalled send must not merge the two windows');
});

test('an assignment Ropia could not attribute to a run is not reported at all', async () => {
  // A ruleset from before runs were named. The variant is still assigned and
  // still answered; only the record is withheld, because Ropia could file it
  // against whichever experiment is live when it lands rather than the one it
  // happened in.
  const experiment = {
    exposureUnit: 'user_id',
    variants: [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }],
  };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [{ ...(flag('onboarding', true) as object), experiment }] }), 1);
  };
  const ropia = fake.client({ recordExperimentAssignments: true });
  await ropia.connect();
  const decided = ropia.isOnDetail('onboarding', { userId: 'usr_1' });
  await ropia.close();

  assert.equal(decided.reason, 'EXPERIMENT', 'the experiment should still run');
  assert.ok(decided.variantId !== undefined, 'and the user should still get a variant');
  const sent = fake.server.batches[0];
  assert.ok(sent, 'closing should have sent a batch');
  assert.equal(sent.batch.exposures, undefined, 'an assignment with no run named must not be reported');
  assert.ok(!JSON.stringify(sent.batch).includes('usr_1'), 'and the user id must not travel with it');
});

test('a report that completes removes itself, not whatever is first by then', async () => {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(1, { flags: [flag('checkout', false)] }), 1);
  };
  let release: (() => void) | undefined;
  fake.server.onTelemetry = response => {
    if (release === undefined) release = () => response.writeHead(202).end();
    else response.writeHead(202).end();
  };
  const ropia = fake.client();
  await ropia.connect();

  // Version 1's report is sent and held open.
  ropia.isOn('checkout');
  void ropia.flush();
  await until(() => release !== undefined, 'the first report to be in flight');

  // Versions 2 to 12 are counted while it waits. Each change closes a window,
  // and the retention limit drops the oldest held, which is version 1.s,
  // the one still being sent.
  const stream = await fake.server.stream(1);
  for (let version = 2; version <= 12; version++) {
    stream.send('ruleset', seal(version, { flags: [flag('checkout', version % 2 === 0)] }), version);
    await until(() => ropia.status.version === version, `version ${version}`);
    ropia.isOn('checkout');
  }

  release?.();
  await ropia.close();

  const attempted = fake.server.batches.map(({ batch }) => batch.rulesetVersion);
  // Whatever the retention policy dropped, finishing one request must not
  // take a second batch down with it.
  const held = attempted.filter(version => version !== null) as number[];
  const missing = [];
  for (let version = Math.min(...held); version <= 12; version++) {
    if (!attempted.includes(version)) missing.push(version);
  }
  assert.deepEqual(missing, [], `every retained batch should have been attempted; ${missing.join(', ')} never was`);
});
