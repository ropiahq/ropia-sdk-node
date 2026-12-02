import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPatch, parseDocument, parsePatch, RulesetError, sameRules } from '../src/document.ts';
import { Evaluator } from '../src/evaluate.ts';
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

test('refuses a patch worked out from a document it does not hold', () => {
  const held = parseDocument(seal(1, { flags: [flag('f', false)] }));
  const elsewhere = JSON.stringify({
    base: 1, baseChecksum: 'sha256:' + 'b'.repeat(64), version: 2,
    checksum: 'sha256:' + 'c'.repeat(64), publishedAt: '2026-11-04T10:05:00.000Z',
    flags: { remove: [], set: [flag('f', true)] },
  });
  assert.throws(() => applyPatch(held, parsePatch(elsewhere)), /different version 1/);
});

/**
 * What a patch is NOT checked for, written down so it cannot be forgotten.
 *
 * A whole document is proved against its checksum, by hashing the bytes as
 * they arrived. A patch cannot be proved the same way: the document it makes
 * was never received as bytes, and rebuilding those bytes means agreeing a
 * canonical form across every SDK first. Until that exists, the content a
 * patch produces is taken on trust from the server that sent it, and this
 * test fails the moment that changes.
 */
test('takes the content a patch produces on trust', () => {
  const held = parseDocument(seal(1, { flags: [flag('f', false)] }));
  const offAtVersion2 = parseDocument(seal(2, { flags: [flag('f', false)] }));
  // The right base, and the checksum of a document where the flag is off.
  const turnsItOn = JSON.stringify({
    base: 1, baseChecksum: held.checksum, version: 2,
    checksum: offAtVersion2.checksum, publishedAt: offAtVersion2.publishedAt,
    flags: { remove: [], set: [flag('f', true)] },
  });

  const merged = applyPatch(held, parsePatch(turnsItOn));
  assert.equal(merged.checksum, offAtVersion2.checksum, 'the claimed checksum is carried over as given');
  assert.equal(new Evaluator(merged).flag('f', undefined, false).value, true,
    'and the content it describes is not what the checksum says');
});

test('refuses a document whose fields are not the types it reads', () => {
  // A checksum proves a document arrived as it was sent. It says nothing
  // about the types, and "false" is a truthy string.
  const wrong = seal(1, { flags: [{ ...(flag('f', true) as object), enabled: 'false' }] });
  assert.throws(() => parseDocument(wrong), /cannot read/);
  for (const [what, content] of [
    ['a null entry', { flags: [null] }],
    ['a key of the wrong type', { killSwitches: [{ killSwitchKey: 7, state: 'ready' }] }],
    ['overrides that are not a list', { flags: [{ ...(flag('g', true) as object), overrides: 'none' }] }],
    ['a segment without references', { segments: [{ id: 's', rules: [] }] }],
  ] as [string, Record<string, unknown>][]) {
    assert.throws(() => parseDocument(seal(1, content)), RulesetError, what);
  }
});

test('a key one document simply does not have is not answered by the prototype', () => {
  // The proof a patched ruleset rests on is this comparison. Reading the
  // other side's key without checking it owns it walks the prototype chain,
  // so a missing key can be answered by `Object.prototype` and look like an
  // empty object. `JSON.parse` makes `__proto__` an ordinary own key, so
  // both of these are plain parsed JSON with one key each.
  const config = (value: string): string => seal(4, { configs: [JSON.parse(`{"configKey":"limits","overrides":[],"value":${value}}`)] });
  const held = parseDocument(config('{"__proto__":{}}'));
  const published = parseDocument(config('{"x":1}'));

  assert.equal(sameRules(held, published), false, 'two different sets of rules compared equal');
  assert.equal(sameRules(published, held), false, 'and the other way round');
  assert.notDeepEqual(
    new Evaluator(held).config('limits', undefined, null),
    new Evaluator(published).config('limits', undefined, null),
    'the two really do answer differently',
  );

  // Nested in an array, and nested inside another object.
  const nested = (value: string): ReturnType<typeof parseDocument> =>
    parseDocument(seal(4, { configs: [JSON.parse(`{"configKey":"limits","overrides":[],"value":{"tiers":[${value}]}}`)] }));
  assert.equal(sameRules(nested('{"__proto__":{}}'), nested('{"x":1}')), false);

  // What should still compare equal: the same rules written in another order.
  const order = (first: string, second: string): ReturnType<typeof parseDocument> =>
    parseDocument(seal(4, { configs: [JSON.parse(first), JSON.parse(second)] }));
  assert.equal(sameRules(
    order('{"configKey":"a","overrides":[],"value":1}', '{"configKey":"b","overrides":[],"value":2}'),
    order('{"configKey":"b","overrides":[],"value":2}', '{"configKey":"a","overrides":[],"value":1}'),
  ), true, 'collections are held in no particular order');
});
