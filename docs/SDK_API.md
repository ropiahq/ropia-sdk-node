# Ropia SDK API standard

The contract every Ropia SDK follows, whatever the language. `@ropia/node` is
the reference: when this document and that SDK disagree, fix one of them.

The owner's rule, set on 2026-11-22 after reading the Node SDK: a developer
reading a line of Ropia code should understand it without looking anything up.
It should read like English.

`sdk-conformance/` is the other half of the contract. This document governs
what the API is called; the suite governs what it answers.

## The test for every name

Read one line of calling code aloud, with no surrounding code and no
documentation. If a developer could not say what it returns, or could not say
which way round a true means, the name is wrong.

```ts
if (ropia.flag('harbour-map', ctx))   // wrong: is that the flag, or its value?
if (ropia.isOn('harbour-map', ctx))   // right
```

## Rules

1. **A method that answers yes or no is named as a question**, so that `if`
   reads as a sentence: `isOn`, `isAllowed`, `isKilled`. Never a bare noun.
2. **A method that returns a value is named for the value**: `config`,
   `maintenance`. A noun is right here, because the noun is what you get.
3. **A boolean is named so that `true` is the thing the name says.**
   `refuseRequests: true` means refuse them. Never name a boolean for the
   quiet state, and never return a value whose meaning is the opposite of the
   method that returns it.
4. **Two things that are not the same never share a name.** The old options
   had `runtime.service`, `runtime.id` and `runtime.name` side by side, and no
   reader could say which was which.
5. **Required arguments come first, optional ones last.** No caller should
   ever have to write `undefined` to reach a later argument.

   `isOn(key, context?, whenUnknown = false)` is the one exception, and it is
   deliberate. Reaching `whenUnknown` without a context means writing
   `isOn('f', undefined, true)`. The alternative orders are worse: putting
   `whenUnknown` second would make every ordinary call carry it, and nearly
   every call passes a context. The exception is written here rather than
   fixed, because the cure costs more than the fault in all three SDKs.
6. **A choice between two named modes is a string, not a boolean.**
   `updates: 'stream' | 'poll'`, not `stream: true`. A boolean option is only
   for on and off.
7. **Units go in the name**: `pollIntervalMs`, `retryMaxMs`.
8. **Say what an option does, not what it is.** `recordExperimentAssignments`,
   not `exposures`. A long name typed once beats a short one guessed at.
9. **The same idea keeps the same name across every SDK**, down to the
   spelling. A developer moving from Node to Go should be able to guess.
10. **Reason codes are the exception to the English rule.** `NO_MATCH`,
    `TARGET_OVERRIDE` and the rest are constants, in that style, identical in
    every SDK. The console turns them into sentences; the SDK does not.
11. **Ropia's address is a default, not an argument.** Every SDK defaults
    `baseUrl` to `https://api.ropia.co`. A caller passes it only to reach a
    relay or a Ropia they host themselves. No SDK hardcodes any other
    address: where rulesets are downloaded from is whatever
    `/v1/sdk/delivery` answers, so the CDN can move without an SDK release.
12. **An assignment record names the run it happened in, or it is not sent.**
    Every SDK reads `experiment.runId` from the ruleset and sends it back with
    the exposure. Where the ruleset does not carry one, the SDK still assigns
    the variant and still answers with it, and sends no exposure record for
    that flag. A report may be retried for 24 hours, by which time one run on
    a flag can have ended and another begun; without the run named, Ropia can
    only file it against whichever is live when it lands, and that cannot be
    undone afterwards. No SDK may send an assignment Ropia would have to
    guess the owner of.
13. **A batch of counts names the ruleset version that produced them.** When
    the ruleset changes, the SDK closes the window it was counting into and
    starts a new one, rather than labelling everything with whichever version
    is current when the report is sent. The close is synchronous with the
    change; sending stays asynchronous.

## The context is facts, never instructions

The context an application passes is **facts about the user**: `userId`,
`country`, `plan`, `signupDate`. If a key would not appear in that
application's own user record, it does not belong there.

It never describes how to decide. This is refused, and would break both
halves of the evaluation:

```ts
// wrong
{ rollout: { type: 'percentage', audience: { userId, country } } }
```

`userId` is read from the top level only, so nested it is not found and the
rollout answers `ASSIGNMENT_ID_MISSING`. Nested keys are joined with dots, so
`country` becomes `rollout.audience.country` and a rule on `country` matches
nobody.

The deeper reason is the product's own bet: the application says *who is
asking*, the console says *what happens to them*. An application that declared
`type: 'percentage'` would have to be redeployed to change a rollout, and
would be asserting something it cannot know, since a rollout can move on a
schedule or be bypassed by an override between one call and the next.

A caller who wants the mechanism asks for it in the answer, not in the
question:

```ts
const { value: showNewMap, reason, ruleId } = ropia.isOnDetail('harbour-map', context);
```

That reports what decided this evaluation, which is true, rather than what the
application assumed.

## The surface

Every SDK provides these, named exactly this way.

| Call | Returns | While unknown |
| --- | --- | --- |
| `isOn(key, context?, whenUnknown = false)` | whether this flag is on for this context | `whenUnknown` |
| `config(key, whenUnknown, context?)` | the config's value | `whenUnknown` |
| `isAllowed(key, context?, denyUnlessCheckedWithinMs?)` | whether this context may use the entitlement | `false` |
| `isKilled(key, blockUnlessCheckedWithinMs?)` | whether the guarded path is blocked | `false`, or `true` where that limit is given |
| `maintenance()` | `{ refuseRequests, message, httpResponse, retryAfterSeconds }` | does not refuse |
| `track(goal, context)` | nothing: records that this user reached an experiment's goal | records nothing |

Each of the first three has a `…Detail` twin taking the same arguments and
returning the value plus its reason: `isOnDetail`, `configDetail`,
`isAllowedDetail`.

`isKilled` has `isKilledDetail`, which returns the value, the reason, and
`rulesAgeMs`: how long ago Ropia said the rules held are the newest, or null.

**A false from `isKilled` is not permission.** It means "off" or "not known",
and an application that would rather stop than guess passes
`blockUnlessCheckedWithinMs`. Then only a switch that exists, is not triggered,
and was confirmed that recently answers false. A triggered switch answers true
at any age. The reasons are `KILL_SWITCH`, `NOT_FOUND` and `RULES_TOO_OLD`. It
is one option, not a fallback and an age, because either alone leaves a way to
run on a guess. A limit that is not a number blocks, or is a type error in PHP.

**Confirmed means Ropia said so, and never that something arrived.** Rules can
arrive from a relay that is cut off, from a published copy that is late, or in
a message that sat unread. So Ropia says it in so many words, in the header
`X-Ropia-Checked` on `/v1/sdk/delivery`, `/ruleset` and `/stream`, and in the
`checked` field of every heartbeat:

```
<environmentKey> <version> <ms>
```

That version was the newest of that environment, `ms` milliseconds after the
request arrived. It is negative when that was known before the request came.

- Take it only when the environment and the version are the ones held. An older
  version means Ropia's database was put back to an earlier day, and the rules
  held are ones it no longer has. Once taken, it stands for newer rules in the
  same environment; another environment starts at not known.
- Count from when the request was **sent**, never from when a message was read,
  and never later than now. Keep the newest.
- Take the larger of the wall clock's answer and the steady clock's. At a
  heartbeat, if the two have parted by more than five seconds since the stream
  was asked for, open the stream again: the machine slept or was told the time.
- Where nothing is said, the age is null. An older relay or server says nothing.
- A client that polls asks `/v1/sdk/delivery` every round, and downloads from
  the address it names. The published pointer cannot say that a copy is late or
  that the credential has moved.

`isAllowed` takes no fallback of its own: an entitlement that is unknown, or
that cannot be decided, is denied in every SDK.

`isAllowed` takes `denyUnlessCheckedWithinMs`, the same limit the other way
round. An SDK that cannot reach Ropia goes on allowing what it last heard, so a
caller who needs access to stop when it is taken away sets it. An "allowed" from
rules confirmed longer ago than that, or never, becomes false with
`RULES_TOO_OLD`. A refusal keeps its own reason at any age, and a limit that is
not a number refuses, or is a type error in PHP. `isAllowedDetail` also returns `rulesAgeMs`.

The type a caller gives `config` is an assertion about a value the console
holds, never something an SDK checks against what arrives. A config value is
handed out shared and frozen, and is typed read-only wherever the language can
say so.

**`track` is for servers.** It sends nothing unless `recordExperimentAssignments`
is on and an experiment in the ruleset has that `goal` and a `runId`. Then it
sends `{ goal, reachedAt, runId, subjectId }` in the batch's `goals`, with the
id that experiment splits by, once for each subject and run in a batch. A batch
may hold goals and no evaluations. It never throws. SDKs on a user's device do
not have it, because anyone can fake what a device sends.

**Use `isOnDetail` for a flag behind an experiment.** `isOn` returns a
boolean and nothing else, so a call site cannot tell an experiment from a
rollout, and the same line of code is correct for both. That is right for a
flag or a rollout, where the answer is all the caller needs. It is wrong for
an experiment: the `variantId` is the one thing the experiment exists to
produce, and without it there is nothing to join the application's own
measurements against.

```ts
const { value, reason, variantId } = ropia.isOnDetail('one-tap-checkout', context);
analytics.track('checkout_shown', { userId: user.id, variantId, reason });
```

This also gives a caller the mechanism it may want to name at the call site,
reported from the evaluation that just ran rather than asserted by the
application. See "The context is facts, never instructions".

"Unknown" means no ruleset has arrived, or the key is not in it. The reason is
`NOT_FOUND`, and this is the only case `whenUnknown` answers for a key the
ruleset knows nothing about.

An evaluation that cannot be made is a different case and must not be reported
as the first one. A context belongs to the application and reading it can
fail. No call in this surface throws that back at the caller: a flag answers
the fallback configured for it in the console, and a config or an entitlement
answers `whenUnknown`, since neither has a fallback of its own. The reason is
`ERROR` in every SDK, which is what tells a caller the difference between a
key Ropia does not know and one it could not decide.

### Options

| Option | Meaning |
| --- | --- |
| `baseUrl` | where Ropia is. Defaults to `https://api.ropia.co`; pass it only for a relay or a Ropia you host |
| `clientId`, `clientSecret` | how this app signs in |
| `app.name` | your application's name, as the console shows it |
| `app.instanceId`, `app.instanceName`, `app.region` | this one running copy |
| `updates` | `'stream'` or `'poll'`. The default is whichever the language can actually hold: `'stream'` where a process outlives a request, `'poll'` where it does not, as in PHP-FPM |
| `reportUsage` | report how often each flag was checked. On by default |
| `reportAttributeNames` | report the names and types of the attributes contexts carry, never their values. Off by default, because a context key can itself be an end-user id |
| `recordExperimentAssignments` | report which subject got which variant, and who reached its goal. Off by default, because it carries end-user ids |

### Status

`connected`, `gaveUp`, `closed`, `version`, `publishedAt`, `checkedAt`,
`lastError`. `checkedAt` is when Ropia last said that version is the newest.
`gaveUp` is true once the SDK has stopped trying and something must change.

## Changing it

Renaming anything here is a breaking change for every SDK at once. Do it while
the SDKs are unpublished, or not at all. Add rather than rename afterwards.
