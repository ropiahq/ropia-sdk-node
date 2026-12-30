import { createHash } from 'node:crypto';
import { compareVersions, foldASCII, listed, lowerASCII, parseNumber, parseVersion, stringify, trimSpace } from './compare.ts';
import type { Context } from './types.ts';
import type {
  BoolOverride,
  Condition,
  Config,
  Entitlement,
  Experiment,
  Flag,
  Rollout,
  Rule,
  RulesetDocument,
  Segment,
  Targeting,
} from './document.ts';

export type Reason =
  | 'NOT_FOUND'
  | 'PREREQUISITE_FAILED'
  | 'TARGET_OVERRIDE'
  | 'ENVIRONMENT_OFF'
  | 'NO_MATCH'
  | 'ASSIGNMENT_ID_MISSING'
  | 'EXPERIMENT'
  | 'ROLLOUT'
  | 'ELIGIBLE'
  | 'ERROR'
  | 'ENVIRONMENT_DEFAULT'
  | 'INACTIVE'
  | 'PLAN_ACCESS'
  | 'PLAN_MISSING'
  | 'PLAN_UNKNOWN'
  | 'KILL_SWITCH'
  | 'RULES_TOO_OLD'
  | 'MAINTENANCE';


export interface Result {
  value: boolean;
  reason: Reason;
}

export interface FlagResult extends Result {
  ruleId?: string;
  variantId?: string;
}

/**
 * What counting one check needs. A check leaves a field out where nothing
 * chose it; an answer built for a device writes null in the same place.
 */
export interface Counted extends Result {
  ruleId?: string | null;
  variantId?: string | null;
}

/**
 * A config value as it is handed out: shared between every caller and frozen
 * all the way down, so the type says what the object already is. Copy it
 * before changing it. A number, string or boolean is itself.
 */
export type Frozen<T> = T extends (infer E)[] ? readonly Frozen<E>[]
  : T extends object ? { readonly [K in keyof T]: Frozen<T[K]> }
  : T;

export interface ConfigResult<T = unknown> {
  /** Shared and frozen. Copy it before changing it. */
  value: Frozen<T>;
  reason: Reason;
}

const HASH_SPACE = 10000;

/**
 * The point a context must fall below to be inside a share. The slots are
 * split evenly, so one percent is a hundredth of them: 30% of 10000 is 3000.
 */
function lineFor(percentage: number): number {
  return percentage * (HASH_SPACE / 100);
}
const MAX_SEGMENT_DEPTH = 10;
const NO_CONTEXT: Context = Object.freeze({});

/** Thrown inside an evaluation when the document uses a value this SDK does not know. */
const UNKNOWN = new Error('ruleset: document uses a value this evaluator does not know');

/**
 * Whether a value is an object whose keys become dotted paths.
 *
 * @param value - One value from the context.
 * @returns True for a plain object. Arrays are not nested: rules cannot match
 * inside them.
 */
function isNested(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Flattens a context's nested objects into dotted paths, so a rule can match
 * `user.country`.
 *
 * Where two paths collide, the first in ascending key order wins. Of two
 * colliding keys one is always a prefix of the other, so the reference
 * implementation's byte order and JavaScript's UTF-16 order agree.
 *
 * @param context - The facts the application passed.
 * @returns The paths, or null when the context holds no nested object at all,
 * which spares the walk for the common flat case.
 */
function nestedPaths(context: Context): Map<string, unknown> | null {
  let nested = false;
  for (const key in context) {
    if (Object.hasOwn(context, key) && isNested(context[key])) {
      nested = true;
      break;
    }
  }
  if (!nested) return null;
  const paths = new Map<string, unknown>();
  const walk = (prefix: string, object: Record<string, unknown>): void => {
    for (const key of Object.keys(object).sort()) {
      const value = object[key];
      const path = prefix + key;
      if (isNested(value)) walk(path + '.', value);
      else if (prefix !== '' && !paths.has(path)) paths.set(path, value);
    }
  };
  walk('', context);
  return paths;
}

/**
 * The consistent hash: the first eight bytes of SHA-256 over
 * "namespace:flagKey:salt:unit", read as an unsigned big-endian integer,
 * modulo 10000.
 */
export function point(namespace: string, flagKey: string, salt: string, unit: string): number {
  const sum = createHash('sha256').update(`${namespace}:${flagKey}:${salt}:${unit}`).digest();
  // 7296 is 2^32 mod 10000, which keeps the 64-bit reduction inside doubles.
  return ((sum.readUInt32BE(0) % HASH_SPACE) * 7296 + (sum.readUInt32BE(4) % HASH_SPACE)) % HASH_SPACE;
}

/**
 * Finds the value set for one customer, which wins over every rule.
 *
 * @param overrides - The overrides on a flag or kill switch.
 * @param targetId - The customer in the context, or an empty string when the
 * context named none.
 * @returns The value set for them, or undefined when none is.
 */
function overrideFor(overrides: readonly BoolOverride[], targetId: string): boolean | undefined {
  if (targetId === '') return undefined;
  for (const override of overrides) {
    if (override.targetId === targetId) return override.value;
  }
  return undefined;
}

class Evaluation {
  readonly #index: Evaluator;
  readonly #context: Context;
  #paths: Map<string, unknown> | null | undefined;
  #target: string | undefined;
  readonly #flagMemo = new Map<string, FlagResult>();
  /** Keeps the height too: nearer the depth limit, the same segment can answer differently. */
  readonly #segmentMemo = new Map<string, { inIt: boolean; height: number }>();
  /** The deepest level the subtree being worked out has reached. */
  #reached = 0;
  /** Set when a cycle or the depth limit cut a chain; such an answer is never remembered. */
  #truncated = false;

  /**
   * Holds the working state of deciding one evaluation.
   *
   * @param index - The evaluator holding the indexed document.
   * @param context - The facts the application passed. Nothing is treated as
   * an empty context rather than as an error.
   */
  constructor(index: Evaluator, context: Context | null | undefined) {
    this.#index = index;
    this.#context = context ?? NO_CONTEXT;
  }

  /**
   * Reads one attribute a rule asked for.
   *
   * @param name - The attribute's name, which may be a dotted path.
   * @returns Its value, or undefined when the context does not carry it. A
   * literal top-level key wins over a nested path of the same name.
   */
  #attribute(name: string): unknown {
    if (Object.hasOwn(this.#context, name)) {
      const value = this.#context[name];
      if (!isNested(value)) return value;
    }
    if (this.#paths === undefined) this.#paths = nestedPaths(this.#context);
    return this.#paths === null ? undefined : this.#paths.get(name);
  }

  /**
   * Reads one of the identifiers an experiment or rollout can assign by.
   *
   * @param key - Which identifier to read.
   * @returns It as text, or undefined when the context does not carry it. An
   * empty id counts as missing: hashing it would drop every anonymous caller
   * into the same bucket.
   */
  #reserved(key: 'userId' | 'sessionId' | 'targetId'): string | undefined {
    return stringify(this.#context[key]) || undefined;
  }

  /**
   * The customer this context names, folded once and remembered.
   *
   * @returns The trimmed, lowercased `targetId`, or an empty string when the
   * context named none.
   */
  targetId(): string {
    return (this.#target ??= lowerASCII(trimSpace(stringify(this.#context['targetId']) ?? '')));
  }

  /**
   * Decides one condition of a rule.
   *
   * An attribute that is missing, null, an array or an object has no value,
   * so only `not_exists` is true of it. A value the operator cannot read is
   * an error whatever the context holds.
   *
   * @param c - The condition: an attribute, an operator and a value.
   * @returns Whether it holds.
   * @throws The internal unknown marker when the operator is one this SDK
   * does not know, which makes the whole flag answer its fallback rather than
   * quietly treating a newer rule as unmatched.
   */
  #condition(c: Condition): boolean {
    const raw = this.#attribute(c.attribute);
    let got = stringify(raw);
    switch (c.operator) {
      case 'exists':
        return got !== undefined;
      case 'not_exists':
        return got === undefined;
      case 'greater_than':
      case 'at_least':
      case 'less_than':
      case 'at_most': {
        const want = parseNumber(c.value);
        if (want === undefined) throw UNKNOWN;
        const have = typeof raw === 'number' ? (got === undefined ? undefined : raw)
          : typeof raw === 'string' ? parseNumber(raw) : undefined;
        if (have === undefined) return false;
        switch (c.operator) {
          case 'greater_than': return have > want;
          case 'at_least': return have >= want;
          case 'less_than': return have < want;
        }
        return have <= want;
      }
      case 'version_greater_than':
      case 'version_at_least':
      case 'version_less_than':
      case 'version_at_most': {
        const want = parseVersion(c.value);
        if (want === undefined) throw UNKNOWN;
        const have = got === undefined ? undefined : parseVersion(got);
        if (have === undefined) return false;
        const order = compareVersions(have, want);
        switch (c.operator) {
          case 'version_greater_than': return order > 0;
          case 'version_at_least': return order >= 0;
          case 'version_less_than': return order < 0;
        }
        return order <= 0;
      }
    }
    let want = c.value;
    if (c.ignoreCase) {
      want = lowerASCII(want);
      if (got !== undefined) got = lowerASCII(got);
    }
    switch (c.operator) {
      case 'equals':
        return got !== undefined && got === want;
      case 'not_equals':
        return got !== undefined && got !== want;
      case 'contains':
        return got !== undefined && got.includes(want);
      case 'starts_with':
        return got !== undefined && got.startsWith(want);
      case 'ends_with':
        return got !== undefined && got.endsWith(want);
      case 'in':
        return got !== undefined && listed(want, got);
      case 'not_in':
        return got !== undefined && !listed(want, got);
    }
    throw UNKNOWN;
  }

  /**
   * Decides one rule: all of its conditions, or any of them.
   *
   * @param r - The rule.
   * @returns Whether the user matches it. A rule with no conditions matches
   * nobody.
   * @throws The internal unknown marker when `match` is neither `all` nor
   * `any`.
   */
  #rule(r: Rule): boolean {
    const all = r.match === 'all';
    if (!all && r.match !== 'any') throw UNKNOWN;
    if (r.conditions.length === 0) return false;
    for (const c of r.conditions) {
      if (this.#condition(c) !== all) return !all;
    }
    return all;
  }

  /**
   * Decides whether the user is in a segment.
   *
   * A segment's own rules are ORed together; segments it references are
   * ANDed. One with no rules of its own matches only through its references.
   *
   * @param segmentId - The segment to test.
   * @param depth - How many references deep this call already is.
   * @returns Whether the user is in it. An unknown id never matches, and
   * neither does a chain deeper than ten, which is also what ends a cycle.
   */
  #segment(segmentId: string, depth: number): boolean {
    // Before anything else, including what was worked out earlier: how deep
    // this is reads the same whether the answer is new or remembered.
    if (depth > MAX_SEGMENT_DEPTH) {
      this.#truncated = true;
      return false;
    }
    const s = this.#index.segments.get(segmentId);
    if (s === undefined) return false;
    const remembered = this.#segmentMemo.get(segmentId);
    if (remembered !== undefined && depth + remembered.height <= MAX_SEGMENT_DEPTH) {
      this.#reached = Math.max(this.#reached, depth + remembered.height);
      return remembered.inIt;
    }
    const truncatedAbove = this.#truncated;
    const reachedAbove = this.#reached;
    this.#truncated = false;
    this.#reached = depth;
    const inIt = this.#segmentBody(s, depth);
    const height = this.#reached - depth;
    const truncatedHere = this.#truncated;
    this.#truncated = truncatedAbove || truncatedHere;
    this.#reached = Math.max(reachedAbove, this.#reached);
    if (!truncatedHere) this.#segmentMemo.set(segmentId, { inIt, height });
    return inIt;
  }

  /** The body of {@link #segment}, with the remembering left to its caller. */
  #segmentBody(s: Segment, depth: number): boolean {
    let local = s.rules.length === 0 && s.referencedSegmentIds.length > 0;
    for (const r of s.rules) {
      if (this.#rule(r)) {
        local = true;
        break;
      }
    }
    if (!local) return false;
    for (const reference of s.referencedSegmentIds) {
      if (!this.#segment(reference, depth + 1)) return false;
    }
    return true;
  }

  /** The id of the rule or segment that matched, or undefined. */
  #targeting(t: Targeting): string | undefined {
    switch (t.mode) {
      case 'segment':
        return t.segmentId !== null && this.#segment(t.segmentId, 1) ? t.segmentId : undefined;
      case 'rules':
        for (const r of t.rules) {
          if (this.#rule(r)) return r.id;
        }
        return undefined;
    }
    throw UNKNOWN;
  }

  /**
   * Decides one flag, absorbing anything its rules throw.
   *
   * @param key - The flag's key.
   * @param fallback - Used only when the document holds no such flag.
   * @param visiting - Flags already being decided further up a prerequisite
   * chain, so a cycle is caught instead of followed.
   * @returns The value and the reason for it. A flag whose rules cannot be
   * read answers its own configured fallback with reason `ERROR`; this never
   * throws.
   */
  flag(key: string, fallback: boolean, visiting: Set<string> | undefined): FlagResult {
    const f = this.#index.flags.get(key);
    if (f === undefined) return { value: fallback, reason: 'NOT_FOUND' };
    const remembered = this.#flagMemo.get(key);
    if (remembered !== undefined) return remembered;
    const truncatedAbove = this.#truncated;
    this.#truncated = false;
    let result: FlagResult;
    try {
      result = this.#resolve(f, visiting);
    } catch {
      result = { value: f.defaultFallback === 'on', reason: 'ERROR' };
    }
    const truncatedHere = this.#truncated;
    this.#truncated = truncatedAbove || truncatedHere;
    if (!truncatedHere) this.#flagMemo.set(key, result);
    return result;
  }

  /**
   * The order a flag is decided in. Each step either answers, or hands on to
   * the next. `sdk-conformance/v1` pins this order for every SDK.
   */
  #resolve(f: Flag, visiting: Set<string> | undefined): FlagResult {
    const failed = this.#prerequisitesFailed(f, visiting);
    if (failed !== undefined) return failed;

    const override = overrideFor(f.overrides, this.targetId());
    if (override !== undefined) return { value: override, reason: 'TARGET_OVERRIDE' };

    if (!f.enabled) return { value: false, reason: 'ENVIRONMENT_OFF' };

    const audience = this.#audienceFor(f);
    if ('outcome' in audience) return audience.outcome;
    const { ruleId } = audience;

    if (f.experiment !== null) return this.#experimentGroup(f, f.experiment, ruleId);
    if (f.rollout !== null) return this.#rolloutShare(f, f.rollout, ruleId);
    return matched(true, 'ELIGIBLE', ruleId);
  }

  /** A flag this one depends on is off for this context, so this one is too. */
  #prerequisitesFailed(f: Flag, visiting: Set<string> | undefined): FlagResult | undefined {
    if (f.prerequisiteFlagKeys.length === 0) return undefined;
    visiting ??= new Set();
    visiting.add(f.flagKey);
    try {
      for (const prerequisite of f.prerequisiteFlagKeys) {
        if (visiting.has(prerequisite)) {
          this.#truncated = true;
          return { value: false, reason: 'PREREQUISITE_FAILED' };
        }
        if (!this.flag(prerequisite, false, visiting).value) {
          return { value: false, reason: 'PREREQUISITE_FAILED' };
        }
      }
    } finally {
      visiting.delete(f.flagKey);
    }
    return undefined;
  }

  /**
   * Who the flag is for. Either this context is in the audience, carrying the
   * rule or Segment that let it in, or it is not and the flag's own choice for
   * those users answers here.
   */
  #audienceFor(f: Flag): { ruleId: string | undefined } | { outcome: FlagResult } {
    if (f.targeting === null) return { ruleId: undefined };
    const ruleId = this.#targeting(f.targeting);
    if (ruleId !== undefined) return { ruleId };
    switch (f.targeting.noMatch) {
      case 'on':
      case 'environment':
        return { outcome: { value: true, reason: 'NO_MATCH' } };
      case 'off':
        return { outcome: { value: false, reason: 'NO_MATCH' } };
    }
    throw UNKNOWN;
  }

  /**
   * Which of the two groups this context is in. Below the control's line is
   * the control group, which gets the flag off on purpose; above it is the
   * treatment. Nobody is left out: an experiment sorts, it does not narrow.
   */
  #experimentGroup(f: Flag, experiment: Experiment, ruleId: string | undefined): FlagResult {
    const unit = this.#splitBy(experiment.exposureUnit);
    if (unit === undefined) return matched(false, 'ASSIGNMENT_ID_MISSING', ruleId);

    const [control, treatment] = experiment.variants;
    if (experiment.variants.length !== 2 || control === undefined || treatment === undefined || control.id !== 'control') {
      throw UNKNOWN;
    }
    const inControl = point('experiment', f.flagKey, f.salt, unit) < lineFor(control.trafficPercent);
    return inControl ? matched(false, 'EXPERIMENT', ruleId, control.id) : matched(true, 'EXPERIMENT', ruleId, treatment.id);
  }

  /**
   * Whether this context is inside the share the flag is rolled out to. The
   * point is fixed for a user, so the same user keeps the same answer, and
   * raising the percentage only ever moves the line past more of them.
   */
  #rolloutShare(f: Flag, rollout: Rollout, ruleId: string | undefined): FlagResult {
    // Nobody and everybody need no point, so they answer without an id.
    if (rollout.percentage <= 0) return matched(false, 'ROLLOUT', ruleId);
    if (rollout.percentage >= 100) return matched(true, 'ROLLOUT', ruleId);

    const unit = this.#reserved('userId');
    if (unit === undefined) return matched(false, 'ASSIGNMENT_ID_MISSING', ruleId);

    const inside = point('rollout', f.flagKey, f.salt, unit) < lineFor(rollout.percentage);
    return matched(inside, 'ROLLOUT', ruleId);
  }

  /** The id an experiment splits by, or undefined when the context has none. */
  #splitBy(exposureUnit: string): string | undefined {
    switch (exposureUnit) {
      case 'user_id':
        return this.#reserved('userId');
      case 'session_id':
        return this.#reserved('sessionId');
      case 'tenant_id':
        return this.#reserved('targetId');
    }
    throw UNKNOWN;
  }

  /** The id an experiment assigns by, as it was hashed. */
  subject(unit: string): string | undefined {
    switch (unit) {
      case 'user_id':
        return this.#reserved('userId');
      case 'session_id':
        return this.#reserved('sessionId');
      case 'tenant_id':
        return this.#reserved('targetId');
    }
    return undefined;
  }

  plan(): string | undefined {
    return stringify(this.#context['plan']) ?? this.#index.targetPlans.get(this.targetId());
  }

  /** A config's value for this context's target, or `fallback` when the config is not in the document. */
  config<T>(key: string, fallback: T): ConfigResult<T> {
    const c = this.#index.configs.get(key);
    if (c === undefined) return { value: fallback as Frozen<T>, reason: 'NOT_FOUND' };
    if (c.overrides.length > 0) {
      const targetId = this.targetId();
      if (targetId !== '') {
        for (const override of c.overrides) {
          if (override.targetId === targetId) return { value: override.value as Frozen<T>, reason: 'TARGET_OVERRIDE' };
        }
      }
    }
    return { value: c.value as Frozen<T>, reason: 'ENVIRONMENT_DEFAULT' };
  }

  /** Whether this context's plan allows a feature. An unknown key is denied. */
  entitlement(key: string): Result {
    const e = this.#index.entitlements.get(key);
    if (e === undefined) return { value: false, reason: 'NOT_FOUND' };
    const override = overrideFor(e.overrides, this.targetId());
    if (override !== undefined) return { value: override, reason: 'TARGET_OVERRIDE' };
    if (!e.active) return { value: false, reason: 'INACTIVE' };
    const plan = this.plan();
    if (plan === undefined) return { value: false, reason: 'PLAN_MISSING' };
    const included = this.#index.planAccess.get(key)?.get(foldASCII(plan));
    return included === undefined ? { value: false, reason: 'PLAN_UNKNOWN' } : { value: included, reason: 'PLAN_ACCESS' };
  }
}

/**
 * Builds a flag result, leaving out ids that did not apply.
 *
 * @param value - What the flag answers.
 * @param reason - Which step decided it.
 * @param ruleId - The rule that matched, where one did.
 * @param variantId - The variant assigned, where an experiment assigned one.
 * @returns The result carrying only ids that have a value, so a caller can
 * tell "no rule decided this" from "a rule with an empty id decided it".
 */
function matched(value: boolean, reason: Reason, ruleId: string | undefined, variantId?: string): FlagResult {
  const result: FlagResult = { value, reason };
  if (ruleId) result.ruleId = ruleId;
  if (variantId) result.variantId = variantId;
  return result;
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Indexes one ruleset document and answers evaluations against it without I/O. */
export class Evaluator {
  readonly document: RulesetDocument;
  /** @internal */ readonly flags = new Map<string, Flag>();
  /** @internal */ readonly segments = new Map<string, Segment>();
  /** @internal */ readonly targetPlans = new Map<string, string>();
  /** @internal */ readonly configs = new Map<string, Config>();
  /** @internal */ readonly entitlements = new Map<string, Entitlement>();
  /** @internal */
  readonly planAccess = new Map<string, Map<string, boolean>>();
  readonly #killSwitches = new Map<string, string>();
  readonly #autoDisableAt: number;

  /**
   * Indexes a document so every later evaluation is a lookup, not a scan.
   *
   * @param document - A parsed ruleset whose checksum has been verified.
   */
  constructor(document: RulesetDocument) {
    this.document = document;
    for (const f of document.flags) this.flags.set(f.flagKey, f);
    for (const c of document.configs) this.configs.set(c.configKey, c);
    for (const e of document.entitlements) {
      this.entitlements.set(e.entitlementKey, e);
      const access = Object.entries(e.planAccess).map(([plan, included]) => [foldASCII(plan), included === true] as const);
      this.planAccess.set(e.entitlementKey, new Map(access));
    }
    for (const k of document.killSwitches) this.#killSwitches.set(k.killSwitchKey, k.state);
    for (const s of document.segments) this.segments.set(s.id, s);
    for (const t of document.targets) this.targetPlans.set(t.targetId, t.plan);

    // A timer that cannot be read has passed: maintenance fails open.
    const until = document.maintenanceMode.autoDisableAt;
    if (until === null) {
      this.#autoDisableAt = Infinity;
    } else {
      const at = TIMESTAMP.test(until) ? Date.parse(until) : NaN;
      this.#autoDisableAt = !Number.isNaN(at) && new Date(at).toISOString() === until ? at : -Infinity;
    }
  }

  /**
   * Answers any number of questions about one context, working its facts out
   * once and remembering the flags and segments it has already decided.
   * Asking this evaluator directly starts again for every question.
   *
   * @internal
   */
  for(context: Context | null | undefined): Evaluation {
    return new Evaluation(this, context);
  }

  /** `fallback` is returned only when the flag is not in the document. */
  flag(key: string, context: Context | null | undefined, fallback: boolean): FlagResult {
    return this.for(context).flag(key, fallback, undefined);
  }

  /**
   * Who an EXPERIMENT result was assigned to: the flag's exposure unit and the
   * context's id for it. Undefined when the flag has no experiment.
   */
  exposure(key: string, context: Context | null | undefined): { unit: string; subjectId: string; runId: string } | undefined {
    const experiment = this.flags.get(key)?.experiment;
    if (experiment === undefined || experiment === null) return undefined;
    const subjectId = this.for(context).subject(experiment.exposureUnit);
    if (subjectId === undefined) return undefined;
    // Which run of the experiment this was. A report may wait a day to be
    // delivered, and another run can be live on this flag by then.
    return { unit: experiment.exposureUnit, subjectId, runId: experiment.runId ?? '' };
  }

  /** The running experiments that measure a goal, with the id each one splits this context by. */
  measuring(goal: string, context: Context | null | undefined): { runId: string; subjectId: string }[] {
    const found = [];
    for (const { experiment } of this.flags.values()) {
      if (goal === '' || experiment?.goal !== goal || !experiment.runId) continue;
      const subjectId = this.for(context).subject(experiment.exposureUnit);
      if (subjectId !== undefined) found.push({ runId: experiment.runId, subjectId });
    }
    return found;
  }

  /** A config's value for the context's target, or `fallback` when the config is not in the document. */
  config<T>(key: string, context: Context | null | undefined, fallback: T): ConfigResult<T> {
    return this.for(context).config(key, fallback);
  }


  /**
   * Whether a customer's plan allows a feature.
   *
   * @param key - The entitlement's key.
   * @param context - Facts about the user. The plan is read from `plan`, or
   * from the plan registered for `targetId` when the context omits it.
   * @returns Whether it is allowed, and why. An unknown key is denied.
   */
  entitlement(key: string, context: Context | null | undefined): Result {
    return this.for(context).entitlement(key);
  }


  /** Whether the guarded path is blocked: true while the switch is triggered. */
  killSwitch(key: string): Result {
    const state = this.#killSwitches.get(key);
    if (state === undefined) return { value: false, reason: 'NOT_FOUND' };
    return { value: state === 'triggered', reason: 'KILL_SWITCH' };
  }

  /**
   * Whether requests should be refused at `now` (milliseconds since the epoch).
   * Once autoDisableAt has passed the answer is no, even on a stale document.
   */
  maintenance(now: number): Result {
    return { value: this.document.maintenanceMode.status === 'active' && now < this.#autoDisableAt, reason: 'MAINTENANCE' };
  }
}
