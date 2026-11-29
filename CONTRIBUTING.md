# Working on @ropia/node

```sh
npm install
npm test            # unit tests and the conformance suite
npm run typecheck
npm run build       # dist/
```

Tests run the TypeScript sources directly, which needs Node 23.6 or later.
The published package needs only Node 22.

## The API standard

The public API follows `ropia-be/docs/SDK_API.md`, the standard every Ropia
SDK is held to. `@ropia/node` is the reference implementation: where the two
disagree, one of them is wrong. Read it before changing a name here.

`docs/CODE_SHAPE.md` governs how the files are organised.

## Conformance

Every Ropia SDK must reach the same answer for the same rules and context.
`conformance/v1` is a copy of the suite the backend owns in
`ropia-be/sdk-conformance/v1`, and `test/conformance.test.ts` runs every case
against `src/evaluate.ts`. After the backend's suite changes:

```sh
npm run conformance:sync
```

```sh
npm run conformance:sync -- /path/to/ropia-be
```

Without an argument it syncs from `../ropia-be`.

## End to end

```sh
npm run e2e
```

Needs Docker, Go, and a `ropia-be` checkout beside this one, or `ROPIA_BE_DIR`.

It builds the backend and runs it against the development stack on a database
of its own: `ropia_e2e`, dropped and recreated on every run. No other database
is touched. It then creates a workspace, a
flag and a credential through the console API, and checks that this SDK
follows a flag change, a backend restart, a refused secret and a credential
that was turned off. It also checks that the console sees this process in SDK
Health, with its counts.
