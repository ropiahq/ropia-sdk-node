import type { RulesetDocument } from './document.ts';
import { Evaluator, type ConfigResult, type FlagResult, type Frozen, type Result } from './evaluate.ts';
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

  #reporter: Reporter | null = null;

  readonly #connectTimeout: number;

  readonly #lifetime = new AbortController();
  /**
   * Ends the feed on its own, before the last report is sent. They cannot
   * share one: closing has to stop rulesets being taken into use at once,
   * while the report that follows still needs a live request to go out on.
   */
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
    this.#feed = new Feed(settled, this.#feedLifetime.signal, {
      closed: () => this.#closed,
      held: () => this.#evaluator?.document,
      adopt: document => this.#adopt(document),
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
      });
    }
  }

  /**
   * Starts the background connection. Resolves true once a ruleset is held.
   * Resolves false if none arrives within `connectTimeoutMs`, while the SDK
   * keeps trying in the background, and at once if Ropia refuses the
   * credential, since retrying cannot help that. It never rejects: an
   * application starts whether or not Ropia is reachable.
   */
  connect(): Promise<boolean> {
    if (this.#startup !== undefined) return this.#startup;
    if (this.#closed) return Promise.resolve(false);
    this.#startup = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => this.#settle(false), this.#connectTimeout);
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
    // A context is the application's own object and may do anything when it is
    // read. Answering what the caller said to answer while unknown is always
    // better than throwing into a request that was about something else.
    try {
      return evaluator.config(key, context, whenUnknown);
    } catch {
      return { value: whenUnknown as Frozen<T>, reason: 'ERROR' };
    }
  }

  /** Denied while unknown. */
  isAllowed(key: string, context?: Context): boolean {
    return this.isAllowedDetail(key, context).value;
  }

  /** Takes the same arguments as {@link isAllowed}, and also gives the `reason`. */
  isAllowedDetail(key: string, context?: Context): Result {
    const evaluator = this.#evaluator;
    if (evaluator === null) return { value: false, reason: 'NOT_FOUND' };
    // As in {@link configDetail}: a context that throws when it is read must
    // not throw out of here. An entitlement that cannot be decided is denied,
    // which is what an unknown one already answers.
    try {
      return evaluator.entitlement(key, context);
    } catch {
      return { value: false, reason: 'ERROR' };
    }
  }

  /** True only while the kill switch is known and triggered: an unknown switch lets the path run. */
  isKilled(key: string): boolean {
    const evaluator = this.#evaluator;
    return evaluator !== null && evaluator.killSwitch(key).value;
  }

  /** Whether requests should be refused now, and what to answer them with. */
  maintenance(): Maintenance {
    const evaluator = this.#evaluator;
    return evaluator !== null && evaluator.maintenance(Date.now()).value ? this.#maintenance : NOT_IN_MAINTENANCE;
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
    // Everything the new ruleset needs is built before any of it is put in
    // place. A document that cannot be built throws here with the ruleset
    // already in use untouched, rather than leaving a new evaluator beside a
    // maintenance answer from the one before it.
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
