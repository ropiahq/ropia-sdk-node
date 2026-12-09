import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_SIGNATURE_SECONDS,
  MAX_SIGNATURE_SECONDS,
  MAX_SIGNED_CONTEXT_BYTES,
  signContext,
  signatureOf,
} from '../src/signed-context.ts';
import type { Context } from '../src/types.ts';

const NOW = new Date('2026-12-01T09:00:00Z');
const SECRET = 'rp_sign_8Zb1nQ3kR7tVxLmPzWd4Yf6HjN0sCgAe2uKpTiOr5XQ';
const KEY = 'rp_device_Qm9vdHN0cmFwRXhhbXBsZTEyMw';

/** The two parts of a signed context, each one asserted to be there. */
function parts(signed: string): { encoded: string; signature: string } {
  const [encoded, signature, ...rest] = signed.split('.');
  assert.ok(encoded !== undefined && signature !== undefined, 'a signed context is an encoded part and a signature');
  assert.equal(rest.length, 0, 'a signed context has no third part');
  return { encoded, signature };
}

/** What was signed, read back out of the encoded part. */
function inside(signed: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(parts(signed).encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
}

test('a signed context is the encoded facts, a dot, and the signature over them', () => {
  const { encoded, signature } = parts(signContext(SECRET, KEY, { userId: 'u-42' }, { now: NOW }));
  assert.equal(signatureOf(SECRET, encoded), signature);
  assert.ok(!encoded.includes('='), 'base64url without padding');
  assert.ok(!encoded.includes('+') && !encoded.includes('/'));
});

test('what was signed is the key, the facts and when it runs out', () => {
  const written = inside(signContext(SECRET, KEY, { userId: 'u-42', plan: 'Pro' }, { now: NOW }));
  assert.deepEqual(Object.keys(written), ['clientId', 'context', 'expiresAt']);
  assert.equal(written['clientId'], KEY);
  assert.deepEqual(written['context'], { userId: 'u-42', plan: 'Pro' });
  assert.equal(written['expiresAt'], '2026-12-01T10:00:00Z');
});

test('it lasts an hour unless it is told otherwise', () => {
  const runsOut = (signed: string) => Date.parse(String(inside(signed)['expiresAt'])) - NOW.getTime();
  assert.equal(runsOut(signContext(SECRET, KEY, {}, { now: NOW })), DEFAULT_SIGNATURE_SECONDS * 1000);
  assert.equal(runsOut(signContext(SECRET, KEY, {}, { expiresInSeconds: MAX_SIGNATURE_SECONDS, now: NOW })), MAX_SIGNATURE_SECONDS * 1000);
});

// Ropia refuses a signature made to last longer than a day, so writing one is
// a mistake worth catching on the server rather than on the page.
test('a signature cannot be asked to last longer than Ropia will take', () => {
  for (const seconds of [MAX_SIGNATURE_SECONDS + 1, 48 * 60 * 60, 0, -60]) {
    assert.throws(() => signContext(SECRET, KEY, {}, { expiresInSeconds: seconds, now: NOW }), RangeError, String(seconds));
  }
});

// Ropia reads only the first 8 KiB, so facts past that come back refused with
// nothing to say why. Saying so here names the real mistake.
test('facts too long for Ropia to read are refused here, not there', () => {
  const tooMuch = signContext.bind(null, SECRET, KEY, { note: 'x'.repeat(7000) }, { now: NOW });
  assert.throws(tooMuch, RangeError, 'a context past the limit signed anyway');
  const fits = signContext(SECRET, KEY, { note: 'x'.repeat(1000) }, { now: NOW });
  assert.ok(parts(fits).encoded.length <= MAX_SIGNED_CONTEXT_BYTES);
});

test('no facts at all signs as no facts, not as nothing', () => {
  for (const context of [undefined, null, {}]) {
    assert.deepEqual(inside(signContext(SECRET, KEY, context, { now: NOW }))['context'], {}, String(context));
  }
});

// Signing the same facts twice has to give the same string, or the shared
// fixtures could not pin a signature at all.
test('the same facts in a different order sign the same way', () => {
  const one = signContext(SECRET, KEY, { userId: 'u-42', plan: 'Pro' }, { now: NOW });
  const other = signContext(SECRET, KEY, { plan: 'Pro', userId: 'u-42' }, { now: NOW });
  assert.equal(one, other);
});

test('nested facts are ordered all the way down', () => {
  const one = signContext(SECRET, KEY, { a: { y: 1, x: [{ q: 1, p: 2 }] } }, { now: NOW });
  const other = signContext(SECRET, KEY, { a: { x: [{ p: 2, q: 1 }], y: 1 } }, { now: NOW });
  assert.equal(one, other);
});

// A list with a gap in it used to be written as [,"x"], which is not JSON.
// Ropia takes the bytes, finds they will not read, and refuses the lot.
test('a gap in a list of facts is written as nothing, the way JSON writes it', () => {
  const gapped = new Array<string>(3);
  gapped[1] = 'value';
  const written = inside(signContext(SECRET, KEY, { items: gapped } as unknown as Context, { now: NOW }));
  assert.deepEqual(written['context'], { items: [null, 'value', null] });
  assert.equal(JSON.stringify(written['context']), JSON.stringify({ items: JSON.parse(JSON.stringify(gapped)) as unknown }));
});

test('a different secret, key or fact is a different signature', () => {
  const base = signContext(SECRET, KEY, { userId: 'u-42' }, { now: NOW });
  assert.notEqual(base, signContext('rp_sign_other', KEY, { userId: 'u-42' }, { now: NOW }));
  assert.notEqual(base, signContext(SECRET, 'rp_device_other', { userId: 'u-42' }, { now: NOW }));
  assert.notEqual(base, signContext(SECRET, KEY, { userId: 'u-43' }, { now: NOW }));
});
