import { gzip } from 'node:zlib';
import type { Counted, FlagResult } from './evaluate.ts';
import type { Context } from './types.ts';
import { promisify } from 'node:util';
import { Recorder, type Batch } from './telemetry.ts';

const compress = promisify(gzip);

/** The first report comes early, so a new integration shows in the console within a minute or so. */
const FIRST_REPORT_MS = 60_000;
const REPORT_EVERY_MS = 5 * 60_000;
const REPORT_TIMEOUT_MS = 10_000;
/** Batches waiting to be sent again. Older ones are dropped first. */
const MAX_PENDING = 10;
const PENDING_FOR_MS = 24 * 60 * 60_000;
const GZIP_FROM_BYTES = 4096;

/** What the {@link Reporter} needs from the client that owns it. */
export interface ReporterOptions {
  /** Where batches are sent. */
  url: string;
  /** Sent with every batch, including the credential. */
  headers: Record<string, string>;
  /** Aborted when the client closes. */
  signal: AbortSignal;
  /** Whether to send which subject received which variant, which carries end-user ids. */
  recordAssignments: boolean;
  /** Whether to send the names of the attributes contexts carried, which can themselves be end-user ids. */
  reportAttributeNames: boolean;
  /** The ruleset version a batch was counted against, or null before the first one. */
  version: () => number | null;
  /** Which subject an experiment assigned by, when assignments are reported. */
  exposure: (key: string, context?: Context) => { unit: string; subjectId: string; runId: string } | undefined;
  /** The running experiments that measure a goal, with who each one says reached it. */
  measuring: (goal: string, context?: Context) => { runId: string; subjectId: string }[];
}

/**
 * Counts evaluations and sends them to Ropia. Nothing here may delay or fail
 * an evaluation: a send that does not succeed is kept and tried again, and a
 * send that can never succeed stops the reporter for good.
 */
export class Reporter {
  readonly #options: ReporterOptions;
  #recorder: Recorder | null;
  /** The ruleset version the open window's counts were produced by. */
  #counting: number | null;
  #pending: { batch: Batch; at: number }[] = [];
  #sending: Promise<void> | undefined;
  /** The one turn allowed to wait behind the one running. */
  #queued: Promise<void> | undefined;
  #stopped = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: ReporterOptions) {
    this.#options = options;
    this.#recorder = new Recorder(Date.now(), options.reportAttributeNames);
    this.#counting = options.version();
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

  /** Counts one check, and sends early if the window is full. */
  observe(key: string, result: FlagResult, micros: number, context?: Context): void {
    const recorder = this.#count(key, result, micros, context);
    if (recorder === null) return;
    if (this.#options.recordAssignments && result.reason === 'EXPERIMENT' && result.variantId !== undefined) {
      const exposure = this.#options.exposure(key, context);
      // No run to name, no record: a report held for a day would be filed
      // against whichever experiment is live when it lands, undoably.
      if (exposure !== undefined && exposure.runId !== '') {
        recorder.expose(key, exposure.unit, exposure.subjectId, result.variantId, Date.now(), exposure.runId);
      }
    }
    if (recorder.full) void this.flush();
  }

  /** Records who reached a goal, where the application asked for assignments to be reported. */
  reached(goal: string, context?: Context): void {
    if (!this.#options.recordAssignments) return;
    const recorder = this.#window();
    if (recorder === null) return;
    for (const { runId, subjectId } of this.#options.measuring(goal, context)) recorder.reach(goal, runId, subjectId, Date.now());
    if (recorder.full) void this.flush();
  }

  /**
   * Counts one flag that a set of device answers included, so a page built on
   * this server shows in the console like anything else that asked.
   *
   * It files nothing about who was shown which version of an experiment. A
   * set of answers covers every key the page may use, including ones it never
   * shows, so a record here would count people who were shown nothing.
   *
   * @param micros - What this one check took, the whole build shared out.
   */
  observeDeviceAnswer(key: string, result: Counted, micros: number, context?: Context): void {
    if (this.#count(key, result, micros, context)?.full === true) void this.flush();
  }

  /**
   * Adds one count to the open window.
   *
   * @returns The recorder it went into, or null once counting has stopped.
   */
  #count(key: string, result: Counted, micros: number, context?: Context): Recorder | null {
    const recorder = this.#window();
    recorder?.record(key, result, micros, context);
    return recorder;
  }

  /** The open window, ending the last one first where the rules changed under it. */
  #window(): Recorder | null {
    if (this.#recorder === null) return null;
    // A batch says which rules produced its counts, so the window ends where
    // the rules changed. A few map handovers, no network: safe on this path.
    const version = this.#options.version();
    if (version !== this.#counting) this.#rotate(version);
    return this.#recorder;
  }

  /**
   * Sends what was counted since the last report, and anything still waiting.
   * It never rejects.
   *
   * At most one turn waits behind the one running. A caller that arrives while
   * that turn is waiting shares it: the turn has not started, so everything
   * counted by the time it does is in it. Giving every caller a turn of its
   * own grew the queue once per evaluation, since a full window asks for a
   * report on every check; handing back the running turn instead would settle
   * before this caller's own counts were ever taken.
   */
  flush(timeoutMs = REPORT_TIMEOUT_MS): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#sending === undefined) return this.#start(timeoutMs);
    this.#queued ??= this.#sending.then(() => {
      this.#queued = undefined;
      return this.#start(timeoutMs);
    });
    return this.#queued;
  }

  /**
   * Ends the open window where the rules changed and begins one for the new
   * version. The counts taken so far keep the version that produced them.
   *
   * @param version - The ruleset version counts from now on belong to.
   */
  #rotate(version: number | null): void {
    const recorder = this.#recorder;
    if (recorder !== null) {
      const now = Date.now();
      const batch = recorder.take(now, this.#counting);
      if (batch !== undefined) this.#keep(batch, now);
      this.#recorder = new Recorder(now, this.#options.reportAttributeNames);
    }
    this.#counting = version;
  }

  /** Holds a finished batch for sending, dropping the oldest once there are too many. */
  #keep(batch: Batch, now: number): void {
    this.#pending.push({ batch, at: now });
    this.#prune(now);
  }

  /** Drops batches older or more numerous than the SDK will hold on to. */
  #prune(now: number): void {
    for (;;) {
      const oldest = this.#pending[0];
      if (oldest === undefined) break;
      if (this.#pending.length <= MAX_PENDING && now - oldest.at <= PENDING_FOR_MS) break;
      this.#pending.shift();
    }
  }

  /** Begins a turn and remembers it as the one running. */
  #start(timeoutMs: number): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    const turn: Promise<void> = this.#send(timeoutMs).finally(() => {
      if (this.#sending === turn) this.#sending = undefined;
    });
    this.#sending = turn;
    return turn;
  }

  /** Stops counting and reporting. Anything not yet sent is dropped. */
  stop(): void {
    // Before the rest, so a turn still waiting cannot start a request.
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#recorder = null;
    this.#pending = [];
  }

  /**
   * Closes the current window and sends it, oldest batch first, along with
   * anything an earlier attempt could not deliver.
   *
   * It returns rather than throws on every failure, because telemetry must
   * never become the reason an application fails. A batch Ropia may yet
   * accept is kept for the next attempt; one it has refused is dropped.
   *
   * @param timeoutMs - How long any one request may take.
   */
  async #send(timeoutMs: number): Promise<void> {
    const now = Date.now();
    // The open window's counts belong to the version that produced them: a
    // change since then already closed a window of its own.
    const batch = this.#recorder?.take(now, this.#counting);
    if (batch !== undefined) this.#keep(batch, now);
    else this.#prune(now);
    for (;;) {
      const next = this.#pending[0];
      if (next === undefined) break;
      const body = JSON.stringify(next.batch);
      const headers: Record<string, string> = { ...this.#options.headers, 'Content-Type': 'application/json' };
      let payload: string | Uint8Array = body;
      if (body.length >= GZIP_FROM_BYTES) {
        payload = await compress(body);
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
      // The one that was sent, not whichever is first now: a change in flight
      // can drop the oldest, and the queue front may be an untried batch.
      const sent = this.#pending.indexOf(next);
      if (sent !== -1) this.#pending.splice(sent, 1);
      if (status === 401 || status === 403) this.stop();
    }
  }
}
