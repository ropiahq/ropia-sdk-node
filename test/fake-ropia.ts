import { gunzipSync } from 'node:zlib';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Batch } from '../src/telemetry.ts';

/** One stream a client has opened, and the means to write events down it. */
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
  readonly batches: { request: IncomingMessage; batch: Batch }[] = [];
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
  readonly #server: Server;
  /**
   * Answers a telemetry request, for a test that needs to hold one open. The
   * batch is recorded either way. Left undefined, a batch is accepted at once.
   */
  onTelemetry: ((response: ServerResponse) => void) | undefined = undefined;

  #waiting: (() => void)[] = [];

  constructor() {
    this.#server = createServer((request, response) => {
      if (request.url === '/v1/sdk/telemetry') {
        const chunks: Buffer[] = [];
        request.on('data', chunk => chunks.push(chunk));
        request.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
          this.batches.push({ request, batch: JSON.parse(text.toString()) as Batch });
          if (this.onTelemetry !== undefined) this.onTelemetry(response);
          else response.writeHead(this.telemetryStatus).end();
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
      for (const wake of this.#waiting.splice(0)) wake();
    });
  }

  /**
   * Answers a stream request, so the client sees a stream it can read.
   *
   * @param response - The response to open.
   */
  static open(response: ServerResponse): void {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    response.write('retry: 3000\n\n');
  }

  /**
   * Answers a request the way Ropia refuses one.
   *
   * @param response - The response to write.
   * @param status - The status to refuse with.
   * @param code - The error code, used as the message too.
   * @param headers - Any extra headers, such as `Retry-After`.
   */
  static refuse(response: ServerResponse, status: number, code: string, headers: Record<string, string> = {}): void {
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(JSON.stringify({ error: { code, message: code } }));
  }

  /**
   * Starts listening on a port the operating system picks.
   *
   * @returns The address to give the client as its `baseUrl`.
   */
  async listen(): Promise<string> {
    await new Promise<void>(resolve => this.#server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  /**
   * Waits for the client to have opened a given number of streams.
   *
   * @param count - How many stream requests to wait for.
   * @returns The last of them, to send events down.
   * @throws If the server woke without that stream being there, which would
   * mean the count and the server's bookkeeping disagree.
   */
  async stream(count: number): Promise<Stream> {
    while (this.streams.length < count) await new Promise<void>(resolve => this.#waiting.push(resolve));
    const stream = this.streams[count - 1];
    if (stream === undefined) throw new Error(`stream ${count} was never opened`);
    return stream;
  }

  /** Stops the server and drops every connection still open. */
  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise(resolve => this.#server.close(resolve));
  }
}
