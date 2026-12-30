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

Closing stops updates at once, then makes one attempt at a last report and
gives it two seconds. It cannot promise that report arrives, since Ropia may
be unreachable. It promises only that it does not hold your process up longer
than that.
Calling `close()` again waits for the same shutdown rather than returning
early. Checks still answer afterwards, from the rules already held.

## Ask it wherever your app decides something

```ts
const context = { userId: user.id, targetId: account.id, plan: account.plan, country: 'DE' };

if (ropia.isOn('new-checkout', context)) {
  // new path
}

const limit = ropia.config('upload-limit-mb', 25, context);

if (!ropia.isAllowed('sso', context)) return forbidden();

if (ropia.isKilled('ks_payments_provider_b')) return useProviderA();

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
| `isAllowed(key, context?, options?)` | `true` or `false` | `false` |
| `isKilled(key, options?)` | `true` while the switch is on | `false`, so the path is not blocked, or `true` where a limit is given |
| `maintenance()` | `{ refuseRequests, message, httpResponse, retryAfterSeconds }` | does not refuse requests |

The answer is unknown in two cases: no rules have arrived yet, or the key is
not in them. In both the `reason` is `NOT_FOUND`.

`isKilled` answers `false` both for a switch that is off and for one it does
not know. For work you would rather stop than run by mistake, say how recently
Ropia must have been heard from:

```ts
if (ropia.isKilled('ks_payouts', { blockUnlessCheckedWithinMs: 60_000 })) return tryAgainLater();
```

That path runs only when Ropia has said, in the last minute, that the switch
exists and is off. `isKilledDetail` takes the same arguments and also gives the
`reason` and `rulesAgeMs`, how long ago Ropia said your rules are the newest.

There is a third case, and it is not the same thing. A context is your own
object, and reading it can fail: a getter that throws, a proxy that refuses.
No call here throws that back at you, because the request it is part of was
about something else. A flag then answers the fallback you set in the console,
a config answers your `whenUnknown`, and an entitlement is denied, because
neither has a fallback of its own. The `reason` is `ERROR`, which is how you tell this
apart from a key Ropia has never heard of.

`isOnDetail`, `configDetail` and `isAllowedDetail` take the same arguments.
They also give you the `reason`, and for flags the `ruleId` and `variantId`
that decided it.

Config values are shared and frozen, and typed that way: the type you get
back is read-only all the way down. Copy one before you change it.

The type parameter on `config` is your assertion about a value Ropia holds,
not a promise this SDK checks. `config('limit', 25)` says you expect a number
and types the result as one; if the console holds a string there, you get the
string. Nothing validates the value against the shape of your fallback,
because a key Ropia already knows never falls back. Read the `reason` if you
need to tell the two cases apart.

`isAllowed` has no fallback argument of its own. An entitlement that cannot be
decided, or that Ropia has never heard of, is denied.

The SDK keeps answering from the rules it has when it cannot reach Ropia, so
someone whose access you took away can still be allowed until it can. Where that
matters, say how recently Ropia must have been heard from:

```ts
if (!ropia.isAllowed('exports', context, { denyUnlessCheckedWithinMs: 60_000 })) return forbidden();
```

It is then refused, with the reason `RULES_TOO_OLD`, unless Ropia said in the
last minute that these are the newest rules. `isAllowedDetail` also gives
`rulesAgeMs`.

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
  is a floor rather than an instruction to return at that exact moment: the
  SDK waits at least that long, and spreads arrivals over the first second
  after it.
- After three failed connections in a row it also tries a plain fetch, in case
  something on the network path does not pass streams. The fetch waits its
  turn in the same schedule, and a delay it is given holds up whatever is
  tried next, stream or fetch alike.
- A connection has to carry for thirty seconds before the waits start again
  from the beginning. A stream that opens, says nothing is new and closes is
  not a working connection, and must not reset the backoff every time.
- Maintenance mode that is set to end at a certain time ends on the SDK's own
  clock. A process that lost its connection does not stay in maintenance.
- A credential that is refused, revoked, replaced or expired stops
  the SDK. `status.gaveUp` turns `true`, and it keeps answering from the rules
  it holds. Give the process a working credential and restart it.

A whole set of rules is checked against its checksum and schema version before
it replaces the one in use. One that fails is dropped and fetched again.

A patch is not checked the same way. The document a patch makes was never
received whole, so there is nothing to take a checksum over. Two things stand
in for it.

First, every patch says which document it was worked out from. A patch for
any other document is refused, and the whole thing is fetched instead.

Second, after twenty changes have been taken as patches, the SDK tries to
fetch the published document and check that what it is holding says the same
thing. If it does, nothing happens and the count starts again. If it does not,
the published one replaces what was held, and you get an `error` with the code
`RULESET_DIVERGED` saying so.

**This is an attempt, not a bound.** Twenty is when the SDK starts trying, not
how far wrong it can go. Until a check succeeds, what the patches built is
unverified, and there is no fixed limit on how long that lasts:

- a wrong patch followed by no further changes is never checked, because
  nothing triggers the next attempt;
- a Ropia with nothing published, one whose publishing lags, or one that
  cannot be reached gives the SDK nothing to check against, and the attempts
  keep failing;
- failed attempts wait longer each time before trying again, so they do not
  ask on every change.

What you get is best effort: a patch is believed, and the SDK keeps trying to
find out whether it should have been. The alternative is to send the whole
document every time, which costs more and is what the SDK already does when it
cannot patch.

## How changes reach your app

The connection carries small notices, not whole documents. A change usually
arrives as a patch of what changed, applied to the rules already held.
Otherwise Ropia says where the new version is published, and the SDK
downloads it from there without sending its credential. If that download
fails, it asks Ropia directly.

A kill switch or maintenance mode always arrives right away. Other changes
arrive right away on plans with instant updates, and within about 30 seconds
otherwise.

With `updates: 'poll'` the SDK asks Ropia every `pollIntervalMs` whether there
is a newer version, and downloads it when there is. Nothing reaches such a
process between polls, a kill switch included.

To put many processes behind one connection, run `ropia-relay` inside your own
network. Give each process the relay's address as `baseUrl`, with the same
credential the relay uses. Work that uses `blockUnlessCheckedWithinMs` or `denyUnlessCheckedWithinMs` needs a
relay from 0.2.0: an older one does not say when it last heard from Ropia.

## Status and events

```ts
ropia.status; // { connected, gaveUp, closed, version, publishedAt, checkedAt, lastError }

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

- for each flag, outcome, reason and rule: a count and a timing histogram.

That is all, and it carries nothing about who. No attribute value, no key from
your context, no user id and no customer id leaves the process.

There are two things you can add to it, and both are yours to turn on.

With `reportAttributeNames: true` the SDK also sends the names and types of
the attributes your contexts carry, taken from the first 1,000 contexts in
each report, never their values. The console uses them to tell you a rule is
matching on something nothing sends. It is off by default because a key in
your context is a name to the code that wrote it and an identifier to anything
that reads it: `{ members: { 'alice@example.com': true } }` is an ordinary
shape, and that key is a person. Nothing can tell the two apart, and how often
a key turns up does not say either, so this is yours to turn on once you know
your own keys are not your users.

With
`recordExperimentAssignments: true` the SDK also reports which user got which
variant, so the console can show and export an experiment's results. That
sends the `userId`, `sessionId` or `targetId` the experiment splits by, and
only for flags running an experiment. These identify your own users, so turn
this on only if you may share them with Ropia. Ropia deletes these records 90
days after the experiment ends.

To see which variant did better, give the experiment a goal in the console,
such as `signed-up`, and say when somebody reaches it:

```ts
ropia.track('signed-up', { sessionId });
```

Pass the same id you checked the flag with, or Ropia cannot tell it is the same
person. Someone who gets an account partway through has no `userId` before it,
so split that experiment by session and keep the `sessionId` in a cookie.
`track` sends the id of everyone who reaches the goal while the experiment
runs. Ropia deletes those it never saw get a variant after two days.
Call it on your server: the browser SDK has no `track`, because anyone can fake
what a browser sends.

Each record says which run of the experiment it belongs to. A report can be
held for up to a day when Ropia cannot be reached, and by then you may have
stopped one experiment on that flag and started another. The run it names is
the run it is counted in, so a late report never lands in the wrong
experiment's results.

If the rules your app is holding do not name a run, which only happens with a
Ropia older than this SDK, no assignment record is sent for that flag at all.
The experiment still runs and your users still get their variants; what is
withheld is only the record, because there would be no way to tell which run
it belonged to once it arrived. The console shows no results for such a run.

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
| `environment` | you can leave this empty | `production`, `staging` or `development`, or the environment's slug or key. A credential for a different environment is then refused. |
| `updates` | `'stream'` | `'poll'` asks every `pollIntervalMs` instead of holding a connection open. For a process that cannot hold one. A kill switch then arrives with the next poll, not right away. |
| `pollIntervalMs` | `30000` | |
| `connectTimeoutMs` | `5000` | How long `connect()` waits before giving you `false`. |
| `idleTimeoutMs` | `45000` | A connection silent this long is reopened. Ropia writes to it every 15 seconds. |
| `retryBaseMs`, `retryMaxMs` | `1000`, `60000` | The ceiling on the wait before reconnecting, and the most that ceiling may reach. Each wait is a random time between zero and the ceiling, which doubles after every failure. A wait Ropia itself asks for can be longer than `retryMaxMs`. |
| `reportUsage` | `true` | Send the counts described above. |
| `reportAttributeNames` | `false` | Also send the names and types of your context's attributes, never their values. Off by default: a context key can itself be a person. |
| `recordExperimentAssignments` | `false` | Also send which user got which variant, and who reached its goal. This carries your users' ids. |
| `device` | none | `{ key, signingSecret }` from the console, for `signedContextForDevice`. |

## Giving a page its answers

A website decides what to render before it can ask anybody anything. Build
the answers here, render them into the page, and the browser SDK is ready at
first paint with no request and no flash of the wrong thing.

```ts
const answers = ropia.answersForDevice({ userId: user.id, plan: user.plan });
const signedContext = ropia.signedContextForDevice({ userId: user.id, plan: user.plan });
```

Write them into the page as data, not as code. A value that contains `</script>`
would otherwise close the element early, so `<` is escaped before it goes in:

```ts
/** JSON that is safe to put inside a script element. */
function embed(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

const started = embed({ answers, signedContext });
```

```html
<script id="ropia-answers" type="application/json">{{ started }}</script>
```

In the page, read it back and hand it to the browser SDK. Both SDKs export a
class called `Ropia`, so import the one you mean:

```ts
import { Ropia } from '@ropia/browser';

const element = document.getElementById('ropia-answers');
const ropia = new Ropia({
  ...JSON.parse(element?.textContent ?? '{}') as object,
  deviceKey: 'rp_device_...',
});
```

`answersForDevice(context, options?)` makes no request to Ropia: it reads the
rules this process already holds. Only a flag, config, entitlement or kill
switch whose **Check on users' devices** switch is on is included, so
everything else stays out of the HTML rather than being hidden in it. Pass
`entitlements: false` to leave out what the user may use, and `now` to say
when the answers were made.

`signedContextForDevice(context, options?)` writes the one string that tells
Ropia these facts came from you, so the page cannot claim a plan it does not
have. A page needs it to ask Ropia what a user is entitled to, and for any
device key set to require signed contexts. Answers you build here already
include entitlements and need no signature: they never left your server.

It needs `device: { key, signingSecret }` from the console. It lasts an hour
unless `expiresInSeconds` says otherwise, and a day at most. Ropia reads up to
8 KiB of signed facts, and signing more than that is refused here rather than
on the page.

A device key is public and belongs in the page. The signing secret never does.

## Not built yet

- Keeping a copy of the rules on disk, for a process that starts while Ropia
  is down.
- Secrets.
- Browsers and edge runtimes. This is a server SDK and it holds a credential.

## Working on the SDK itself

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
