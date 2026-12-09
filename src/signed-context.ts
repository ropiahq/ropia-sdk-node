import { createHmac } from 'node:crypto';

import { rfc3339 } from './device-answers.ts';
import type { Context } from './types.ts';

/** The longest a signature may be made to last. */
export const MAX_SIGNATURE_SECONDS = 24 * 60 * 60;
/** What a signature lasts when nobody says. */
export const DEFAULT_SIGNATURE_SECONDS = 60 * 60;
/** The most the encoded part may run to, which is what Ropia will read. */
export const MAX_SIGNED_CONTEXT_BYTES = 8 << 10;

export interface SignedContextOptions {
  /** How long it lasts, in seconds. One hour by default, a day at most. */
  expiresInSeconds?: number;
  /** When it was made. Defaults to now. */
  now?: Date;
}

/**
 * Writes JSON with every object's keys in order, at every depth.
 *
 * Ropia checks the bytes it is handed and never writes them again, so this
 * order is not what makes a signature check out. It is here so that signing
 * the same facts twice gives the same string, which is what lets the shared
 * fixtures pin one signature instead of one per run.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  // Array.from, not map: map steps over a gap and join then writes [,"x"],
  // which is not JSON. Reading through gives the null JSON.stringify writes.
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => inner !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([key, inner]) => JSON.stringify(key) + ':' + canonical(inner)).join(',') + '}';
}

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

/** The hex HMAC-SHA256 of the encoded facts under the signing secret. */
export function signatureOf(signingSecret: string, encoded: string): string {
  return createHmac('sha256', signingSecret).update(encoded).digest('hex');
}

/**
 * Writes the one string a page is given to show that these facts about the
 * user came from your own server. Keep the signing secret on the server: it
 * never goes into a page.
 *
 * The string is the written facts, base64url without padding, then a dot,
 * then the hex HMAC-SHA256 of those same encoded bytes under the signing
 * secret. Ropia checks the bytes before it reads them, so the one thing every
 * SDK has to agree on is this encoding, not how anybody writes JSON.
 *
 * @throws RangeError where the signature is asked to last longer than a day,
 * or where the facts come to more than Ropia will read.
 */
export function signContext(
  signingSecret: string,
  deviceKey: string,
  context: Context | null | undefined,
  options: SignedContextOptions = {},
): string {
  const seconds = options.expiresInSeconds ?? DEFAULT_SIGNATURE_SECONDS;
  if (seconds <= 0 || seconds > MAX_SIGNATURE_SECONDS) {
    throw new RangeError(`A signed context may last up to ${MAX_SIGNATURE_SECONDS} seconds, not ${seconds}.`);
  }
  const now = options.now ?? new Date();
  const written = canonical({
    clientId: deviceKey,
    context: context ?? {},
    expiresAt: rfc3339(new Date(now.getTime() + seconds * 1000)),
  });
  const encoded = base64url(written);
  if (encoded.length > MAX_SIGNED_CONTEXT_BYTES) {
    throw new RangeError(`Ropia reads up to ${MAX_SIGNED_CONTEXT_BYTES} bytes of signed facts about a user, and these come to ${encoded.length}. `
      + 'Sign only the facts your rules match on.');
  }
  return encoded + '.' + signatureOf(signingSecret, encoded);
}
