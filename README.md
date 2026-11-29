# @ropia/node

Ropia's SDK for Node.js and TypeScript servers. Flags, configs, entitlements,
kill switches and maintenance mode.

The SDK keeps one copy of your rules in memory and answers every check from
it: no network call, no `await`, no throw. If Ropia cannot be reached, your
app keeps running on the rules it last received, or on the values in its own
code.

No runtime dependencies. Node 22 or later.

## Install

```sh
npm install @ropia/node
```

## Start it once

Create one client when your app starts.

```ts
import { Ropia } from '@ropia/node';

export const ropia = new Ropia({
  clientId: process.env.ROPIA_CLIENT_ID!,
  clientSecret: process.env.ROPIA_CLIENT_SECRET!,
  app: { name: 'checkout-api', region: process.env.AWS_REGION },
});

await ropia.connect();
```

The Client ID and Client Secret come from an SDK credential in the Ropia
console. Each credential works in one environment, so there is no environment
to set.

There is no address to set either. The SDK talks to `https://api.ropia.co`.
Pass `baseUrl` only to reach a relay inside your own network, or a Ropia you
host yourself.

`connect()` gives you `true` once the rules are in memory. It gives you
`false` after five seconds and keeps trying in the background. It never
throws, so your app starts either way.

Call `await ropia.close()` when your app shuts down. The open connection keeps
the process alive until then.

## Ask it wherever your app decides something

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
  return new Response(maintenance.message, {
    status: 503,
    headers: { 'Retry-After': String(maintenance.retryAfterSeconds) },
  });
}
```

## What each call gives you

| Call | Gives you | While the answer is unknown |
| --- | --- | --- |
| `isOn(key, context?, whenUnknown = false)` | `true` or `false` | `whenUnknown` |
| `config(key, whenUnknown, context?)` | the setting's value | `whenUnknown` |
| `isAllowed(key, context?)` | `true` or `false` | `false` |
| `isKilled(key)` | `true` while the switch is on | `false`, so the path is not blocked |
| `maintenance()` | `{ refuseRequests, message, httpResponse, retryAfterSeconds }` | does not refuse requests |

The answer is unknown in two cases: no rules have arrived yet, or the key is
not in them. Once the rules hold a key, `whenUnknown` is never used.

`isOnDetail`, `configDetail` and `isAllowedDetail` take the same arguments.
They also give you the `reason`, and for flags the `ruleId` and `variantId`
that decided it.

Config values are shared and frozen. Copy one before you change it.

## The facts your app sends

The context is a plain object of facts about the user. Four keys have a
meaning of their own:

| Key | Used for |
| --- | --- |
| `userId` | Percentage rollouts, and experiments that split by user |
| `sessionId` | Experiments that split by session |
| `targetId` | Overrides for one customer, experiments that split by customer, and that customer's plan |
| `plan` | Entitlements. When you leave it out, the plan saved for `targetId` is used. |

Every other key is an attribute your rules can match on. Nested objects are
addressed with dots, so `{ user: { country: 'DE' } }` is `user.country`.
Strings, numbers and booleans are values. `null`, arrays and other objects
are not.

A rule can compare an attribute as text (equals, contains, starts with, ends
with, is one of), as a number (greater than, at least, less than, at most), as
a version (`2.10.0` is above `2.9.0`), or ask only whether it is set. Text is
matched exactly unless the rule says to ignore case, which covers A to Z.

- A number rule matches a number, or a string holding a plain decimal such as
  `"150"` or `"-2.5"`. Send numbers as numbers.
- A version rule matches `2.4.0`, `v2.4` or `2.4.0-beta.1`. Anything after
  `-` or `+` is ignored.
- An attribute you did not send matches only "is not set".

A flag that needs an id your context does not carry is off, with the reason
`ASSIGNMENT_ID_MISSING`.

## When Ropia cannot be reached

- Before the first rules arrive, your own `whenUnknown` values answer.
- After that, the rules the SDK already holds answer, for as long as the
  process lives.
- The SDK reconnects on its own and picks up from the version it holds. Each
  wait is a random time between zero and a ceiling that starts at one second
  and doubles after every failure, up to sixty seconds, so a fleet that lost
  the same server does not all come back at once. A `Retry-After` from Ropia
  is used instead when it sends one.
- After three failed connections in a row it also tries a plain fetch, in case
  something on the network path does not pass streams.
- Maintenance mode that is set to end at a certain time ends on the SDK's own
  clock. A process that lost its connection does not stay in maintenance.
- A credential that is refused, turned off for good, replaced or expired stops
  the SDK. `status.gaveUp` turns `true`, and it keeps answering from the rules
  it holds. Give the process a working credential and restart it.

Every set of rules is checked against its checksum and schema version before
it replaces the one in use. One that fails is dropped and fetched again.

## How changes reach your app

The connection carries small notices, not whole documents. A change usually
arrives as a patch of what changed, applied to the rules already held.
Otherwise Ropia says where the new version is published, and the SDK
downloads it from there without sending its credential. If that download
fails, it asks Ropia directly.

A kill switch or maintenance mode always arrives right away. Other changes
arrive right away on plans with instant updates, and within about 30 seconds
otherwise.

With `updates: 'poll'` the SDK asks Ropia once where rules are published, then
polls that address. Nothing reaches such a process between polls, a kill
switch included.

To put many processes behind one connection, run `ropia-relay` inside your own
network. Give each process the relay's address as `baseUrl`, with the same
credential the relay uses.

## Status and events

```ts
ropia.status; // { connected, gaveUp, closed, version, publishedAt, lastError }

const stop = ropia.on('update', ({ version }) => log.info({ version }, 'rules'));
ropia.on('error', error => log.warn({ code: error.code }, error.message));
```

`error` is only a report. The SDK is already handling it, and an `error` event
nobody listens for does not throw.

## What the SDK sends back to Ropia

About a minute after connecting, then every five minutes, and on `close()`,
the SDK tells Ropia how your flags were checked. The console uses this to show
how often each flag was checked, how long checks took, and when a flag was
last used. It sends:

- for each flag, outcome, reason and rule: a count and a timing histogram;
- the names and types of the attributes your app sent, taken from the first
  1,000 contexts in each report.

It never sends an attribute's value, a user id or a customer id.

Experiments are the one exception, and you choose it. With
`recordExperimentAssignments: true` the SDK also reports which user got which
variant, so the console can show and export an experiment's results. That
sends the `userId`, `sessionId` or `targetId` the experiment splits by, and
only for flags running an experiment. These identify your own users, so turn
this on only if you may share them with Ropia. Ropia keeps these records from
Production only, and deletes them 90 days after the experiment ends.

A report that cannot be delivered is retried for up to 24 hours. Reporting
never slows down or fails a check.

`await ropia.flush()` reports at once, for a process about to be frozen. Set
`reportUsage: false` to send nothing at all.

## Options

| Option | Default | |
| --- | --- | --- |
| `clientId`, `clientSecret` | you must set these | From an SDK credential in the console. |
| `app.name` | you must set this | Your app's name, as the console will show it. `A-Z a-z 0-9 . _ -`, up to 100 characters. |
| `app.instanceId` | host name and process id | Identifies this one running copy. |
| `app.region`, `app.instanceName` | you can leave these empty | Shown in the console. `instanceName` is shown in place of `instanceId`. |
| `baseUrl` | `https://api.ropia.co` | Set it only for a relay, or a Ropia you host. Must be `https`. Plain `http` works for this machine only, or with `allowInsecureHttp`. |
| `environment` | you can leave this empty | The environment's slug or key. A credential for a different environment is then refused. |
| `updates` | `'stream'` | `'poll'` asks every `pollIntervalMs` instead of holding a connection open. For a process that cannot hold one. A kill switch then arrives with the next poll, not right away. |
| `pollIntervalMs` | `30000` | |
| `connectTimeoutMs` | `5000` | How long `connect()` waits before giving you `false`. |
| `idleTimeoutMs` | `45000` | A connection silent this long is reopened. Ropia writes to it every 15 seconds. |
| `retryBaseMs`, `retryMaxMs` | `1000`, `60000` | How long the SDK waits between reconnections, at least and at most. |
| `reportUsage` | `true` | Send the counts described above. |
| `recordExperimentAssignments` | `false` | Also send which user got which variant. This carries your users' ids. |

## Not built yet

- Keeping a copy of the rules on disk, for a process that starts while Ropia
  is down.
- Secrets.
- Browsers and edge runtimes. This is a server SDK and it holds a credential.

## Working on the SDK itself

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
