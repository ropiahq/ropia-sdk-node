/**
 * Rewrites a number JavaScript chose to print in exponent form.
 *
 * @param exponent - A string such as `1e-7`, always with a negative exponent,
 * since only small numbers reach here.
 * @returns The same value in plain decimal, so every SDK compares the same
 * characters.
 */
function plainDecimal(exponent: string): string {
  const negative = exponent.startsWith('-');
  const [mantissa = '', power = '0'] = (negative ? exponent.slice(1) : exponent).split('e-');
  const digits = mantissa.replace('.', '');
  return (negative ? '-0.' : '0.') + '0'.repeat(Number(power) - 1) + digits;
}

/**
 * Renders an attribute as the text a rule compares against.
 *
 * Numbers are written in plain decimal with the fewest digits that round-trip,
 * in exponent form only from 1e21 up. JavaScript already does that except
 * below 1e-6, where it switches to an exponent.
 *
 * @param value - One value from the context.
 * @returns Its text, or undefined when it is of a kind rules cannot match:
 * null, an array, an object, or a number that is not finite.
 */
export function stringify(value: unknown): string | undefined {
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

const SPACE = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const EDGE_SPACE = new RegExp(`^[${SPACE}]+|[${SPACE}]+$`, 'g');

/**
 * Trims the Unicode White_Space set from both ends.
 *
 * `String.prototype.trim` is not the same: it strips U+FEFF and keeps U+0085,
 * so using it here would disagree with the other SDKs.
 *
 * @param text - Any attribute or rule value.
 * @returns It, trimmed. Text that is plainly ASCII at both ends is returned
 * untouched without running the expression.
 */
export function trimSpace(text: string): string {
  if (text === '') return text;
  const first = text.charCodeAt(0);
  const last = text.charCodeAt(text.length - 1);
  return first > 0x20 && first < 0x80 && last > 0x20 && last < 0x80 ? text : text.replace(EDGE_SPACE, '');
}

/**
 * Lowercases A to Z and nothing else.
 *
 * @param text - Any text.
 * @returns It, with ASCII capitals lowered. Text with no capital is returned
 * as it came.
 */
export function lowerASCII(text: string): string {
  return /[A-Z]/.test(text) ? text.replace(/[A-Z]+/g, upper => upper.toLowerCase()) : text;
}

/**
 * Folds text for a case-insensitive comparison.
 *
 * Simple case folding onto ASCII. Beyond A to Z, only the long s and the
 * Kelvin sign fold to an ASCII letter, so those are the only two extras.
 *
 * @param text - Any attribute or rule value.
 * @returns The folded text.
 */
export function foldASCII(text: string): string {
  return lowerASCII(text).replace(/[ſK]/g, c => (c === 'ſ' ? 's' : 'k'));
}

/**
 * Whether a value appears in a comma-separated rule value.
 *
 * @param list - The rule's value, with or without commas.
 * @param value - The attribute to look for, already rendered and folded.
 * @returns Whether it is one of the elements. Empty elements are dropped, so
 * an empty value is never listed.
 */
export function listed(list: string, value: string): boolean {
  if (value === '') return false;
  if (!list.includes(',')) return trimSpace(list) === value;
  for (const item of list.split(',')) {
    if (trimSpace(item) === value) return true;
  }
  return false;
}

const NUMBER = /^-?[0-9]+(?:\.[0-9]+)?$/;

/**
 * Reads the one number form every SDK agrees on: an optional minus sign,
 * digits, and optionally a point followed by digits.
 *
 * @param text - An attribute or rule value as text.
 * @returns The number, or undefined when it is not written that way. A value
 * too large for a double is not a number either.
 */
export function parseNumber(text: string): number | undefined {
  if (!NUMBER.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

const VERSION = /^[vV]?([0-9]+(?:\.[0-9]+)*)(?:[-+][^]*)?$/;

/**
 * Reads a dotted version: an optional leading `v`, then groups of digits.
 * Anything from the first `-` or `+` on is ignored.
 *
 * @param text - An attribute or rule value as text.
 * @returns Its groups without leading zeros, so {@link compareVersions} can
 * order them as digit strings of any length. Undefined when it is not a
 * version.
 */
export function parseVersion(text: string): string[] | undefined {
  const match = VERSION.exec(text);
  const captured = match?.[1];
  if (captured === undefined) return undefined;
  const groups: string[] = [];
  for (const group of captured.split('.')) groups.push(group.replace(/^0+/, ''));
  return groups;
}

/**
 * Orders two versions read by {@link parseVersion}.
 *
 * @param a - The left version's groups.
 * @param b - The right version's groups.
 * @returns -1, 0 or 1. A missing group counts as zero, so 2.4 equals 2.4.0.
 */
export function compareVersions(a: readonly string[], b: readonly string[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
