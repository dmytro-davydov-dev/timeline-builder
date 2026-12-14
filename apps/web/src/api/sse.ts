import { apiClient } from './client';
import type { ChatTurn } from '../types';

/** One dispatched server-sent event. Keep-alive comments arrive as `{ event: '', data: '' }`. */
export interface SseFrame {
  event: string;
  data: string;
}

/** A non-2xx response, carrying its status code. */
export class HttpError extends Error {
  readonly status: number;

  constructor(url: string, status: number) {
    super(`${url} failed: ${status}`);
    this.status = status;
  }
}

/**
 * Sends a chat message and streams the assistant's turn
 * (POST /cases/:caseId/chat/stream). Uses fetch rather than the axios
 * client, which can't hand over a response body as it arrives.
 */
export function streamChat(
  caseId: string,
  input: { message: string; history: ChatTurn[] },
  signal: AbortSignal,
): AsyncIterable<SseFrame> {
  const base = (apiClient.defaults.baseURL ?? '').replace(/\/+$/, '');
  return streamRequest(`${base}/cases/${encodeURIComponent(caseId)}/chat/stream`, {
    body: JSON.stringify(input),
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    method: 'POST',
    signal,
  });
}

/**
 * Minimal SSE transport over fetch, ported from streaming-agent-console
 * (app/src/api/client.ts). Yields every dispatched frame verbatim —
 * decoding is up to the caller. Comment lines (the server's keep-alives)
 * are not exposed, but the blank line after them still dispatches an empty
 * frame, so the caller sees the stream is alive.
 */
async function* streamRequest(url: string, init: RequestInit): AsyncGenerator<SseFrame> {
  const response = await fetch(url, init);
  if (!response.ok || !response.body) {
    throw new HttpError(url, response.status);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);

        if (line === '') {
          yield { data: data.join('\n'), event };
          event = '';
          data = [];
        } else if (line.startsWith('event:')) {
          event = line.slice('event:'.length).trimStart();
        } else if (line.startsWith('data:')) {
          data.push(line.slice('data:'.length).trimStart());
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
