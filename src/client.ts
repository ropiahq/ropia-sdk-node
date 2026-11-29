import { setTimeout as sleep } from 'node:timers/promises';
import { applyPatch, parseDocument, parsePatch, RulesetError, type RulesetDocument } from './document.ts';
import { Evaluator, type ConfigResult, type Context, type FlagResult, type Result } from './evaluate.ts';
import { EventParser, type ServerEvent } from './sse.ts';
import { Reporter } from './reporter.ts';
import { RopiaError, rejection } from './errors.ts';
import { addressAllowed, settle } from './options.ts';
import type { Maintenance, RopiaEvents, RopiaOptions, RopiaStatus } from './types.ts';

const NOT_IN_MAINTENANCE: Maintenance = Object.freeze({ refuseRequests: false, message: '', httpResponse: '', retryAfterSeconds: 0 });
const FETCH_TIMEOUT_MS = 15_000;
/** Consecutive stream failures before the plain fetch is tried as well. */
const FETCH_AFTER_FAILURES = 3;




function payload(event: ServerEvent): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(event.data);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The Ropia client. Network activity keeps a ruleset current in the
 * background; every evaluation reads memory, never waits and never throws.
 * Create one per process.
 */
export class Ropia {
  #evaluator: Evaluator | null = null;
  #maintenance: Maintenance = NOT_IN_MAINTENANCE;
  /** The version held for this environment; 0 accepts any version next. */
  #version = 0;
  /** Whether the next stream may resume from the held version. */
  #resume = true;

  #reporter: Reporter | null = null;

  readonly #streamUrl: string;
  readonly #rulesetUrl: string;
  readonly #deliveryUrl: string;
  readonly #insecure: boolean;
  /** Where a polling client asks which version is newest: unknown, not offered (null), or the CDN's URL. */
  #pointerUrl: string | null | undefined;
  readonly #headers: Record<string, string>;
  readonly #stream: boolean;
  readonly #pollInterval: number;
  readonly #connectTimeout: number;
  readonly #idleTimeout: number;
  readonly #retryBase: number;
  readonly #retryMax: number;

  readonly #lifetime = new AbortController();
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

  constructor(options: RopiaOptions) {
    const settled = settle(options);
    this.#streamUrl = settled.streamUrl;
    this.#rulesetUrl = settled.rulesetUrl;
    this.#deliveryUrl = settled.deliveryUrl;
    this.#insecure = settled.insecure;
    this.#headers = settled.headers;
    this.#stream = settled.stream;
    this.#pollInterval = settled.pollInterval;
    this.#connectTimeout = settled.connectTimeout;
    this.#idleTimeout = settled.idleTimeout;
    this.#retryBase = settled.retryBase;
    this.#retryMax = settled.retryMax;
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
   * Starts the background connection. Resolves true once a ruleset is held, or
   * false after `connectTimeoutMs` while the SDK keeps trying. It never
   * rejects: an application starts whether or not Ropia is reachable.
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
    this.#task = this.#run();
    this.#reporter?.start();
    return this.#startup;
  }

  /** `fallback` is returned only while the flag is unknown: before the first ruleset, or when the key is not in it. */
  isOn(key: string, context?: Context, whenUnknown = false): boolean {
    return this.isOnDetail(key, context, whenUnknown).value;
  }

  isOnDetail(key: string, context?: Context, whenUnknown = false): FlagResult {
    const reporter = this.#reporter;
    if (reporter === null || !reporter.active) return this.#flag(key, context, whenUnknown);
    const started = performance.now();
    const result = this.#flag(key, context, whenUnknown);
    reporter.observe(key, result, (performance.now() - started) * 1000, context);
    return result;
  }

  #flag(key: string, context: Context | undefined, whenUnknown: boolean): FlagResult {
    return this.#evaluator?.flag(key, context, whenUnknown) ?? { value: whenUnknown, reason: 'NOT_FOUND' };
  }

  /** The value is shared and frozen; copy it before changing it. */
  config<T>(key: string, whenUnknown: T, context?: Context): T {
    const evaluator = this.#evaluator;
    return evaluator === null ? whenUnknown : evaluator.config(key, context, whenUnknown).value;
  }

  configDetail<T>(key: string, whenUnknown: T, context?: Context): ConfigResult<T> {
    return this.#evaluator?.config(key, context, whenUnknown) ?? { value: whenUnknown, reason: 'NOT_FOUND' };
  }

  /** Denied while unknown. */
  isAllowed(key: string, context?: Context): boolean {
    const evaluator = this.#evaluator;
    return evaluator !== null && evaluator.entitlement(key, context).value;
  }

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
   * Reports the evaluations counted so far without waiting for the minute to
   * end: for a process about to be frozen or stopped. It never rejects.
   */
  flush(): Promise<void> {
    return this.#reporter?.flush() ?? Promise.resolve();
  }

  /** Ends the connection and its timers. The last ruleset keeps answering evaluations. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#connected = false;
    // The last counts are sent before the connection is torn down.
    if (this.#startup !== undefined && !this.#gaveUp) await this.#reporter?.flush(2_000);
    this.#reporter?.stop();
    this.#lifetime.abort();
    this.#settle(false);
    await this.#task;
  }

  #emit<E extends keyof RopiaEvents>(event: E, payload: RopiaEvents[E]): void {
    for (const listener of this.#listeners[event]) {
      try {
        listener(payload);
      } catch {
        // A listener must not be able to end the connection.
      }
    }
  }

  async #run(): Promise<void> {
    const signal = this.#lifetime.signal;
    let failures = 0;
    while (!this.#closed) {
      let wait: number;
      try {
        if (this.#stream) {
          wait = await this.#consume(() => (failures = 0));
        } else {
          await this.#poll();
          this.#online();
          failures = 0;
          wait = this.#pollInterval;
        }
      } catch (cause) {
        if (this.#closed) break;
        const error = cause instanceof RopiaError ? cause : new RopiaError('NETWORK', 'Ropia could not be reached.', { cause });
        this.#connected = false;
        this.#lastError = error;
        this.#emit('error', error);
        if (error.fatal) {
          this.#gaveUp = true;
          this.#reporter?.stop();
          this.#settle(false);
          break;
        }
        // Full jitter: a fleet that lost the same server must not return together.
        wait = error.retryAfterMs ?? Math.random() * Math.min(this.#retryMax, this.#retryBase * 2 ** Math.min(failures, 20));
        failures++;
        if (this.#stream && failures >= FETCH_AFTER_FAILURES) {
          // Something between here and Ropia may not pass streams.
          await this.#fetch().catch(() => {});
        }
      }
      try {
        await sleep(wait, undefined, { signal });
      } catch {
        break;
      }
    }
  }

  #online(): void {
    this.#connected = true;
    this.#lastError = null;
    if (this.#evaluator !== null) this.#settle(true);
  }

  /** Takes a document unless it is not newer than the one held. */
  #load(text: string): void {
    let document;
    try {
      document = parseDocument(text);
    } catch (cause) {
      this.#resume = false;
      throw new RopiaError('RULESET_REJECTED', cause instanceof RulesetError ? cause.message : 'The ruleset could not be read.', { cause });
    }
    this.#adopt(document);
  }

  #adopt(document: RulesetDocument): void {
    if (document.version <= this.#version) return;
    this.#evaluator = new Evaluator(document);
    this.#version = document.version;
    const { config } = document.maintenanceMode;
    this.#maintenance = Object.freeze({
      refuseRequests: true,
      message: config.maintenanceMessage,
      httpResponse: config.httpResponse,
      retryAfterSeconds: config.retryAfterSeconds,
    });
    this.#emit('update', { version: document.version, publishedAt: document.publishedAt });
  }

  async #fetch(): Promise<void> {
    const headers: Record<string, string> = { ...this.#headers, Accept: 'application/json' };
    if (this.#version > 0) headers['If-None-Match'] = `"${this.#version}"`;
    const response = await fetch(this.#rulesetUrl, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    });
    if (response.status === 304) {
      await response.body?.cancel();
      return;
    }
    if (response.status !== 200) throw await rejection(response);
    this.#load(await response.text());
  }

  /** Downloads one version from where the server said it is published. No credential is sent there. */
  async #download(url: string): Promise<void> {
    const response = await this.#published(url);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new RopiaError('DOWNLOAD_FAILED', `The published ruleset answered ${response.status}.`, { status: response.status });
    }
    this.#load(await response.text());
  }

  #published(url: string): Promise<Response> {
    const target = new URL(url);
    if (!addressAllowed(target, this.#insecure)) {
      throw new RopiaError('PROTOCOL', 'Ropia named a download address that is not https.');
    }
    return fetch(target, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    });
  }

  /** Takes a version the stream announced: from where it is published, or from Ropia when that fails. */
  async #take(url: unknown): Promise<void> {
    if (typeof url === 'string') {
      try {
        return await this.#download(url);
      } catch (cause) {
        if (this.#closed) throw cause;
      }
    }
    await this.#fetch();
  }

  /**
   * One round of a client that holds no stream. It asks Ropia once where
   * rulesets are published, then asks there; it comes back to Ropia only when
   * that stops answering, or when nothing is published.
   */
  async #poll(): Promise<void> {
    if (this.#pointerUrl === undefined) {
      const response = await fetch(this.#deliveryUrl, {
        headers: { ...this.#headers, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
      });
      if (response.status === 404) {
        // A server from before delivery existed.
        await response.body?.cancel();
        this.#pointerUrl = null;
      } else if (response.status !== 200) {
        throw await rejection(response);
      } else {
        const delivery = (await response.json()) as { pointerUrl?: unknown };
        this.#pointerUrl = typeof delivery.pointerUrl === 'string' ? delivery.pointerUrl : null;
      }
    }
    if (this.#pointerUrl === null) return this.#fetch();
    try {
      const response = await this.#published(this.#pointerUrl);
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new RopiaError('DOWNLOAD_FAILED', `The published pointer answered ${response.status}.`, { status: response.status });
      }
      const pointer = (await response.json()) as { url?: unknown; version?: unknown };
      if (typeof pointer.version !== 'number' || typeof pointer.url !== 'string') {
        throw new RopiaError('PROTOCOL', 'The published pointer could not be read.');
      }
      if (pointer.version > this.#version) await this.#download(pointer.url);
    } catch (cause) {
      if (this.#closed) throw cause;
      // The path may have been replaced. Ask Ropia again next round, and take this one from it.
      this.#pointerUrl = undefined;
      await this.#fetch();
    }
  }

  /**
   * Holds one stream until it ends. Returns how long to wait before the next
   * when the stream ended on the server's terms, and throws when it failed.
   */
  async #consume(healthy: () => void): Promise<number> {
    const attempt = new AbortController();
    let idle = false;
    let watchdog: NodeJS.Timeout | undefined;
    const touch = (): void => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        idle = true;
        attempt.abort();
      }, this.#idleTimeout);
    };
    touch();
    try {
      const headers: Record<string, string> = { ...this.#headers, Accept: 'text/event-stream' };
      if (this.#resume && this.#version > 0) headers['Last-Event-ID'] = String(this.#version);
      this.#resume = true;
      const response = await fetch(this.#streamUrl, {
        headers,
        redirect: 'error',
        signal: AbortSignal.any([this.#lifetime.signal, attempt.signal]),
      });
      if (response.status !== 200) throw await rejection(response);
      if (response.body === null || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        await response.body?.cancel();
        throw new RopiaError('PROTOCOL', 'Ropia did not answer with an event stream.');
      }

      const events: ServerEvent[] = [];
      const parser = new EventParser(event => events.push(event));
      const decoder = new TextDecoder();
      let behind = 0;
      for await (const chunk of response.body) {
        touch();
        parser.push(decoder.decode(chunk, { stream: true }));
        for (const event of events) {
          switch (event.event) {
            case 'ruleset':
              this.#load(event.data);
              behind = 0;
              this.#online();
              healthy();
              break;
            case 'ruleset-current':
              this.#online();
              healthy();
              break;
            case 'ruleset-available':
              await this.#take(payload(event)['url']);
              behind = 0;
              this.#online();
              healthy();
              break;
            case 'ruleset-patch': {
              let patch;
              try {
                patch = parsePatch(event.data);
              } catch {
                this.#resume = false;
                return 0;
              }
              if (patch.version <= this.#version) break;
              const held = this.#evaluator?.document;
              if (held === undefined || patch.base !== this.#version) {
                // A patch for a version this process does not hold: start again from the document.
                this.#resume = false;
                return 0;
              }
              this.#adopt(applyPatch(held, patch));
              behind = 0;
              this.#online();
              healthy();
              break;
            }
            case 'heartbeat':
              // Twice in a row rules out a ruleset that is merely on its way.
              behind = Number(payload(event)['version']) > this.#version ? behind + 1 : 0;
              if (behind >= 2) {
                this.#resume = false;
                return 0;
              }
              break;
            case 'credential-revoked': {
              const reason = String(payload(event)['reason'] ?? 'revoked');
              if (reason !== 'environment-changed') {
                throw new RopiaError('CREDENTIAL_REVOKED', `This credential is no longer valid (${reason}).`, { fatal: true });
              }
              // The next ruleset belongs to another environment, with its own versions.
              this.#version = 0;
              this.#resume = false;
              return 0;
            }
            case 'reconnect': {
              const after = Number(payload(event)['afterMs']);
              return after >= 0 && after <= 60_000 ? after : 0;
            }
          }
        }
        events.length = 0;
      }
      throw new RopiaError('STREAM_CLOSED', 'The stream ended.');
    } catch (cause) {
      if (idle) throw new RopiaError('STREAM_IDLE', 'The stream went silent.', { cause });
      throw cause;
    } finally {
      clearTimeout(watchdog);
      attempt.abort();
      this.#connected = false;
    }
  }
}
