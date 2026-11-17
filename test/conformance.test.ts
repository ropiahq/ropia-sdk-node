import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { RulesetDocument } from '../src/document.ts';
import { Evaluator, point, type Context } from '../src/evaluate.ts';

interface Case {
  name: string;
  call: 'flag' | 'config' | 'entitlement' | 'killSwitch' | 'maintenance' | 'point';
  key: string;
  context?: Context;
  default?: unknown;
  now?: string;
  namespace?: string;
  salt?: string;
  unit?: string;
  expect: { value?: unknown; reason?: string; ruleId?: string; variantId?: string; point?: number };
}

const dir = resolve(import.meta.dirname, '../conformance/v1');
const files = readdirSync(dir).filter(name => name.endsWith('.json')).sort();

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
      return evaluator.maintenance(Date.parse(c.now!));
    case 'point':
      return { point: point(c.namespace!, c.key, c.salt!, c.unit!) };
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
