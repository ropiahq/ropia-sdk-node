import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { afterEach, mock, test } from 'node:test';
import { connected } from './connected.ts';
import { FakeRopia, type Stream } from './fake-ropia.ts';
import { seal } from './ruleset.ts';

const fake = connected();
afterEach(() => mock.restoreAll());

const MINUTE = 60_000;
const recent = { denyUnlessCheckedWithinMs: MINUTE };
const pro = { plan: 'Pro' };
const rules = seal(1, { entitlements: [{ active: true, entitlementKey: 'exports', overrides: [], planAccess: { Free: false, Pro: true } }] });

function greet(checked?: string): (stream: Stream, response: ServerResponse) => void {
  return (stream, response) => {
    FakeRopia.open(response, checked);
    stream.send('ruleset', rules, 1);
  };
}

function pass(ms: number): void {
  const wall = Date.now() + ms;
  const steady = performance.now() + ms;
  mock.method(Date, 'now', () => wall);
  mock.method(performance, 'now', () => steady);
}

test('access is refused once Ropia has not been heard from for too long', async () => {
  fake.server.onStream = greet('env_prod_3f9a1c2b 1 0');
  const ropia = fake.client();
  assert.deepEqual(ropia.isAllowedDetail('exports', pro, recent), { value: false, reason: 'NOT_FOUND', rulesAgeMs: null });
  await ropia.connect();
  assert.equal(ropia.isAllowed('exports', pro, recent), true);
  assert.equal(ropia.isAllowed('exports', pro, { denyUnlessCheckedWithinMs: Number.NaN }), false, 'a limit that is not a number refuses');

  pass(MINUTE + 1);
  const old = ropia.isAllowedDetail('exports', pro, recent);
  assert.deepEqual([old.value, old.reason], [false, 'RULES_TOO_OLD']);
  assert.ok(old.rulesAgeMs !== null && old.rulesAgeMs > MINUTE);
  assert.equal(ropia.isAllowed('exports', pro), true, 'a caller who set no limit is answered as before');
  assert.equal(ropia.isAllowedDetail('exports', { plan: 'Free' }, recent).reason, 'PLAN_ACCESS', 'a refusal keeps its own reason');
});

test('access is refused where Ropia never said how old the rules are', async () => {
  fake.server.onStream = greet();
  const ropia = fake.client();
  await ropia.connect();
  assert.deepEqual(ropia.isAllowedDetail('exports', pro, recent), { value: false, reason: 'RULES_TOO_OLD', rulesAgeMs: null });
  assert.equal(ropia.isAllowed('exports', pro), true);
});
