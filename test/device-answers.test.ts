import assert from 'node:assert/strict';
import { test } from 'node:test';

import { REFRESH_AFTER_SECONDS, deviceAnswers } from '../src/device-answers.ts';
import type { RulesetDocument } from '../src/document.ts';
import { Evaluator } from '../src/evaluate.ts';
import type { Context } from '../src/types.ts';
import { document, flag, onDevices } from './ruleset.ts';

const NOW = new Date('2026-12-01T09:00:00Z');

function answers(content: Partial<RulesetDocument>, context?: Context, entitlements?: boolean) {
  const doc = document(content);
  return deviceAnswers(new Evaluator(doc), doc.version, context, { entitlements, now: NOW });
}

/** Hands back an answer that is there, so a missing one fails by name. */
function present<T>(value: T | null | undefined, name: string): T {
  assert.ok(value !== null && value !== undefined, `${name} should have been given to the device`);
  return value;
}

const everything = {
  flags: [onDevices('checkout'), flag('admin-tools', true)],
  configs: [
    { availableOnDevices: true, configKey: 'theme', overrides: [], type: 'String', value: 'dark' },
    { availableOnDevices: false, configKey: 'database-url', overrides: [], type: 'String', value: 'postgres://hidden' },
  ],
  entitlements: [
    { active: true, availableOnDevices: true, entitlementKey: 'pro_reports', overrides: [], planAccess: { Free: false, Pro: true } },
    { active: true, availableOnDevices: false, entitlementKey: 'sso', overrides: [], planAccess: { Enterprise: true } },
  ],
  killSwitches: [
    { availableOnDevices: true, killSwitchKey: 'ks_payments', state: 'triggered' },
    { availableOnDevices: false, killSwitchKey: 'ks_search', state: 'ready' },
  ],
} as Partial<RulesetDocument>;

test('only what was opened to devices is given to one', () => {
  const given = answers(everything, { plan: 'Pro' });
  assert.deepEqual(Object.keys(given.flags), ['checkout']);
  assert.deepEqual(Object.keys(given.configs), ['theme']);
  assert.deepEqual(Object.keys(given.killSwitches), ['ks_payments']);
  assert.deepEqual(Object.keys(present(given.entitlements, 'entitlements')), ['pro_reports']);
});

test('a switch that is off keeps the value out of the page altogether', () => {
  const text = JSON.stringify(answers(everything, { plan: 'Pro' }));
  for (const secret of ['admin-tools', 'database-url', 'postgres://hidden', 'sso', 'ks_search']) {
    assert.ok(!text.includes(secret), `${secret} reached the page`);
  }
});

// A document that says anything but true about a key says nothing this may
// act on, and what leaves the server is the wrong place to guess.
test('only a literal true opens a key to devices', () => {
  const text = JSON.stringify(answers({
    configs: [{ availableOnDevices: 'false', configKey: 'database-url', overrides: [], type: 'String', value: 'postgres://hidden' }],
    killSwitches: [{ availableOnDevices: 1, killSwitchKey: 'ks_search', state: 'ready' }],
  } as unknown as Partial<RulesetDocument>));
  assert.ok(!text.includes('postgres://hidden'), 'a config marked with a string reached the page');
  assert.ok(!text.includes('ks_search'), 'a kill switch marked with a number reached the page');
});

test('nothing about how an answer was reached goes further than its reason', () => {
  const text = JSON.stringify(answers({
    ...everything,
    segments: [{ id: 'seg_1', referencedSegmentIds: [], rules: [] }],
    targets: [{ plan: 'Pro', targetId: 'tgt_1' }],
  } as Partial<RulesetDocument>, { plan: 'Pro' }));
  for (const inside of ['planAccess', 'segments', 'targets', 'salt', 'prerequisite', 'targeting', 'rollout']) {
    assert.ok(!text.includes(inside), `${inside} reached the page`);
  }
});

test('an answer carries the reason, and the rule or variant where there is one', () => {
  const given = answers({ flags: [onDevices('checkout')] } as Partial<RulesetDocument>);
  assert.deepEqual(given.flags['checkout'], { reason: 'ELIGIBLE', ruleId: null, value: true, variantId: null });
});

test('a flag the environment has off says so rather than being left out', () => {
  const given = answers({ flags: [onDevices('checkout', false)] } as Partial<RulesetDocument>);
  const checkout = present(given.flags['checkout'], 'checkout');
  assert.equal(checkout.value, false);
  assert.equal(checkout.reason, 'ENVIRONMENT_OFF');
});

test('entitlements are decided for the context, like any other check', () => {
  const pro = (context: Context) => present(present(answers(everything, context).entitlements, 'entitlements')['pro_reports'], 'pro_reports');
  assert.equal(pro({ plan: 'Pro' }).value, true);
  assert.equal(pro({ plan: 'Free' }).value, false);
  assert.equal(pro({}).reason, 'PLAN_UNKNOWN');
});

// A page told nothing is better than a page told an empty object, which is
// indistinguishable from "you have none".
test('entitlements turned off are absent, not empty', () => {
  const given = answers(everything, { plan: 'Pro' }, false);
  assert.equal(given.entitlements, null);
  assert.equal(JSON.stringify(given).includes('"entitlements":null'), true);
});

test('your own server knows who the user is, so entitlements are given by default', () => {
  const doc = document(everything);
  const given = deviceAnswers(new Evaluator(doc), doc.version, { plan: 'Pro' }, { now: NOW });
  assert.equal(present(present(given.entitlements, 'entitlements')['pro_reports'], 'pro_reports').value, true);
});

test('a kill switch says whether the guarded path is blocked, and nothing else', () => {
  const given = answers(everything);
  assert.equal(given.killSwitches['ks_payments'], true);
  assert.equal(typeof given.killSwitches['ks_payments'], 'boolean');
});

test('maintenance mode reaches a device with what to tell callers', () => {
  const given = answers({
    ...everything,
    maintenanceMode: {
      autoDisableAt: null,
      config: { httpResponse: '503 Service Unavailable', maintenanceMessage: 'We are back at 10am.', retryAfterSeconds: 600 },
      status: 'active',
    },
  } as Partial<RulesetDocument>);
  assert.deepEqual(given.maintenance, {
    httpResponse: '503 Service Unavailable',
    message: 'We are back at 10am.',
    refuseRequests: true,
    retryAfterSeconds: 600,
  });
});

test('a maintenance timer that has passed is not maintenance', () => {
  const given = answers({
    maintenanceMode: {
      autoDisableAt: '2026-12-01T08:00:00Z',
      config: { httpResponse: '503', maintenanceMessage: 'x', retryAfterSeconds: 60 },
      status: 'active',
    },
  } as Partial<RulesetDocument>);
  assert.equal(given.maintenance.refuseRequests, false);
  assert.equal(given.maintenance.message, '', 'nothing of the message leaks once it is over');
});

// One page changing what it was handed must not change what the next page,
// or another client in this process, is told.
test('changing one set of answers leaves the next set alone', () => {
  const doc = document(everything);
  const evaluator = new Evaluator(doc);
  const first = deviceAnswers(evaluator, doc.version, undefined, { now: NOW });
  first.maintenance.refuseRequests = true;
  first.maintenance.message = 'changed by the caller';
  const next = deviceAnswers(evaluator, doc.version, undefined, { now: NOW });
  assert.equal(next.maintenance.refuseRequests, false);
  assert.equal(next.maintenance.message, '');
  assert.equal(deviceAnswers(new Evaluator(document(everything)), 7, undefined, { now: NOW }).maintenance.refuseRequests, false);
});

// A context may throw when it is read. Each answer that needed the fact says
// ERROR, as isOn and isAllowed do, and the page is still built.
test('a fact that throws when it is read costs that answer, not the page', () => {
  const throwing = {
    get targetId(): string { throw new Error('this user is not loaded'); },
    plan: 'Pro',
  } as unknown as Context;
  const given = answers({
    ...everything,
    configs: [{ availableOnDevices: true, configKey: 'theme', overrides: [{ targetId: 'tgt_1', value: 'light' }], type: 'String', value: 'dark' }],
  } as unknown as Partial<RulesetDocument>, throwing);
  assert.deepEqual(given.configs['theme'], { reason: 'ERROR', value: null });
  assert.deepEqual(present(present(given.entitlements, 'entitlements')['pro_reports'], 'pro_reports'),
    { reason: 'ERROR', ruleId: null, value: false, variantId: null });
  assert.equal(present(given.flags['checkout'], 'checkout').reason, 'ERROR');
  assert.equal(given.killSwitches['ks_payments'], true, 'an answer that never read the fact is untouched');
  assert.equal(given.version, 7, 'the page still got its answers');
});

test('the answers say which environment, which version and when', () => {
  const given = answers(everything);
  assert.equal(given.environment, 'env_prod_3f9a1c2b');
  assert.equal(given.version, 7);
  assert.equal(given.generatedAt, '2026-12-01T09:00:00Z');
  assert.equal(given.refreshAfterSeconds, REFRESH_AFTER_SECONDS);
});

// Ropia reads RFC 3339 to the second. Date#toISOString writes milliseconds.
test('when they were made is written the way Ropia writes it', () => {
  const doc = document({});
  const given = deviceAnswers(new Evaluator(doc), 1, undefined, { now: new Date('2026-12-01T09:00:00.123Z') });
  assert.equal(given.generatedAt, '2026-12-01T09:00:00Z');
  assert.match(given.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test('no context at all still answers, with what can be decided without one', () => {
  const given = answers(everything);
  assert.equal(present(given.flags['checkout'], 'checkout').value, true);
  assert.equal(present(present(given.entitlements, 'entitlements')['pro_reports'], 'pro_reports').reason, 'PLAN_UNKNOWN');
});
