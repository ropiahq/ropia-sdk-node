import type { RulesetDocument } from './document.ts';

export const CHECKED_HEADER = 'x-ropia-checked';

const CLOCKS_APART_MS = 5000;

/** Both clocks: the wall one can be set back, and the steady one stops in sleep. */
export interface Moment {
  wall: number;
  steady: number;
}

export const now = (): Moment => ({ wall: Date.now(), steady: performance.now() });

export function clocksParted(since: Moment): boolean {
  return Math.abs(Date.now() - since.wall - (performance.now() - since.steady)) > CLOCKS_APART_MS;
}

/** `afterMs` counts from when the request arrived, and can be negative. */
interface Word {
  environmentKey: string;
  version: number;
  afterMs: number;
}

function parse(said: unknown): Word | undefined {
  const parts = typeof said === 'string' ? /^(\S+) (\d+) (-?\d+)$/.exec(said) : null;
  return parts === null ? undefined : { environmentKey: parts[1]!, version: Number(parts[2]), afterMs: Number(parts[3]) };
}

export function isElsewhere(said: unknown, held: RulesetDocument | undefined): boolean {
  const word = parse(said);
  return word !== undefined && held !== undefined && word.environmentKey !== held.environmentKey;
}

/** How long ago Ropia itself said the rules held were the newest. Arrival proves nothing. */
export class RulesAge {
  #at: Moment | undefined;
  #environmentKey = '';

  take(said: unknown, asked: Moment, held: RulesetDocument | undefined): void {
    const word = parse(said);
    if (word === undefined || held === undefined) return;
    // Exactly this version: a newer one held means Ropia's database was put back.
    if (word.environmentKey !== held.environmentKey || word.version !== held.version) return;
    const at = {
      wall: Math.min(asked.wall + word.afterMs, Date.now()),
      steady: Math.min(asked.steady + word.afterMs, performance.now()),
    };
    const known = this.ms(held);
    if (known !== null && known <= since(at)) return;
    this.#at = at;
    this.#environmentKey = word.environmentKey;
  }

  checkedAt(held: RulesetDocument | undefined): string | null {
    return this.ms(held) === null ? null : new Date(this.#at!.wall).toISOString();
  }

  ms(held: RulesetDocument | undefined): number | null {
    if (this.#at === undefined || held?.environmentKey !== this.#environmentKey) return null;
    return since(this.#at);
  }
}

function since(at: Moment): number {
  return Math.max(0, Math.ceil(Math.max(Date.now() - at.wall, performance.now() - at.steady)));
}
