# Ropia Node SDK Workflow

The build standard for `@ropia/node`, and the gate every file passes before it
is committed.

`docs/SDK_API.md` is the contract every Ropia SDK follows, whatever the
language, and says what the public API is called. This document says what a
file must be true of to earn its commit.

## How this is used

Before a file is committed, read it against this document. Every rule, not the
ones that come to mind. A file that fails a rule is not committed until it
passes, or until the exception is written below in this document and says why.
An exception never goes in the file itself: a note about an exception to this
standard is written for people who have read it, and belongs beside it.

The gate is per file, not per change. A file you touched for one line is read
whole, because that is the moment its problems are cheapest to fix.

## 1. Structure

**One job per file.** A file does one thing and its name says which. If you
cannot name it without "and", "utils", "helpers" or "common", it is doing more
than one job.

**Split by concern, not by size.** Two files that must change together are one
concern and belong together. Cutting a file in half at line 200 to meet a
number makes the code worse, not better.

**No file over 200 lines.** Past that, a file is almost always holding more
than one job. Treat it as a defect to be fixed, not a limit to squeeze under.
It is not a licence to break the first rule either: a file that genuinely
needs more goes on the list below, and that is rarer than it feels.

**Names say exactly what is inside.** A reader should know what a file, type
or function contains before opening it. Precision beats brevity.

Test data, fixtures and generated files are exempt. They are data, not jobs.

A file that genuinely needs more is listed below rather than carrying a note
about it. This repository is public, and a reader opening a file should meet
the code, not our housekeeping. Nothing goes on this list without a reason
someone else would accept.

- `src/evaluate.ts` — deciding an evaluation. The value helpers every SDK
  must match byte for byte now live in `compare.ts`; what is left is one
  decision procedure, from prerequisites through targeting to rollouts and
  experiments, whose order `conformance/v1` pins step by step.
- `src/document.ts` — the ruleset wire format. The document's shape, the
  patch that transforms it and the code that applies one are defined in terms
  of each other: adding a collection changes all three together.
- `src/feed.ts` — keeping one ruleset current. The stream and the poll paths
  share the version held, whether a stream may resume, and how a document is
  taken into use. Split them and the two files still only change together.
- `src/client.ts` — the SDK's public surface. Every method reads the same
  private state, so any split scatters the object a caller holds across files
  that could still only change together.
- `src/reporter.ts` — getting one batch to Ropia. The open window, the queue
  of batches still to send, how long a refused one is kept and what closing
  does to all three are one delivery policy. Moving a few lines into a helper
  would not separate a concern, only hide half of one.
- `src/telemetry.ts` — one window of counts. The counters, the bounds on each
  of them and the handover that empties them all at once are defined against
  each other: a window that transferred some counters and reset others would
  report numbers that never existed together.

## 2. Documentation

Every exported function, class and method has a TSDoc block. So does every
internal one that has a side effect, a non-obvious constraint, or a return
value whose meaning is not already in its type.

A constructor is the exception. It earns a block only when it does more than
take the parameters its class already documents: starting work, rejecting an
argument, or applying a default worth knowing. Assigning fields does not.

A TSDoc block says what the signature cannot:

- what the function throws, and when;
- what it mutates or keeps between calls;
- what the return value means, when the type does not say;
- the unit, the bound, or the condition a number carries.

Do not repeat types in `@param`. TypeScript owns the types; a second copy goes
stale. Write `@param count - How many to keep.`, never `@param {number} count`.

Bad, because every word is already in the signature:

```ts
/** Runs a command and returns a string. */
async function run(command: string, args: string[]): Promise<string> {}
```

Good, because none of it is:

```ts
/**
 * Runs a command to completion in the backend checkout. Nothing blocks the
 * event loop, so a backend that is already running keeps draining its output.
 *
 * @param command - Executable to run, found on `PATH`.
 * @param args - Arguments passed to it, unquoted.
 * @returns Everything the command wrote to stdout.
 * @throws If it exits non-zero. Its stderr has already gone to ours.
 */
```

A TSDoc block on anything `index.ts` exports is customer-facing writing. It is
what someone sees in an editor tooltip while deciding whether to use Ropia, and
it ships with the package. Notes to ourselves stay out of it: how a file is
organised, an exception to a rule here, or anything left to do belongs in a
`//` comment, which no tooltip shows.

Nothing at the top of a file talks about the file: its length, how it is
organised, or why it is an exception. A doc comment attached to a declaration
is documentation, not that.

No file header that repeats documentation living elsewhere. If the README or
`CONTRIBUTING.md` already says what a file needs, how to run it, or what it
touches, the header is a second copy to keep in step. Delete it, and move
anything it alone carried into the document that owns it.

## 3. Comments

Delete the comment, then ask whether the code still defends itself. If a
competent reader could now remove or simplify that line without knowing they
had broken something, the comment is load-bearing. If the code already says it,
the comment is a second copy that will rot.

Keep a comment for what is invisible at the line it sits above:

- a runtime behaviour you cannot see locally;
- a way the code corrupts or loses data if changed;
- a timing or ordering constraint imposed from outside;
- a deliberate tradeoff, with the condition that would reverse it.

Cut a comment that restates the code, repeats a TSDoc block a few lines up,
explains an ordering the code already makes plain, or copies a rule out of a
standard this repository already follows. The standard is the one copy.

Earns its place, because the clause it guards reads as redundant and deleting
it brings back a hang:

```ts
// signalCode, not just exitCode: a process killed by a signal reports a null
// exitCode, and waiting for an 'exit' it already emitted never returns.
if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
```

Does not, because the line below says it and the declaration above said it too:

```ts
// Close every client, not just the first one.
await Promise.allSettled(clients.map(made => made.close()));
```

Remove a comment the moment the behaviour it describes changes.
**No comment over two lines.** Not a style preference: a fact that needs more
than two is either several facts, where one of them is the one that matters,
or it belongs in the doc block of the thing it describes, where a tooltip
shows it. A comment sitting on a single property or argument is one line or
none. This is checkable without taste:

```
awk '/^[[:space:]]*\/\//{if(!n)s=FNR;n++;next}{if(n){if(n>2)print FILENAME":"s" ("n" lines)";n=0}}' src/*.ts
```


## 4. Fail fast, never hang

A failure must be loud and quick. Code that hangs turns a test failure into a
stuck job and an SDK fault into a stuck customer process.

- Every wait has a stated end. A poll loop takes a timeout and throws a message
  naming what it waited for.
- Every `fetch` carries `AbortSignal.timeout`. Node applies no short default,
  so a server that accepts and never answers stalls for minutes. The one
  exception is the stream in `src/feed.ts`, which is meant to stay open for
  hours: it carries a watchdog reset by every byte instead, which bounds the
  wait for the first bytes as well, where a deadline on the whole request
  would end a stream that is working.
- Stopping a process escalates. Ask politely, then force it, then stop waiting.
- A resource is registered for release where it is created, not where the happy
  path ends. An error between the two must not leak it.
- Cleanup reports its own trouble rather than throwing over the failure that
  caused it. The first error is the one worth reading.
- A guard that tests one field asks whether a second field carries the same
  state. `exitCode` without `signalCode` is the shape of this bug.

## 5. Use the platform

Reach for what Node and the language already give before writing your own:

- `node:timers/promises` for waiting, with `{ ref: false }` where a timer must
  not hold the process open;
- `node:events` `once` for a one-shot event, never a hand-rolled promise;
- `AbortSignal.timeout` and `AbortSignal.any` for bounds and cancellation;
- `stream.setEncoding` so a character split across chunks is not corrupted.

Private members use `#`, never TypeScript's `private`. `private` is erased at
compile time, so at runtime the member is an ordinary public property: a
consumer can read it, `Object.keys` lists it and `JSON.stringify` writes it
out. The client's headers carry the credential, so an application that logged
its own client would log the secret. `#` is enforced by the engine, and it
survives the type stripping this repository runs on.

No non-null assertion. `value!` says a reader is wrong without saying why.
Narrow the type, or throw an error that names what was missing.

In a test, assert the precondition instead. `assert.ok(batch, 'closing should
have sent a batch')` both checks it and narrows the type, and it turns
`Cannot read properties of undefined` into a sentence naming what did not
happen.

No `any` on anything exported. Where an inert payload is genuinely untyped, its
TSDoc says who is responsible for its shape.

This repository is hand-formatted, and no formatter runs over it. Prettier
cannot keep a one-line method body or a hand-wrapped argument list, so it
grows every file here: `document.ts` by sixty lines, `evaluate.ts` by
thirty-five, and several past the limit section 1 sets. `.prettierignore`
holds the whole repository for that reason, and `.editorconfig` records the
settings the source already follows — two spaces, LF, a final newline.
Reformatting is a change to be decided, not something a stray command does on
the way past.

## 6. Verification

Run it. Reading the code is not evidence, and neither is a type that compiles.

Match the check to what could actually break:

- any source change: `npm run typecheck` and `npm test`;
- behaviour that crosses the wire, a process boundary or a reconnect:
  `npm run e2e`;
- a change to evaluation: the conformance suite, which `npm test` runs;
- comments or prose only: typecheck is enough, and say so.

When a defect is fixed, run the failure it used to cause and show that it is
gone. A fix with no demonstration is a claim.

State what was run and what was not. An unrun gate named plainly is fine; an
unrun gate left unmentioned is not.

## Definition of done

A file earns its commit when:

- it does one job, named accurately, within the line limit or with a stated
  reason;
- every function that needs a TSDoc block has one, and each block says
  something the signature cannot;
- every comment left in it would be missed if deleted;
- every wait, request and shutdown has a stated end;
- every resource it creates is released however the path ends;
- it uses the platform's own primitives rather than hand-rolled equivalents;
- it carries no non-null assertion and no exported `any`;
- the checks that could fail for it have been run, and the ones that were not
  run are named.

Compiling is necessary, not sufficient.

## Enforcement bias

When in doubt:

- choose a loud failure over a quiet one;
- choose a bound over an open wait;
- choose deleting a comment over keeping one that might matter;
- choose the platform's primitive over your own;
- choose running the check over reasoning about it;
- choose fixing the file you touched over leaving it as you found it.
