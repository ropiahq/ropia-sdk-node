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
