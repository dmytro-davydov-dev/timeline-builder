import type { Response } from 'express';

/** One dispatched server-sent event: `event` is '' when the frame had no `event:` field. */
export interface SseFrame {
  event: string;
  data: string;
}

/**
 * Minimal SSE reader over a fetch body, used to consume the LLM providers'
 * streaming responses. Ported from streaming-agent-console's
 * `app/src/api/client.ts` (`streamRequest`) — same line handling, so the
 * browser and the API parse the wire format identically.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);

        if (line === '') {
          if (event || data.length > 0) {
            yield { event, data: data.join('\n') };
          }
          event = '';
          data = [];
        } else if (line.startsWith('event:')) {
          event = line.slice('event:'.length).trimStart();
        } else if (line.startsWith('data:')) {
          data.push(line.slice('data:'.length).trimStart());
        }
      }
    }
    // A provider that closes without a trailing blank line still meant its last frame.
    if (data.length > 0) {
      yield { event, data: data.join('\n') };
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * The browser treats a stream that goes 15 s without any frame as dead
 * (apps/web/src/chat/stream.ts STALL_MS), so while the model or a tool is
 * working the server sends a comment at this interval to prove it is alive.
 */
export const KEEP_ALIVE_MS = 5_000;

/** Writes SSE frames to an Express response, with keep-alives until `close()`. */
export class SseWriter {
  private readonly keepAlive: NodeJS.Timeout;

  constructor(private readonly res: Response) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Stops nginx-style proxies from buffering the stream into one late chunk.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    this.keepAlive = setInterval(
      () => this.write(': keep-alive\n\n'),
      KEEP_ALIVE_MS,
    );
  }

  send(event: string, payload: unknown): void {
    this.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  close(): void {
    clearInterval(this.keepAlive);
    if (!this.res.writableEnded) this.res.end();
  }

  private write(chunk: string): void {
    if (!this.res.writableEnded && !this.res.destroyed) this.res.write(chunk);
  }
}
