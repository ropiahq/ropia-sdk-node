import { gzipSync } from 'node:zlib';
import type { Context, FlagResult } from './evaluate.ts';
import { Recorder, type Batch } from './telemetry.ts';

/** The first report comes early, so a new integration shows in the console within a minute or so. */
const FIRST_REPORT_MS = 60_000;
const REPORT_EVERY_MS = 5 * 60_000;
const REPORT_TIMEOUT_MS = 10_000;
/** Batches waiting to be sent again. Older ones are dropped first. */
const MAX_PENDING = 10;
const PENDING_FOR_MS = 24 * 60 * 60_000;
const GZIP_FROM_BYTES = 4096;

export interface ReporterOptions {
  url: string;
  headers: Record<string, string>;
  /** Aborted when the client closes. */
  signal: AbortSignal;
  /** Whether to send which subject received which variant, which carries end-user ids. */
  recordAssignments: boolean;
  /** The ruleset version a batch was counted against, or null before the first one. */
  version: () => number | null;
  /** Which subject an experiment assigned by, when assignments are reported. */
  exposure: (key: string, context?: Context) => { unit: string; subjectId: string } | undefined;
}

/**
 * Counts evaluations and sends them to Ropia. Nothing here may delay or fail
 * an evaluation: a send that does not succeed is kept and tried again, and a
 * send that can never succeed stops the reporter for good.
 */
export class Reporter {
  readonly #options: ReporterOptions;
  #recorder: Recorder | null;
  #pending: { batch: Batch; at: number }[] = [];
  #sending: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: ReporterOptions) {
    this.#options = options;
    this.#recorder = new Recorder(Date.now());
  }

  /** True while counts are still being gathered. */
  get active(): boolean {
    return this.#recorder !== null;
  }

  /** Begins the reporting interval. A fleet started together must not report together. */
  start(): void {
    this.#timer = setTimeout(() => {
      void this.flush();
      if (this.#recorder === null) return;
      this.#timer = setInterval(() => void this.flush(), REPORT_EVERY_MS);
      this.#timer.unref();
    }, FIRST_REPORT_MS * (0.75 + Math.random() / 2));
    // Reporting alone must not keep a process alive.
    this.#timer.unref();
  }

  /** Counts one evaluation, and sends early if the window is full. */
  observe(key: string, result: FlagResult, micros: number, context?: Context): void {
    const recorder = this.#recorder;
    if (recorder === null) return;
    recorder.record(key, result, micros, context);
    if (this.#options.recordAssignments && result.reason === 'EXPERIMENT' && result.variantId !== undefined) {
      const exposure = this.#options.exposure(key, context);
      if (exposure !== undefined) recorder.expose(key, exposure.unit, exposure.subjectId, result.variantId, Date.now());
    }
    if (recorder.full) void this.flush();
  }

  /** Sends what was counted since the last report, and anything still waiting. It never rejects. */
  flush(timeoutMs = REPORT_TIMEOUT_MS): Promise<void> {
    return (this.#sending ??= this.#send(timeoutMs).finally(() => (this.#sending = undefined)));
  }

  /** Stops counting and reporting. Anything not yet sent is dropped. */
  stop(): void {
    clearInterval(this.#timer);
    this.#recorder = null;
    this.#pending = [];
  }

  async #send(timeoutMs: number): Promise<void> {
    const now = Date.now();
    const batch = this.#recorder?.take(now, this.#options.version());
    if (batch !== undefined) this.#pending.push({ batch, at: now });
    while (this.#pending.length > MAX_PENDING || (this.#pending.length > 0 && now - this.#pending[0]!.at > PENDING_FOR_MS)) {
      this.#pending.shift();
    }
    while (this.#pending.length > 0) {
      const body = JSON.stringify(this.#pending[0]!.batch);
      const headers: Record<string, string> = { ...this.#options.headers, 'Content-Type': 'application/json' };
      let payload: string | Uint8Array = body;
      if (body.length >= GZIP_FROM_BYTES) {
        payload = gzipSync(body);
        headers['Content-Encoding'] = 'gzip';
      }
      let status: number;
      try {
        const response = await fetch(this.#options.url, {
          method: 'POST', headers, body: payload, redirect: 'error',
          signal: AbortSignal.any([this.#options.signal, AbortSignal.timeout(timeoutMs)]),
        });
        status = response.status;
        await response.body?.cancel();
      } catch {
        return;
      }
      // Sent again later, under the same id, only when it may yet be accepted.
      if (status === 429 || status >= 500) return;
      this.#pending.shift();
      if (status === 401 || status === 403) this.stop();
    }
  }
}
