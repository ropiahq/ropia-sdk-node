import { setTimeout as sleep } from 'node:timers/promises';
import { applyPatch, parseDocument, parsePatch, RulesetError, sameRules, type RulesetDocument } from './document.ts';
import { RopiaError, rejection } from './errors.ts';
import { addressAllowed, type Settled } from './options.ts';
import { EventParser, type ServerEvent } from './sse.ts';

const FETCH_TIMEOUT_MS = 15_000;
/** Consecutive stream failures before the plain fetch is tried as well. */
const FETCH_AFTER_FAILURES = 3;
/**
 * How long a stream has to have carried before it counts as healthy. One
 * event is not enough: a stream that says the ruleset is current and then
 * closes would reset the wait every time, and a fleet would hammer a server
 * that is answering just well enough to look alive.
 */
const HEALTHY_AFTER_MS = 30_000;
/**
 * How many changes may be taken as patches before the SDK proves what it
 * holds against a whole published document.
 *
 * A patch is believed rather than checked: the document it makes was never
 * received as a whole, so there is nothing to take a checksum over.
 *
 * This is where proving is attempted, not a limit on how far wrong a process
 * can go. A wrong patch followed by no further changes is never checked at
 * all, because changes are what trigger the attempt, and nothing published,
 * publishing that lags, or a Ropia that cannot be reached leaves nothing to
 * check against. What it buys is that a difference becomes something said out
 * loud rather than something nothing can see.
 */
const PROVE_AFTER_PATCHES = 20;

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
  /** Patches taken since the last document this process proved for itself. */
  #sinceProved = 0;
  /** The proof in flight, so there is never more than one. */
  #proving: Promise<void> | undefined;
  /** Proofs in a row that did not verify what is held. */
  #proofFailures = 0;
  /** No proof starts before this time, so repeated failures do not try again on every change. */
  #proveNotBefore = 0;
  /**
   * Which run of this feed is current. It moves when the credential starts
   * reading another environment, whose versions begin again from one, and
   * when the feed stops. Work started under an earlier one is turned away
   * rather than applied to this one.
   */
  #generation = 0;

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
    let wait = 0;
    let fallback = false;
    /**
     * How long before the next attempt, whichever attempt it is. Every path
     * schedules through here, so a delay asked for by one is not skipped by
     * going round to another.
     */
    const after = (error: RopiaError): number => {
      const backoff = Math.min(this.#retryMax, this.#retryBase * 2 ** Math.min(failures, 20));
      failures++;
      // Full jitter: a fleet that lost the same server must not return
      // together. A delay Ropia asked for is a floor rather than an
      // instruction to return at the same instant as everybody else.
      return error.retryAfterMs === undefined
        ? Math.random() * backoff
        : error.retryAfterMs + Math.random() * this.#retryBase;
    };
    const ropiaError = (cause: unknown): RopiaError =>
      cause instanceof RopiaError ? cause : new RopiaError('NETWORK', 'Ropia could not be reached.', { cause });

    while (!this.#host.closed()) {
      if (wait > 0) {
        try {
          await sleep(wait, undefined, { signal });
        } catch {
          break;
        }
        if (this.#host.closed()) break;
        wait = 0;
      }
      // Something between here and Ropia may not pass streams. The plain
      // fetch takes its turn in the same schedule as everything else.
      if (fallback) {
        fallback = false;
        try {
          await this.#fetch();
          // A ruleset that arrived is a ruleset that arrived, however it came.
          // The failure count is left alone on purpose: it counts streams that
          // would not hold, and they are still not holding. Something between
          // here and Ropia may pass plain requests and refuse streams forever,
          // and a fleet behind it must not restart the shortest retry cycle
          // every time the fetch works. Only a stream that carries clears it.
          this.#host.online();
        } catch (cause) {
          if (this.#host.closed()) break;
          const error = ropiaError(cause);
          this.#host.failed(error);
          // A credential Ropia refuses is refused here too.
          if (error.fatal) break;
          wait = after(error);
        }
        continue;
      }
      try {
        if (this.#stream) {
          const opened = Date.now();
          wait = await this.#consume(() => {
            // Sustained, not momentary: a stream that says the ruleset is
            // current and then closes would otherwise reset the wait every
            // time, and the backoff would never grow.
            if (Date.now() - opened >= HEALTHY_AFTER_MS) failures = 0;
          });
        } else {
          await this.#poll();
          this.#host.online();
          failures = 0;
          wait = this.#pollInterval;
        }
      } catch (cause) {
        if (this.#host.closed()) break;
        const error = ropiaError(cause);
        this.#host.failed(error);
        if (error.fatal) break;
        wait = after(error);
        fallback = this.#stream && failures >= FETCH_AFTER_FAILURES;
      }
    }
    // This feed is done, whether it closed or gave up for good. A proof still
    // in flight belongs to the run that has just ended: it travels on the
    // feed's own signal, which the client aborts before it waits here, and
    // moving the generation first means a response that already arrived
    // cannot be applied either.
    this.#generation++;
    await this.#proving;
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
    // Only a document that actually became the rules in use proves anything
    // about them. One that is ignored for being older leaves this process
    // answering from patches nobody has checked, so the count stands.
    if (this.#install(document)) this.#sinceProved = 0;
  }

  /**
   * Takes a whole document, which carries a checksum over its own text, and
   * says whether the rules now answering evaluations came from it.
   *
   * It reads what is held at the moment it is called rather than being told,
   * so a document fetched while patches kept arriving is judged against the
   * rules those patches left rather than the ones that were there when the
   * fetch began.
   *
   * @param document - A parsed, checksum-verified document.
   * @returns True when the rules in use are now this document's. False when
   * it is older than what is held, in which case it says nothing about them.
   * @throws Whatever taking the document threw.
   */
  #install(document: RulesetDocument): boolean {
    if (document.version > this.#version) {
      this.#adopt(document);
      return true;
    }
    if (document.version < this.#version) return false;
    const held = this.#host.held();
    if (held === undefined) return false;
    if (sameRules(held, document)) return true;
    // The same version, holding different rules. Only a patch can produce
    // that, and this process has been answering from something nobody else
    // has. The published document is the one everybody agrees on.
    this.#host.failed(new RopiaError(
      'RULESET_DIVERGED',
      `What this process held as ruleset version ${document.version} is not what Ropia published. It has been replaced.`,
    ));
    this.#replace(document);
    return true;
  }

  /**
   * Takes a document unless it is not newer than the one held.
   *
   * The version held moves only once the document is actually in use. A
   * document that cannot be taken would otherwise leave this process claiming
   * a version it never held: it would resume from that version, and refuse a
   * corrected document republished under it, with no way back.
   *
   * @throws Whatever taking the document threw. Resuming is turned off first,
   * so the next stream is sent a whole document rather than a patch onto a
   * version this process does not have.
   */
  #adopt(document: RulesetDocument): void {
    if (document.version <= this.#version) return;
    try {
      this.#host.adopt(document);
    } catch (cause) {
      this.#resume = false;
      throw cause;
    }
    this.#version = document.version;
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
  /**
   * Checks what this process holds against the published document, and puts
   * it right if they differ.
   *
   * It compares what was read rather than the text it was read from, so no
   * agreement between SDKs about how a document is written out is needed.
   *
   * @returns True when the rules now in use are ones this process verified.
   * @throws If the published document could not be reached or read. Failing
   * to prove a ruleset is never a reason to stop serving one, so the only
   * consequence is that the next attempt waits longer.
   */
  async #prove(generation: number): Promise<boolean> {
    if (this.#host.held() === undefined) return false;
    const url = await this.#documentUrl();
    if (url === undefined) return false;
    const response = await this.#published(url);
    if (response.status !== 200) throw await rejection(response);
    const published = parseDocument(await response.text());
    // Between asking and being answered, this feed may have moved to another
    // environment or stopped for good. Another environment's versions start
    // again from one, so they are not comparable with these; and a process
    // that has stopped must not change its answers afterwards. Cancelling is
    // not enough on its own: a response that already arrived still has to be
    // turned away here.
    if (generation !== this.#generation || this.#host.closed()) return false;
    const verified = this.#install(published);
    // Reset here, where the rules just compared are the rules in use. Left to
    // the callback that settles this promise, it would credit whatever
    // patches arrived in between, which nothing has checked.
    if (verified) this.#sinceProved = 0;
    return verified;
  }

  /**
   * Starts a proof if one is due, and returns without waiting for it.
   *
   * Proving reaches the network twice, and the stream is how changes arrive:
   * waiting for a proof inside the stream would hold up every patch, every
   * heartbeat and a revoked credential behind it. Only one proof runs at a
   * time, and one that cannot verify waits before the next, so a deployment
   * with nothing published does not ask again on every change.
   */
  #maybeProve(): void {
    if (this.#sinceProved < PROVE_AFTER_PATCHES) return;
    if (this.#proving !== undefined || Date.now() < this.#proveNotBefore) return;
    const generation = this.#generation;
    const settle = (verified: boolean, error?: RopiaError): void => {
      if (verified) {
        this.#proofFailures = 0;
        this.#proveNotBefore = 0;
        return;
      }
      const backoff = Math.min(this.#retryMax, this.#retryBase * 2 ** Math.min(this.#proofFailures, 20));
      this.#proofFailures++;
      this.#proveNotBefore = Date.now() + (error?.retryAfterMs ?? 0) + Math.random() * backoff;
    };
    this.#proving = this.#prove(generation)
      .then(
        verified => settle(verified),
        (cause: unknown) => settle(false, cause instanceof RopiaError ? cause : undefined),
      )
      .finally(() => {
        this.#proving = undefined;
      });
  }

  /**
   * The address of the published document for the newest version.
   *
   * @returns Undefined when nothing is published, which is how a Ropia
   * without delivery answers. There is then nothing to prove against.
   * @throws If the lookup itself failed, so the caller waits before asking
   * again rather than asking on every change.
   */
  async #documentUrl(): Promise<string | undefined> {
    const response = await fetch(this.#deliveryUrl, {
      headers: { ...this.#headers, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (response.status !== 200) throw await rejection(response);
    const delivery = (await response.json()) as { documentUrl?: unknown };
    return typeof delivery.documentUrl === 'string' ? delivery.documentUrl : undefined;
  }

  /**
   * Puts a document in place of the one held at the same version, which
   * {@link #adopt} will not do because it only ever moves forward.
   */
  #replace(document: RulesetDocument): void {
    this.#version = document.version - 1;
    this.#adopt(document);
  }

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
          // One chunk can carry several events. Closing part-way through must
          // stop the rest: they would otherwise move the version held, tell
          // listeners, and put the client back online after it had closed.
          if (this.#host.closed()) return 0;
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
              try {
                this.#adopt(applyPatch(held, patch));
              } catch (cause) {
                // A patch that will not go on cleanly is worth saying out
                // loud: carrying on would leave this process holding content
                // nobody else has under a version everybody shares.
                this.#resume = false;
                throw new RopiaError(
                  'RULESET_REJECTED',
                  cause instanceof RulesetError ? cause.message : 'The ruleset patch could not be applied.',
                  { cause },
                );
              }
              behind = 0;
              this.#sinceProved++;
              this.#host.online();
              healthy();
              // Started, not waited for: the next patch, heartbeat or revoked
              // credential must not queue behind two network round trips.
              this.#maybeProve();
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
              // The next ruleset belongs to another environment, with its own
              // versions. Anything still in flight for the one before it is
              // no longer about this feed.
              this.#version = 0;
              this.#resume = false;
              this.#generation++;
              return 0;
            }
            case 'reconnect': {
              const told = Number(payload(event)['afterMs']);
              // What Ropia asks for is a floor, never a shortening, and never
              // an instruction for every process it told to come back at the
              // same instant.
              const floor = told >= 0 && told <= 60_000 ? told : 0;
              return floor + Math.random() * this.#retryBase;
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
