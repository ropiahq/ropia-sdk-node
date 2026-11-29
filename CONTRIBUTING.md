# Working on @ropia/node

```sh
npm install
npm test            # unit tests and the conformance suite
npm run typecheck
npm run build       # dist/
```

Everything above runs from a clone of this repository alone.

Tests run the TypeScript sources directly, which needs Node 23.6 or later.
The published package needs only Node 22.

## What governs the code

`docs/SDK_API.md` is the contract every Ropia SDK follows, whatever the
language: what each call is named, which way round a `true` reads, and what
the options are called. `@ropia/node` is the reference implementation, so
where it and the contract disagree, one of them is wrong. Read it before
changing a name here.

`WORKFLOW.md` is the standard every file meets before it is committed: how
files are organised, what has to be documented, which comments earn their
place, and what has to be run to prove a change.

## Conformance

Every Ropia SDK must reach the same answer for the same rules and the same
facts about a user. `conformance/v1` holds the suite that pins this, and
`test/conformance.test.ts` runs every case against `src/evaluate.ts`. It is
part of `npm test`, so a change that moves an answer fails there first.

Ropia's backend owns both the suite and `docs/SDK_API.md`; the copies here are
what this repository is held to. Bringing a newer suite across needs a checkout
of that repository, so this part is for maintainers:

```sh
npm run conformance:sync -- /path/to/ropia-be
```

Without an argument it looks for `../ropia-be`.

## End to end

```sh
npm run e2e
```

For maintainers. It needs Docker, Go, and a checkout of Ropia's backend beside
this one, or `ROPIA_BE_DIR`, so it does not run from a clone of this
repository alone.

It builds the backend and runs it against the development stack on a database
of its own: `ropia_e2e`, dropped and recreated on every run. No other database
is touched. It then creates a workspace, a flag and an SDK credential through
the console API, and checks that this SDK takes a flag change, keeps answering
while the backend is down, resumes without losing its ruleset, refuses a wrong
secret, and stops once its credential is turned off. It also checks that the
console sees the process in SDK Health, with its evaluation counts.
