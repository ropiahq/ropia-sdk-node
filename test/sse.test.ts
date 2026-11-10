import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventParser, EventTooLargeError, type ServerEvent } from '../src/sse.ts';

const stream = 'retry: 3000\n\nid: 7\nevent: ruleset\ndata: {"a":"x: y"}\n\n: comment\nevent: heartbeat\ndata: {"version":7}\n\ndata: one\ndata: two\n\nevent: ignored\n\n';
const expected: ServerEvent[] = [
  { id: '7', event: 'ruleset', data: '{"a":"x: y"}' },
  { id: '', event: 'heartbeat', data: '{"version":7}' },
  { id: '', event: 'message', data: 'one\ntwo' },
];

test('parses the same events however the stream is cut', () => {
  for (let size = 1; size <= stream.length; size++) {
    const events: ServerEvent[] = [];
    const parser = new EventParser(e => events.push(e));
    for (let at = 0; at < stream.length; at += size) parser.push(stream.slice(at, at + size));
    assert.deepStrictEqual(events, expected, `chunks of ${size}`);
  }
});

test('holds back an event until its blank line arrives', () => {
  const events: ServerEvent[] = [];
  const parser = new EventParser(e => events.push(e));
  parser.push('event: ruleset\ndata: {}\n');
  assert.equal(events.length, 0);
  parser.push('\n');
  assert.equal(events.length, 1);
});

test('refuses an event that never ends', () => {
  const parser = new EventParser(() => {});
  const chunk = 'data: ' + 'x'.repeat(1 << 20);
  assert.throws(() => {
    for (let i = 0; i < 20; i++) parser.push(chunk);
  }, EventTooLargeError);
});
