import type { RulesetDocument } from './document.ts';
import { Evaluator, type ConfigResult, type FlagResult, type Result } from './evaluate.ts';
import { Reporter } from './reporter.ts';
import { RopiaError } from './errors.ts';
import { settle } from './options.ts';
import { Feed } from './feed.ts';
import type { Context, Maintenance, RopiaEvents, RopiaOptions, RopiaStatus } from './types.ts';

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
  readonly #feed: Feed;
  #task: Promise<void> | undefined;
  #startup: Promise<boolean> | undefined;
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
    this.#feed = new Feed(settled, this.#lifetime.signal, {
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
    reporter.observe(key, result, (performance.now() - started) * 1000, context);
    return result;
  }

  /** What {@link isOn} and {@link isOnDetail} share: an unknown key answers `whenUnknown`. */
  #flag(key: string, context: Context | undefined, whenUnknown: boolean): FlagResult {
    return this.#evaluator?.flag(key, context, whenUnknown) ?? { value: whenUnknown, reason: 'NOT_FOUND' };
  }

  /** The value is shared and frozen; copy it before changing it. */
  config<T>(key: string, whenUnknown: T, context?: Context): T {
    const evaluator = this.#evaluator;
    return evaluator === null ? whenUnknown : evaluator.config(key, context, whenUnknown).value;
  }

  /** Takes the same arguments as {@link config}, and also gives the `reason`. */
  configDetail<T>(key: string, whenUnknown: T, context?: Context): ConfigResult<T> {
    return this.#evaluator?.config(key, context, whenUnknown) ?? { value: whenUnknown, reason: 'NOT_FOUND' };
  }

  /** Denied while unknown. */
  isAllowed(key: string, context?: Context): boolean {
    const evaluator = this.#evaluator;
    return evaluator !== null && evaluator.entitlement(key, context).value;
  }

  /** Takes the same arguments as {@link isAllowed}, and also gives the `reason`. */
  isAllowedDetail(key: string, context?: Context): Result {
    return this.#evaluator?.entitlement(key, context) ?? { value: false, reason: 'NOT_FOUND' };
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
    this.#closed = true;
    this.#connected = false;
    // Before the abort below, which would cancel the request carrying them.
    if (this.#startup !== undefined && !this.#gaveUp) await this.#reporter?.flush(2_000);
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
    this.#evaluator = new Evaluator(document);
    const { config } = document.maintenanceMode;
    this.#maintenance = Object.freeze({
      refuseRequests: true,
      message: config.maintenanceMessage,
      httpResponse: config.httpResponse,
      retryAfterSeconds: config.retryAfterSeconds,
    });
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
