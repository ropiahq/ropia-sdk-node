# @ropia/node

The Ropia server SDK for Node.js and TypeScript. It keeps one ruleset in memory
and answers every evaluation from it: no network call, no `await`, no throw.
If Ropia cannot be reached, the application keeps running on the last ruleset
it received, or on the fallbacks in its own code.

Private and unpublished. No runtime dependencies. Node 22 or later.

Its public API follows `ropia-be/docs/SDK_API.md`, the standard every Ropia
SDK is held to. Read that before changing a name here.

## Use

Create one client when the application starts.

```ts
import { Ropia } from '@ropia/node';

export const ropia = new Ropia({
  clientId: process.env.ROPIA_CLIENT_ID!,
  clientSecret: process.env.ROPIA_CLIENT_SECRET!,
  app: { name: 'checkout-api', region: process.env.AWS_REGION },
});

await ropia.connect();
```

The Client ID and Client Secret come from an API key in the Ropia console. A
key belongs to one environment, so the SDK needs no environment setting.

There is no address to set either. The SDK talks to `https://api.ropia.co`
unless you pass `baseUrl`, which you only do to reach a relay inside your
network or a Ropia you host yourself.

`connect()` resolves `true` once a ruleset is held, or `false` after five
seconds while the SDK keeps trying in the background. It never rejects.

Then ask wherever the application makes a decision:

```ts
const context = { userId: user.id, targetId: account.id, plan: account.plan, country: 'DE' };

if (ropia.isOn('new-checkout', context)) {
  // new path
}

const limit = ropia.config('upload-limit-mb', 25, context);

if (!ropia.isAllowed('sso', context)) return forbidden();

if (ropia.isKilled('payments-provider-b')) return useProviderA();

const maintenance = ropia.maintenance();
if (maintenance.refuseRequests) {
  return new Response(maintenance.message, { status: 503, headers: { 'Retry-After': String(maintenance.retryAfterSeconds) } });
}
```

Call `await ropia.close()` when the application shuts down. The open stream
keeps the process alive until then.

## Evaluations

| Call | Returns | While unknown |
| --- | --- | --- |
| `isOn(key, context?, whenUnknown = false)` | `boolean` | `whenUnknown` |
| `config(key, whenUnknown, context?)` | the config's value | `whenUnknown` |
| `isAllowed(key, context?)` | `boolean` | `false` |
| `isKilled(key)` | `true` while the switch is triggered | `false`: the path is not blocked |
| `maintenance()` | `{ refuseRequests, message, httpResponse, retryAfterSeconds }` | does not refuse |

"Unknown" means no ruleset has arrived yet, or the key is not in it. A fallback
is never used for a key the ruleset knows.

`isOnDetail`, `configDetail` and `isAllowedDetail` take the same arguments
and also return the `reason`, and for flags the `ruleId` and `variantId` that
decided it.

Config values are shared and frozen. Copy one before changing it.

### Context

A plain object. Four keys have a meaning of their own:

| Key | Used for |
| --- | --- |
| `userId` | Percentage rollouts, and experiments that assign by user |
| `sessionId` | Experiments that assign by session |
| `targetId` | Target overrides, experiments that assign by tenant, and the target's plan |
| `plan` | Entitlements. When absent, the plan registered for `targetId` is used. |

Every other key is an attribute that targeting rules can match. Nested objects
are addressed with dots: `{ user: { country: 'DE' } }` is `user.country`.
Strings, numbers and booleans are values; `null`, arrays and other objects are
not.

A rule compares an attribute as text (equals, contains, starts with, ends
with, is one of), as a number (greater than, at least, less than, at most), as
a version (`2.10.0` is above `2.9.0`), or asks only whether it is set. Text is
matched exactly unless the rule says to ignore case, which covers `A`–`Z`.

- A number rule matches a number, or a string holding a plain decimal such as
  `"150"` or `"-2.5"`. Send numbers as numbers.
- A version rule matches `2.4.0`, `v2.4` or `2.4.0-beta.1`; the label after
  `-` or `+` is ignored.
- An attribute that is missing matches only "is not set".

A flag that needs an id the context does not carry is off, with the reason
`ASSIGNMENT_ID_MISSING`.

## When Ropia is not reachable

- Before the first ruleset: fallbacks answer.
- After it: the last ruleset answers, for as long as the process lives.
- The SDK reconnects with exponential back-off between 1 and 60 seconds, with
  full jitter, and resumes from the version it holds.
- After three failed streams in a row it also tries a plain fetch, in case
  something on the path does not pass streams.
- Maintenance mode with an auto-disable time ends on the SDK's own clock, so a
  process that lost its connection does not stay in maintenance.
- A credential that is refused, revoked, rotated or expired stops the SDK:
  `status.gaveUp` is `true` and it keeps evaluating the last ruleset. Give the
  process a valid credential and restart it.

Every ruleset is checked against its checksum and schema version before it
replaces the one in use. One that fails is dropped and fetched again.

## How changes arrive

The stream carries small notices, not documents. A change usually arrives as
a patch of what changed, applied to the ruleset held. Otherwise Ropia names
where the new version is published and the SDK downloads it from there,
without sending its credential; if that fails it fetches from Ropia itself.

A kill switch or maintenance mode always arrives at once. Other changes arrive
at once on plans with instant updates, and within about 30 seconds otherwise.

With `updates: 'poll'` the SDK asks Ropia once where rulesets are published and
then polls that address. Nothing reaches such a process between polls,
including a kill switch.

To put many processes behind one connection, run `ropia-relay` in your own
network and give each process the relay's address as `baseUrl`, with the same
credential the relay uses.

## Watching it

```ts
ropia.status; // { connected, gaveUp, closed, version, publishedAt, lastError }

const stop = ropia.on('update', ({ version }) => log.info({ version }, 'ruleset'));
ropia.on('error', error => log.warn({ code: error.code }, error.message));
```

`error` is only a report. The SDK is already handling it, and an unhandled
`error` event does not throw.

## What it reports

A minute after connecting, then every five minutes, and on `close()`, the SDK tells Ropia how flags evaluated, so
the console can show evaluation counts, latency and when a flag was last used:

- per flag, outcome, reason and rule: a count and a latency histogram;
- the names and types of context attributes, from the first 1,000 contexts of
  each minute.

By default it never sends a context value, a user id or a target id.

Experiments are the exception you can choose. With `recordExperimentAssignments: true` the SDK
also reports which subject received which variant, so the console can show and
export an experiment's exposures. That sends the `userId`, `sessionId` or
`targetId` the experiment assigns by, for flags running an experiment only.
These identify your end users: turn it on only if you may share them with
Ropia. Ropia records exposures from Production and deletes them 90 days after
the experiment ends. A batch that cannot be delivered is sent again
for up to 24 hours; reporting never delays or fails an evaluation.

`await ropia.flush()` reports at once, for a process about to be frozen.
`reportUsage: false` turns reporting off.

## Options

| Option | Default | |
| --- | --- | --- |
| `baseUrl` | `https://api.ropia.co` | Pass it only for a relay, or a Ropia you host. `https`. Plain `http` is accepted for this machine only, or with `allowInsecureHttp`. |
| `clientId`, `clientSecret` | required | |
| `app.name` | required | Your application's name, as the console shows it. `A-Z a-z 0-9 . _ -`, up to 100. |
| `app.instanceId` | host name and process id | Identifies this one running copy. |
| `app.region`, `app.instanceName` | | Shown in the console. |
| `environment` | | The environment's slug or key. A credential for another environment is then refused. |
| `updates` | `'stream'` | `'poll'` asks every `pollIntervalMs` instead of holding a stream. For a process that cannot hold a connection: a kill switch then arrives with the next poll, not at once. |
| `pollIntervalMs` | `30000` | |
| `connectTimeoutMs` | `5000` | How long `connect()` waits. |
| `idleTimeoutMs` | `45000` | A stream silent this long is reopened. The server writes every 15 seconds. |
| `retryBaseMs`, `retryMaxMs` | `1000`, `60000` | Back-off bounds. |
| `reportUsage` | `true` | Report evaluation counts. See above. |
| `recordExperimentAssignments` | `false` | Report which subject got which variant, which carries end-user ids. See above. |

## Not built yet

- A ruleset cache on disk, for a process that starts while Ropia is down.
- Secrets.
- Browsers and edge runtimes. This is a server SDK and holds a credential.

## Development

```sh
npm install
npm test            # unit tests and the conformance suite
npm run typecheck
npm run build       # dist/
```

Tests run the TypeScript sources directly, which needs Node 23.6 or later.

### Conformance

Every Ropia SDK must reach the same answer for the same ruleset and context.
`conformance/v1` is a copy of the suite the backend owns in
`ropia-be/sdk-conformance/v1`, and `test/conformance.test.ts` runs every case
against `src/evaluate.ts`. After the backend's suite changes:

```sh
npm run conformance:sync            # from ../ropia-be
npm run conformance:sync -- /path/to/ropia-be
```

### End to end

```sh
npm run e2e
```

Needs Docker, Go and a `ropia-be` checkout beside this one, or `ROPIA_BE_DIR`.
It builds the backend, runs it against the development stack on a database of
its own (`ropia_e2e`, recreated each run), creates a workspace, a flag and a
credential through the console API, and checks that this SDK follows a flag
change, a backend restart, a refused secret and a revoked credential, and
that the console reports this process in SDK Health and its evaluation counts.
