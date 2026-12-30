import type { RopiaError } from './errors.ts';

/** What the application knows about the caller. Nested keys are addressed as `user.plan`. */
export type Context = Readonly<Record<string, unknown>>;

/**
 * What you pass to `new Ropia(...)`. Only `clientId`, `clientSecret` and
 * `app.name` are needed; everything else has a working default.
 */
export interface RopiaOptions {
  /** Defaults to `https://api.ropia.co`. */
  baseUrl?: string;
  /** The Client ID of an SDK credential from the Ropia console. */
  clientId: string;
  /** Its Client Secret. The credential fixes which environment this process reads. */
  clientSecret: string;
  /** How this process names itself in the console's SDK Health. */
  app: {
    /** Your application's name: 1 to 100 of `A-Z a-z 0-9 . _ -`. */
    name: string;
    /** Identifies this one running copy. Defaults to the host name and process id. */
    instanceId?: string;
    /** Shown in the console instead of instanceId. */
    instanceName?: string;
    /** Where this copy runs, such as `eu-west-1`. Shown in the console. */
    region?: string;
  };
  /** `signingSecret` stays on your server; only `key` goes into the page. */
  device?: { key: string; signingSecret: string };
  /** The environment's slug or key. A credential for another environment is refused. */
  environment?: string;
  /** Default `'stream'`. With `'poll'`, a kill switch arrives only with the next request. */
  updates?: 'poll' | 'stream';
  /** How long between requests when `updates` is `'poll'`. Default 30 s. */
  pollIntervalMs?: number;
  /** How long `connect()` waits for the first rules to arrive. Default 5 s. */
  connectTimeoutMs?: number;
  /** A stream silent for this long is reopened. Default 45 s: three missed heartbeats. */
  idleTimeoutMs?: number;
  /** Default 1000 ms. Doubles after every failure; each wait is random, up to that. */
  retryBaseMs?: number;
  /** The largest that ceiling can reach. Default 60 s. */
  retryMaxMs?: number;
  /** On by default. Sends counts and timings, and no ids unless `recordExperimentAssignments` is on. */
  reportUsage?: boolean;
  /** Off by default: it sends the ids experiments assign by, which identify your end users. */
  recordExperimentAssignments?: boolean;
  /** Off by default: an attribute key can itself identify a user, such as an email. */
  reportAttributeNames?: boolean;
  /** Send the credential over plain HTTP to a host that is not this machine. */
  allowInsecureHttp?: boolean;
}

/**
 * What `ropia.status` reports: the state of the connection, and the rules now
 * answering checks. Read it for a health check. A check depends on none of it.
 */
export interface RopiaStatus {
  /** Whether the last contact with Ropia succeeded. A check does not depend on it. */
  connected: boolean;
  /** True once the SDK has given up: the credential or an option must change. */
  gaveUp: boolean;
  /** True once `close()` has been called. */
  closed: boolean;
  /** The version of the rules checks are answered from, or null before the first ones. */
  version: number | null;
  /** When Ropia published the rules in use, as an ISO 8601 UTC timestamp, or null before the first ones. */
  publishedAt: string | null;
  /** ISO 8601 UTC, or null. Judge how fresh the rules are by this, not `publishedAt`. */
  checkedAt: string | null;
  /** The last failure. Cleared on the next successful contact, and null when nothing has failed. */
  lastError: RopiaError | null;
}

/**
 * What `ropia.maintenance()` answers: whether to stop serving requests, and
 * what to tell callers while you are.
 */
export interface Maintenance {
  /** True when your app should refuse requests. */
  refuseRequests: boolean;
  /** What to tell callers, as written in the console. */
  message: string;
  /** The status line to answer with, such as `503 Service Unavailable`. */
  httpResponse: string;
  /** How long to ask callers to wait, for a `Retry-After` header. */
  retryAfterSeconds: number;
}

/** The events `ropia.on(...)` can listen for. */
export interface RopiaEvents {
  /** New rules are now answering checks. */
  update: { version: number; publishedAt: string };
  /** Something failed. The SDK is already handling it: this is a report, not a request to act. */
  error: RopiaError;
}
