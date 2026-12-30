import type { RulesetDocument } from './document.ts';
import { Evaluator, type ConfigResult, type FlagResult, type Frozen, type Result } from './evaluate.ts';
import { deviceAnswers, type DeviceAnswer, type DeviceAnswers, type DeviceAnswersOptions } from './device-answers.ts';
import { decideAllowed, type AllowedOptions, type AllowedResult } from './allowed.ts';
import { decideKillSwitch, type KillSwitchOptions, type KillSwitchResult } from './kill-switch.ts';
import { RulesAge } from './rules-age.ts';
import { signContext, type SignedContextOptions } from './signed-context.ts';
import { Reporter } from './reporter.ts';
import { RopiaError } from './errors.ts';
import { settle } from './options.ts';
import { Feed } from './feed.ts';
import type { Context, Maintenance, RopiaEvents, RopiaOptions, RopiaStatus } from './types.ts';

/** How long closing waits for the last report before giving up on it. */
const CLOSE_REPORT_MS = 2_000;

const NOT_IN_MAINTENANCE: Maintenance = Object.freeze({ refuseRequests: false, message: '', httpResponse: '', retryAfterSeconds: 0 });

/**
 * The Ropia client. Network activity keeps a ruleset current in the
 * background; every evaluation reads memory, never waits and never throws.
 * Create one per process.
 */
export class Ropia {
  #evaluator: Evaluator | null = null;
  #maintenance: Maintenance = NOT_IN_MAINTENANCE;
  readonly #rulesAge = new RulesAge();
  readonly #device: RopiaOptions['device'];

  #reporter: Reporter | null = null;

  readonly #connectTimeout: number;

  readonly #lifetime = new AbortController();
  /** Separate from #lifetime, so close() can stop the feed and still send the last report. */
  readonly #feedLifetime = new AbortController();
  readonly #feed: Feed;
  #task: Promise<void> | undefined;
  #startup: Promise<boolean> | undefined;
  /** The one shutdown, so every caller waits for the same work to finish. */
  #shutdown: Promise<void> | undefined;
  #settle: (ready: boolean) => void = () => {};
  #connected = false;
  #gaveUp = false;
  #closed = false;
  #lastError: RopiaError | null = null;
  readonly #listeners: { [E in keyof RopiaEvents]: Set<(payload: RopiaEvents[E]) => void> } = {
    update: new Set(),
    error: new Set(),
  };

  /**
   * Checks the options and prepares the connection without opening it. A bad
   * option throws here, where the mistake is easy to place, rather than later
   * out of a background task. Nothing reaches the network until `connect()`.
   *
   * @param options - At least `clientId`, `clientSecret` and `app.name`.
   * @throws TypeError If an option is missing or malformed.
   */
  constructor(options: RopiaOptions) {
    const settled = settle(options);
    this.#connectTimeout = settled.connectTimeout;
    this.#device = options.device;
    this.#feed = new Feed(settled, this.#feedLifetime.signal, {
      closed: () => this.#closed,
      held: () => this.#evaluator?.document,
      adopt: document => this.#adopt(document),
      checked: (said, asked) => this.#rulesAge.take(said, asked, this.#evaluator?.document),
      online: () => this.#online(),
      offline: () => void (this.#connected = false),
      failed: error => this.#failed(error),
    });
    if (settled.reportUsage) {
      this.#reporter = new Reporter({
        url: settled.telemetryUrl,
        headers: settled.headers,
        signal: this.#lifetime.signal,
        recordAssignments: settled.recordAssignments,
        reportAttributeNames: settled.reportAttributeNames,
        version: () => this.#evaluator?.document.version ?? null,
        exposure: (key, context) => this.#evaluator?.exposure(key, context),
        measuring: (goal, context) => this.#evaluator?.measuring(goal, context) ?? [],
      });
    }
  }

  /**
   * Starts the background connection. Resolves true once a ruleset is held.
   * Resolves false if none arrives within `connectTimeoutMs`, while the SDK
   * keeps trying in the background, and at once if Ropia refuses the
   * credential, since retrying cannot help that. Either way `status.lastError`
   * says why; closing the client resolves it false too, which is no failure
   * and sets nothing. It never rejects: an application starts whether or not
   * Ropia is reachable.
   *
   * Call it again after a false to ask whether a ruleset has arrived since.
   */
  connect(): Promise<boolean> {
    if (this.#startup !== undefined) return this.#evaluator === null ? this.#startup : Promise.resolve(true);
    if (this.#closed) return Promise.resolve(false);
    this.#startup = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        // The timer can beat the failure that caused it, and a false with
        // nothing in status.lastError leaves the caller no way to say why.
        if (this.#lastError === null) this.#failed(new RopiaError('NETWORK', 'Ropia did not answer in time.'));
        this.#settle(false);
      }, this.#connectTimeout);
      this.#settle = ready => {
        clearTimeout(timer);
        this.#settle = () => {};
        resolve(ready);
      };
    });
    this.#task = this.#feed.run();
    this.#reporter?.start();
    return this.#startup;
  }

  /**
   * Whether a flag is on for this context.
   *
   * @param key - The flag's key, as the console shows it.
   * @param context - Facts about the user that rules may match on.
   * @param whenUnknown - Used only while the flag is unknown: before the first
   * ruleset arrives, or when the key is not in it.
   */
  isOn(key: string, context?: Context, whenUnknown = false): boolean {
    return this.isOnDetail(key, context, whenUnknown).value;
  }

  /**
   * Whether a flag is on, with what decided it.
   *
   * Takes the same arguments as {@link isOn}.
   *
   * @returns The value, the `reason` behind it, and the `ruleId` and
   * `variantId` where a rule or an experiment chose it.
   */
  isOnDetail(key: string, context?: Context, whenUnknown = false): FlagResult {
    const reporter = this.#reporter;
    if (reporter === null || !reporter.active) return this.#flag(key, context, whenUnknown);
    const started = performance.now();
    const result = this.#flag(key, context, whenUnknown);
    // Counting must never be the reason an evaluation fails. The decision is
    // already made by here, so a report that cannot be made is dropped.
    try {
      reporter.observe(key, result, (performance.now() - started) * 1000, context);
    } catch {
      // Nothing to do and nothing to say: the caller asked about a flag.
    }
    return result;
  }

  /** What {@link isOn} and {@link isOnDetail} share: an unknown key answers `whenUnknown`. */
  #flag(key: string, context: Context | undefined, whenUnknown: boolean): FlagResult {
    return this.#evaluator?.flag(key, context, whenUnknown) ?? { value: whenUnknown, reason: 'NOT_FOUND' };
  }

  /** The value is shared and frozen; copy it before changing it. */
  config<T>(key: string, whenUnknown: T, context?: Context): Frozen<T> {
    return this.configDetail(key, whenUnknown, context).value;
  }

  /** Takes the same arguments as {@link config}, and also gives the `reason`. */
  configDetail<T>(key: string, whenUnknown: T, context?: Context): ConfigResult<T> {
    const evaluator = this.#evaluator;
    if (evaluator === null) return { value: whenUnknown as Frozen<T>, reason: 'NOT_FOUND' };
    // A context is the application's own object and may do anything when read.
    // Answering the caller's fallback beats throwing into their request.
    try {
      return evaluator.config(key, context, whenUnknown);
    } catch {
      return { value: whenUnknown as Frozen<T>, reason: 'ERROR' };
    }
  }

  /** Denied while unknown. */
  isAllowed(key: string, context?: Context, options?: AllowedOptions): boolean {
    return this.isAllowedDetail(key, context, options).value;
  }

  /** Like {@link isAllowed}, with the reason and how old the rules are. */
  isAllowedDetail(key: string, context?: Context, options?: AllowedOptions): AllowedResult {
    return decideAllowed(this.#entitlement(key, context), this.#rulesAge.ms(this.#evaluator?.document), options);
  }

  #entitlement(key: string, context: Context | undefined): Result {
    const evaluator = this.#evaluator;
    if (evaluator === null) return { value: false, reason: 'NOT_FOUND' };
    // As in {@link configDetail}: a context that throws must not throw out of
    // here. One that cannot be decided is denied, as an unknown one is.
    try {
      return evaluator.entitlement(key, context);
    } catch {
      return { value: false, reason: 'ERROR' };
    }
  }

  /** Whether the path is blocked. An unknown switch lets it run, unless you pass a limit. */
  isKilled(key: string, options?: KillSwitchOptions): boolean {
    return this.isKilledDetail(key, options).value;
  }

  /** Like {@link isKilled}, with the reason and how old the rules are. */
  isKilledDetail(key: string, options?: KillSwitchOptions): KillSwitchResult {
    const known = this.#evaluator?.killSwitch(key) ?? { value: false, reason: 'NOT_FOUND' };
    return decideKillSwitch(known, this.#rulesAge.ms(this.#evaluator?.document), options);
  }

  /**
   * Says this user reached a goal, so the console can show which variant of an
   * experiment did better. Sends nothing unless `recordExperimentAssignments`
   * is on and a running experiment measures this goal.
   *
   * @param goal - The goal's key, as the experiment shows it.
   * @param context - The same facts, with the same id, as the flag was checked with.
   */
  track(goal: string, context: Context): void {
    try {
      this.#reporter?.reached(goal, context);
    } catch {
      // A context that throws must not fail the signup or payment it describes.
    }
  }

  /** Whether requests should be refused now, and what to answer them with. */
  maintenance(): Maintenance {
    const evaluator = this.#evaluator;
    return evaluator !== null && evaluator.maintenance(Date.now()).value ? this.#maintenance : NOT_IN_MAINTENANCE;
  }

  /**
   * Everything an app on this user's device may see, built from the rules
   * this process already holds. Makes no request to Ropia.
   *
   * Render it into the page and the device SDK is ready at first paint, with
   * no request and no flash of the wrong thing. A key whose switch for apps
   * on users' devices is off is left out, so it never reaches the HTML.
   *
   * The flags it includes are counted, as a check through {@link isOn} is.
   * Nothing is filed about who was shown which version of an experiment.
   *
   * @param context - Facts about the user, as for any other check.
   * @param options - Whether to include entitlements, and when this is.
   * @returns The same shape `POST /v1/device/resolve` answers with.
   * @throws Error before the first rules have arrived: await `connect()`.
   */
  answersForDevice(context?: Context, options?: DeviceAnswersOptions): DeviceAnswers {
    const evaluator = this.#evaluator;
    if (evaluator === null) {
      throw new Error('No rules have arrived yet. Await connect() before asking for device answers.');
    }
    const started = performance.now();
    const answers = {
      ...deviceAnswers(evaluator, evaluator.document.version, context, options),
      rulesAgeMs: this.#rulesAge.ms(evaluator.document),
      rulesCheckedAt: this.#rulesAge.checkedAt(evaluator.document),
    };
    this.#countDeviceAnswers(answers.flags, (performance.now() - started) * 1000, context);
    return answers;
  }

  /**
   * Counts the flags a set of device answers included. Counting must never be
   * the reason a page cannot be built, so a count that cannot be taken is
   * dropped, as in {@link isOnDetail}.
   *
   * @param micros - How long the whole build took, shared out between them.
   */
  #countDeviceAnswers(flags: Record<string, DeviceAnswer>, micros: number, context: Context | undefined): void {
    const reporter = this.#reporter;
    if (reporter === null || !reporter.active) return;
    const counted = Object.entries(flags);
    if (counted.length === 0) return;
    const each = micros / counted.length;
    try {
      for (const [key, answer] of counted) reporter.observeDeviceAnswer(key, answer, each, context);
    } catch {
      // Nothing to do and nothing to say: the caller asked for device answers.
    }
  }

  /**
   * The one string a page carries so Ropia will trust these facts about the
   * user. A page needs it to ask Ropia what a user is entitled to, and for
   * any device key set to require signed contexts. Answers built here by
   * {@link answersForDevice} already include entitlements and need no
   * signature: they never left your own server.
   *
   * @param context - Facts about the user. Your server's word, not the page's.
   * @param options - How long it lasts. One hour by default, a day at most.
   * @throws Error where this Ropia was given no device key and signing secret.
   * @throws RangeError where it is asked to last longer than a day, or where
   * the facts come to more than Ropia will read.
   */
  signedContextForDevice(context?: Context, options?: SignedContextOptions): string {
    const device = this.#device;
    if (device === undefined) {
      throw new Error('This Ropia was given no device credentials, so it cannot sign a context. '
        + 'Pass device: { key, signingSecret } from the console when you create it.');
    }
    return signContext(device.signingSecret, device.key, context, options);
  }

  /**
   * A snapshot of the connection and the ruleset now answering evaluations.
   * Read it for health checks. Evaluation depends on none of it.
   */
  get status(): RopiaStatus {
    const document = this.#evaluator?.document;
    return {
      connected: this.#connected,
      gaveUp: this.#gaveUp,
      closed: this.#closed,
      version: document?.version ?? null,
      publishedAt: document?.publishedAt ?? null,
      checkedAt: this.#rulesAge.checkedAt(document),
      lastError: this.#lastError,
    };
  }

  /** Listens for a new ruleset or a connection problem. Returns a function that stops listening. */
  on<E extends keyof RopiaEvents>(event: E, listener: (payload: RopiaEvents[E]) => void): () => void {
    const listeners: Set<(payload: RopiaEvents[E]) => void> = this.#listeners[event];
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }

  /**
   * Reports the evaluations counted so far without waiting for the next
   * scheduled report: for a process about to be frozen or stopped. It never
   * rejects.
   */
  flush(): Promise<void> {
    return this.#reporter?.flush() ?? Promise.resolve();
  }

  /** Ends the connection and its timers. The last ruleset keeps answering evaluations. */
  async close(): Promise<void> {
    // One shutdown, however many callers. Returning early to a second caller
    // told it the client was closed while the first was still draining.
    return (this.#shutdown ??= this.#shutDown());
  }

  /**
   * Stops the feed, makes one attempt at the last report within a deadline,
   * and releases everything.
   *
   * It cannot promise the report arrives: the endpoint may be unreachable.
   * What it promises is that it tries for no longer than the deadline, that
   * nothing is taken into use once it starts, and that the ruleset already
   * held keeps answering afterwards.
   */
  async #shutDown(): Promise<void> {
    this.#closed = true;
    this.#connected = false;
    // At once, so nothing is taken into use while this client is closing.
    this.#feedLifetime.abort();
    if (this.#startup !== undefined && !this.#gaveUp) {
      const sent = this.#reporter?.flush(CLOSE_REPORT_MS);
      if (sent !== undefined) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([sent, new Promise<void>(resolve => (timer = setTimeout(resolve, CLOSE_REPORT_MS)))]);
        clearTimeout(timer);
      }
    }
    this.#reporter?.stop();
    this.#lifetime.abort();
    this.#settle(false);
    await this.#task;
  }


  /**
   * Hands a payload to every listener of an event. A listener that throws is
   * ignored: an application's own logging must not be able to stop the SDK.
   */
  #emit<E extends keyof RopiaEvents>(event: E, payload: RopiaEvents[E]): void {
    for (const listener of this.#listeners[event]) {
      try {
        listener(payload);
      } catch {}
    }
  }

  /**
   * Takes a new ruleset into use and tells listeners. The maintenance answer is
   * rebuilt here so {@link maintenance} can hand out a frozen object rather
   * than building one on every call.
   */
  #adopt(document: RulesetDocument): void {
    // Built before any of it is put in place, so a document that cannot be
    // built leaves the ruleset in use untouched rather than half-replaced.
    const evaluator = new Evaluator(document);
    const { config } = document.maintenanceMode;
    const maintenance = Object.freeze({
      refuseRequests: true,
      message: config.maintenanceMessage,
      httpResponse: config.httpResponse,
      retryAfterSeconds: config.retryAfterSeconds,
    });
    this.#evaluator = evaluator;
    this.#maintenance = maintenance;
    this.#emit('update', { version: document.version, publishedAt: document.publishedAt });
  }

  /**
   * Records that Ropia answered. `connect()` settles only once a ruleset is
   * actually held, so a connection that has yet to deliver one is not ready.
   */
  #online(): void {
    this.#connected = true;
    this.#lastError = null;
    if (this.#evaluator !== null) this.#settle(true);
  }

  /**
   * Records a failure and tells listeners. A fatal one stops the SDK: the
   * credential or an option has to change before anything can succeed, so
   * `connect()` settles false instead of being left pending.
   */
  #failed(error: RopiaError): void {
    this.#connected = false;
    this.#lastError = error;
    this.#emit('error', error);
    if (error.fatal) {
      this.#gaveUp = true;
      this.#reporter?.stop();
      this.#settle(false);
    }
  }
}
