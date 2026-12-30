import { createHash } from 'node:crypto';

import type { RulesetDocument } from '../src/document.ts';

/**
 * Renders a value the way the server does when it computes a checksum: object
 * keys in ascending order, no whitespace.
 *
 * @param value - Anything JSON can hold.
 * @returns Its canonical JSON.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

/** The collections a test wants to put in a document. Anything left out is empty. */
export interface Content {
  environmentKey?: string;
  flags?: unknown[];
  configs?: unknown[];
  entitlements?: unknown[];
  killSwitches?: unknown[];
  segments?: unknown[];
  targets?: unknown[];
  maintenanceMode?: unknown;
}

/**
 * Builds a flag with everything switched off, for a test to vary one field of.
 *
 * @param flagKey - The flag's key.
 * @param enabled - Whether the environment has it on.
 * @returns The flag, shaped as the server sends it.
 */
export function flag(flagKey: string, enabled: boolean): unknown {
  return {
    availableOnDevices: false, defaultFallback: 'off', enabled, evaluationLogging: false, experiment: null, flagKey,
    overrides: [], prerequisiteFlagKeys: [], rollout: null, salt: '', targeting: null,
  };
}

/**
 * Builds the canonical document the server would send, with a checksum the
 * SDK will accept.
 *
 * @param version - The version to stamp on it.
 * @param content - The collections to put in it.
 * @returns The document as text, ready to serve.
 */
export function seal(version: number, content: Content = {}): string {
  const body = {
    configs: [], entitlements: [], environment: 'Production', environmentKey: 'env_prod_3f9a1c2b', flags: [], killSwitches: [],
    maintenanceMode: { autoDisableAt: null, config: { httpResponse: '503 Service Unavailable', maintenanceMessage: '', retryAfterSeconds: 300 }, status: 'inactive' },
    schemaVersion: 1, segments: [], targets: [], workspaceId: 'ws_01jbq7c3m9x2v8k4t6h0d5e1fz',
    ...content,
  };
  const checksum = 'sha256:' + createHash('sha256').update(canonical(body)).digest('hex');
  return canonical({ ...body, checksum, publishedAt: '2026-11-04T10:00:00.123Z', version });
}

/** A flag opened to apps on users' devices. */
export function onDevices(flagKey: string, enabled = true): unknown {
  return { ...(flag(flagKey, enabled) as object), availableOnDevices: true };
}

/** A whole document: the collections a test names, and inert defaults for the rest. */
export function document(content: Partial<RulesetDocument>): RulesetDocument {
  return {
    checksum: 'sha256:' + '0'.repeat(64),
    configs: [],
    entitlements: [],
    environment: 'Production',
    environmentKey: 'env_prod_3f9a1c2b',
    flags: [],
    killSwitches: [],
    maintenanceMode: {
      autoDisableAt: null,
      config: { httpResponse: '503 Service Unavailable', maintenanceMessage: '', retryAfterSeconds: 300 },
      status: 'inactive',
    },
    publishedAt: '2026-11-04T10:00:00.123Z',
    schemaVersion: 1,
    segments: [],
    targets: [],
    version: 7,
    workspaceId: 'ws_01jbq7c3m9x2v8k4t6h0d5e1fz',
    ...content,
  } as RulesetDocument;
}
