import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ropia } from '../src/client.ts';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, seal } from './ruleset.ts';

const fake = connected();

test('reports what it evaluated when it closes, and nothing about who', async () => {
  const targeting = { mode: 'rules', noMatch: 'off', segmentId: null, rules: [{ id: 'rule_pro', match: 'all', name: 'Pro', conditions: [{ attribute: 'user.plan', operator: 'equals', value: 'pro' }] }] };
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(9, { flags: [{ ...(flag('checkout', true) as object), targeting }] }), 9);
  };
  const ropia = fake.client();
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
  await off.close();
  assert.equal(fake.server.batches.length, 0);
});

test('reports experiment exposures only when asked to', async () => {
  const experiment = { exposureUnit: 'user_id', variants: [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }] };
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
      { exposureUnit: 'user_id', flagKey: 'onboarding', subjectId: 'usr_1', variantId: variants[0] },
      { exposureUnit: 'user_id', flagKey: 'onboarding', subjectId: 'usr_2', variantId: variants[1] },
      { exposureUnit: 'user_id', flagKey: 'onboarding', subjectId: '42', variantId: variants[3] },
    ],
  );
  assert.equal(variants[0], variants[2]);
  assert.ok(exposures.every(e => Date.parse(e.lastExposedAt) >= Date.parse(e.firstExposedAt)));
});
