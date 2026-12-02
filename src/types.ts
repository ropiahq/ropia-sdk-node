import type { RopiaError } from './errors.ts';

/** What the application knows about the caller. Nested keys are addressed as `user.plan`. */
export type Context = Readonly<Record<string, unknown>>;

/**
 * What you pass to `new Ropia(...)`. Only `clientId`, `clientSecret` and
 * `app.name` are needed; everything else has a working default.
 */
export interface RopiaOptions {
  /**
   * Where Ropia is. Defaults to `https://api.ropia.co`. Pass it only to reach
   * a relay running inside your network, or a Ropia you host yourself.
   */
  baseUrl?: string;
  /** The Client ID of an SDK credential from the Ropia console. */
  clientId: string;
  /** Its Client Secret. The credential fixes which environment this process reads. */
  clientSecret: string;
  /** How this process names itself in the console's SDK Health. */
  app: {
    /** Your application's name: 1–100 of `A-Z a-z 0-9 . _ -`. */
    name: string;
    /** Identifies this one running copy. Defaults to the host name and process id. */
    instanceId?: string;
    /** Shown in the console instead of instanceId. */
    instanceName?: string;
    /** Where this copy runs, such as `eu-west-1`. Shown in the console. */
    region?: string;
  };
  /**
   * The slug or key of the environment this process is meant to run against.
   * The credential decides the environment; this only catches a credential
   * configured in the wrong place.
   */
  environment?: string;
  /**
   * Hold a stream open (the default), or ask on an interval when false. A
   * stream is how a kill switch or maintenance mode reaches this process at
   * once; without one they arrive with the next poll. Turn it off only where
   * a connection cannot be held, such as a function that runs per request.
   */
  updates?: 'poll' | 'stream';
  /** How often to ask when `stream` is false. Default 30 s. */
  pollIntervalMs?: number;
  /** How long `connect()` waits for the first ruleset. Default 5 s. */
  connectTimeoutMs?: number;
  /** A stream silent for this long is reopened. Default 45 s: three missed heartbeats. */
  idleTimeoutMs?: number;
  /**
   * The ceiling on the first wait before reconnecting, which doubles after
   * every failure. Default 1 s. Each wait is a random time between zero and
   * that ceiling, so a fleet that lost the same server does not all return at
   * once.
   */
  retryBaseMs?: number;
  /** The largest that ceiling can reach. Default 60 s. */
  retryMaxMs?: number;
  /**
   * Report flag evaluation counts to Ropia (the default): a minute after
   * connecting, then every five minutes, and when the client closes. Only
   * counts, latency and the names of context attributes are sent: never a
   * context value, user id or target id.
   */
  reportUsage?: boolean;
  /**
   * Also report which subject received which variant of an experiment, so
   * the console can show and export exposures. Off by default: it sends the
   * `userId`, `sessionId` or `targetId` the experiment assigns by, which
   * identifies your end users. Turn it on only if you may share those ids.
   */
  recordExperimentAssignments?: boolean;
  /**
   * Also report the names and types of the attributes your contexts carry, so
   * the console can tell you a rule is matching on something nothing sends.
   * Off by default: a context key is a name to the application that wrote it
   * and an identifier to anything that reads it, and
   * `{ members: { 'alice@example.com': true } }` is an ordinary shape. Nothing
   * can tell the two apart, so this is yours to turn on once you know your own
   * keys are not your users.
   */
  reportAttributeNames?: boolean;
  /** Send the credential over plain HTTP to a host that is not this machine. */
  allowInsecureHttp?: boolean;
}

/**
 * What `ropia.status` reports: the state of the connection, and the ruleset
 * now answering evaluations. Read it for a health check. Evaluation depends
 * on none of it.
 */
export interface RopiaStatus {
  /** Whether the last contact with Ropia succeeded. Evaluation does not depend on it. */
  connected: boolean;
  /** True once the SDK has given up: the credential or an option must change. */
  gaveUp: boolean;
  /** True once `close()` has been called. */
  closed: boolean;
  /** The ruleset version evaluations are answered from, or null before the first one. */
  version: number | null;
  /** When Ropia published the ruleset in use, as an ISO 8601 UTC timestamp, or null before the first one. */
  publishedAt: string | null;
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
  /** A new ruleset is now answering evaluations. */
  update: { version: number; publishedAt: string };
  /** Something failed. The SDK is already handling it: this is a report, not a request to act. */
  error: RopiaError;
}
