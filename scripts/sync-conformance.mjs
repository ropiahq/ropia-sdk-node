// Copies the conformance suite from a ropia-be checkout into conformance/v1.
// The backend owns the suite; this repository keeps a copy so its tests run
// without a backend checkout.
import { cpSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const source = resolve(process.argv[2] ?? process.env.ROPIA_BE_DIR ?? resolve(root, '../ropia-be'), 'sdk-conformance/v1');
const target = resolve(root, 'conformance/v1');

const files = readdirSync(source).filter(name => name.endsWith('.json'));
if (files.length === 0) throw new Error(`no suite files in ${source}`);
rmSync(target, { recursive: true, force: true });
for (const name of files) cpSync(resolve(source, name), resolve(target, name));
console.log(`copied ${files.length} files from ${source}`);
