import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Recorder } from '../src/telemetry.ts';

test('sorts latencies into the fifteen buckets', () => {
  const recorder = new Recorder(0, true);
  for (const micros of [0, 5, 5.1, 10, 999, 1000, 1001, 100000, 100001, 5e6]) {
    recorder.record('f', { value: true, reason: 'ELIGIBLE' }, micros, undefined);
  }
  const batch = recorder.take(60_000, null);
  assert.ok(batch, 'ten evaluations should produce a batch');
  const [outcome] = batch.evaluations;
  assert.ok(outcome, 'the batch should hold one outcome');
  assert.deepEqual(outcome.latencyMicros, [2, 2, 0, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 1, 2]);
  assert.equal(outcome.count, 10);
});

test('a window is never empty, never longer than ten minutes, and starts where the last ended', () => {
  const recorder = new Recorder(1_000);
  assert.equal(recorder.take(2_000, 1), undefined);
  recorder.record('f', { value: false, reason: 'NOT_FOUND' }, 1, {});
  const first = recorder.take(2_000, null);
  assert.ok(first, 'a recorded evaluation should produce a batch');
  assert.deepEqual([first.windowStart, first.windowEnd, first.rulesetVersion], ['1970-01-01T00:00:02.000Z', '1970-01-01T00:00:02.001Z', null]);
  recorder.record('f', { value: false, reason: 'NOT_FOUND' }, 1, {});
  const late = recorder.take(3_600_000, 4);
  assert.ok(late, 'the second window should produce a batch');
  assert.deepEqual([late.windowStart, late.windowEnd], ['1970-01-01T00:50:00.000Z', '1970-01-01T01:00:00.000Z']);
  assert.notEqual(first.batchId, late.batchId);
  assert.equal(recorder.take(3_700_000, 4), undefined);
});

test('bounds what one window can hold', () => {
  const recorder = new Recorder(0, true);
  const wide: Record<string, number> = {};
  for (let i = 0; i < 300; i++) wide['attribute' + i] = i;
  for (let i = 0; i < 10_500; i++) recorder.record('flag-' + i, { value: true, reason: 'NOT_FOUND' }, 1, wide);
  assert.equal(recorder.full, true);
  const batch = recorder.take(60_000, 1);
  assert.ok(batch, 'a full window should produce a batch');
  assert.equal(batch.evaluations.length, 10_000);
  assert.equal(batch.attributes.length, 200);
  assert.equal(batch.contextCount, 1_000);
  assert.ok(batch.attributes.every(attribute => attribute.seenCount === 1_000));
});
