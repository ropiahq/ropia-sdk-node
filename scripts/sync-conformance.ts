import { cpSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

/**
 * Copies the conformance suite out of a ropia-be checkout, replacing the copy
 * in `conformance/v1`.
 *
 * The new suite is built alongside the old one and swapped in only once every
 * file has been copied, so a checkout that turns out to be wrong leaves the
 * working suite where it was.
 *
 * @param from - A ropia-be checkout holding `sdk-conformance/v1`.
 * @returns How many suite files were copied.
 * @throws If that checkout holds no suite, naming where it looked.
 */
function sync(from: string): number {
  const source = resolve(from, 'sdk-conformance/v1');
  const target = resolve(root, 'conformance/v1');
  const staging = target + '.incoming';

  let names: string[];
  try {
    names = readdirSync(source).filter(name => name.endsWith('.json'));
  } catch {
    throw new Error(`No conformance suite at ${source}. Pass a ropia-be checkout, or set ROPIA_BE_DIR.`);
  }
  if (names.length === 0) throw new Error(`No suite files in ${source}.`);

  rmSync(staging, { recursive: true, force: true });
  try {
    for (const name of names) cpSync(resolve(source, name), resolve(staging, name));
    // The device cases live in their own folder and pin the shape a page is
    // given, which this SDK builds and the browser SDK reads.
    cpSync(resolve(source, 'device'), resolve(staging, 'device'), { recursive: true });
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return names.length;
}

const from = process.argv[2] ?? process.env.ROPIA_BE_DIR ?? resolve(root, '../ropia-be');
try {
  console.log(`Copied ${sync(from)} files from ${resolve(from, 'sdk-conformance/v1')}.`);
} catch (error) {
  // Pointing this at the wrong directory is a typo, not a bug. Say so in one
  // line rather than printing a stack over it.
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
