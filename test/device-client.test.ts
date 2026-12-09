import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Ropia } from '../src/client.ts';
import { signatureOf } from '../src/signed-context.ts';
import { connected } from './connected.ts';
import { FakeRopia } from './fake-ropia.ts';
import { flag, seal } from './ruleset.ts';

const fake = connected();

const device = { key: 'rp_device_Qm9vdHN0cmFwRXhhbXBsZTEyMw', signingSecret: 'rp_sign_8Zb1nQ3kR7tVxLmPzWd4Yf6HjN0sCgAe2uKpTiOr5XQ' };

const content = {
  flags: [{ ...(flag('checkout', true) as object), availableOnDevices: true }, flag('admin-tools', true)],
  configs: [{ availableOnDevices: true, configKey: 'theme', overrides: [], type: 'String', value: 'dark' }],
  entitlements: [{ active: true, availableOnDevices: true, entitlementKey: 'pro_reports', overrides: [], planAccess: { Free: false, Pro: true } }],
  killSwitches: [{ availableOnDevices: true, killSwitchKey: 'ks_payments', state: 'triggered' }],
};

function serving(version = 4): void {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    stream.send('ruleset', seal(version, content), version);
  };
}

test('a connected client builds what a page needs, asking Ropia nothing', async () => {
  serving();
  const ropia = fake.client();
  await ropia.connect();
  const before = fake.server.fetches.length + fake.server.streams.length;
  const given = ropia.answersForDevice({ plan: 'Pro', userId: 'u-42' });
  assert.equal(fake.server.fetches.length + fake.server.streams.length, before, 'no request was made');
  assert.equal(given.version, 4);
  assert.equal(given.environment, 'env_prod_3f9a1c2b');
  assert.equal(given.flags['checkout']!.value, true);
  assert.equal(given.configs['theme']!.value, 'dark');
  assert.equal(given.killSwitches['ks_payments'], true);
  assert.equal(given.entitlements!['pro_reports']!.value, true);
  assert.equal(given.flags['admin-tools'], undefined, 'not opened to devices');
});

test('what the page is given matches what the same client answers itself', async () => {
  serving();
  const ropia = fake.client();
  await ropia.connect();
  const context = { plan: 'Pro', userId: 'u-42' };
  const given = ropia.answersForDevice(context);
  assert.equal(given.flags['checkout']!.value, ropia.isOn('checkout', context));
  assert.equal(given.configs['theme']!.value, ropia.config('theme', 'light', context));
  assert.equal(given.entitlements!['pro_reports']!.value, ropia.isAllowed('pro_reports', context));
  assert.equal(given.killSwitches['ks_payments'], ropia.isKilled('ks_payments'));
  assert.equal(given.maintenance.refuseRequests, ropia.maintenance().refuseRequests);
});

test('the answers follow the ruleset the client holds now', async () => {
  let stream: { send: (name: string, body: string, id: number) => void } | undefined;
  fake.server.onStream = (sent, response) => {
    FakeRopia.open(response);
    stream = sent;
    sent.send('ruleset', seal(4, content), 4);
  };
  const ropia = fake.client();
  await ropia.connect();
  assert.equal(ropia.answersForDevice().version, 4);
  stream!.send('ruleset', seal(5, content), 5);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(ropia.answersForDevice().version, 5);
});

// A page rendered before the first ruleset would be rendered from fallbacks
// and look like a real answer, so this says so instead.
test('before the first ruleset there is nothing to give a page, and it says so', () => {
  serving();
  const ropia = fake.client();
  assert.throws(() => ropia.answersForDevice({}), /connect/);
});

test('a client signs a context a page can use, under its own secret', async () => {
  serving();
  const ropia = fake.client({ device });
  await ropia.connect();
  const signed = ropia.signedContextForDevice({ plan: 'Pro', userId: 'u-42' });
  const [body, signature] = signed.split('.');
  assert.equal(signatureOf(device.signingSecret, body!), signature);
  const inside = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as { clientId: string; context: unknown };
  assert.equal(inside.clientId, device.key);
  assert.deepEqual(inside.context, { plan: 'Pro', userId: 'u-42' });
});

test('how long a signature lasts can be said at the call', async () => {
  serving();
  const ropia = fake.client({ device });
  await ropia.connect();
  const inside = (signed: string) => JSON.parse(Buffer.from(signed.split('.')[0]!, 'base64url').toString('utf8')) as { expiresAt: string };
  const short = inside(ropia.signedContextForDevice({}, { expiresInSeconds: 300 }));
  const long = inside(ropia.signedContextForDevice({}));
  assert.ok(Date.parse(long.expiresAt) > Date.parse(short.expiresAt));
  assert.throws(() => ropia.signedContextForDevice({}, { expiresInSeconds: 48 * 60 * 60 }), RangeError);
});

// The signing secret is not the SDK credential: an operator has to go and get
// one, so saying what to do beats a missing-field error.
test('a client with no device credentials says what to pass, not what is undefined', async () => {
  serving();
  const ropia = fake.client();
  await ropia.connect();
  assert.throws(() => ropia.signedContextForDevice({}), /device: \{ key, signingSecret \}/);
});

test('the pair is what the bootstrap path needs: answers now, and the word for them', async () => {
  serving();
  const ropia = fake.client({ device });
  await ropia.connect();
  const context = { plan: 'Pro', userId: 'u-42' };
  const page = { answers: ropia.answersForDevice(context), signedContext: ropia.signedContextForDevice(context) };
  assert.equal(page.answers.entitlements!['pro_reports']!.value, true);
  assert.equal(typeof page.signedContext, 'string');
  // What a browser SDK is handed is JSON a page can carry.
  assert.deepEqual(JSON.parse(JSON.stringify(page.answers)), page.answers);
});

test('a closed client still answers a page from the ruleset it holds', async () => {
  serving();
  const ropia = fake.client();
  await ropia.connect();
  await ropia.close();
  assert.equal(ropia.answersForDevice().version, 4);
});
