import type { Result } from './evaluate.ts';

export interface AllowedOptions {
  /** In ms: give it 60000 or more, and twice `pollIntervalMs` when polling. Unset, an old answer is still given. */
  denyUnlessCheckedWithinMs?: number;
}

export interface AllowedResult extends Result {
  /** How long ago Ropia last said these rules are the newest, or null if it never has. */
  rulesAgeMs: number | null;
}

export function decideAllowed(known: Result, rulesAgeMs: number | null, options?: AllowedOptions): AllowedResult {
  const within = options?.denyUnlessCheckedWithinMs;
  // Asked this way round so that a limit which is not a number denies.
  const recent = within === undefined || (rulesAgeMs !== null && rulesAgeMs <= within);
  return known.value && !recent ? { value: false, reason: 'RULES_TOO_OLD', rulesAgeMs } : { ...known, rulesAgeMs };
}
