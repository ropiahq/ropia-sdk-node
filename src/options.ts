import { hostname } from 'node:os';
import type { RopiaOptions } from './types.ts';
import { SDK_VERSION } from './version.ts';

const ROPIA_API = 'https://api.ropia.co';

const SERVICE = /^[A-Za-z0-9._-]{1,100}$/;
const REGION = /^[A-Za-z0-9._-]{0,64}$/;
const PRINTABLE = /^[\x20-\x7e]+$/;

/** Everything the client needs, with every option checked and defaulted. */
export interface Settled {
  streamUrl: string;
  rulesetUrl: string;
  deliveryUrl: string;
  telemetryUrl: string;
  insecure: boolean;
  headers: Record<string, string>;
  reportUsage: boolean;
  recordAssignments: boolean;
  /** Whether to gather the names of the attributes contexts carry. */
  reportAttributeNames: boolean;
  stream: boolean;
  pollInterval: number;
  connectTimeout: number;
  idleTimeout: number;
  retryBase: number;
  retryMax: number;
}

/**
 * Turns what the caller passed into settled configuration, or throws. Every
 * refusal happens here, before any network activity starts, so a mistake in
 * the options surfaces when the client is constructed rather than later.
 */
export function settle(options: RopiaOptions): Settled {
  const { app, clientId, clientSecret } = options;
  if (typeof clientId !== 'string' || clientId === '' || typeof clientSecret !== 'string' || clientSecret === '') {
    throw new TypeError('clientId and clientSecret are required.');
  }
  const base = new URL(options.baseUrl ?? ROPIA_API);
  if (base.username !== '' || base.password !== '' || base.search !== '' || base.hash !== '') {
    throw new TypeError('baseUrl must not carry credentials, a query or a fragment.');
  }
  if (!addressAllowed(base, options.allowInsecureHttp === true)) {
    throw new TypeError('baseUrl must use https. Plain http is accepted for this machine, or with allowInsecureHttp.');
  }
  const root = base.origin + base.pathname.replace(/\/+$/, '');

  if (typeof app?.name !== 'string' || !SERVICE.test(app.name)) {
    throw new TypeError('app.name must be 1 to 100 characters of A-Z a-z 0-9 . _ -');
  }
  const id = app.instanceId ?? `${hostname()}:${process.pid}`.replace(/[^\x20-\x7e]/g, '_').slice(0, 200);
  if (!PRINTABLE.test(id) || id.length > 200) throw new TypeError('app.instanceId must be 1 to 200 printable ASCII characters.');
  if (app.region !== undefined && !REGION.test(app.region)) {
    throw new TypeError('app.region must be at most 64 characters of A-Z a-z 0-9 . _ -');
  }
  if (app.instanceName !== undefined && (!PRINTABLE.test(app.instanceName) || app.instanceName.length > 100)) {
    throw new TypeError('app.instanceName must be 1 to 100 printable ASCII characters.');
  }
  if (options.environment !== undefined && !PRINTABLE.test(options.environment)) {
    throw new TypeError('environment must be printable ASCII.');
  }

  const headers: Record<string, string> = {
    Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
    'X-Ropia-Sdk': 'node/' + SDK_VERSION,
    'X-Ropia-Runtime-Service': app.name,
    'X-Ropia-Runtime-Id': id,
    'X-Ropia-Runtime-Started-At': new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
    'X-Ropia-Capabilities': 'maintenance-mode, notices, patches',
  };
  if (app.region) headers['X-Ropia-Runtime-Region'] = app.region;
  if (app.instanceName) headers['X-Ropia-Runtime-Name'] = app.instanceName;
  if (options.environment) headers['X-Ropia-Environment'] = options.environment;

  const retryBase = duration(options.retryBaseMs, 1_000, 'retryBaseMs');
  const retryMax = duration(options.retryMaxMs, 60_000, 'retryMaxMs');
  if (retryBase > retryMax) throw new TypeError('retryBaseMs exceeds retryMaxMs.');

  return {
    streamUrl: root + '/v1/sdk/stream',
    rulesetUrl: root + '/v1/sdk/ruleset',
    deliveryUrl: root + '/v1/sdk/delivery',
    telemetryUrl: root + '/v1/sdk/telemetry',
    insecure: options.allowInsecureHttp === true,
    headers,
    reportUsage: options.reportUsage !== false,
    recordAssignments: options.recordExperimentAssignments === true,
    reportAttributeNames: options.reportAttributeNames === true,
    stream: options.updates !== 'poll',
    pollInterval: duration(options.pollIntervalMs, 30_000, 'pollIntervalMs'),
    connectTimeout: duration(options.connectTimeoutMs, 5_000, 'connectTimeoutMs'),
    idleTimeout: duration(options.idleTimeoutMs, 45_000, 'idleTimeoutMs'),
    retryBase,
    retryMax,
  };
}

/**
 * Reads a millisecond option, or falls back when it was not given.
 *
 * @param value - What the caller passed, if anything.
 * @param fallback - Used when the caller passed nothing.
 * @param name - The option's name, for the error message.
 * @returns The number of milliseconds to use.
 * @throws TypeError If the value is not a whole number of milliseconds between
 * 1 and 2^31 - 1, the longest delay a Node timer accepts.
 */
function duration(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > 2 ** 31 - 1) {
    throw new TypeError(`${name} must be a whole number of milliseconds.`);
  }
  return value;
}

/**
 * Whether an address may be used at all: https always, and plain http only
 * for this machine or where the caller allowed it. The same rule governs the
 * baseUrl and any download address Ropia names, so it lives in one place.
 */
export function addressAllowed(url: URL, insecure: boolean): boolean {
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (isLocal(url.hostname) || insecure);
}

/**
 * Whether a host name is this machine. Plain http is allowed only here, so
 * this decides where a credential may travel unencrypted.
 *
 * @param host - A URL's host name, without its port.
 * @returns True for localhost, the loopback addresses, and `.localhost` names.
 */
function isLocal(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
}
