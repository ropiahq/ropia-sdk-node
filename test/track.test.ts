import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeRopia } from './fake-ropia.ts';
import { connected } from './connected.ts';
import { flag, seal } from './ruleset.ts';

const fake = connected();

const variants = [{ id: 'control', trafficPercent: 50 }, { id: 'variant-b', trafficPercent: 50 }];

function serving(...experiments: object[]): void {
  fake.server.onStream = (stream, response) => {
    FakeRopia.open(response);
    const flags = experiments.map((experiment, i) => ({ ...(flag(`flag-${i}`, true) as object), experiment: { variants, ...experiment } }));
    stream.send('ruleset', seal(1, { flags }), 1);
  };
}

const headline = { exposureUnit: 'session_id', goal: 'signed-up', runId: 'xrun_headline' };

test('files a goal against each running experiment that measures it', async () => {
  serving(
    headline,
    { exposureUnit: 'user_id', goal: 'signed-up', runId: 'xrun_users' },
    { exposureUnit: 'session_id', goal: 'paid', runId: 'xrun_other_goal' },
    { exposureUnit: 'session_id', runId: 'xrun_no_goal' },
    { exposureUnit: 'session_id', goal: 'signed-up' },
  );
  const ropia = fake.client({ recordExperimentAssignments: true });
  ropia.track('signed-up', { sessionId: 'too-early' });
  await ropia.connect();
  ropia.track('signed-up', { sessionId: 'ses_1' });
  ropia.track('signed-up', { sessionId: 'ses_1' });
  ropia.track('signed-up', { sessionId: 'ses_2', userId: 'usr_2' });
  ropia.track('nobody-measures-this', { sessionId: 'ses_3' });
  ropia.track('', { sessionId: 'ses_3' });
  ropia.track('signed-up', {});
  ropia.track('signed-up', { sessionId: 's'.repeat(201) });
  ropia.track('signed-up', { sessionId: 'é'.repeat(150) });
  await ropia.close();

  assert.equal(fake.server.batches.length, 1);
  const batch = fake.server.batches[0]?.batch;
  assert.ok(batch?.goals, 'goals are sent when nothing was evaluated');
  assert.deepEqual(batch.evaluations, []);
  assert.deepEqual(batch.goals.map(({ reachedAt, ...rest }) => rest), [
    { goal: 'signed-up', runId: 'xrun_headline', subjectId: 'ses_1' },
    { goal: 'signed-up', runId: 'xrun_headline', subjectId: 'ses_2' },
    { goal: 'signed-up', runId: 'xrun_users', subjectId: 'usr_2' },
  ]);
  assert.ok(batch.goals.every(g => Math.abs(Date.parse(g.reachedAt) - Date.now()) < 10_000));
});

test('sends no goal unless the application asked for assignments', async () => {
  serving(headline);
  const ropia = fake.client();
  await ropia.connect();
  ropia.isOn('flag-0', { sessionId: 'ses_1' });
  ropia.track('signed-up', { sessionId: 'ses_1' });
  await ropia.close();
  assert.equal(fake.server.batches[0]?.batch.goals, undefined);
  assert.ok(!JSON.stringify(fake.server.batches[0]?.batch).includes('ses_1'));
});

test('a context that throws does not fail the caller', async () => {
  serving(headline);
  const ropia = fake.client({ recordExperimentAssignments: true });
  await ropia.connect();
  const broken = { get sessionId(): string { throw new Error('session store is down'); } };
  assert.doesNotThrow(() => ropia.track('signed-up', broken));
  await ropia.close();
});

test('sends early rather than lose goals in a busy minute', async () => {
  serving(headline);
  const ropia = fake.client({ recordExperimentAssignments: true });
  await ropia.connect();
  for (let i = 0; i < 12_000; i++) {
    ropia.track('signed-up', { sessionId: `ses_${i}` });
    if (i % 1_000 === 0) await new Promise(resolve => setTimeout(resolve, 20));
  }
  await ropia.close();
  const sent = fake.server.batches.flatMap(({ batch }) => batch.goals ?? []);
  assert.equal(new Set(sent.map(g => g.subjectId)).size, 12_000);
  assert.ok(fake.server.batches.length > 1);
});
