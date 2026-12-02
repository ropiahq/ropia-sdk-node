import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 1;

export interface BoolOverride {
  targetId: string;
  value: boolean;
}

export interface ValueOverride {
  targetId: string;
  value: unknown;
}

export interface Condition {
  attribute: string;
  /** Folds A–Z on both sides. Means something to the text and list operators only. */
  ignoreCase: boolean;
  operator: string;
  /** Empty for the operators that take none. */
  value: string;
}

export interface Rule {
  conditions: Condition[];
  id: string;
  match: string;
  name: string;
}

export interface Targeting {
  mode: string;
  noMatch: string;
  rules: Rule[];
  segmentId: string | null;
}

/** The share of a flag's audience a rollout gives the feature to. */
export interface Rollout {
  percentage: number;
}

export interface Experiment {
  exposureUnit: string;
  /** Which run of this experiment the ruleset was built for. */
  runId?: string;
  variants: { id: string; trafficPercent: number }[];
}

export interface Flag {
  clientSideEvaluation: boolean;
  defaultFallback: string;
  enabled: boolean;
  evaluationLogging: boolean;
  experiment: Experiment | null;
  flagKey: string;
  overrides: BoolOverride[];
  prerequisiteFlagKeys: string[];
  rollout: Rollout | null;
  salt: string;
  targeting: Targeting | null;
}

export interface Config {
  configKey: string;
  overrides: ValueOverride[];
  type: string;
  value: unknown;
}

export interface Entitlement {
  active: boolean;
  entitlementKey: string;
  overrides: BoolOverride[];
  planAccess: Record<string, boolean>;
}

export interface Segment {
  id: string;
  referencedSegmentIds: string[];
  rules: Rule[];
}

export interface MaintenanceMode {
  autoDisableAt: string | null;
  config: {
    httpResponse: string;
    maintenanceMessage: string;
    retryAfterSeconds: number;
  };
  status: string;
}

export interface RulesetDocument {
  checksum: string;
  configs: Config[];
  entitlements: Entitlement[];
  environment: string;
  environmentKey: string;
  flags: Flag[];
  killSwitches: { killSwitchKey: string; state: string }[];
  maintenanceMode: MaintenanceMode;
  publishedAt: string;
  schemaVersion: number;
  segments: Segment[];
  targets: { plan: string; targetId: string }[];
  version: number;
  workspaceId: string;
}

export class RulesetError extends Error {
  override name = 'RulesetError';
}

const CHECKSUM_HEAD = '{"checksum":"';
const CHECKSUM_LENGTH = 'sha256:'.length + 64;
const VERSION_KEY = ',"version":';
const PUBLISHED_KEY = ',"publishedAt":"';

/**
 * Recovers the bytes the checksum was taken over: the canonical document
 * without its three header fields.
 *
 * The server sends canonical JSON with keys in ascending order, so the headers
 * sit at known places: checksum first, version second to last before
 * workspaceId, publishedAt before schemaVersion. Nothing after publishedAt can
 * hold arbitrary JSON, so searching from the end cannot land inside a config
 * value.
 *
 * @param text - A document exactly as the server sent it, still unparsed.
 * @returns The content to hash, or undefined when the text is not shaped like
 * a document this SDK can verify.
 */
function contentOf(text: string): string | undefined {
  if (!text.startsWith(CHECKSUM_HEAD) || text.charCodeAt(CHECKSUM_HEAD.length + CHECKSUM_LENGTH) !== 0x22) return undefined;
  const afterChecksum = CHECKSUM_HEAD.length + CHECKSUM_LENGTH + 2;
  const version = text.lastIndexOf(VERSION_KEY);
  if (version < 0) return undefined;
  const versionEnd = text.indexOf(',', version + VERSION_KEY.length);
  const published = text.lastIndexOf(PUBLISHED_KEY, version);
  if (versionEnd < 0 || published < afterChecksum) return undefined;
  const publishedEnd = text.indexOf('"', published + PUBLISHED_KEY.length);
  if (publishedEnd < 0 || publishedEnd >= version) return undefined;
  return '{' + text.slice(afterChecksum, published) + text.slice(publishedEnd + 1, version) + text.slice(versionEnd);
}

/**
 * Freezes a value and everything inside it, so a caller handed a config value
 * by reference cannot change what every later caller sees.
 *
 * @param value - Anything. Non-objects are left alone, and so is anything
 * already frozen, which is also what stops a cycle looping for ever.
 */
function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const inner of Object.values(value)) freeze(inner);
}


/**
 * Checks the shape of what a collection holds, before anything is built from
 * it. A checksum proves a document arrived as it was sent; it says nothing
 * about whether the fields are the types this SDK reads. A flag whose
 * `enabled` is the string "false" is truthy to JavaScript and would read as
 * on, so the types are checked rather than assumed.
 *
 * Only what evaluation depends on is checked, and nothing here decides an
 * answer: a field that evaluation already treats as absent or unreadable
 * stays that way, because `sdk-conformance/v1` pins those answers.
 */
function entries(items: unknown[], what: string, check: (item: Record<string, unknown>) => boolean): void {
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item) || !check(item as Record<string, unknown>)) {
      throw new RulesetError(`The ruleset holds ${what} this SDK cannot read.`);
    }
  }
}

/** True when every entry is a string. */
function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

/** True when the overrides are a list of target and boolean pairs. */
function boolOverrides(value: unknown): boolean {
  return Array.isArray(value) && value.every(entry =>
    typeof entry === 'object' && entry !== null &&
    typeof (entry as Record<string, unknown>)['targetId'] === 'string' &&
    typeof (entry as Record<string, unknown>)['value'] === 'boolean');
}

/** Checks every collection the evaluator reads. */
function readable(doc: RulesetDocument): void {
  entries(doc.flags, 'a flag', f =>
    typeof f['flagKey'] === 'string' && typeof f['enabled'] === 'boolean' &&
    strings(f['prerequisiteFlagKeys']) && boolOverrides(f['overrides']));
  entries(doc.configs, 'a config', c =>
    typeof c['configKey'] === 'string' && Array.isArray(c['overrides']) &&
    c['overrides'].every(o => typeof o === 'object' && o !== null &&
      typeof (o as Record<string, unknown>)['targetId'] === 'string'));
  entries(doc.entitlements, 'an entitlement', e =>
    typeof e['entitlementKey'] === 'string' && typeof e['active'] === 'boolean' &&
    boolOverrides(e['overrides']) &&
    typeof e['planAccess'] === 'object' && e['planAccess'] !== null && !Array.isArray(e['planAccess']));
  entries(doc.killSwitches, 'a kill switch', k =>
    typeof k['killSwitchKey'] === 'string' && typeof k['state'] === 'string');
  entries(doc.segments, 'a segment', g =>
    typeof g['id'] === 'string' && Array.isArray(g['rules']) && strings(g['referencedSegmentIds']));
  entries(doc.targets, 'a target', t =>
    typeof t['targetId'] === 'string' && typeof t['plan'] === 'string');
  const maintenance = doc.maintenanceMode as unknown as Record<string, unknown>;
  const config = maintenance['config'];
  if (typeof maintenance['status'] !== 'string' ||
      typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new RulesetError('The ruleset holds a maintenance setting this SDK cannot read.');
  }
}

/**
 * Parses a ruleset document as the server sent it and verifies its checksum.
 * Config values are frozen: they are handed to callers by reference.
 */
export function parseDocument(text: string): RulesetDocument {
  let doc: RulesetDocument;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new RulesetError('The ruleset is not valid JSON.');
  }
  if (typeof doc !== 'object' || doc === null || doc.schemaVersion !== SCHEMA_VERSION) {
    throw new RulesetError(`This SDK reads ruleset schema ${SCHEMA_VERSION}; the server sent ${String(doc?.schemaVersion)}.`);
  }
  if (!Number.isSafeInteger(doc.version) || doc.version < 1 || typeof doc.checksum !== 'string' ||
      !Array.isArray(doc.flags) || !Array.isArray(doc.configs) || !Array.isArray(doc.entitlements) ||
      !Array.isArray(doc.killSwitches) || !Array.isArray(doc.segments) || !Array.isArray(doc.targets) ||
      typeof doc.maintenanceMode !== 'object' || doc.maintenanceMode === null) {
    throw new RulesetError('The ruleset is incomplete.');
  }
  readable(doc);
  const content = contentOf(text);
  if (content === undefined ||
      'sha256:' + createHash('sha256').update(content).digest('hex') !== doc.checksum) {
    throw new RulesetError(`The checksum of ruleset version ${doc.version} does not match its content.`);
  }
  for (const config of doc.configs) {
    freeze(config.value);
    for (const override of config.overrides) freeze(override.value);
  }
  return doc;
}

/** What happened to one collection between two versions. */
export interface Changes<T> {
  /** Keys of the items that are gone. */
  remove: string[];
  /** Items that are new or different, whole. */
  set: T[];
}

/** Turns version `base` of a document into `version`. A collection that did not change is absent. */
export interface RulesetPatch {
  base: number;
  /**
   * The checksum of the document this patch was worked out from. Holding a
   * different document at that version means this patch is for something else.
   */
  baseChecksum?: string;
  checksum: string;
  configs?: Changes<Config>;
  entitlements?: Changes<Entitlement>;
  flags?: Changes<Flag>;
  killSwitches?: Changes<{ killSwitchKey: string; state: string }>;
  maintenanceMode?: MaintenanceMode;
  publishedAt: string;
  segments?: Changes<Segment>;
  targets?: Changes<{ plan: string; targetId: string }>;
  version: number;
}

const COLLECTIONS = ['configs', 'entitlements', 'flags', 'killSwitches', 'segments', 'targets'] as const;

/** Parses a patch as the server sent it. */
export function parsePatch(text: string): RulesetPatch {
  let patch: RulesetPatch;
  try {
    patch = JSON.parse(text);
  } catch {
    throw new RulesetError('The ruleset patch is not valid JSON.');
  }
  if (typeof patch !== 'object' || patch === null || !Number.isSafeInteger(patch.version) || !Number.isSafeInteger(patch.base) ||
      patch.version !== patch.base + 1 || patch.base < 1 || typeof patch.checksum !== 'string' || typeof patch.publishedAt !== 'string') {
    throw new RulesetError('The ruleset patch is incomplete.');
  }
  for (const name of COLLECTIONS) {
    const changes = patch[name];
    if (changes !== undefined && (typeof changes !== 'object' || changes === null || !Array.isArray(changes.set) || !Array.isArray(changes.remove))) {
      throw new RulesetError('The ruleset patch is incomplete.');
    }
  }
  if (patch.maintenanceMode !== undefined && (typeof patch.maintenanceMode !== 'object' || patch.maintenanceMode === null)) {
    throw new RulesetError('The ruleset patch is incomplete.');
  }
  for (const config of patch.configs?.set ?? []) {
    freeze(config.value);
    for (const override of config.overrides) freeze(override.value);
  }
  return patch;
}

/**
 * Applies one collection's changes to the items held.
 *
 * @param items - The collection from the document in use.
 * @param changes - What the patch does to it, or undefined when the patch
 * leaves it alone.
 * @param key - Reads an item's identity, so a changed item replaces the one
 * it supersedes rather than joining it.
 * @returns The collection after the change. The array passed in is not touched.
 */
function merge<T>(items: T[], changes: Changes<T> | undefined, key: (item: T) => string): T[] {
  if (changes === undefined) return items;
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(key(item), item);
  for (const gone of changes.remove) byKey.delete(gone);
  for (const item of changes.set) byKey.set(key(item), item);
  return [...byKey.values()];
}

/**
 * Returns the document a patch makes of the one held. The caller checks that
 * the patch's base is the version held; the document passed in is not changed.
 */
export function applyPatch(doc: RulesetDocument, patch: RulesetPatch): RulesetDocument {
  // The version alone does not say the two sides hold the same document, and
  // a change applied to the wrong one leaves this process with content nobody
  // else has under a version everybody shares. A server too old to say which
  // document it patched sends nothing here, and is taken at its word.
  if (patch.baseChecksum !== undefined && patch.baseChecksum !== doc.checksum) {
    throw new RulesetError(
      `The ruleset patch to version ${patch.version} was worked out from a different version ${patch.base}.`,
    );
  }
  return {
    ...doc,
    checksum: patch.checksum,
    publishedAt: patch.publishedAt,
    version: patch.version,
    configs: merge(doc.configs, patch.configs, c => c.configKey),
    entitlements: merge(doc.entitlements, patch.entitlements, e => e.entitlementKey),
    flags: merge(doc.flags, patch.flags, f => f.flagKey),
    killSwitches: merge(doc.killSwitches, patch.killSwitches, k => k.killSwitchKey),
    segments: merge(doc.segments, patch.segments, s => s.id),
    targets: merge(doc.targets, patch.targets, t => t.targetId),
    maintenanceMode: patch.maintenanceMode ?? doc.maintenanceMode,
  };
}

/** Compares two values, treating an object's keys as unordered. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => same(entry, b[i]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  // Each key has to be one the other object holds itself. Reading `right[key]`
  // alone walks the prototype chain, so a key the other side simply does not
  // have can be answered by `Object.prototype` and compare equal to an empty
  // object. `JSON.parse` makes `__proto__` an ordinary own key, so this needs
  // no hostile input: `{"__proto__":{}}` and `{"x":1}` are both plain parsed
  // JSON, and both have one key.
  return keys.length === Object.keys(right).length
    && keys.every(key => Object.hasOwn(right, key) && same(left[key], right[key]));
}

/** Indexes a collection by the field that names each entry. */
function byKey(items: unknown[], key: string): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const item of items) {
    out.set(String((item as Record<string, unknown>)[key]), item);
  }
  return out;
}

/** Compares one collection of two documents, ignoring the order it is held in. */
function sameCollection(a: unknown[], b: unknown[], key: string): boolean {
  const left = byKey(a, key);
  const right = byKey(b, key);
  if (left.size !== right.size) return false;
  for (const [id, item] of left) {
    if (!right.has(id) || !same(item, right.get(id))) return false;
  }
  return true;
}

/**
 * Whether two documents hold the same rules.
 *
 * This compares what was read, not the text it was read from, so it needs no
 * agreement between SDKs about how a document is written out. The order a
 * collection happens to be held in is not part of the comparison: one built
 * by applying changes to another arrives in a different order and means the
 * same thing.
 */
export function sameRules(a: RulesetDocument, b: RulesetDocument): boolean {
  return sameCollection(a.flags, b.flags, 'flagKey') &&
    sameCollection(a.configs, b.configs, 'configKey') &&
    sameCollection(a.entitlements, b.entitlements, 'entitlementKey') &&
    sameCollection(a.killSwitches, b.killSwitches, 'killSwitchKey') &&
    sameCollection(a.segments, b.segments, 'id') &&
    sameCollection(a.targets, b.targets, 'targetId') &&
    same(a.maintenanceMode, b.maintenanceMode);
}
