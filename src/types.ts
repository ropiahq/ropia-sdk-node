import type { RopiaError } from './errors.ts';

/** The shape of the SDK as a caller sees it: what you pass in, and what you can read back. */

export interface RopiaOptions {
  /**
   * Where Ropia is. Defaults to `https://api.ropia.co`. Pass it only to reach
   * a relay running inside your network, or a Ropia you host yourself.
   */
  baseUrl?: string;
  clientId: string;
  clientSecret: string;
  app: {
    /** Your application's name: 1–100 of `A-Z a-z 0-9 . _ -`. */
    name: string;
    /** Identifies this one running copy. Defaults to the host name and process id. */
    instanceId?: string;
    /** Shown in the console instead of instanceId. */
    instanceName?: string;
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
  /** Reconnect back-off bounds. Defaults 1 s and 60 s. */
  retryBaseMs?: number;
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
  /** Send the credential over plain HTTP to a host that is not this machine. */
  allowInsecureHttp?: boolean;
}

export interface RopiaStatus {
  /** Whether the last contact with Ropia succeeded. Evaluation does not depend on it. */
  connected: boolean;
  /** True once the SDK has given up: the credential or an option must change. */
  gaveUp: boolean;
  closed: boolean;
  /** The ruleset version evaluations are answered from, or null before the first one. */
  version: number | null;
  publishedAt: string | null;
  lastError: RopiaError | null;
}

export interface Maintenance {
  /** True when your app should refuse requests. */
  refuseRequests: boolean;
  message: string;
  httpResponse: string;
  retryAfterSeconds: number;
}

export interface RopiaEvents {
  update: { version: number; publishedAt: string };
  error: RopiaError;
}
