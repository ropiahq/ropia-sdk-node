import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { RulesetDocument } from '../src/document.ts';
import { Evaluator, point } from '../src/evaluate.ts';
import type { Context } from '../src/types.ts';

/** What every case carries, whichever call it exercises. */
interface Shared {
  name: string;
  key: string;
  context?: Context;
  expect: { value?: unknown; reason?: string; ruleId?: string; variantId?: string; point?: number };
}

/**
 * One case from the suite. The fields a case carries depend on the call it
 * makes, so each call names its own: a maintenance case always has a `now`,
 * and only a point case has a namespace, salt and unit.
 */
type Case =
  | (Shared & { call: 'flag' | 'config'; default?: unknown })
  | (Shared & { call: 'entitlement' | 'killSwitch' })
  | (Shared & { call: 'maintenance'; now: string })
  | (Shared & { call: 'point'; namespace: string; salt: string; unit: string });

const dir = resolve(import.meta.dirname, '../conformance/v1');
const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort();

/**
 * Makes the call one case describes.
 *
 * @param evaluator - Built from the document the case's file carries.
 * @param c - The case.
 * @returns What the SDK answered, to compare against the case's expectation.
 */
function run(evaluator: Evaluator, c: Case): unknown {
  switch (c.call) {
    case 'flag':
      return evaluator.flag(c.key, c.context, c.default as boolean);
    case 'config':
      return evaluator.config(c.key, c.context, c.default);
    case 'entitlement':
      return evaluator.entitlement(c.key, c.context);
    case 'killSwitch':
      return evaluator.killSwitch(c.key);
    case 'maintenance':
      return evaluator.maintenance(Date.parse(c.now));
    case 'point':
      return { point: point(c.namespace, c.key, c.salt, c.unit) };
  }
}

let total = 0;
for (const name of files) {
  const file: { document: RulesetDocument; cases: Case[] } = JSON.parse(readFileSync(resolve(dir, name), 'utf8'));
  const evaluator = new Evaluator(file.document);
  test(name, () => {
    for (const c of file.cases) {
      // deepStrictEqual also fails on a ruleId or variantId the case does not expect.
      assert.deepStrictEqual(run(evaluator, c), c.expect, c.name);
    }
  });
  total += file.cases.length;
}

test('the suite is complete', () => {
  assert.ok(files.length >= 10, `found ${files.length} suite files`);
  assert.ok(total >= 256, `found ${total} cases`);
});
