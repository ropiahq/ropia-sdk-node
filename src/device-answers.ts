import type { Evaluator, Reason } from './evaluate.ts';
import type { Context } from './types.ts';

/**
 * One answer a device is given: what was decided and the reason code, and
 * nothing about how it was reached. No rule, segment, target, salt,
 * prerequisite or plan grant reaches a device.
 */
export interface DeviceAnswer {
  reason: Reason;
  ruleId: string | null;
  value: boolean;
  variantId: string | null;
}

export interface DeviceConfigAnswer {
  reason: Reason;
  value: unknown;
}

export interface DeviceMaintenance {
  httpResponse: string;
  message: string;
  refuseRequests: boolean;
  retryAfterSeconds: number;
}

/**
 * What an app on a user's device is given. `POST /v1/device/resolve` answers
 * with this and `answersForDevice` builds the same thing, so a page that
 * starts from one can refresh from the other.
 *
 * `entitlements` is null, never empty, where the facts about this user are
 * not trusted. An absence somebody can see beats an empty object nobody can
 * tell apart from "you have none".
 */
export interface DeviceAnswers {
  configs: Record<string, DeviceConfigAnswer>;
  /** Null where the facts about this user are not trusted. */
  entitlements: Record<string, DeviceAnswer> | null;
  environment: string;
  flags: Record<string, DeviceAnswer>;
  generatedAt: string;
  killSwitches: Record<string, boolean>;
  maintenance: DeviceMaintenance;
  refreshAfterSeconds: number;
  rulesAgeMs?: number | null;
  rulesCheckedAt?: string | null;
  version: number;
}

/**
 * What goes into a set of device answers.
 *
 * A page that asks again through a device key which does not use signed
 * contexts is given `entitlements: null`, so what the first paint showed
 * would vanish. Pair `entitlements` with `signedContextForDevice`, or pass
 * false and show nothing a user is entitled to until they have signed in.
 */
export interface DeviceAnswersOptions {
  /** Whether the page may be told what this user is entitled to. True by default. */
  entitlements?: boolean;
  /** When these answers were made. Defaults to now. */
  now?: Date;
}

/**
 * How long a device may hold its answers before it asks again.
 *
 * This is the interval, not a bound. How long a change actually takes to
 * reach a page also depends on the request, on what happens when one is
 * refused, and on whether anybody is looking at the tab, none of which
 * anything here decides.
 */
export const REFRESH_AFTER_SECONDS = 30;

/** RFC 3339 in UTC, to the second: what Ropia writes and what it reads. */
export function rfc3339(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function answerOf(result: { value: boolean; reason: Reason; ruleId?: string; variantId?: string }): DeviceAnswer {
  return {
    reason: result.reason,
    ruleId: result.ruleId ?? null,
    value: result.value,
    variantId: result.variantId ?? null,
  };
}

/**
 * Builds everything a device may see, in one pass over the rules this process
 * already holds. Makes no request to Ropia.
 *
 * A key whose switch for apps on users' devices is off is left out
 * altogether, so it reaches the page as NOT_FOUND rather than as a value
 * somebody can read out of the HTML.
 *
 * A context is the application's own object and may throw when it is read.
 * One answer that cannot be decided is given the same ERROR it would get from
 * `configDetail` or `isAllowedDetail`, and the page keeps all the others.
 */
export function deviceAnswers(
  evaluator: Evaluator,
  version: number,
  context: Context | null | undefined,
  options: DeviceAnswersOptions = {},
): DeviceAnswers {
  const document = evaluator.document;
  const now = options.now ?? new Date();
  // One of these for the whole set, not one per key: it reads the context
  // once and remembers the flags and segments it has already decided.
  const about = evaluator.for(context);
  const flags: Record<string, DeviceAnswer> = {};
  for (const flag of document.flags) {
    // Only a literal true lets a key leave the server. A document that says
    // anything else about a key says nothing this may act on.
    if (flag.availableOnDevices !== true) continue;
    flags[flag.flagKey] = answerOf(about.flag(flag.flagKey, false, undefined));
  }
  const configs: Record<string, DeviceConfigAnswer> = {};
  for (const config of document.configs) {
    if (config.availableOnDevices !== true) continue;
    try {
      const result = about.config<unknown>(config.configKey, null);
      configs[config.configKey] = { reason: result.reason, value: result.value };
    } catch {
      configs[config.configKey] = { reason: 'ERROR', value: null };
    }
  }
  const killSwitches: Record<string, boolean> = {};
  for (const kill of document.killSwitches) {
    if (kill.availableOnDevices !== true) continue;
    killSwitches[kill.killSwitchKey] = evaluator.killSwitch(kill.killSwitchKey).value;
  }
  let entitlements: Record<string, DeviceAnswer> | null = null;
  if (options.entitlements !== false) {
    entitlements = {};
    for (const entitlement of document.entitlements) {
      if (entitlement.availableOnDevices !== true) continue;
      try {
        entitlements[entitlement.entitlementKey] = answerOf(about.entitlement(entitlement.entitlementKey));
      } catch {
        entitlements[entitlement.entitlementKey] = { reason: 'ERROR', ruleId: null, value: false, variantId: null };
      }
    }
  }
  return {
    configs,
    entitlements,
    environment: document.environmentKey,
    flags,
    generatedAt: rfc3339(now),
    killSwitches,
    maintenance: maintenanceIn(document, evaluator.maintenance(now.getTime()).value),
    refreshAfterSeconds: REFRESH_AFTER_SECONDS,
    version,
  };
}

/**
 * Every set of answers gets a maintenance object of its own. Hand out one
 * shared object instead and a caller who changes what it was given changes
 * what the next caller, in any client in this process, is told.
 */
function maintenanceIn(document: Evaluator['document'], active: boolean): DeviceMaintenance {
  if (!active) return { httpResponse: '', message: '', refuseRequests: false, retryAfterSeconds: 0 };
  const config = document.maintenanceMode.config;
  return {
    httpResponse: config.httpResponse,
    message: config.maintenanceMessage,
    refuseRequests: true,
    retryAfterSeconds: config.retryAfterSeconds,
  };
}
