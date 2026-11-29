export interface ServerEvent {
  /** Empty when the event carried no id. */
  id: string;
  event: string;
  data: string;
}

/** A ruleset document is at most 8 MiB; nothing legitimate is larger than this. */
const MAX_EVENT_CHARS = 16 << 20;

export class EventTooLargeError extends Error {
  override name = 'EventTooLargeError';
}

/**
 * Parses the server-sent events of a Ropia stream. The server ends lines with
 * a line feed only, so this does not handle carriage returns.
 *
 * Chunks are kept apart until an event is complete: joining on every chunk
 * would copy a multi-megabyte ruleset once per chunk.
 */
export class EventParser {
  #parts: string[] = [];
  #size = 0;
  #endsWithNewline = false;
  readonly #emit: (event: ServerEvent) => void;

  constructor(emit: (event: ServerEvent) => void) {
    this.#emit = emit;
  }

  /**
   * Takes one chunk of the stream and emits every event it completes. A chunk
   * may carry several events, part of one, or only the second half of the
   * blank line that ended the last.
   *
   * @param chunk - Decoded text from the stream, in arrival order.
   * @throws EventTooLargeError If one event grows past 16 MiB.
   */
  push(chunk: string): void {
    if (chunk === '') return;
    let from = 0;
    if (this.#endsWithNewline && chunk.charCodeAt(0) === 0x0a) {
      this.#dispatch();
      from = 1;
    }
    for (;;) {
      const end = chunk.indexOf('\n\n', from);
      if (end < 0) break;
      this.#parts.push(chunk.slice(from, end));
      this.#dispatch();
      from = end + 2;
    }
    if (from < chunk.length) {
      this.#size += chunk.length - from;
      if (this.#size > MAX_EVENT_CHARS) throw new EventTooLargeError('The stream sent an event larger than 16 MiB.');
      this.#parts.push(from === 0 ? chunk : chunk.slice(from));
      this.#endsWithNewline = chunk.charCodeAt(chunk.length - 1) === 0x0a;
    }
  }

  /**
   * Turns everything collected since the last blank line into one event and
   * hands it to the listener. A block carrying no `data` field is dropped,
   * which is what the server-sent events specification asks for, and is how
   * a comment-only keep-alive passes through without waking the client.
   */
  #dispatch(): void {
    const first = this.#parts[0];
    const block = this.#parts.length === 1 && first !== undefined ? first : this.#parts.join('');
    this.#parts = [];
    this.#size = 0;
    this.#endsWithNewline = false;
    let id = '';
    let event = 'message';
    let data: string | undefined;
    for (let start = 0; start < block.length; ) {
      let end = block.indexOf('\n', start);
      if (end < 0) end = block.length;
      const colon = block.indexOf(':', start);
      if (end > start && colon !== start) {
        const named = colon >= 0 && colon < end;
        const field = block.slice(start, named ? colon : end);
        const value = named ? block.slice(block.charCodeAt(colon + 1) === 0x20 ? colon + 2 : colon + 1, end) : '';
        if (field === 'data') data = data === undefined ? value : data + '\n' + value;
        else if (field === 'event') event = value;
        else if (field === 'id') id = value;
      }
      start = end + 1;
    }
    if (data !== undefined) this.#emit({ id, event, data });
  }
}
