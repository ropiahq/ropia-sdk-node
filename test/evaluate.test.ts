import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDocument } from '../src/document.ts';
import { Evaluator } from '../src/evaluate.ts';
import { flag, seal } from './ruleset.ts';

// Where JavaScript and the Go reference would differ if this SDK leaned on
// the language's defaults. The conformance suite does not reach these.

/**
 * Builds an evaluator holding one flag, decided by one condition.
 *
 * @param attribute - The attribute the condition reads.
 * @param operator - The comparison it makes.
 * @param value - What it compares against.
 * @returns The evaluator, with the flag keyed `f`.
 */
function rules(attribute: string, operator: string, value: string): Evaluator {
  const targeting = { mode: 'rules', noMatch: 'off', segmentId: null, rules: [{ id: 'r1', match: 'all', name: '', conditions: [{ attribute, operator, value }] }] };
  return new Evaluator(parseDocument(seal(1, { flags: [{ ...(flag('f', true) as object), targeting }] })));
}

test('small numbers are written in plain decimal', () => {
  assert.equal(rules('n', 'equals', '0.0000001').flag('f', { n: 1e-7 }, false).value, true);
  assert.equal(rules('n', 'equals', '-0.00000015').flag('f', { n: -1.5e-7 }, false).value, true);
  assert.equal(rules('n', 'equals', '1e+21').flag('f', { n: 1e21 }, false).value, true);
  assert.equal(rules('n', 'equals', '0').flag('f', { n: -0 }, false).value, true);
});

test('trims the Unicode white space set, not the JavaScript one', () => {
  assert.equal(rules('a', 'in', 'x,\u0085y ').flag('f', { a: 'y' }, false).value, true);
  assert.equal(rules('a', 'in', 'x,﻿y').flag('f', { a: 'y' }, false).value, false);
});

test('of two colliding nested paths the shorter key wins', () => {
  const context = { a: { 'b.c': 'second', b: { c: 'first' } } };
  assert.equal(rules('a.b.c', 'equals', 'first').flag('f', context, false).value, true);
});

test('a literal key wins over a nested path, even when it holds no value', () => {
  const evaluator = rules('user.plan', 'equals', 'pro');
  assert.equal(evaluator.flag('f', { user: { plan: 'pro' } }, false).value, true);
  assert.equal(evaluator.flag('f', { 'user.plan': null, user: { plan: 'pro' } }, false).value, false);
});

test('plans fold as the reference does', () => {
  const entitlement = { active: true, entitlementKey: 'sso', overrides: [], planAccess: { Free: false, Pro: false, Enterprise: true } };
  const evaluator = new Evaluator(parseDocument(seal(1, { entitlements: [entitlement] })));
  assert.equal(evaluator.entitlement('sso', { plan: 'ENTERPRIſE' }).value, true);
  assert.deepEqual(evaluator.entitlement('sso', { plan: 'Enterprıse' }), { value: false, reason: 'PLAN_UNKNOWN' });
});

test('context keys that shadow Object.prototype are not attributes', () => {
  assert.equal(rules('constructor', 'contains', 'Object').flag('f', {}, false).value, false);
  assert.equal(rules('toString', 'not_equals', '').flag('f', undefined, false).value, false);
});

test('decides a flag that many others depend on once, not once per path to it', () => {
  // Each flag depends on the two before it, so every one is reachable by many
  // routes. Walking each route separately doubles the work per flag added;
  // forty flags that way does not finish in any useful time.
  const flags = [];
  for (let i = 0; i < 40; i++) {
    const f = flag('f' + i, true) as Record<string, unknown>;
    f['prerequisiteFlagKeys'] = i < 2 ? [] : ['f' + (i - 1), 'f' + (i - 2)];
    flags.push(f);
  }
  const evaluator = new Evaluator(parseDocument(seal(1, { flags })));
  const context = { userId: 'u_1' };

  const started = performance.now();
  const result = evaluator.flag('f39', context, false);
  const took = performance.now() - started;

  assert.equal(result.value, true);
  assert.ok(took < 100, `a forty-flag dependency graph took ${took.toFixed(1)}ms`);
});

test('a prerequisite cycle still ends, and is not remembered as an answer', () => {
  // a depends on b, b depends on a. Whichever is asked for first, the other is
  // cut off as already being decided, and neither answer may be kept: it is
  // true of how the flag was reached, not of the context.
  const a = flag('a', true) as Record<string, unknown>;
  const b = flag('b', true) as Record<string, unknown>;
  a['prerequisiteFlagKeys'] = ['b'];
  b['prerequisiteFlagKeys'] = ['a'];
  const evaluator = new Evaluator(parseDocument(seal(1, { flags: [a, b] })));

  assert.deepEqual(evaluator.flag('a', {}, false), { value: false, reason: 'PREREQUISITE_FAILED' });
  assert.deepEqual(evaluator.flag('b', {}, false), { value: false, reason: 'PREREQUISITE_FAILED' });
});

test('a segment reached twice answers by where it is reached from, not by which came first', () => {
  // The leaf matches. The root reaches it directly, and again through a chain
  // one level too long. What was worked out near the top may not be reused
  // where the way to it is too deep, or the order of the references would
  // decide the answer.
  const leaf = { id: 'leaf', referencedSegmentIds: [], rules: [{ id: 's', match: 'all', name: 's',
    conditions: [{ attribute: 'country', ignoreCase: false, operator: 'equals', value: 'DE' }] }] };
  const chain: Record<string, unknown>[] = [];
  for (let i = 1; i <= 9; i++) {
    chain.push({ id: 'c' + i, referencedSegmentIds: [i === 9 ? 'leaf' : 'c' + (i + 1)], rules: [] });
  }
  const answer = (refs: string[]): boolean => {
    const root = { id: 'root', referencedSegmentIds: refs, rules: [] };
    const f = { ...(flag('f', true) as object), targeting: { mode: 'segment', noMatch: 'off', rules: [], segmentId: 'root' } };
    const doc = parseDocument(seal(1, { flags: [f], segments: [root, leaf, ...chain] }));
    return new Evaluator(doc).flag('f', { country: 'DE' }, false).value;
  };

  assert.equal(answer(['leaf', 'c1']), false, 'the near reference let the far one through');
  assert.equal(answer(['c1', 'leaf']), false);
});
