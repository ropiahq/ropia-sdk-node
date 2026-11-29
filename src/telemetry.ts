import { randomBytes } from 'node:crypto';
import type { FlagResult } from './evaluate.ts';
import type { Context } from './types.ts';

/** Upper bounds of the latency buckets, in microseconds. The fifteenth bucket has none. */
const BOUNDS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
const BUCKETS = BOUNDS.length + 1;
const MAX_OUTCOMES = 10_000;
const MAX_ATTRIBUTES = 200;
const MAX_EXPOSURES = 10_000;
const MAX_SUBJECT_LENGTH = 200;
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

export interface Exposure {
  exposureUnit: string;
  firstExposedAt: string;
  flagKey: string;
  lastExposedAt: string;
  subjectId: string;
  variantId: string;
}

export interface Batch {
  batchId: string;
  rulesetVersion: number | null;
  windowStart: string;
  windowEnd: string;
  evaluations: Outcome[];
  contextCount: number;
  attributes: { key: string; seenCount: number; type: AttributeType }[];
  /** Present only when the application turned exposure reporting on. */
  exposures?: Exposure[];
}

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** A ULID: 48 bits of time, then 80 random bits. */
function ulid(now: number): string {
  let id = '';
  for (let i = 0, time = now; i < 10; i++, time = Math.floor(time / 32)) id = CROCKFORD[time % 32] + id;
  const random = randomBytes(16);
  for (const byte of random) id += CROCKFORD[byte & 31];
  return id;
}

/**
 * Counts flag evaluations between two reports. It keeps counts, never the
 * evaluations themselves. The one identifier it can hold is the subject of an
 * experiment exposure, and only through `expose`, which the client calls
 * when the application asked for exposures to be reported.
 */
export class Recorder {
  #outcomes = new Map<string, Outcome>();
  #attributes = new Map<string, number>();
  #exposures = new Map<string, Exposure>();
  #contexts = 0;
  #since: number;

  constructor(now: number) {
    this.#since = now;
  }

  /** True once the window holds as many distinct outcomes as one batch may carry. */
  get full(): boolean {
    return this.#outcomes.size >= MAX_OUTCOMES;
  }

  /**
   * Counts one evaluation.
   *
   * @param flagKey - The flag that was checked.
   * @param result - What it answered, which decides the row counted against.
   * @param micros - How long it took, sorted into a latency bucket.
   * @param context - Sampled for attribute names and types only. No value
   * from it is kept, and only the first {@link MAX_CONTEXTS} of a window are
   * looked at.
   */
  record(flagKey: string, result: FlagResult, micros: number, context: Context | null | undefined): void {
    const id = `${flagKey}\n${result.reason}\n${result.ruleId ?? ''}\n${result.variantId ?? ''}\n${result.value ? 1 : 0}`;
    let outcome = this.#outcomes.get(id);
    if (outcome === undefined) {
      if (this.#outcomes.size >= MAX_OUTCOMES) return;
      outcome = {
        count: 0, flagKey, latencyMicros: new Array<number>(BUCKETS).fill(0), reason: result.reason,
        ruleId: result.ruleId ?? null, value: result.value === true, variantId: result.variantId ?? null,
      };
      this.#outcomes.set(id, outcome);
    }
    outcome.count++;
    let bucket = 0;
    for (const bound of BOUNDS) {
      if (micros <= bound) break;
      bucket++;
    }
    outcome.latencyMicros[bucket] = (outcome.latencyMicros[bucket] ?? 0) + 1;
    if (this.#contexts < MAX_CONTEXTS) {
      this.#contexts++;
      if (context != null) this.#observe('', context, 0);
    }
  }

  /** Notes that a subject received a variant. A subject is reported once per window, with the first and last time. */
  expose(flagKey: string, exposureUnit: string, subjectId: string, variantId: string, now: number): void {
    const id = `${flagKey}\n${subjectId}`;
    const at = new Date(now).toISOString();
    const exposure = this.#exposures.get(id);
    if (exposure !== undefined) exposure.lastExposedAt = at;
    else if (this.#exposures.size < MAX_EXPOSURES && subjectId.length <= MAX_SUBJECT_LENGTH) {
      this.#exposures.set(id, { exposureUnit, firstExposedAt: at, flagKey, lastExposedAt: at, subjectId, variantId });
    }
  }

  /**
   * Walks a context and counts which attribute names appeared, and of what
   * type. Names and types only: no value is ever read into the batch.
   *
   * @param prefix - The path to this object, so a nested key is counted as
   * `user.country`.
   * @param object - The object to walk.
   * @param depth - How deep this call already is, against `MAX_NESTING`.
   */
  #observe(prefix: string, object: Readonly<Record<string, unknown>>, depth: number): void {
    for (const key in object) {
      const value = object[key];
      const kind = typeof value;
      if (kind === 'string' || kind === 'number' || kind === 'boolean') {
        const id = `${kind}\n${prefix}${key}`;
        const seen = this.#attributes.get(id);
        if (seen !== undefined) this.#attributes.set(id, seen + 1);
        else if (this.#attributes.size < MAX_ATTRIBUTES) this.#attributes.set(id, 1);
      } else if (kind === 'object' && value !== null && !Array.isArray(value) && depth < MAX_NESTING) {
        this.#observe(`${prefix}${key}.`, value as Record<string, unknown>, depth + 1);
      }
    }
  }

  /** Ends the window and returns what it counted, or undefined when it counted nothing. */
  take(now: number, rulesetVersion: number | null): Batch | undefined {
    const since = this.#since;
    this.#since = now;
    if (this.#outcomes.size === 0) return undefined;
    const batch: Batch = {
      batchId: ulid(now),
      rulesetVersion,
      windowStart: new Date(Math.max(since, now - MAX_WINDOW_MS)).toISOString(),
      windowEnd: new Date(Math.max(now, since + 1)).toISOString(),
      evaluations: [...this.#outcomes.values()],
      contextCount: this.#contexts,
      attributes: [],
    };
    for (const [id, seen] of this.#attributes) {
      const split = id.indexOf('\n');
      const key = id.slice(split + 1);
      if (key.length <= 200) {
        batch.attributes.push({ key, seenCount: Math.min(seen, this.#contexts), type: id.slice(0, split) as AttributeType });
      }
    }
    if (this.#exposures.size > 0) {
      batch.exposures = [...this.#exposures.values()];
      this.#exposures = new Map();
    }
    this.#outcomes = new Map();
    this.#attributes = new Map();
    this.#contexts = 0;
    return batch;
  }
}
