import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>;
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export interface Content {
  flags?: unknown[];
  configs?: unknown[];
  entitlements?: unknown[];
  killSwitches?: unknown[];
  maintenanceMode?: unknown;
}

export function flag(flagKey: string, enabled: boolean): unknown {
  return {
    clientSideEvaluation: false, defaultFallback: 'off', enabled, evaluationLogging: false, experiment: null, flagKey,
    overrides: [], prerequisiteFlagKeys: [], rollout: null, salt: '', targeting: null,
  };
}

/** Builds the canonical document the server would send, with a valid checksum. */
export function seal(version: number, content: Content = {}): string {
  const body = {
    configs: [], entitlements: [], environment: 'Production', environmentKey: 'env_prod_3f9a1c2b', flags: [], killSwitches: [],
    maintenanceMode: { autoDisableAt: null, config: { httpResponse: '503 Service Unavailable', maintenanceMessage: '', retryAfterSeconds: 300 }, status: 'inactive' },
    schemaVersion: 1, segments: [], targets: [], workspaceId: 'ws_01jbq7c3m9x2v8k4t6h0d5e1fz',
    ...content,
  };
  const checksum = 'sha256:' + createHash('sha256').update(canonical(body)).digest('hex');
  return canonical({ ...body, checksum, publishedAt: '2026-11-04T10:00:00.123Z', version });
}

export interface Stream {
  request: IncomingMessage;
  send(event: string, data: string, id?: number): void;
  end(): void;
}

/** A stand-in for Ropia's SDK endpoints. Each test decides what a request gets. */
export class FakeRopia {
  readonly streams: Stream[] = [];
  readonly fetches: IncomingMessage[] = [];
  /** Telemetry batches received, parsed, with the request that carried each. */
  readonly batches: { request: IncomingMessage; batch: any }[] = [];
  /** The status the next telemetry requests are answered with. */
  telemetryStatus = 202;
  onStream: (stream: Stream, response: ServerResponse) => void = () => {};
  onFetch: (request: IncomingMessage, response: ServerResponse) => void = (_, response) => response.writeHead(503).end();
  /** Requests asking where rulesets are published. Answered 404, as a server without delivery would, unless a test says otherwise. */
  readonly deliveries: IncomingMessage[] = [];
  onDelivery: (request: IncomingMessage, response: ServerResponse) => void = (_, response) => response.writeHead(404).end();
  /** What the stand-in CDN serves, by path under /cdn/, and the requests it got. */
  readonly published = new Map<string, string>();
  readonly downloads: IncomingMessage[] = [];
  private readonly server: Server;
  private waiting: (() => void)[] = [];

  constructor() {
    this.server = createServer((request, response) => {
      if (request.url === '/v1/sdk/telemetry') {
        const chunks: Buffer[] = [];
        request.on('data', chunk => chunks.push(chunk));
        request.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
          this.batches.push({ request, batch: JSON.parse(text.toString()) });
          response.writeHead(this.telemetryStatus).end();
        });
        return;
      }
      if (request.url === '/v1/sdk/delivery') {
        this.deliveries.push(request);
        this.onDelivery(request, response);
      } else if (request.url?.startsWith('/cdn/')) {
        this.downloads.push(request);
        const body = this.published.get(request.url.slice(5));
        if (body === undefined) response.writeHead(404).end();
        else response.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
      } else if (request.url === '/v1/sdk/ruleset') {
        this.fetches.push(request);
        this.onFetch(request, response);
      } else {
        const stream: Stream = {
          request,
          send: (event, data, id) => void response.write((id === undefined ? '' : `id: ${id}\n`) + `event: ${event}\ndata: ${data}\n\n`),
          end: () => void response.end(),
        };
        this.streams.push(stream);
        this.onStream(stream, response);
      }
      for (const wake of this.waiting.splice(0)) wake();
    });
  }

  static open(response: ServerResponse): void {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    response.write('retry: 3000\n\n');
  }

  static refuse(response: ServerResponse, status: number, code: string, headers: Record<string, string> = {}): void {
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(JSON.stringify({ error: { code, message: code } }));
  }

  async listen(): Promise<string> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** Resolves once the server has seen `count` stream requests. */
  async stream(count: number): Promise<Stream> {
    while (this.streams.length < count) await new Promise<void>(resolve => this.waiting.push(resolve));
    return this.streams[count - 1]!;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}

export async function until(condition: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
