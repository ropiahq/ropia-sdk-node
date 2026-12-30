import { randomBytes } from 'node:crypto';
import type { Counted } from './evaluate.ts';
import { Goals, isSubjectId, type ReachedGoal } from './goals.ts';
import type { Context } from './types.ts';

/** Upper bounds of the latency buckets, in microseconds. The fifteenth bucket has none. */
const BOUNDS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
const BUCKETS = BOUNDS.length + 1;
const MAX_OUTCOMES = 10_000;
const MAX_ATTRIBUTES = 200;
const MAX_EXPOSURES = 10_000;
/** Assignments and goals together. Each can carry a long id, and a batch has a size limit. */
const SEND_EARLY_AT = 5_000;
const MAX_NESTING = 8;
const MAX_WINDOW_MS = 10 * 60_000;
/**
 * Evaluations whose context is examined for attribute names in one window.
 *
 * It counts evaluations, not callers and not distinct contexts: one request
 * checking fifty flags with one context counts fifty. Nothing may read this
 * as "how many different people carried this attribute", which is why
 * gathering names at all is something the application turns on.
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
  /** Which run of the experiment this was, left out by a Ropia that has none. */
  runId?: string;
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
  goals?: ReachedGoal[];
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
 * experiment, and only through `expose` and `reach`, which are called when the
 * application asked for assignments to be reported.
 */
export class Recorder {
  #outcomes = new Map<string, Outcome>();
  #attributes = new Map<string, number>();
  #exposures = new Map<string, Exposure>();
  readonly #goals = new Goals();
  #contexts = 0;
  #since: number;
  readonly #names: boolean;

  /**
   * @param now - When this window started, in milliseconds since the epoch.
   * @param names - Whether to gather the names of the attributes contexts
   * carry. Off by default for the client, because a context key can itself be
   * an end user; when it is off no name is ever held, not merely withheld.
   */
  constructor(now: number, names = false) {
    this.#since = now;
    this.#names = names;
  }

  /** True once the window should be sent without waiting for its time. */
  get full(): boolean {
    return this.#outcomes.size >= MAX_OUTCOMES || this.#exposures.size + this.#goals.size >= SEND_EARLY_AT;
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
  record(flagKey: string, result: Counted, micros: number, context: Context | null | undefined): void {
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
      if (context != null && this.#names) this.#observe('', context, 0);
    }
  }

  /** Notes that a subject received a variant. A subject is reported once per window, with the first and last time. */
  expose(flagKey: string, exposureUnit: string, subjectId: string, variantId: string, now: number, runId = ''): void {
    // Told apart by run: the same person in a later run of the same
    // experiment is a new assignment, not the old one again.
    const id = `${flagKey}\n${runId}\n${subjectId}`;
    const at = new Date(now).toISOString();
    const exposure = this.#exposures.get(id);
    // The first variant given is the one that counts, and the times must
    // describe it: a different one seen later must not date this record.
    if (exposure !== undefined) {
      if (exposure.variantId === variantId) exposure.lastExposedAt = at;
    }
    else if (this.#exposures.size < MAX_EXPOSURES && isSubjectId(subjectId)) {
      const exposed: Exposure = { exposureUnit, firstExposedAt: at, flagKey, lastExposedAt: at, subjectId, variantId };
      if (runId !== '') exposed.runId = runId;
      this.#exposures.set(id, exposed);
    }
  }

  reach(goal: string, runId: string, subjectId: string, now: number): void {
    this.#goals.add(goal, runId, subjectId, now);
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
    // Read through descriptors, so a getter is never called and a context that
    // throws cannot throw out of an evaluation. Own and enumerable only.
    for (const key of Object.getOwnPropertyNames(object)) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) continue;
      const value = descriptor.value as unknown;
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
    if (this.#outcomes.size === 0 && this.#goals.size === 0) return undefined;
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
    if (this.#goals.size > 0) batch.goals = this.#goals.take();
    this.#outcomes = new Map();
    this.#attributes = new Map();
    this.#contexts = 0;
    return batch;
  }
}
