# Ropia SDK API standard

The contract every Ropia SDK follows, whatever the language. `@ropia/node` is
the reference: when this document and that SDK disagree, fix one of them.

The rule behind all of it: a developer reading a line of Ropia code should
understand it without looking anything up. It should read like English.

`conformance/v1` is the other half of the contract. This document governs what
the API is called; that suite governs what it answers.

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
| `isAllowed(key, context?)` | whether this context may use the entitlement | `false` |
| `isKilled(key)` | whether the guarded path is blocked | `false` |
| `maintenance()` | `{ refuseRequests, message, httpResponse, retryAfterSeconds }` | does not refuse |

Each of the first three has a `…Detail` twin taking the same arguments and
returning the value plus its reason: `isOnDetail`, `configDetail`,
`isAllowedDetail`.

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

"Unknown" means no ruleset has arrived, or the key is not in it. `whenUnknown`
is never used for a key the ruleset knows.

### Options

| Option | Meaning |
| --- | --- |
| `baseUrl` | where Ropia is. Defaults to `https://api.ropia.co`; pass it only for a relay or a Ropia you host |
| `clientId`, `clientSecret` | how this app signs in |
| `app.name` | your application's name, as the console shows it |
| `app.instanceId`, `app.instanceName`, `app.region` | this one running copy |
| `updates` | `'stream'` (the default) or `'poll'` |
| `reportUsage` | report how often each flag was checked. On by default |
| `recordExperimentAssignments` | report which subject got which variant. Off by default, because it carries end-user ids |

### Status

`connected`, `gaveUp`, `closed`, `version`, `publishedAt`, `lastError`.
`gaveUp` is true once the SDK has stopped trying and something must change.

## Changing it

Renaming anything here is a breaking change for every SDK at once. Do it while
the SDKs are unpublished, or not at all. Add rather than rename afterwards.
