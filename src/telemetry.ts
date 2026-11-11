import { randomBytes } from 'node:crypto';
import type { Context, FlagResult } from './evaluate.ts';

/** Upper bounds of the latency buckets, in microseconds. The fifteenth bucket has none. */
const BOUNDS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
const BUCKETS = BOUNDS.length + 1;
const MAX_OUTCOMES = 10_000;
const MAX_ATTRIBUTES = 200;
const MAX_NESTING = 8;
const MAX_WINDOW_MS = 10 * 60_000;
/**
 * Contexts examined for attribute names in one window. The share of contexts
 * that carry an attribute is what is reported, and a sample gives it.
 */
const MAX_CONTEXTS = 1_000;

type AttributeType = 'string' | 'number' | 'boolean';

interface Outcome {
  count: number;
  flagKey: string;
  latencyMicros: number[];
  reason: string;
  ruleId: string | null;
  value: boolean;
  variantId: string | null;
}

export interface Batch {
  batchId: string;
  rulesetVersion: number | null;
  windowStart: string;
  windowEnd: string;
  evaluations: Outcome[];
  contextCount: number;
  attributes: { key: string; seenCount: number; type: AttributeType }[];
}

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** A ULID: 48 bits of time, then 80 random bits. */
function ulid(now: number): string {
  let id = '';
  for (let i = 0, time = now; i < 10; i++, time = Math.floor(time / 32)) id = CROCKFORD[time % 32] + id;
  const random = randomBytes(16);
  for (let i = 0; i < 16; i++) id += CROCKFORD[random[i]! & 31];
  return id;
}

/**
 * Counts flag evaluations between two reports. It keeps counts, never the
 * evaluations themselves: no context value, user id or target id is recorded.
 */
export class Recorder {
  private outcomes = new Map<string, Outcome>();
  private attributes = new Map<string, number>();
  private contexts = 0;
  private since: number;

  constructor(now: number) {
    this.since = now;
  }

  /** True once the window holds as many distinct outcomes as one batch may carry. */
  get full(): boolean {
    return this.outcomes.size >= MAX_OUTCOMES;
  }

  record(flagKey: string, result: FlagResult, micros: number, context: Context | null | undefined): void {
    const id = `${flagKey}\n${result.reason}\n${result.ruleId ?? ''}\n${result.variantId ?? ''}\n${result.value ? 1 : 0}`;
    let outcome = this.outcomes.get(id);
    if (outcome === undefined) {
      if (this.outcomes.size >= MAX_OUTCOMES) return;
      outcome = {
        count: 0, flagKey, latencyMicros: new Array<number>(BUCKETS).fill(0), reason: result.reason,
        ruleId: result.ruleId ?? null, value: result.value === true, variantId: result.variantId ?? null,
      };
      this.outcomes.set(id, outcome);
    }
    outcome.count++;
    let bucket = 0;
    while (bucket < BOUNDS.length && micros > BOUNDS[bucket]!) bucket++;
    outcome.latencyMicros[bucket]!++;
    if (this.contexts < MAX_CONTEXTS) {
      this.contexts++;
      if (context != null) this.observe('', context, 0);
    }
  }

  private observe(prefix: string, object: Readonly<Record<string, unknown>>, depth: number): void {
    for (const key in object) {
      const value = object[key];
      const kind = typeof value;
      if (kind === 'string' || kind === 'number' || kind === 'boolean') {
        const id = `${kind}\n${prefix}${key}`;
        const seen = this.attributes.get(id);
        if (seen !== undefined) this.attributes.set(id, seen + 1);
        else if (this.attributes.size < MAX_ATTRIBUTES) this.attributes.set(id, 1);
      } else if (kind === 'object' && value !== null && !Array.isArray(value) && depth < MAX_NESTING) {
        this.observe(`${prefix}${key}.`, value as Record<string, unknown>, depth + 1);
      }
    }
  }

  /** Ends the window and returns what it counted, or undefined when it counted nothing. */
  take(now: number, rulesetVersion: number | null): Batch | undefined {
    const since = this.since;
    this.since = now;
    if (this.outcomes.size === 0) return undefined;
    const batch: Batch = {
      batchId: ulid(now),
      rulesetVersion,
      windowStart: new Date(Math.max(since, now - MAX_WINDOW_MS)).toISOString(),
      windowEnd: new Date(Math.max(now, since + 1)).toISOString(),
      evaluations: [...this.outcomes.values()],
      contextCount: this.contexts,
      attributes: [],
    };
    for (const [id, seen] of this.attributes) {
      const split = id.indexOf('\n');
      const key = id.slice(split + 1);
      if (key.length <= 200) {
        batch.attributes.push({ key, seenCount: Math.min(seen, this.contexts), type: id.slice(0, split) as AttributeType });
      }
    }
    this.outcomes = new Map();
    this.attributes = new Map();
    this.contexts = 0;
    return batch;
  }
}
