import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

import { deviceAnswers, type DeviceAnswers } from '../src/device-answers.ts';
import { signContext, signatureOf } from '../src/signed-context.ts';
import type { RulesetDocument } from '../src/document.ts';
import { Evaluator } from '../src/evaluate.ts';
import type { Context } from '../src/types.ts';

// Ropia answers over HTTP, this SDK builds the same thing from the rules it
// holds, and the browser SDK reads it. All three run these files, so none drifts.

const dir = resolve(import.meta.dirname, '../conformance/v1/device');

interface AnswersFile {
  document: RulesetDocument;
  cases: { name: string; call: string; context: Context; signed: boolean; now: string; expect: DeviceAnswers }[];
}

interface SignedFile {
  signingSecret: string;
  deviceKey: string;
  cases: {
    name: string;
    call: 'signature' | 'verify';
    payload?: string;
    signedContext?: string;
    now?: string;
    expect: { body?: string; signature?: string; context?: Context; error?: string };
  }[];
}

function load<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(dir, name), 'utf8')) as T;
}

/** Hands back a field the suite must pin, so a missing one fails by name. */
function pinned<T>(value: T | null | undefined, name: string): T {
  assert.ok(value !== null && value !== undefined, `the suite should pin ${name}`);
  return value;
}

const answerFiles = readdirSync(dir).filter(name => name.startsWith('answers')).sort();

test('the device suite is here to run', () => {
  assert.ok(answerFiles.length >= 2, `found ${answerFiles.length} answers files`);
  assert.ok(readdirSync(dir).includes('signed-contexts.json'));
});

for (const name of answerFiles) {
  const file = load<AnswersFile>(name);
  const evaluator = new Evaluator(file.document);
  for (const c of file.cases) {
    test(`${name}: ${c.name}`, () => {
      assert.equal(c.call, 'deviceAnswers');
      const built = deviceAnswers(evaluator, file.document.version, c.context, {
        entitlements: c.signed,
        now: new Date(c.now),
      });
      assert.deepEqual(built, c.expect);
    });

    // A field added or dropped on either side of the contract has to fail
    // here, not quietly reach a page that does not know about it.
    test(`${name}: ${c.name}, and nothing more or less`, () => {
      const built = deviceAnswers(evaluator, file.document.version, c.context, {
        entitlements: c.signed,
        now: new Date(c.now),
      });
      assert.deepEqual(Object.keys(built).sort(), Object.keys(c.expect).sort());
      assert.deepEqual(Object.keys(built.maintenance).sort(), Object.keys(c.expect.maintenance).sort());
      for (const [key, answer] of Object.entries(built.flags)) {
        assert.deepEqual(Object.keys(answer).sort(), Object.keys(pinned(c.expect.flags[key], `flags.${key}`)).sort(), key);
      }
      for (const [key, answer] of Object.entries(built.configs)) {
        assert.deepEqual(Object.keys(answer).sort(), Object.keys(pinned(c.expect.configs[key], `configs.${key}`)).sort(), key);
      }
    });
  }
}

const signed = load<SignedFile>('signed-contexts.json');

for (const c of signed.cases.filter(one => one.call === 'signature')) {
  test(`signed contexts: ${c.name}`, () => {
    const written = JSON.parse(pinned(c.payload, `${c.name} payload`)) as { clientId: string; context: Context | null; expiresAt: string };
    // The case pins when it expires, so the clock is wound to an hour before.
    const expires = Date.parse(written.expiresAt);
    const out = signContext(signed.signingSecret, written.clientId, written.context, {
      expiresInSeconds: 3600,
      now: new Date(expires - 3600 * 1000),
    });
    assert.equal(out, c.expect.body + '.' + c.expect.signature);
  });
}

test('the signature is over the encoded bytes, under the signing secret', () => {
  for (const c of signed.cases.filter(one => one.call === 'signature')) {
    assert.equal(signatureOf(signed.signingSecret, pinned(c.expect.body, `${c.name} body`)), c.expect.signature, c.name);
  }
});

// Ropia is what refuses these; this file only holds them to it. Running them
// against the Go verifier is the backend's own conformance test.
test('the suite pins the refusals Ropia has to make, each with a context to refuse', () => {
  const refused = signed.cases.filter(one => one.call === 'verify' && one.expect.error !== undefined);
  assert.ok(refused.length >= 4, `found ${refused.length} refusal cases`);
  for (const c of refused) {
    assert.notEqual(c.signedContext, undefined, c.name);
  }
});

test('what this SDK signs carries the pinned facts, its own signature, and a life Ropia allows', () => {
  const good = signed.cases.find(one => one.call === 'verify' && one.expect.error === undefined && one.expect.context);
  assert.ok(good, 'the suite pins a context that verifies');
  const facts = pinned(good.expect.context, `${good.name} context`);
  const now = new Date(Date.parse(pinned(good.now, `${good.name} now`)));
  const [encoded, signature] = signContext(signed.signingSecret, signed.deviceKey, facts, { now }).split('.');
  assert.ok(encoded !== undefined && signature !== undefined, 'a signed context is an encoded part and a signature');
  assert.equal(signatureOf(signed.signingSecret, encoded), signature);
  const written = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
    clientId: string;
    context: Context;
    expiresAt: string;
  };
  assert.deepEqual(written.context, facts);
  // Ropia refuses facts signed for a key other than the one the page asks
  // with, so naming the right key is this SDK's job, not the page's.
  assert.equal(written.clientId, signed.deviceKey);
  assert.ok(Date.parse(written.expiresAt) > now.getTime());
  assert.ok(Date.parse(written.expiresAt) - now.getTime() <= 24 * 60 * 60 * 1000);
});
