import type { Result } from './evaluate.ts';

export interface KillSwitchOptions {
  /** In ms: give it 60000 or more, and twice `pollIntervalMs` when polling. Unset, an unknown switch lets the path run. */
  blockUnlessCheckedWithinMs?: number;
}

export interface KillSwitchResult {
  /** True when the path should not run. */
  value: boolean;
  reason: 'KILL_SWITCH' | 'NOT_FOUND' | 'RULES_TOO_OLD';
  /** How long ago Ropia last said these rules are the newest, or null if it never has. */
  rulesAgeMs: number | null;
}

export function decideKillSwitch(known: Result, rulesAgeMs: number | null, options?: KillSwitchOptions): KillSwitchResult {
  const reason = known.reason === 'NOT_FOUND' ? 'NOT_FOUND' : 'KILL_SWITCH';
  const within = options?.blockUnlessCheckedWithinMs;
  if (known.value || within === undefined) return { value: known.value, reason, rulesAgeMs };
  if (reason === 'NOT_FOUND') return { value: true, reason, rulesAgeMs };
  // Asked this way round so that a limit which is not a number blocks.
  if (rulesAgeMs !== null && rulesAgeMs <= within) return { value: false, reason, rulesAgeMs };
  return { value: true, reason: 'RULES_TOO_OLD', rulesAgeMs };
}
