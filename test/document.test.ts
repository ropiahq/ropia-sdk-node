import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDocument, RulesetError } from '../src/document.ts';
import { flag, seal } from './ruleset.ts';

test('accepts a document whose checksum matches', () => {
  const doc = parseDocument(seal(12, { flags: [flag('checkout', true)] }));
  assert.equal(doc.version, 12);
  assert.equal(doc.flags.length, 1);
});

test('the checksum ignores version and publishedAt but nothing else', () => {
  const text = seal(12, { flags: [flag('checkout', true)] });
  assert.equal(parseDocument(text.replace('"version":12', '"version":13')).version, 13);
  assert.throws(() => parseDocument(text.replace('"enabled":true', '"enabled":false')), RulesetError);
});

test('header names inside a config value do not confuse the checksum', () => {
  const value = { publishedAt: 'x', version: 3, text: ',"version":9,"publishedAt":"y"' };
  const doc = parseDocument(seal(4, { configs: [{ configKey: 'limits', overrides: [{ targetId: 'acme', value }], type: 'json', value }] }));
  const config = doc.configs[0];
  assert.ok(config, 'the document should hold the config');
  assert.deepEqual(config.value, value);
});

test('config values are frozen', () => {
  const doc = parseDocument(seal(1, { configs: [{ configKey: 'limits', overrides: [], type: 'json', value: { tiers: [{ max: 5 }] } }] }));
  const config = doc.configs[0];
  assert.ok(config, 'the document should hold the config');
  const value = config.value as { tiers: { max: number }[] };
  const tier = value.tiers[0];
  assert.ok(tier, 'the config value should hold a tier');
  assert.throws(() => void (tier.max = 6), TypeError);
});

test('refuses what it cannot read', () => {
  assert.throws(() => parseDocument('{'), RulesetError);
  assert.throws(() => parseDocument(seal(1).replace('"schemaVersion":1', '"schemaVersion":2')), /schema 1/);
  assert.throws(() => parseDocument(seal(1).replace(/"flags":\[\],/, '')), RulesetError);
});
