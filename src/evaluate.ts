import { createHash } from 'node:crypto';
import type { BoolOverride, Condition, Config, Entitlement, Flag, Rule, RulesetDocument, Segment, Targeting } from './document.ts';

// This file mirrors the reference evaluator in ropia-be
// (internal/ruleset/evaluate.go). conformance/v1 holds the cases both must pass.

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
  | 'PLAN_UNKNOWN'
  | 'KILL_SWITCH'
  | 'MAINTENANCE';

/** What the application knows about the caller. Nested keys are addressed as `user.plan`. */
export type Context = Readonly<Record<string, unknown>>;

export interface Result {
  value: boolean;
  reason: Reason;
}

export interface FlagResult extends Result {
  ruleId?: string;
  variantId?: string;
}

export interface ConfigResult<T = unknown> {
  value: T;
  reason: Reason;
}

const HASH_SPACE = 10000;
const MAX_SEGMENT_DEPTH = 10;
const PLANS = ['Free', 'Pro', 'Enterprise'] as const;
const NO_CONTEXT: Context = Object.freeze({});

/** Thrown inside an evaluation when the document uses a value this SDK does not know. */
const UNKNOWN = new Error('ruleset: document uses a value this evaluator does not know');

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

function plainDecimal(exponent: string): string {
  const negative = exponent.startsWith('-');
  const [mantissa = '', power = '0'] = (negative ? exponent.slice(1) : exponent).split('e-');
  const digits = mantissa.replace('.', '');
  return (negative ? '-0.' : '0.') + '0'.repeat(Number(power) - 1) + digits;
}

// Numbers are written in plain decimal with the fewest digits that round-trip,
// in exponent form only from 1e21 up. JavaScript already does that except
// below 1e-6, where it switches to an exponent.
function stringify(value: unknown): string | undefined {
  switch (typeof value) {
    case 'string':
      return value;
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) return undefined;
      if (value === 0) return '0';
      const text = String(value);
      return text.includes('e-') ? plainDecimal(text) : text;
    }
  }
  return undefined;
}

function isNested(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Nested paths joined with ".". Where two collide, the first in ascending key
// order wins. Of two colliding keys one is always a prefix of the other, so
// the reference's byte order and JavaScript's UTF-16 order agree.
function nestedPaths(context: Context): Map<string, unknown> | null {
  let paths: Map<string, unknown> | null = null;
  const walk = (prefix: string, object: Record<string, unknown>): void => {
    for (const key of Object.keys(object).sort()) {
      const value = object[key];
      const path = prefix + key;
      if (isNested(value)) walk(path + '.', value);
      else if (prefix !== '' && !paths!.has(path)) paths!.set(path, value);
    }
  };
  for (const key in context) {
    if (Object.hasOwn(context, key) && isNested(context[key])) {
      paths = new Map();
      walk('', context);
      break;
    }
  }
  return paths;
}

const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const EDGE_SPACE = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g');

// Trims the Unicode White_Space set. String.prototype.trim differs: it strips
// U+FEFF and keeps U+0085.
function trimSpace(text: string): string {
  if (text === '') return text;
  const first = text.charCodeAt(0);
  const last = text.charCodeAt(text.length - 1);
  return first > 0x20 && first < 0x80 && last > 0x20 && last < 0x80 ? text : text.replace(EDGE_SPACE, '');
}

function lowerASCII(text: string): string {
  return /[A-Z]/.test(text) ? text.replace(/[A-Z]+/g, upper => upper.toLowerCase()) : text;
}

// Simple case folding onto ASCII. Beyond a–z, only the long s and the Kelvin
// sign fold to an ASCII letter.
function foldASCII(text: string): string {
  return lowerASCII(text).replace(/[ſK]/g, c => (c === 'ſ' ? 's' : 'k'));
}

const PLANS_FOLDED = PLANS.map(foldASCII);

// Empty elements are dropped, so an empty value is never listed.
function listed(list: string, value: string): boolean {
  if (value === '') return false;
  if (!list.includes(',')) return trimSpace(list) === value;
  for (const item of list.split(',')) {
    if (trimSpace(item) === value) return true;
  }
  return false;
}

const NUMBER = /^-?[0-9]+(?:\.[0-9]+)?$/;

// The one number form every SDK agrees on: an optional minus sign, digits,
// and optionally a point followed by digits. A number too large for a double
// is not a number.
function parseNumber(text: string): number | undefined {
  if (!NUMBER.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

const VERSION = /^[vV]?([0-9]+(?:\.[0-9]+)*)(?:[-+][^]*)?$/;

// A dotted version: an optional leading "v", then groups of digits. Anything
// from the first "-" or "+" on is ignored. Groups come back without leading
// zeros, so they can be ordered as digit strings of any length.
function parseVersion(text: string): string[] | undefined {
  const match = VERSION.exec(text);
  if (match === null) return undefined;
  const groups = match[1]!.split('.');
  for (let i = 0; i < groups.length; i++) groups[i] = groups[i]!.replace(/^0+/, '');
  return groups;
}

// A missing group counts as zero, so 2.4 equals 2.4.0.
function compareVersions(a: readonly string[], b: readonly string[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function overrideFor(overrides: readonly BoolOverride[], targetId: string): boolean | undefined {
  if (targetId === '') return undefined;
  for (const override of overrides) {
    if (override.targetId === targetId) return override.value;
  }
  return undefined;
}

class Evaluation {
  private readonly index: Evaluator;
  private readonly context: Context;
  private paths: Map<string, unknown> | null | undefined;
  private target: string | undefined;

  constructor(index: Evaluator, context: Context | null | undefined) {
    this.index = index;
    this.context = context ?? NO_CONTEXT;
  }

  // A literal top-level key wins over a nested path with the same name.
  private attribute(name: string): unknown {
    if (Object.hasOwn(this.context, name)) {
      const value = this.context[name];
      if (!isNested(value)) return value;
    }
    if (this.paths === undefined) this.paths = nestedPaths(this.context);
    return this.paths === null ? undefined : this.paths.get(name);
  }

  // An empty id counts as missing: hashing it would put every anonymous
  // caller in one bucket.
  private reserved(key: 'userId' | 'sessionId' | 'targetId'): string | undefined {
    return stringify(this.context[key]) || undefined;
  }

  targetId(): string {
    return (this.target ??= lowerASCII(trimSpace(stringify(this.context['targetId']) ?? '')));
  }

  // An attribute that is missing, null, an array or an object has no value,
  // so only not_exists is true of it. A value the operator cannot read is an
  // error whatever the context holds.
  private condition(c: Condition): boolean {
    const raw = this.attribute(c.attribute);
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

  private rule(r: Rule): boolean {
    const all = r.match === 'all';
    if (!all && r.match !== 'any') throw UNKNOWN;
    if (r.conditions.length === 0) return false;
    for (const c of r.conditions) {
      if (this.condition(c) !== all) return !all;
    }
    return all;
  }

  // Local rule groups are ORed; referenced segments are ANDed. A segment with
  // no rules matches only through its references. Unknown ids and chains
  // deeper than ten never match, which also ends reference cycles.
  private segment(segmentId: string, depth: number): boolean {
    const s = this.index.segments.get(segmentId);
    if (s === undefined || depth > MAX_SEGMENT_DEPTH) return false;
    let local = s.rules.length === 0 && s.referencedSegmentIds.length > 0;
    for (const r of s.rules) {
      if (this.rule(r)) {
        local = true;
        break;
      }
    }
    if (!local) return false;
    for (const reference of s.referencedSegmentIds) {
      if (!this.segment(reference, depth + 1)) return false;
    }
    return true;
  }

  /** The id of the rule or segment that matched, or undefined. */
  private targeting(t: Targeting): string | undefined {
    switch (t.mode) {
      case 'segment':
        return t.segmentId !== null && this.segment(t.segmentId, 1) ? t.segmentId : undefined;
      case 'rules':
        for (const r of t.rules) {
          if (this.rule(r)) return r.id;
        }
        return undefined;
    }
    throw UNKNOWN;
  }

  flag(key: string, fallback: boolean, visiting: Set<string> | undefined): FlagResult {
    const f = this.index.flags.get(key);
    if (f === undefined) return { value: fallback, reason: 'NOT_FOUND' };
    try {
      return this.resolve(f, visiting);
    } catch {
      return { value: f.defaultFallback === 'on', reason: 'ERROR' };
    }
  }

  private resolve(f: Flag, visiting: Set<string> | undefined): FlagResult {
    if (f.prerequisiteFlagKeys.length > 0) {
      visiting ??= new Set();
      visiting.add(f.flagKey);
      try {
        for (const prerequisite of f.prerequisiteFlagKeys) {
          if (visiting.has(prerequisite) || !this.flag(prerequisite, false, visiting).value) {
            return { value: false, reason: 'PREREQUISITE_FAILED' };
          }
        }
      } finally {
        visiting.delete(f.flagKey);
      }
    }
    const override = overrideFor(f.overrides, this.targetId());
    if (override !== undefined) return { value: override, reason: 'TARGET_OVERRIDE' };
    if (!f.enabled) return { value: false, reason: 'ENVIRONMENT_OFF' };

    let ruleId: string | undefined;
    if (f.targeting !== null) {
      ruleId = this.targeting(f.targeting);
      if (ruleId === undefined) {
        switch (f.targeting.noMatch) {
          case 'on':
          case 'environment':
            return { value: true, reason: 'NO_MATCH' };
          case 'off':
            return { value: false, reason: 'NO_MATCH' };
        }
        throw UNKNOWN;
      }
    }
    if (f.experiment !== null) {
      const x = f.experiment;
      let unit: string | undefined;
      switch (x.exposureUnit) {
        case 'user_id':
          unit = this.reserved('userId');
          break;
        case 'session_id':
          unit = this.reserved('sessionId');
          break;
        case 'tenant_id':
          unit = this.reserved('targetId');
          break;
        default:
          throw UNKNOWN;
      }
      if (unit === undefined) return matched(false, 'ASSIGNMENT_ID_MISSING', ruleId);
      const [control, treatment] = x.variants;
      if (x.variants.length !== 2 || control === undefined || treatment === undefined || control.id !== 'control') throw UNKNOWN;
      return point('experiment', f.flagKey, f.salt, unit) < control.trafficPercent * 100
        ? matched(false, 'EXPERIMENT', ruleId, control.id)
        : matched(true, 'EXPERIMENT', ruleId, treatment.id);
    }
    if (f.rollout !== null) {
      const percentage = f.rollout.percentage;
      if (percentage <= 0) return matched(false, 'ROLLOUT', ruleId);
      if (percentage >= 100) return matched(true, 'ROLLOUT', ruleId);
      const unit = this.reserved('userId');
      if (unit === undefined) return matched(false, 'ASSIGNMENT_ID_MISSING', ruleId);
      return matched(point('rollout', f.flagKey, f.salt, unit) < percentage * 100, 'ROLLOUT', ruleId);
    }
    return matched(true, 'ELIGIBLE', ruleId);
  }

  /** The id an experiment assigns by, as it was hashed. */
  subject(unit: string): string | undefined {
    switch (unit) {
      case 'user_id':
        return this.reserved('userId');
      case 'session_id':
        return this.reserved('sessionId');
      case 'tenant_id':
        return this.reserved('targetId');
    }
    return undefined;
  }

  /** The caller's plan: the context's own, else the registered target's. */
  plan(): string | undefined {
    const raw = stringify(this.context['plan']) ?? this.index.targetPlans.get(this.targetId());
    if (raw === undefined) return undefined;
    const at = PLANS_FOLDED.indexOf(foldASCII(raw));
    return at < 0 ? undefined : PLANS[at];
  }
}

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
  private readonly configs = new Map<string, Config>();
  private readonly entitlements = new Map<string, Entitlement>();
  private readonly killSwitches = new Map<string, string>();
  private readonly autoDisableAt: number;

  constructor(document: RulesetDocument) {
    this.document = document;
    for (const f of document.flags) this.flags.set(f.flagKey, f);
    for (const c of document.configs) this.configs.set(c.configKey, c);
    for (const e of document.entitlements) this.entitlements.set(e.entitlementKey, e);
    for (const k of document.killSwitches) this.killSwitches.set(k.killSwitchKey, k.state);
    for (const s of document.segments) this.segments.set(s.id, s);
    for (const t of document.targets) this.targetPlans.set(t.targetId, t.plan);

    // A timer that cannot be read has passed: maintenance fails open.
    const until = document.maintenanceMode.autoDisableAt;
    if (until === null) {
      this.autoDisableAt = Infinity;
    } else {
      const at = TIMESTAMP.test(until) ? Date.parse(until) : NaN;
      this.autoDisableAt = !Number.isNaN(at) && new Date(at).toISOString() === until ? at : -Infinity;
    }
  }

  /** `fallback` is returned only when the flag is not in the document. */
  flag(key: string, context: Context | null | undefined, fallback: boolean): FlagResult {
    return new Evaluation(this, context).flag(key, fallback, undefined);
  }

  /**
   * Who an EXPERIMENT result was assigned to: the flag's exposure unit and the
   * context's id for it. Undefined when the flag has no experiment.
   */
  exposure(key: string, context: Context | null | undefined): { unit: string; subjectId: string } | undefined {
    const unit = this.flags.get(key)?.experiment?.exposureUnit;
    if (unit === undefined) return undefined;
    const subjectId = new Evaluation(this, context).subject(unit);
    return subjectId === undefined ? undefined : { unit, subjectId };
  }

  /** A config's value for the context's target, or `fallback` when the config is not in the document. */
  config<T>(key: string, context: Context | null | undefined, fallback: T): ConfigResult<T> {
    const c = this.configs.get(key);
    if (c === undefined) return { value: fallback, reason: 'NOT_FOUND' };
    if (c.overrides.length > 0) {
      const targetId = new Evaluation(this, context).targetId();
      if (targetId !== '') {
        for (const override of c.overrides) {
          if (override.targetId === targetId) return { value: override.value as T, reason: 'TARGET_OVERRIDE' };
        }
      }
    }
    return { value: c.value as T, reason: 'ENVIRONMENT_DEFAULT' };
  }

  entitlement(key: string, context: Context | null | undefined): Result {
    const e = this.entitlements.get(key);
    if (e === undefined) return { value: false, reason: 'NOT_FOUND' };
    const evaluation = new Evaluation(this, context);
    const override = overrideFor(e.overrides, evaluation.targetId());
    if (override !== undefined) return { value: override, reason: 'TARGET_OVERRIDE' };
    if (!e.active) return { value: false, reason: 'INACTIVE' };
    const plan = evaluation.plan();
    if (plan === undefined) return { value: false, reason: 'PLAN_UNKNOWN' };
    return { value: e.planAccess[plan] === true, reason: 'PLAN_ACCESS' };
  }

  /** Whether the guarded path may run. A switch that is not in the document is on. */
  /** Whether the guarded path is blocked: true while the switch is triggered. */
  killSwitch(key: string): Result {
    const state = this.killSwitches.get(key);
    if (state === undefined) return { value: false, reason: 'NOT_FOUND' };
    return { value: state === 'triggered', reason: 'KILL_SWITCH' };
  }

  /**
   * Whether requests should be refused at `now` (milliseconds since the epoch).
   * Once autoDisableAt has passed the answer is no, even on a stale document.
   */
  maintenance(now: number): Result {
    return { value: this.document.maintenanceMode.status === 'active' && now < this.autoDisableAt, reason: 'MAINTENANCE' };
  }
}
