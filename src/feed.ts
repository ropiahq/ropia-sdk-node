import { setTimeout as sleep } from 'node:timers/promises';
import { applyPatch, parseDocument, parsePatch, RulesetError, type RulesetDocument } from './document.ts';
import { RopiaError, rejection } from './errors.ts';
import { addressAllowed, type Settled } from './options.ts';
import { EventParser, type ServerEvent } from './sse.ts';

const FETCH_TIMEOUT_MS = 15_000;
/** Consecutive stream failures before the plain fetch is tried as well. */
const FETCH_AFTER_FAILURES = 3;

/**
 * Reads an event's data as a JSON object.
 *
 * @param event - One event from the stream.
 * @returns Its fields, or an empty object when the data is not a JSON object.
 * A malformed event is treated as carrying nothing rather than ending the
 * stream, since every field it could hold is optional anyway.
 */
function payload(event: ServerEvent): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(event.data);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** What the feed needs from the client it keeps supplied. */
export interface FeedHost {
  closed(): boolean;
  /** The document answering evaluations now, if any. */
  held(): RulesetDocument | undefined;
  /** A ruleset newer than the one held. */
  adopt(document: RulesetDocument): void;
  /** Contact with Ropia succeeded. */
  online(): void;
  /** Contact with Ropia was lost. */
  offline(): void;
  /** Contact failed. A fatal error ends the feed for good. */
  failed(error: RopiaError): void;
}

/**
 * Keeps one ruleset current: holds a stream where it can, asks on an interval
 * where it cannot, and downloads published documents rather than moving them
 * through Ropia. It owns which version is held and how to ask for the next.
 */
export class Feed {
  /** The version held for this environment; 0 accepts any version next. */
  #version = 0;
  /** Whether the next stream may resume from the held version. */
  #resume = true;
  /** Where a polling client asks which version is newest: unknown, not offered (null), or the CDN's URL. */
  #pointerUrl: string | null | undefined;

  readonly #streamUrl: string;
  readonly #rulesetUrl: string;
  readonly #deliveryUrl: string;
  readonly #insecure: boolean;
  readonly #headers: Record<string, string>;
  readonly #stream: boolean;
  readonly #pollInterval: number;
  readonly #idleTimeout: number;
  readonly #retryBase: number;
  readonly #retryMax: number;
  readonly #signal: AbortSignal;
  readonly #host: FeedHost;

  constructor(settled: Settled, signal: AbortSignal, host: FeedHost) {
    this.#streamUrl = settled.streamUrl;
    this.#rulesetUrl = settled.rulesetUrl;
    this.#deliveryUrl = settled.deliveryUrl;
    this.#insecure = settled.insecure;
    this.#headers = settled.headers;
    this.#stream = settled.stream;
    this.#pollInterval = settled.pollInterval;
    this.#idleTimeout = settled.idleTimeout;
    this.#retryBase = settled.retryBase;
    this.#retryMax = settled.retryMax;
    this.#signal = signal;
    this.#host = host;
  }

  /** Runs until the client closes or an error makes further attempts pointless. */
  async run(): Promise<void> {
    const signal = this.#signal;
    let failures = 0;
    while (!this.#host.closed()) {
      let wait: number;
      try {
        if (this.#stream) {
          wait = await this.#consume(() => (failures = 0));
        } else {
          await this.#poll();
          this.#host.online();
          failures = 0;
          wait = this.#pollInterval;
        }
      } catch (cause) {
        if (this.#host.closed()) break;
        const error = cause instanceof RopiaError ? cause : new RopiaError('NETWORK', 'Ropia could not be reached.', { cause });
        this.#host.failed(error);
        if (error.fatal) break;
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

  /**
   * Parses a ruleset document and takes it into use.
   *
   * @param text - A document as Ropia or the CDN sent it.
   * @throws RopiaError With code `RULESET_REJECTED` when it cannot be read or
   * its checksum does not match. Resuming is turned off first, so the next
   * stream is sent the whole document rather than a patch onto a version this
   * process never managed to hold.
   */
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

  /** Takes a document unless it is not newer than the one held. */
  #adopt(document: RulesetDocument): void {
    if (document.version <= this.#version) return;
    this.#version = document.version;
    this.#host.adopt(document);
  }

  /**
   * Asks Ropia itself for the newest ruleset, sending the version held so an
   * unchanged one costs a 304 rather than a whole document.
   *
   * @throws RopiaError If Ropia answers anything other than 200 or 304.
   */
  async #fetch(): Promise<void> {
    const headers: Record<string, string> = { ...this.#headers, Accept: 'application/json' };
    if (this.#version > 0) headers['If-None-Match'] = `"${this.#version}"`;
    const response = await fetch(this.#rulesetUrl, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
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

  /**
   * Fetches from an address Ropia named, deliberately without the credential:
   * published documents are served to anyone holding the URL, and the
   * credential must not travel anywhere Ropia points this process at.
   *
   * @param url - The address Ropia gave for this version.
   * @returns The response whatever its status; the caller decides what to do.
   * @throws RopiaError With code `PROTOCOL` if that address is not one this
   * SDK may use, which stops Ropia moving a process onto plain http.
   */
  #published(url: string): Promise<Response> {
    const target = new URL(url);
    if (!addressAllowed(target, this.#insecure)) {
      throw new RopiaError('PROTOCOL', 'Ropia named a download address that is not https.');
    }
    return fetch(target, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    });
  }

  /** Takes a version the stream announced: from where it is published, or from Ropia when that fails. */
  async #take(url: unknown): Promise<void> {
    if (typeof url === 'string') {
      try {
        return await this.#download(url);
      } catch (cause) {
        if (this.#host.closed()) throw cause;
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
        signal: AbortSignal.any([this.#signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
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
      if (this.#host.closed()) throw cause;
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
        signal: AbortSignal.any([this.#signal, attempt.signal]),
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
              this.#host.online();
              healthy();
              break;
            case 'ruleset-current':
              this.#host.online();
              healthy();
              break;
            case 'ruleset-available':
              await this.#take(payload(event)['url']);
              behind = 0;
              this.#host.online();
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
              const held = this.#host.held();
              if (held === undefined || patch.base !== this.#version) {
                // A patch for a version this process does not hold: start again from the document.
                this.#resume = false;
                return 0;
              }
              this.#adopt(applyPatch(held, patch));
              behind = 0;
              this.#host.online();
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
      this.#host.offline();
    }
  }
}
